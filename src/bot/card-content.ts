import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { log } from '../core/logger';

/**
 * Recover the real text of an `interactive` (card 2.0) message that Feishu
 * delivers to bots only as a downgraded placeholder.
 *
 * Why this exists: when a card 2.0 / CardKit interactive card is *received* by a
 * bot (e.g. a 多维表格「发送消息卡片」自动化, or any app-sent card), the push
 * event — and the default `im.v1.message.get` body — carry a degraded legacy
 * representation: `{"title":"…","elements":[[{"tag":"text","text":"请升级至最新
 * 版本客户端，以查看内容"}]]}`. The actual body (markdown, links, the Base record
 * URL) is NOT in it, so the SDK's converter walks it to nothing and yields the
 * `[interactive card]` fallback — codex then sees no usable content.
 *
 * The full card is only returned when the message is fetched with
 * `card_msg_content_type=raw_card_content`, which gives a `json_card` in the
 * property-wrapped card-builder schema (distinct from the send-format schema the
 * SDK's walkCard handles). We re-fetch that here and extract its text + links so
 * codex reads「请处理这条记录 [查看…](base链接)」and can follow the link.
 */

/** True when the normalized card content is a downgraded placeholder (no real
 * body), so a `raw_card_content` re-fetch is worth it. Covers the SDK's
 * `[interactive card]` fallback and the literal「请升级…」client placeholder. */
export function isDegradedCardContent(content: string): boolean {
  const t = content.trim();
  if (t === '' || t === '[interactive card]') return true;
  return /请升级至最新版本客户端|请使用新版本.*查看|client to view|upgrade .*client/i.test(t);
}

/** Unwrap the `card_msg_content_type=raw_card_content` body: the API returns
 * `{"json_card":"<stringified card>","json_attachment":{…}}`. Returns the parsed
 * `json_card` object, the parsed body itself if it isn't wrapped, or undefined on
 * malformed JSON. */
export function parseRawCardWrapper(bodyContent: string): unknown {
  return parseRawCardPayload(bodyContent)?.card;
}

export interface RawCardPayload {
  card: unknown;
  imageKeys: string[];
}

/** Parse the full `raw_card_content` envelope. Unlike {@link parseRawCardWrapper},
 * this keeps `json_attachment.images`, where card-builder stores the actual
 * `image_key` behind an element's numeric `imageID`. */
export function parseRawCardPayload(bodyContent: string): RawCardPayload | undefined {
  try {
    const parsed = JSON.parse(bodyContent) as Record<string, unknown>;
    const card = typeof parsed.json_card === 'string' ? JSON.parse(parsed.json_card) : parsed;
    const attachment = parsed.json_attachment as Record<string, unknown> | undefined;
    return { card, imageKeys: extractRawCardImageKeys(card, attachment) };
  } catch {
    return undefined;
  }
}

const CARD_ICON_TAGS = new Set(['standard_icon', 'ud_icon', 'icon', 'icon_button']);

/**
 * Pull downloadable image keys out of a raw card.
 *
 * Card-builder cards rarely embed `image_key` directly. An image element usually
 * carries a numeric `imageID`, while the real key lives in
 * `json_attachment.images[imageID].origin_key`. Icons use the same indirection,
 * so icon IDs are excluded before falling back to unreferenced attachments.
 * That fallback is important: some cards reference their body screenshot only
 * from layout state and leave the attachment otherwise unreferenced.
 */
export function extractRawCardImageKeys(card: unknown, attachment?: unknown): string[] {
  const keys: string[] = [];
  const seenKeys = new Set<string>();
  const contentImageIds = new Set<string>();
  const iconImageIds = new Set<string>();

  const addKey = (value: unknown): void => {
    if (typeof value !== 'string' || !value.trim()) return;
    const key = value.trim();
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    keys.push(key);
  };

  const visit = (node: unknown, insideIcon = false): void => {
    if (node == null) return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, insideIcon);
      return;
    }
    if (typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    const tag = typeof obj.tag === 'string' ? obj.tag : '';
    const iconNode = insideIcon || CARD_ICON_TAGS.has(tag);
    const property = obj.property as Record<string, unknown> | undefined;

    if (!iconNode) {
      addKey(obj.image_key);
      addKey(obj.img_key);
      addKey(obj.imageKey);
      addKey(property?.image_key);
      addKey(property?.img_key);
      addKey(property?.imageKey);
      const imageId = property?.imageID;
      if (typeof imageId === 'string') contentImageIds.add(imageId);
    } else {
      const imageId = property?.imageID;
      if (typeof imageId === 'string') iconImageIds.add(imageId);
    }

    for (const value of Object.values(obj)) visit(value, iconNode);
  };

  visit(card);

  const attachments = attachment as
    | { images?: Record<string, { origin_key?: unknown; originKey?: unknown }> }
    | undefined;
  for (const [imageId, image] of Object.entries(attachments?.images ?? {})) {
    if (iconImageIds.has(imageId)) continue;
    // When the card has explicit content-image references, ignore every other
    // attachment (usually decorative assets). When it has none, keep the
    // non-icon attachments because some layouts omit the img node entirely.
    if (contentImageIds.size > 0 && !contentImageIds.has(imageId)) continue;
    addKey(image?.origin_key);
    addKey(image?.originKey);
  }

  return keys;
}

/** Parse one interactive sub-message body returned by `message.get` with
 * `card_msg_content_type=raw_card_content`. */
export function parseRawCardImageKeys(bodyContent: string | undefined): string[] {
  if (!bodyContent) return [];
  return parseRawCardPayload(bodyContent)?.imageKeys ?? [];
}

/**
 * Extract readable text + links from the `raw_card_content` (json_card) schema —
 * the property-wrapped card-builder format where text lives in
 * `property.content`, links pair it with `property.url.url`, and structure nests
 * under `property.elements / columns / actions / title / text`. A multilingual
 * footer (`property.i18nElements`) is rendered in one locale only (zh_cn first)
 * to avoid 5× duplication. Output lines are de-duplicated, order preserved.
 */
export function extractRawCardText(jsonCard: unknown): string {
  const out: string[] = [];
  visit(jsonCard, out);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const piece of out) {
    const key = piece.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    lines.push(key);
  }
  return lines.join('\n');
}

function visit(node: unknown, out: string[]): void {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const child of node) visit(child, out);
    return;
  }
  if (typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  // Code blocks (and some rich-text leaves) expose text directly as
  // `{content: "..."}` under a `contents` array rather than `property.content`.
  if (typeof obj.content === 'string' && obj.content.trim()) out.push(obj.content);

  // Top-level containers (header first so the card title leads the body).
  if (obj.header) visit(obj.header, out);
  if (obj.body) visit(obj.body, out);
  if (obj.contents) visit(obj.contents, out);

  const prop = obj.property as Record<string, unknown> | undefined;
  if (!prop) return;

  // Leaf text: plain_text / link / markdown-leaf. A link pairs content with a URL.
  if (typeof prop.content === 'string' && prop.content.trim()) {
    const url = (prop.url as { url?: string } | undefined)?.url;
    out.push(url ? `[${prop.content.trim()}](${url})` : prop.content);
  }

  // Multilingual footer — keep one locale (else the「来自 …」line repeats ×5).
  const i18n = prop.i18nElements as Record<string, unknown> | undefined;
  if (i18n && typeof i18n === 'object') {
    visit(i18n.zh_cn ?? i18n.zh_hk ?? i18n.zh_tw ?? i18n.en_us ?? Object.values(i18n)[0], out);
  }

  // Nested structure: titles, button labels, rows/columns, action groups.
  visit(prop.title, out);
  visit(prop.text, out);
  visit(prop.elements, out);
  visit(prop.columns, out);
  visit(prop.actions, out);
  visit(prop.contents, out);
}

/**
 * Re-fetch a received interactive card with `card_msg_content_type=raw_card_content`
 * and return its extracted text, or undefined if the fetch fails / yields nothing
 * (caller keeps the degraded content). Best-effort: needs the `im:message` read
 * scope the bot already uses to receive messages.
 */
export async function fetchInteractiveCardText(
  channel: LarkChannel,
  messageId: string,
): Promise<string | undefined> {
  return (await fetchInteractiveCardPayload(channel, messageId))?.text;
}

export interface InteractiveCardPayload {
  text: string;
  imageKeys: string[];
}

const CARD_PAYLOAD_CACHE_TTL_MS = 10 * 60_000;
const cardPayloadCache = new Map<string, { at: number; value: InteractiveCardPayload }>();
const cardPayloadInFlight = new Map<string, Promise<InteractiveCardPayload | undefined>>();

/** Re-fetch an interactive card once and return both its readable text and
 * downloadable image keys. The short-lived cache avoids a second API request
 * when the same card is enriched as the triggering message and again as topic
 * history. */
export async function fetchInteractiveCardPayload(
  channel: LarkChannel,
  messageId: string,
): Promise<InteractiveCardPayload | undefined> {
  const cached = cardPayloadCache.get(messageId);
  if (cached && Date.now() - cached.at < CARD_PAYLOAD_CACHE_TTL_MS) return cached.value;
  const inFlight = cardPayloadInFlight.get(messageId);
  if (inFlight) return inFlight;

  const request = fetchInteractiveCardPayloadUncached(channel, messageId);
  cardPayloadInFlight.set(messageId, request);
  try {
    return await request;
  } finally {
    cardPayloadInFlight.delete(messageId);
  }
}

async function fetchInteractiveCardPayloadUncached(
  channel: LarkChannel,
  messageId: string,
): Promise<InteractiveCardPayload | undefined> {
  let body: string | undefined;
  try {
    const res = await channel.rawClient.im.v1.message.get({
      path: { message_id: messageId },
      params: { card_msg_content_type: 'raw_card_content' },
    });
    body = (res.data as { items?: { body?: { content?: string } }[] } | undefined)?.items?.[0]?.body?.content;
  } catch (err) {
    log.warn('intake', 'card-content-fetch-failed', { messageId, err: String(err) });
    return undefined;
  }
  if (!body) return undefined;
  const payload = parseRawCardPayload(body);
  if (!payload) return undefined;
  const text = extractRawCardText(payload.card);
  const value = { text: text.trim() ? text : '', imageKeys: payload.imageKeys };
  if (!value.text && value.imageKeys.length === 0) return undefined;
  cardPayloadCache.set(messageId, { at: Date.now(), value });
  return value;
}

/** Resolve only the image refs from an interactive card. Used by inbound media
 * collection without forcing text enrichment on non-degraded cards. */
export async function fetchInteractiveCardImageKeys(
  channel: LarkChannel,
  messageId: string,
): Promise<string[]> {
  return (await fetchInteractiveCardPayload(channel, messageId))?.imageKeys ?? [];
}
