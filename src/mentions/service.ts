import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { CardActionContext } from '../card/dispatcher';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import type { AppConfig, AppPreferences, TenantBrand } from '../config/schema';
import { botDir } from '../config/paths';
import { log } from '../core/logger';
import { buildMentionCard, sourceLink, type Draft } from './card';
import { checkDraftModel, safeReply, suggest } from './draft';
import { addressesOwner, directMention, PersonalInbox, MESSAGE_SCOPES, READ_SCOPES, SEND_SCOPE, SourceError, type Message } from './feishu';
import { MentionStore, type SavedCard } from './store';

type Preferences = NonNullable<AppPreferences['mentionAssistant']>;
type Inbox = Pick<PersonalInbox, 'owner' | 'checkIdentity' | 'search' | 'get' | 'details' | 'parents' | 'alreadyReplied' | 'reply'>;
type Action = Pick<CardActionContext, 'evt' | 'value' | 'formValue'>;
const OVERLAP = 5 * 60_000;
const RETENTION = 7 * 86_400_000;

function report(stage: string, err: unknown): void {
  // Do not put message text, model output or CLI credentials in service logs.
  log.warn('mentions', stage, err instanceof SourceError
    ? { reason: err.reason, missing: err.missing } : { reason: 'unavailable' });
}

function hash(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function fingerprint(m: Message): string {
  return hash(m.message_id, m.chat_id, m.sender.id, m.content);
}

function active(card: SavedCard): boolean {
  return card.mode === 'ready' || card.mode === 'editing' || card.mode === 'retry';
}

export class MentionAssistant {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly stop = new AbortController();
  private readonly processing = new Map<string, Promise<void>>();
  private readonly busy = new Set<string>();
  private failures = 0;

  constructor(
    private readonly config: Preferences,
    private readonly tenant: TenantBrand,
    private readonly channel: LarkChannel,
    private readonly inbox: Inbox,
    private readonly store: MentionStore,
    private readonly generate = suggest,
  ) {}

  start(): void {
    const seconds = Number(this.config.pollSeconds);
    const interval = (Number.isFinite(seconds) ? Math.max(15, Math.min(600, seconds)) : 60) * 1000;
    const tick = async () => {
      if (this.stop.signal.aborted) return;
      try {
        await this.poll(Date.now());
        this.failures = 0;
      } catch (err) {
        this.failures++;
        if (this.failures === 1 || this.failures % 12 === 0) report('poll', err);
      }
      if (this.stop.signal.aborted) return;
      const delay = this.failures ? Math.min(600_000, interval * (2 ** this.failures)) : interval;
      this.timer = setTimeout(() => void tick(), delay);
      this.timer.unref();
    };
    void tick();
  }

  shutdown(): void {
    this.stop.abort();
    clearTimeout(this.timer);
  }

  /** A WebSocket event is a low-latency hint, never a second task for a group.
   * The user-authorized copy supplies the actual source for both paths. */
  async onMessage(msg: NormalizedMessage): Promise<void> {
    if (this.stop.signal.aborted || (msg.createTime && msg.createTime < this.store.state.since)) return;
    try {
      if (msg.senderId === this.inbox.owner) {
        if (msg.replyToMessageId) await this.manual(msg.replyToMessageId, msg.chatId, msg.content);
        return;
      }
      if (!addressesOwner(msg, this.inbox.owner)) return;
      if (this.store.state.cards[msg.messageId] || this.processing.has(msg.messageId)) return;
      const original = await this.inbox.get(msg.messageId);
      if (original && original.chat_id === msg.chatId && original.sender.id === msg.senderId) await this.observe(original);
    } catch (err) { report('event', err); }
  }

  /** The cursor advances only after all pages and deliveries succeed. Re-read
   * a short overlap to pick up late search indexing, never pre-activation history. */
  async poll(now: number): Promise<void> {
    const state = this.store.state;
    const start = Math.max(state.since, state.cursor - OVERLAP);
    for (const [id, at] of Object.entries(state.answered)) {
      if (at < now - RETENTION && at < start) delete state.answered[id];
    }
    for (const [id, item] of Object.entries(state.cards)) {
      if (this.busy.has(item.messageId)) continue;
      if (item.created < now - RETENTION && item.created < start) {
        forgetManagedCard(item.messageId);
        delete state.cards[id];
      } else if (item.refresh) await this.paint(item);
    }
    if (now - start < 1000) return;
    let failure: unknown;
    for await (const page of this.inbox.search(start, now)) {
      for (const message of page) {
        if (this.stop.signal.aborted) return;
        try { await this.observe(message); }
        catch (err) { failure = err; } // One bad hit must not starve the entire inbox.
      }
    }
    if (failure) throw failure;
    state.cursor = now;
    await this.store.save();
    try {
      await this.syncReplies(now);
      state.repliesCursor = now;
      await this.store.save();
    } catch (err) { report('replies', err); }
  }

  private async syncReplies(now: number): Promise<void> {
    const state = this.store.state;
    const chats = [...new Set(Object.values(state.cards).filter(active).map(row => row.chatId))];
    const start = Math.max(state.since, state.repliesCursor - OVERLAP);
    for (let i = 0; i < chats.length; i += 10) {
      for await (const messages of this.inbox.search(start, now, chats.slice(i, i + 10))) {
        if (this.stop.signal.aborted) return;
        const own = messages.filter(m => !m.deleted && m.sender?.id === this.inbox.owner);
        const parents = await this.inbox.parents(own.filter(m => !m.parent_id).map(m => m.message_id));
        for (const m of own) {
          const parent = m.parent_id || parents.get(m.message_id);
          if (parent) await this.manual(parent, m.chat_id, m.content);
        }
      }
    }
  }

  private async manual(id: string, chatId: string, content: string): Promise<void> {
    if (this.processing.has(id)) this.store.state.answered[id] = Date.now();
    const item = this.store.state.cards[id];
    if (!item || item.chatId !== chatId || !active(item) || this.busy.has(item.messageId)) return;
    this.busy.add(item.messageId);
    try {
      item.mode = 'manual';
      item.manualText = content?.slice(0, 120);
      item.notice = undefined;
      await this.update(item);
    } finally { this.busy.delete(item.messageId); }
  }

  private async observe(m: Message): Promise<void> {
    if (!directMention(m, this.inbox.owner) || this.store.state.cards[m.message_id]
      || this.store.state.answered[m.message_id] || this.stop.signal.aborted) return;
    const existing = this.processing.get(m.message_id);
    if (existing) return existing;
    const job = this.deliver(m).finally(() => {
      this.processing.delete(m.message_id);
    });
    this.processing.set(m.message_id, job);
    return job;
  }

  private async deliver(m: Message): Promise<void> {
    const { owner } = this.inbox;
    const { chat, context } = await this.inbox.details(m);
    if (this.stop.signal.aborted || this.store.state.answered[m.message_id]) return;
    const granted = await this.inbox.checkIdentity(MESSAGE_SCOPES);
    if (context.some(row => row.parent_id === m.message_id && row.sender.id === owner)) {
      this.store.state.answered[m.message_id] = Date.now();
      await this.store.save();
      return;
    }
    // A broken model response must not stall the search cursor or repeatedly
    // re-submit the same question. Surface a retry on this owner's DM only.
    const result = await this.generate(this.config, m, context, owner, this.stop.signal).catch(err => {
      if (!this.stop.signal.aborted) report('draft', err);
      return undefined;
    });
    if (this.stop.signal.aborted || this.store.state.answered[m.message_id]) return;
    const draft: Draft = {
      ...(result ?? { title: '有人 @ 你', summary: '暂时无法生成建议，可查看原消息或重新生成。', reply: '', decision: true }),
      originalId: m.message_id, chatId: m.chat_id, created: Date.now(),
      link: sourceLink(m, this.tenant), sourceHash: fingerprint(m),
      chat: chat.slice(0, 100), sender: m.sender.name || '同事', time: m.create_time,
      mode: result ? 'ready' : 'retry', revision: 0, canSend: this.config.allowSend === true && granted.has(SEND_SCOPE),
    };
    const uuid = hash('suggest', owner, m.message_id).slice(0, 40);
    const receipt = await sendManagedCard(this.channel, owner, buildMentionCard(draft, owner), undefined, false, 'open_id', uuid);
    this.store.state.cards[m.message_id] = { ...draft, ...receipt };
    await this.store.save();
    if (this.store.state.answered[m.message_id]) await this.manual(m.message_id, m.chat_id, '');
  }

  async handle({ evt, value, formValue }: Action): Promise<void> {
    if (this.stop.signal.aborted || evt.operator?.openId !== this.inbox.owner || this.busy.has(evt.messageId)) return;
    const item = Object.values(this.store.state.cards).find(x => x.messageId === evt.messageId);
    if (!item || !active(item) || value.rev !== item.revision || item.refresh) return;
    this.busy.add(item.messageId);
    try {
      item.notice = undefined;
      if (value.op === 'dismiss') item.mode = 'dismissed';
      else if (value.op === 'retry' && item.mode === 'retry') await this.retry(item);
      else if (value.op === 'edit' && item.mode === 'ready') item.mode = 'editing';
      else if (value.op === 'cancel' && item.mode === 'editing') item.mode = 'ready';
      else if (value.op === 'save' && item.mode === 'editing') {
        const text = formValue?.reply;
        if (!safeReply(text)) item.notice = '请填写有效回复，不能包含群提醒。';
        else {
          item.reply = text.trim();
          item.mode = 'ready';
        }
      } else if (value.op === 'send' && item.mode === 'ready' && item.canSend && this.config.allowSend === true) {
        await this.send(item);
      } else return;
      await this.update(item);
    } catch (err) { report('action', err); }
    finally { this.busy.delete(item.messageId); }
  }

  private async retry(item: SavedCard): Promise<void> {
    try {
      const m = await this.inbox.get(item.originalId);
      if (!m || !directMention(m, this.inbox.owner) || fingerprint(m) !== item.sourceHash) {
        item.mode = 'changed';
        return;
      }
      const { context } = await this.inbox.details(m);
      const result = await this.generate(this.config, m, context, this.inbox.owner, this.stop.signal);
      Object.assign(item, result);
      item.mode = 'ready';
    } catch (err) { report('retry', err); }
  }

  private async send(item: SavedCard): Promise<void> {
    let source: Message | undefined;
    try {
      await this.inbox.checkIdentity([...READ_SCOPES, SEND_SCOPE]);
      source = await this.inbox.get(item.originalId);
      if (!source || !directMention(source, this.inbox.owner) || fingerprint(source) !== item.sourceHash
        || !safeReply(item.reply)) {
        item.mode = 'changed';
        return;
      }
      if (await this.inbox.alreadyReplied(source)) {
        item.mode = 'manual';
        return;
      }
    } catch {
      item.notice = '无法核实账号权限或原消息，本次未发送。';
      return;
    }
    if (this.stop.signal.aborted) return;
    item.mode = 'sending';
    // Durable before any write. A crash or ambiguous network failure must never replay it.
    await this.store.save();
    try {
      await this.inbox.reply(item.originalId, item.reply, Boolean(source.thread_id), randomUUID());
      item.mode = 'sent';
    } catch { item.mode = 'uncertain'; }
  }

  private async update(item: SavedCard): Promise<void> {
    item.revision++;
    item.refresh = true;
    await this.store.save();
    await this.paint(item);
  }

  private async paint(item: SavedCard): Promise<void> {
    if (this.stop.signal.aborted) return;
    const ok = await updateManagedCard(this.channel, item.messageId, buildMentionCard(item),
      { cardId: item.cardId, sequence: item.revision * 2 });
    if (ok) {
      item.refresh = false;
      if (!active(item)) forgetManagedCard(item.messageId);
      await this.store.save();
    }
  }
}

export async function createMentionAssistant(cfg: AppConfig, channel: LarkChannel): Promise<MentionAssistant | undefined> {
  const prefs = cfg.preferences?.mentionAssistant;
  if (prefs?.enabled !== true) return;
  const owner = cfg.preferences?.access?.ownerOpenId;
  const app = cfg.accounts.app;
  if (!owner || !/^ou_[\w-]+$/.test(owner) || !prefs.model?.trim()) {
    log.warn('mentions', 'missing-owner-or-model');
    return;
  }
  checkDraftModel(prefs);
  const store = await MentionStore.open(join(botDir(app.id), `mentions-${owner}.json`), owner, Date.now());
  return new MentionAssistant(prefs, app.tenant, channel, new PersonalInbox(app.id, owner, prefs.profile), store);
}
