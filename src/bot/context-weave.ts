import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { log } from '../core/logger';
import {
  extractRawCardText,
  fetchInteractiveCardImageKeys,
  fetchInteractiveCardText,
  isDegradedCardContent,
  parseRawCardImageKeys,
  parseRawCardWrapper,
} from './card-content';
import {
  fetchSubMessages,
  fileRefFromContent,
  imageKeysFromContent,
  parseVideoContent,
  type FileRef,
  type ImageRef,
} from './media';

/**
 * Inbound CONTEXT weaving — give codex the上下文 a Feishu @ alone doesn't carry.
 *
 * Feishu's message event only delivers the triggering message itself. Two common
 * blind spots follow:
 *   1. 引用消息 (quote reply): the user 引用 another message + @bot. The quoted
 *      message id rides in `NormalizedMessage.replyToMessageId` (= the raw
 *      event's `parent_id`), but its CONTENT is never pushed — it must be pulled
 *      with `im.v1.message.get`.
 *   2. 话题上文 (topic history): people chat in a topic, then @bot mid-thread with
 *      little/no description. Those人对人 messages were never @ the bot, so the
 *      bridge dropped them at the @门 — codex has never seen them. They must be
 *      pulled with `im.v1.message.list` (container_id_type='thread').
 *
 * codex has no native "quoted message" / "chat history" input, so — exactly like
 * inbound files (see {@link import('./media').weaveFileManifest}) — we fold the
 * pulled text into the prompt as clearly-fenced blocks PREPENDED to the user's
 * actual line (which stays the instruction codex acts on).
 *
 * The bot reads these with its OWN tenant identity: it already holds
 * `im:message.group_msg` (read ALL group messages, see config/scopes.ts) and
 * already calls `im.v1.message.get` (media.ts) — no second identity / lark-cli
 * needed. Every fetch is best-effort: a deleted message, a missing scope, or a
 * timeout is logged and skipped, never thrown — a missing block must not break
 * the turn.
 *
 * {@link sanitizeContext} is the SINGLE sanitization boundary for this
 * uploader-controlled text (mirrors media.cleanFileName): it strips control
 * chars and clamps length right before the text is woven into the prompt.
 */

/** Max chars woven for one quoted message (collapsed to a single line). */
const QUOTE_MAX = 800;
/** Max chars per thread-history line (collapsed to a single line each). */
const LINE_MAX = 280;
/** Cards and merged-forward transcripts carry tables/IDs; a 280-char line
 * truncates them into useless fragments. Keep a much larger, still bounded cap. */
const STRUCTURED_LINE_MAX = 12_000;
/** Max thread messages woven (most-recent kept). */
const THREAD_WEAVE_MAX = 20;
/** How many thread messages to PULL (one page, newest-first) before filtering —
 * bot/system/empty messages drop out, so pull extra headroom over THREAD_WEAVE_MAX.
 * 50 is the Feishu page_size ceiling; older messages beyond it are intentionally
 * dropped (we only want recent context) and the truncation is logged. */
const THREAD_PAGE_SIZE = 50;
const THREAD_ATTACHMENT_PAGE_LIMIT = 10;

/** A message pulled for context (the quoted message, or one thread-history entry). */
export interface ContextMessage {
  messageId: string;
  /** Best-effort display name (sender_name, else `用户<id尾4>`, else 某人). */
  senderName: string;
  /** Plain text extracted from the message body (NOT yet sanitized). */
  text: string;
  /** sender_type === 'user' — false for the bot itself, other apps, system. */
  fromUser: boolean;
  /** create_time as epoch ms (0 when unknown). */
  createTime: number;
  /** Images carried by this message, with the message id needed by Feishu's
   * resource endpoint. These are downloaded only when a turn consumes the
   * context, not while merely reading the transcript. */
  images: ImageRef[];
  /** Files carried by this message. */
  files: FileRef[];
  /** Interactive cards, merged forwards, and attachment-bearing messages are
   * repeated even when they predate the session watermark. Their old text was
   * historically downgraded to placeholders during a bridge upgrade. */
  hasStructuredContent?: boolean;
}

export interface ThreadAttachmentRefs {
  images: ImageRef[];
  files: FileRef[];
}

/** Subset of the `im.v1.message.get` / `.list` item shape we read. */
interface RawMsgItem {
  message_id?: string;
  msg_type?: string;
  create_time?: string;
  deleted?: boolean;
  sender?: { id?: string; sender_type?: string; sender_name?: string };
  body?: { content?: string };
  mentions?: { key?: string; name?: string }[];
}

// ── pulling ──────────────────────────────────────────────────────────────

/**
 * Fetch the quoted/replied message's content by id. Returns undefined when the
 * message is missing/deleted/empty or the call fails (all best-effort).
 */
export async function fetchQuotedMessage(
  channel: LarkChannel,
  messageId: string,
): Promise<ContextMessage | undefined> {
  try {
    const res = await channel.rawClient.im.v1.message.get({ path: { message_id: messageId } });
    const items = (res.data as { items?: RawMsgItem[] } | undefined)?.items ?? [];
    const item = items[0];
    if (!item || item.deleted) return undefined;
    const cm = await toContextMessage(channel, item);
    return cm.text.trim() || cm.images.length || cm.files.length ? cm : undefined;
  } catch (err) {
    log.warn('intake', 'quote-fetch-failed', { messageId, err: String(err) });
    return undefined;
  }
}

/**
 * Pull the human messages in a topic the bot hasn't fed to codex yet.
 *   - `sinceTime === 0` (fresh session): return the most-recent N人对人 messages
 *     as opening context.
 *   - `sinceTime > 0` (existing session): return only messages newer than that —
 *     the chatter that happened between bot turns (codex already has the rest).
 * Bot/app/system messages and the triggering @ message are filtered out. Returns
 * [] on any failure (best-effort). Result is oldest→newest.
 */
export async function fetchThreadContext(
  channel: LarkChannel,
  threadId: string,
  opts: { sinceTime?: number; excludeMessageId?: string; limit?: number } = {},
): Promise<ContextMessage[]> {
  const limit = opts.limit ?? THREAD_WEAVE_MAX;
  const since = opts.sinceTime ?? 0;
  try {
    const res = await channel.rawClient.im.v1.message.list({
      params: {
        container_id_type: 'thread',
        container_id: threadId,
        sort_type: 'ByCreateTimeDesc',
        page_size: THREAD_PAGE_SIZE,
      },
    });
    const items = (res.data as { items?: RawMsgItem[] } | undefined)?.items ?? [];
    const mapped = await Promise.all(items
      .filter((it) => !it.deleted)
      .map((it) => toContextMessage(channel, it)));
    const picked = mapped
      .filter(
        (m) =>
          m.fromUser && // drop the bot's own replies, other apps, system notices
          m.messageId !== opts.excludeMessageId && // drop the triggering @ message
          (since === 0 || m.createTime > since) && // delta only for existing sessions
          (m.text.trim().length > 0 || m.images.length > 0 || m.files.length > 0),
      );
    // `list` returned newest-first; weave oldest→newest, keeping the most recent `limit`.
    picked.sort((a, b) => a.createTime - b.createTime);
    const out = picked.slice(-limit);
    if (picked.length > out.length) {
      log.info('intake', 'thread-context-truncated', { threadId, kept: out.length, total: picked.length });
    }
    return out;
  } catch (err) {
    log.warn('intake', 'thread-context-failed', { threadId, err: String(err) });
    return [];
  }
}

/**
 * Pull attachment refs for the thread, including messages that the bot
 * intentionally ignored because they mentioned other humans. When `sinceTime`
 * is given (an existing session), only messages newer than that watermark are
 * returned so old images/files are not re-sent on every turn.
 */
export async function fetchThreadAttachmentRefs(
  channel: LarkChannel,
  threadId: string,
  opts: { excludeMessageId?: string; sinceTime?: number } = {},
): Promise<ThreadAttachmentRefs> {
  const images = new Map<string, { ref: ImageRef; createTime: number }>();
  const files = new Map<string, { ref: FileRef; createTime: number }>();
  let pageToken: string | undefined;
  const sinceTime = opts.sinceTime ?? 0;

  try {
    for (let page = 0; page < THREAD_ATTACHMENT_PAGE_LIMIT; page += 1) {
      const res = await channel.rawClient.im.v1.message.list({
        params: {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: 'ByCreateTimeDesc',
          page_size: THREAD_PAGE_SIZE,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const data = res.data as {
        items?: RawMsgItem[];
        has_more?: boolean;
        page_token?: string;
      } | undefined;
      const items = data?.items ?? [];
      const pageItems = items.filter((item) => {
        if (!item.message_id || item.deleted || item.message_id === opts.excludeMessageId) return false;
        if (item.sender?.sender_type !== 'user') return false;
        const createTime = Number(item.create_time) || 0;
        return sinceTime <= 0 || createTime > sinceTime;
      });
      // Card image discovery needs one raw-card fetch per interactive message.
      // Run the page concurrently; card-content deduplicates against the
      // simultaneous thread-text pull. Sequential awaits here made a long topic
      // inherit one Feishu RTT per card.
      const pageRefs = await Promise.all(pageItems.map(async (item) => ({
        item,
        refs: await attachmentsForMessage(channel, item, item.message_id!),
      })));
      for (const { item, refs } of pageRefs) {
        const createTime = Number(item.create_time) || 0;
        for (const image of refs.images) {
          if (!images.has(image.fileKey)) images.set(image.fileKey, { ref: image, createTime });
        }
        for (const file of refs.files) {
          if (!files.has(file.fileKey)) files.set(file.fileKey, { ref: file, createTime });
        }
      }
      if (sinceTime > 0 && items.some((item) => (Number(item.create_time) || 0) <= sinceTime)) break;
      if (!data?.has_more || !data.page_token) break;
      pageToken = data.page_token;
    }
  } catch (err) {
    log.warn('intake', 'thread-attachments-failed', { threadId, err: String(err) });
  }

  return {
    images: [...images.values()].sort((a, b) => a.createTime - b.createTime).map((entry) => entry.ref),
    files: [...files.values()].sort((a, b) => a.createTime - b.createTime).map((entry) => entry.ref),
  };
}

/**
 * Narrow a speculatively-pulled FULL history (`sinceTime: 0`) down to the delta
 * an existing session needs — byte-for-byte equivalent to having called
 * {@link fetchThreadContext} with `sinceTime` directly. The equivalence holds
 * because the API pull is identical for every sinceTime (one newest-first page;
 * sinceTime is purely a local filter) and watermark survivors are always the
 * newest messages, so they can never be evicted by the most-recent-`limit`
 * slice in favor of older ones. This is what lets the intake path pull 话题上文
 * in parallel with resolveThread instead of waiting for its codexEmpty answer.
 */
export function filterHistorySince(msgs: ContextMessage[], sinceTime: number): ContextMessage[] {
  if (sinceTime <= 0) return msgs;
  return msgs.filter((m) => m.createTime > sinceTime);
}

/** Existing-session history selection: new messages after the watermark plus
 * at most `structuredReplayMax` recent structured entries (cards/forwards) so
 * old placeholders can heal without resending the entire structured history on
 * every turn. */
export function selectExistingSessionHistory(
  history: ContextMessage[],
  lastSeenAt: number | undefined,
  structuredReplayMax: number,
): ContextMessage[] {
  if (lastSeenAt === undefined) return history;
  const merged = new Map<string, ContextMessage>();
  if (structuredReplayMax > 0) {
    const oldStructured = history.filter((m) => m.hasStructuredContent && m.createTime <= lastSeenAt);
    for (const message of oldStructured.slice(-structuredReplayMax)) {
      merged.set(message.messageId, message);
    }
  }
  for (const message of filterHistorySince(history, lastSeenAt)) {
    merged.set(message.messageId, message);
  }
  return [...merged.values()].sort((a, b) => a.createTime - b.createTime);
}

async function toContextMessage(channel: LarkChannel, item: RawMsgItem): Promise<ContextMessage> {
  const id = item.sender?.id ?? '';
  const name = item.sender?.sender_name || (id ? `用户${id}` : '某人');
  const messageId = item.message_id ?? '';
  const { images, files } = await attachmentsForMessage(channel, item, messageId);
  let text = extractMessageText(item.msg_type, item.body?.content, item.mentions);
  if (item.msg_type === 'merge_forward' || item.msg_type === 'forward') {
    const enriched = await enrichForwardedMessageText(channel, messageId, text);
    if (enriched) text = enriched;
  }
  if (
    item.msg_type === 'interactive' &&
    (isDegradedCardContent(item.body?.content ?? '') || !text.trim() || text === '[卡片消息]' || text === '[interactive 消息]')
  ) {
    const full = await fetchInteractiveCardText(channel, messageId);
    if (full) text = full;
  }
  return {
    messageId,
    senderName: name,
    text,
    fromUser: item.sender?.sender_type === 'user',
    createTime: Number(item.create_time) || 0,
    images,
    files,
    hasStructuredContent: (
      item.msg_type === 'interactive'
      || item.msg_type === 'merge_forward'
      || item.msg_type === 'forward'
      || item.msg_type === 'image'
      || item.msg_type === 'file'
      || item.msg_type === 'media'
      || images.length > 0
      || files.length > 0
    ),
  };
}

const FORWARDED_CARD_PLACEHOLDER_RE = /\[interactive card\]|\[interactive 消息\]|\[卡片消息\]/iu;
const FORWARDED_CARD_PLACEHOLDER_ALL_RE = /\[interactive card\]|\[interactive 消息\]|\[卡片消息\]/giu;

/**
 * Resolve cards embedded in a merged/forwarded transcript. Feishu's readable
 * `<forwarded_messages>` body only contains `[interactive card]` placeholders,
 * and child message ids cannot be fetched directly (`230002 out of chat`).
 * Fetching the OUTER forwarded message with `raw_card_content` returns the
 * flat child list with each card's full JSON body, so replace placeholders in
 * place and keep the rest of the transcript exactly as received.
 */
export async function enrichForwardedMessageText(
  channel: LarkChannel,
  messageId: string,
  text: string,
): Promise<string | undefined> {
  if (!messageId || !FORWARDED_CARD_PLACEHOLDER_RE.test(text)) return undefined;
  const subs = await fetchSubMessages(channel, messageId, { rawCardContent: true });
  const cards: string[] = [];
  for (const sub of subs) {
    if (!sub.message_id || sub.message_id === messageId || sub.msg_type !== 'interactive') continue;
    const parsed = parseRawCardWrapper(sub.body?.content ?? '');
    const card = parsed == null ? '' : extractRawCardText(parsed).trim();
    if (card) cards.push(card);
  }
  if (cards.length === 0) return undefined;

  let index = 0;
  let enriched = text.replace(FORWARDED_CARD_PLACEHOLDER_ALL_RE, () => {
    const card = cards[index++];
    return card ? `[转发卡片 ${String(index)}]\n${card}` : '';
  });
  if (index < cards.length) {
    const extra = cards.slice(index)
      .map((card, offset) => `[转发卡片 ${String(index + offset + 1)}]\n${card}`)
      .join('\n\n');
    enriched = `${enriched.trim()}\n\n${extra}`;
  }
  return enriched;
}

async function attachmentsForMessage(
  channel: LarkChannel,
  item: RawMsgItem,
  messageId: string,
): Promise<{ images: ImageRef[]; files: FileRef[] }> {
  if (!messageId) return { images: [], files: [] };
  const images: ImageRef[] = [];
  const files: FileRef[] = [];
  const seenImages = new Set<string>();
  const seenFiles = new Set<string>();
  const addImage = (fileKey: string, ownerMessageId = messageId, origin?: ImageRef['origin']): void => {
    if (!fileKey || seenImages.has(fileKey)) return;
    seenImages.add(fileKey);
    images.push({ messageId: ownerMessageId, fileKey, ...(origin ? { origin } : {}) });
  };
  const addFile = (file: FileRef): void => {
    if (!file.fileKey || seenFiles.has(file.fileKey)) return;
    seenFiles.add(file.fileKey);
    files.push(file);
  };

  for (const key of imageKeysFromContent(item.msg_type, item.body?.content)) addImage(key);
  if (item.msg_type === 'interactive') {
    for (const key of await fetchInteractiveCardImageKeys(channel, messageId)) addImage(key, messageId, 'card');
  }
  const directFile = fileRefFromContent(messageId, item.msg_type, item.body?.content);
  if (directFile) addFile(directFile);
  const video = parseVideoContent(messageId, item.body?.content);
  if (video) {
    addFile({ messageId, fileKey: video.fileKey, fileName: video.fileName });
    if (video.coverFileKey) addImage(video.coverFileKey, messageId);
  }

  if (item.msg_type === 'merge_forward') {
    const subs = await fetchSubMessages(channel, messageId, { rawCardContent: true });
    for (const sub of subs) {
      if (!sub.message_id || sub.message_id === messageId) continue;
      if (sub.msg_type === 'interactive') {
        for (const key of parseRawCardImageKeys(sub.body?.content)) addImage(key, messageId, 'card');
        continue;
      }
      for (const key of imageKeysFromContent(sub.msg_type, sub.body?.content)) addImage(key, messageId);
      const file = fileRefFromContent(messageId, sub.msg_type, sub.body?.content);
      if (file) addFile(file);
    }
  }

  return { images, files };
}

// ── content → plain text ───────────────────────────────────────────────────

/**
 * Extract human-readable text from a raw message body. `text`/`post` yield their
 * words (with @mentions resolved to names); everything else collapses to a short
 * placeholder (`[图片]`, `[文件：a.log]`, …) so codex knows something was there
 * without us trying to render it. Exported for testing — the body shapes are the
 * bug-prone part. Returned text is NOT yet sanitized (caller's job).
 */
export function extractMessageText(
  msgType: string | undefined,
  content: string | undefined,
  mentions?: { key?: string; name?: string }[],
): string {
  if (!content) return placeholderFor(msgType);
  if (msgType === 'interactive') {
    const markup = extractCardMarkupText(content);
    if (markup) return markup;
  }
  if (msgType === 'merge_forward' || msgType === 'forward') {
    const forwarded = extractForwardedMarkup(content);
    if (forwarded !== undefined) return forwarded;
  }
  if (msgType === 'media' || msgType === 'video') return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return placeholderFor(msgType);
  }
  switch (msgType) {
    case 'text':
      return replaceMentions((parsed as { text?: string } | null)?.text ?? '', mentions);
    case 'post':
      return replaceMentions(extractPostText(parsed), mentions);
    case 'image':
      return '';
    case 'audio':
      return '[语音]';
    case 'media':
      return '';
    case 'file':
      return '';
    case 'sticker':
      return '[表情]';
    case 'interactive':
      return extractCardText(parsed) || '[卡片消息]';
    case 'share_chat':
      return '[分享群名片]';
    case 'share_user':
      return '[分享个人名片]';
    case 'merge_forward':
    case 'forward':
      return '[合并转发消息]';
    default:
      return placeholderFor(msgType);
  }
}

/** Feishu `message.list` / `message.get` may render an interactive card as
 * `<card title="…">markdown body</card>` rather than the JSON shape handled by
 * `extractCardText`. Keep the real body; it is common for user-sent summary or
 * Base cards. */
function extractCardMarkupText(content: string): string {
  const trimmed = content.trim();
  if (!/^<card\b/iu.test(trimmed)) return '';
  return decodeMarkup(
    trimmed
      .replace(/^<card\b[^>]*>\s*/iu, '')
      .replace(/\s*<\/card>\s*$/iu, ''),
  ).trim();
}

/** `message.list` returns merged forwards as a readable transcript wrapped in
 * `<forwarded_messages>…</forwarded_messages>`. The image lines are placeholders;
 * the actual images are collected by `fetchThreadAttachmentRefs` and passed as
 * native image inputs, so drop only those lines. */
function extractForwardedMarkup(content: string): string | undefined {
  const trimmed = content.trim();
  if (!/^<forwarded_messages>/iu.test(trimmed)) return undefined;
  const body = trimmed
    .replace(/^<forwarded_messages>\s*/iu, '')
    .replace(/\s*<\/forwarded_messages>\s*$/iu, '')
    .replace(/\[Image:\s*[^\]]+\]/giu, '');
  return decodeMarkup(body)
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line, index, lines) => line.trim() !== '' || (index > 0 && lines[index - 1]?.trim() !== ''))
    .join('\n')
    .trim();
}

function decodeMarkup(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function placeholderFor(msgType: string | undefined): string {
  return msgType ? `[${msgType} 消息]` : '[消息]';
}

/** Pull text out of a `post` (rich-text) body — both the direct
 * `{title, content:[[node]]}` shape and the locale-wrapped `{zh_cn:{...}}` one. */
function extractPostText(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const obj = parsed as Record<string, unknown>;
  let title = obj.title;
  let blocks = obj.content;
  if (!Array.isArray(blocks)) {
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object' && Array.isArray((v as { content?: unknown }).content)) {
        title = (v as { title?: unknown }).title;
        blocks = (v as { content?: unknown }).content;
        break;
      }
    }
  }
  const parts: string[] = [];
  if (typeof title === 'string' && title.trim()) parts.push(title.trim());
  if (Array.isArray(blocks)) {
    for (const line of blocks) {
      if (!Array.isArray(line)) continue;
      const lineText = line.map(nodeToText).join('');
      if (lineText) parts.push(lineText);
    }
  }
  return parts.join('\n');
}

function nodeToText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;
  switch (n.tag) {
    case 'text':
      return typeof n.text === 'string' ? n.text : '';
    case 'a':
      return typeof n.text === 'string' ? n.text : typeof n.href === 'string' ? n.href : '';
    case 'at': {
      const name = typeof n.user_name === 'string' ? n.user_name : '';
      return name ? `@${name}` : '@某人';
    }
    case 'img':
      return '';
    case 'media':
      return '[视频]';
    case 'emotion':
      return '[表情]';
    default:
      return typeof n.text === 'string' ? n.text : '';
  }
}

/**
 * The placeholder Feishu injects into a card's down-converted `message.get` body
 * when the card (schema 2.0 / CardKit) can't be rendered into the legacy post
 * shape — only the `title` survives, the body collapses to this client-upgrade
 * nag. Dropped so the woven context isn't polluted by it (it isn't card content).
 */
const CARD_UPGRADE_HINT = '请升级至最新版本客户端';

/**
 * Extract human-readable text from an `interactive` (card) message body.
 *
 * Feishu's `im.v1.message.get` NEVER returns a card's source JSON — it returns a
 * down-converted, post-like shape `{title, elements:[[node,…],…]}` (verified
 * against the live API). For legacy (schema 1.0) cards the full body text
 * survives there; for schema 2.0 / CardKit cards (incl. the bridge's own) only
 * the `title` does, the body replaced by {@link CARD_UPGRADE_HINT} (dropped).
 * Returns '' when nothing readable remains (caller falls back to [卡片消息]).
 * Exported for testing — the body shapes are the bug-prone part.
 */
export function extractCardText(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object') return '';
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];
  const title = textValue(obj.title);
  if (title.trim()) parts.push(title.trim());
  if (Array.isArray(obj.elements)) {
    for (const line of obj.elements) {
      const nodes = Array.isArray(line) ? line : [line];
      const lineText = nodes.map(cardNodeToText).join('').trim();
      if (lineText && !lineText.includes(CARD_UPGRADE_HINT)) parts.push(lineText);
    }
  }
  return parts.join('\n').trim();
}

/** Read a node's text field across the shapes the card down-convert uses: a bare
 * string (schema-1.0 button), or a `{tag, content}` text object (plain_text /
 * lark_md). */
function textValue(t: unknown): string {
  if (typeof t === 'string') return t;
  if (t && typeof t === 'object') {
    const c = (t as { content?: unknown }).content;
    if (typeof c === 'string') return c;
  }
  return '';
}

/** One node of a down-converted card line → text. Covers the tags the message.get
 * shape emits (text / a / at / note / button / img); unknown tags fall back to
 * their `text` field so future shapes degrade gracefully rather than vanish. */
function cardNodeToText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  const n = node as Record<string, unknown>;
  switch (n.tag) {
    case 'text':
      return textValue(n.text);
    case 'a':
      return textValue(n.text) || (typeof n.href === 'string' ? n.href : '');
    case 'at': {
      const name = typeof n.user_name === 'string' ? n.user_name : '';
      return name ? `@${name}` : '@某人';
    }
    case 'note':
      return Array.isArray(n.elements) ? n.elements.map(cardNodeToText).join('') : '';
    case 'button': {
      const label = textValue(n.text);
      return label ? `[按钮：${label}]` : '';
    }
    case 'img':
      return '';
    default:
      return textValue(n.text);
  }
}

/** Replace `@_user_N` / `@_all` placeholder tokens in a `text` body with the
 * mentioned names so codex reads "@张三" instead of an opaque key. */
function replaceMentions(text: string, mentions?: { key?: string; name?: string }[]): string {
  if (!text || !mentions?.length) return text;
  let out = text;
  for (const m of mentions) {
    if (!m.key) continue;
    out = out.split(m.key).join(m.name ? `@${m.name}` : '@某人');
  }
  return out;
}

// ── sanitize + weave ─────────────────────────────────────────────────────

/**
 * The single sanitization boundary for pulled, uploader-controlled context text
 * (mirrors media.cleanFileName). Strips control chars, normalizes newlines, and
 * clamps length. `oneLine` collapses ALL whitespace to single spaces — both
 * weave callers use it so a crafted body can't forge fenced-block structure
 * (a `\n]\n[fake]`) to inject instructions. The multi-line branch (kept for
 * generality) only squeezes whitespace runs. Exported for testing.
 */
export function sanitizeContext(s: string, maxLen: number, oneLine: boolean): string {
  if (!s) return '';
  let out = s
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '') // drop control chars (keep \t \n \r)
    .replace(/\r\n?/g, '\n');
  out = oneLine ? out.replace(/\s+/g, ' ') : out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  out = out.trim();
  return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out;
}

/**
 * Prepend a fenced context block above the user's actual text (the instruction
 * codex acts on), separated by a blank line. Returns the block alone when the
 * user text is empty. Shared by every weave* below so the "block ↕ base"
 * convention lives in one place.
 */
function prependBlock(block: string, text: string): string {
  const base = text.trim();
  return base ? `${block}\n\n${base}` : block;
}

/**
 * Prepend a fenced "引用的消息" block before the user's text. Returns `text`
 * unchanged when there's no quoted message or it sanitizes to empty.
 */
export function weaveQuote(text: string, quoted: ContextMessage | undefined): string {
  if (!quoted) return text;
  const who = sanitizeContext(quoted.senderName, 40, true) || '某人';
  // oneLine=true: collapse newlines so a crafted quote body (or @mention name)
  // can't forge a `\n]\n[fake block]` to fabricate context — same defense as
  // weaveThreadHistory. sanitizeContext is the single boundary for this text.
  const body = sanitizeContext(quoted.text, QUOTE_MAX, true);
  if (!body) return text;
  const block = `[用户引用了一条消息（来自 ${who}）：\n${body}\n]`;
  return prependBlock(block, text);
}

/**
 * Prepend a fenced "话题上文" block (one line per message, time-ascending) before
 * the user's text. Returns `text` unchanged when there are no messages.
 */
export function weaveThreadHistory(text: string, msgs: ContextMessage[]): string {
  if (msgs.length === 0) return text;
  const lines = msgs
    .map((m) => {
      const who = sanitizeContext(m.senderName, 40, true) || '某人';
      const body = sanitizeContext(m.text, m.hasStructuredContent ? STRUCTURED_LINE_MAX : LINE_MAX, true);
      const attachments = [
        m.images.length ? `${String(m.images.length)} 张图片` : '',
        m.files.length ? `${String(m.files.length)} 个文件` : '',
      ].filter(Boolean);
      const note = attachments.length ? `（${attachments.join('、')}已附到本轮输入）` : '';
      return body || note ? `${who}：${body}${note}` : '';
    })
    .filter((l) => l.length > 0);
  if (lines.length === 0) return text;
  const block = `[话题中在此之前已有的消息（按时间先后排列，供你理解上下文）：\n${lines.join('\n')}\n]`;
  return prependBlock(block, text);
}

/** Max chars for the woven sender display name (matches the per-line history clamp). */
const SENDER_NAME_MAX = 40;

/**
 * Prepend a fenced "发信人" block so codex knows WHO sent THIS turn. Feishu's
 * message event carries the sender's open_id + display name, but the bridge
 * otherwise hands codex only the message text — leaving it identity-blind.
 * Folding identity in lets codex (a) match the sender against a roster (e.g. an
 * approve-gate: is this 开发/老板?), and (b) @ them back via `<at id=ou_xxx></at>`.
 * Returns `text` unchanged when there's no usable open_id (nothing to assert).
 * sanitizeContext is the single boundary for the display name — it is
 * uploader-influenced, so oneLine=true collapses it so a crafted name can't
 * forge a fenced block (mirrors weaveQuote / weaveThreadHistory).
 */
export function weaveSender(text: string, sender: { senderId?: string; senderName?: string }): string {
  const id = (sender.senderId ?? '').trim();
  if (!id) return text;
  const who = sanitizeContext(sender.senderName ?? '', SENDER_NAME_MAX, true) || '某用户';
  const block = `[本条消息的发信人：${who}（open_id：${id}）]`;
  return prependBlock(block, text);
}
