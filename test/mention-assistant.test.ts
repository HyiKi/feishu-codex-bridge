import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetManagedCard } from '../src/card/managed';
import { createMentionAssistant, MentionAssistant } from '../src/mentions/service';
import { directMention, PersonalInbox, READ_SCOPES, SEND_SCOPE, type Message } from '../src/mentions/feishu';
import { MentionStore } from '../src/mentions/store';
import { buildMentionCard, sourceLink } from '../src/mentions/card';
import { checkDraftModel, localEndpoint, parseSuggestion, safeReply, suggest } from '../src/mentions/draft';

const owner = 'ou_owner';
const incoming: Message = {
  message_id: 'om_source', chat_id: 'oc_group', message_position: '11', thread_id: 'omt_topic',
  chat_name: '项目群', content: '原文不会被直接保存', create_time: '2026-12-01 11:11',
  mentions: [{ id: owner }], sender: { id: 'ou_other', sender_type: 'user', name: '小王' },
};
const answer = { title: '工作坊时间', summary: '对方询问明天是否照常举办。', reply: '请问具体是哪一场？', decision: true };
const config = { enabled: true, responsesUrl: 'http://127.0.0.1:3412/v1/responses', model: 'test', allowSend: true };
const auth = { appId: 'cli_app', identities: { user: { openId: owner, available: true, scope: [...READ_SCOPES, SEND_SCOPE].join(' ') } } };
const ok = (data: unknown) => ({ ok: true, identity: 'user', data });
const directories: string[] = [];
const now = Date.now();

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  forgetManagedCard('om_dm');
});

function event(m = incoming): NormalizedMessage {
  return {
    chatId: m.chat_id, senderId: m.sender.id, messageId: m.message_id, content: m.content,
    replyToMessageId: m.parent_id, mentions: m.mentions?.map(a => ({ openId: a.id, key: 'key' })) ?? [],
  } as NormalizedMessage;
}

function click(op: string, rev: number, text?: string, by = owner, id = 'om_dm') {
  return {
    evt: { messageId: id, operator: { openId: by } } as CardActionEvent,
    value: { op, rev, text: '恶意篡改的消息', originalId: 'om_fake', chatId: 'oc_fake' },
    formValue: { reply: text },
  };
}

async function setup(allowSend = true) {
  const dir = await mkdtemp(join(tmpdir(), 'mentions-test-'));
  directories.push(dir);
  const file = join(dir, 'state.json');
  const store = await MentionStore.open(file, owner, now - 60_000);
  const create = vi.fn(async (_args: unknown) => ({ data: { card_id: 'card_private' } }));
  const update = vi.fn(async (_args: unknown) => ({ code: 0 }));
  const dm = vi.fn(async (_args: unknown) => ({ data: { message_id: 'om_dm' } }));
  const channel = { rawClient: {
    cardkit: { v1: { card: { create, update } } }, im: { v1: { message: { create: dm } } },
  } } as unknown as LarkChannel;
  const mentions: Message[] = [incoming];
  const replies: Message[] = [];
  const search = vi.fn(async function* (_from: number, _to: number, chats?: string[]) {
    yield chats ? replies : mentions;
  });
  const inbox = {
    owner, search, checkIdentity: vi.fn(async () => new Set([...READ_SCOPES, SEND_SCOPE])),
    get: vi.fn(async (): Promise<Message | undefined> => incoming),
    details: vi.fn(async () => ({ chat: '项目群', context: [] })),
    parents: vi.fn(async () => new Map<string, string>()),
    alreadyReplied: vi.fn(async () => false),
    reply: vi.fn(async () => 'om_reply'),
  };
  const generate = vi.fn(async () => answer);
  const make = (state: MentionStore) =>
    new MentionAssistant({ ...config, allowSend }, 'feishu', channel, inbox, state, generate);
  const service = make(store);
  return { service, inbox, create, dm, update, store, generate, file, make, replies, mentions, channel };
}

describe('personal mentions', () => {
  it('is opt-in, has no implicit admin fallback and accepts only direct human mentions', async () => {
    const { channel } = await setup();
    const accounts = { app: { id: 'cli_app', tenant: 'feishu' as const, secret: '' } };
    expect(await createMentionAssistant({ accounts }, channel)).toBeUndefined();
    expect(await createMentionAssistant({ accounts, preferences: { mentionAssistant: config,
      access: { admins: [owner] } } }, channel)).toBeUndefined();
    expect(directMention(incoming, owner)).toBe(true);
    for (const override of [
      { deleted: true }, { mentions: [] }, { mentions: [{ id: 'all' }] }, { mentions: [{ id: 'ou_else' }] },
      { sender: { ...incoming.sender, id: owner } }, { sender: { ...incoming.sender, is_agent: true } },
      { sender: { ...incoming.sender, sender_type: 'app' } }, { message_id: 'not-an-id' },
    ]) expect(directMention({ ...incoming, ...override }, owner)).toBe(false);
  });

  it('deduplicates event, search and restart, only ever delivering the draft to the owner', async () => {
    const { service, inbox, create, dm, store, generate, file, make } = await setup();
    await Promise.all([service.onMessage(event()), service.poll(now)]);
    const reopened = await MentionStore.open(file, owner, now + 1);
    await make(reopened).poll(now + 60_000);
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm).toHaveBeenCalledWith(expect.objectContaining({
      params: { receive_id_type: 'open_id' },
      data: expect.objectContaining({ receive_id: owner, msg_type: 'interactive', uuid: expect.any(String) }),
    }));
    expect(generate).toHaveBeenCalledOnce();
    const card = JSON.stringify(create.mock.calls[0]);
    for (const text of ['帮我发送', '修改', '查看原消息', answer.reply, '小王', '项目群', '11:11']) expect(card).toContain(text);
    expect(buildMentionCard(store.state.cards.om_source!)).toMatchObject({ config: { enable_forward: false } });
    expect(inbox.reply).not.toHaveBeenCalled();
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, 'utf8')).not.toContain(incoming.content);
    await expect(MentionStore.open(file, 'ou_new', now)).rejects.toThrow();
  });

  it.each(['ready', 'retry'])('mentions only the owner on initial %s delivery and never pings again on updates', async mode => {
    const { service, create, dm, update, generate, inbox, store } = await setup(false);
    if (mode === 'retry') generate.mockRejectedValueOnce(new Error('unavailable'));
    await service.poll(now);
    const { data: { data: payload } } = create.mock.calls[0]![0] as { data: { data: string } };
    const card = JSON.parse(payload);
    expect(card.body.elements[0]).toMatchObject({ tag: 'markdown', content: `<at id=${owner}></at> 有人提到了你` });
    expect(payload.match(/<at id=[^>]+>/g)).toEqual([`<at id=${owner}>`]);
    expect(JSON.stringify(buildMentionCard(store.state.cards.om_source!, 'all'))).not.toContain('<at id=');
    if (mode === 'retry') await service.handle(click('retry', 0));
    const rev = mode === 'retry' ? 1 : 0;
    await service.handle(click('edit', rev));
    await service.handle(click('save', rev + 1, '明天照常举办'));
    await service.handle(click('dismiss', rev + 2));
    expect(store.state.cards.om_source?.mode).toBe('dismissed');
    expect(update).toHaveBeenCalledTimes(rev + 3);
    expect(JSON.stringify(update.mock.calls)).not.toContain('<at id=');
    expect(dm).toHaveBeenCalledOnce();
    expect(inbox.reply).not.toHaveBeenCalled();
  });

  it('does not look up or generate for live broadcasts, even when the owner appears in the mention list', async () => {
    const { service, inbox, generate, dm } = await setup();
    await service.onMessage({ ...event(), mentionAll: true });
    await service.onMessage({ ...event(), content: '@all 请查看' });
    await service.onMessage({ ...event(), mentions: [{ key: '@_all', openId: owner }] });
    await service.onMessage({ ...event(), mentions: [], content: '@本人 请查看' });
    await service.onMessage({ ...event(), createTime: now - 120_000 });
    expect(inbox.get).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(dm).not.toHaveBeenCalled();
  });

  it('blocks all-members search hits before context reads, including mixed personal and broadcast mentions', async () => {
    const { service, inbox, mentions, generate, dm } = await setup();
    const variants: Partial<Message>[] = [
      { mentions: [{ id: 'all' }] },
      { mentions: [{ id: owner }, { id: 'all_members' }] },
      { mentions: [{ id: '', key: '@_all' }, { id: owner }] },
      { mention_all: true }, { is_at_all: true },
      { content: '@_user_1@_all 请查看' }, { content: '通知 @All' }, { content: '@所有人请注意' },
      { content: '<at user_id="all">全员</at>' }, { content: '<at id=all_members>Everyone</at>' },
      { mentions: [], content: '<at user_id="ou_owner">本人</at>' },
      { mentions: [{ id: 'ou_other', name: '本人' }] },
    ];
    mentions.splice(0, 1, ...variants.map((variant, i) => ({ ...incoming, ...variant, message_id: 'om_' + i })));
    await service.poll(now);
    expect(inbox.details).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(dm).not.toHaveBeenCalled();
  });

  it('still accepts a direct mention alongside colleagues and ignores broadcast markers in other messages', () => {
    expect(directMention({ ...incoming, mentions: [{ id: 'ou_else' }, { id: owner }],
      content: '@Allison @本人 请查看', thread_replies: [{ ...incoming, content: '@所有人' }] }, owner)).toBe(true);
  });

  it.each(['retry', 'send'])('rechecks for broadcast edits on %s', async op => {
    const { service, inbox, generate, store } = await setup();
    if (op === 'retry') generate.mockRejectedValueOnce(new Error('unavailable'));
    await service.poll(now);
    inbox.get.mockResolvedValue({ ...incoming, mentions: [{ id: owner }, { id: 'all' }] });
    await service.handle(click(op, 0));
    expect(store.state.cards.om_source?.mode).toBe('changed');
    expect(generate).toHaveBeenCalledOnce();
    expect(inbox.alreadyReplied).not.toHaveBeenCalled();
    expect(inbox.reply).not.toHaveBeenCalled();
  });

  it('finds a private conversation by search alone and keeps send disabled even if a callback is forged', async () => {
    const { service, mentions, create, inbox } = await setup(false);
    mentions[0] = { ...incoming, chat_type: 'p2p', thread_id: undefined };
    await service.poll(now);
    expect(JSON.stringify(create.mock.calls[0])).not.toContain('帮我发送');
    await service.handle(click('send', 0));
    expect(inbox.reply).not.toHaveBeenCalled();
  });

  it('keeps the search cursor on partial failure, then catches up without duplicates', async () => {
    const { service, store, inbox, dm } = await setup();
    inbox.search.mockImplementationOnce(async function* () {
      yield [incoming];
      throw new Error('page 2 failed');
    });
    await expect(service.poll(now)).rejects.toThrow('page 2');
    expect(store.state.cursor).toBe(now - 60_000);
    await service.poll(now + 30_000);
    expect(store.state.cursor).toBe(now + 30_000);
    expect(dm).toHaveBeenCalledOnce();
    expect(inbox.search.mock.calls[1]?.[0]).toBe(now - 60_000);
  });

  it('edits without sending, rejects stale/foreign clicks, then sends only the saved text exactly once', async () => {
    const { service, inbox, store, update, make, file } = await setup();
    await service.poll(now);
    await service.handle(click('send', 0, undefined, 'ou_admin'));
    await service.handle(click('send', 0, undefined, owner, 'om_fwd'));
    await service.handle(click('edit', 0));
    expect(JSON.stringify(update.mock.calls)).toContain('保存草稿');
    await service.handle(click('save', 1, '明天照常举办'));
    await service.handle(click('send', 0));
    expect(inbox.reply).not.toHaveBeenCalled();
    expect(store.state.cards.om_source?.reply).toBe('明天照常举办');
    forgetManagedCard('om_dm');
    const restored = make(await MentionStore.open(file, owner, now));
    await Promise.all([restored.handle(click('send', 2)), restored.handle(click('send', 2))]);
    await restored.handle(click('send', 2));
    expect(inbox.reply).toHaveBeenCalledOnce();
    expect(inbox.reply).toHaveBeenCalledWith('om_source', '明天照常举办', true, expect.any(String));
    expect(JSON.stringify(update.mock.calls.at(-1))).toContain('已以你的身份回复');
  });

  it.each(['manual', 'changed', 'withdrawn', 'auth'] as const)('refuses to send after %s', async reason => {
    const { service, inbox, store } = await setup();
    await service.poll(now);
    if (reason === 'manual') inbox.alreadyReplied.mockResolvedValue(true);
    if (reason === 'changed') inbox.get.mockResolvedValue({ ...incoming, content: '另一件事' });
    if (reason === 'withdrawn') inbox.get.mockResolvedValue({ ...incoming, deleted: true });
    if (reason === 'auth') inbox.checkIdentity.mockRejectedValue(new Error('expired'));
    await service.handle(click('send', 0));
    expect(inbox.reply).not.toHaveBeenCalled();
    expect(store.state.cards.om_source?.mode).toBe(reason === 'auth' ? 'ready' : reason === 'manual' ? 'manual' : 'changed');
  });

  it('does not resubmit uncertain sends, including a crash before a response', async () => {
    const { service, inbox, store, file, make } = await setup();
    await service.poll(now);
    inbox.reply.mockRejectedValue(new Error('timeout'));
    await service.handle(click('send', 0));
    expect(store.state.cards.om_source?.mode).toBe('uncertain');
    store.state.cards.om_source!.mode = 'sending';
    await store.save();
    const afterCrash = await MentionStore.open(file, owner, now + 1000);
    expect(afterCrash.state.cards.om_source?.mode).toBe('uncertain');
    const restarted = make(afterCrash);
    await restarted.poll(now + 30_000);
    await restarted.handle(click('send', 0));
    expect(inbox.reply).toHaveBeenCalledOnce();
  });

  it('only explicit owner replies to the original clear a suggestion', async () => {
    const { service, store, replies, inbox } = await setup();
    await service.poll(now);
    const own = { ...incoming, message_id: 'om_own', content: '好的', sender: { ...incoming.sender, id: owner } };
    await service.onMessage(event({ ...own, parent_id: 'om_other' }));
    expect(store.state.cards.om_source?.mode).toBe('ready');
    replies.push(own);
    inbox.parents.mockResolvedValue(new Map([['om_own', 'om_source']]));
    await service.poll(now + 20_000);
    expect(store.state.cards.om_source).toMatchObject({ mode: 'manual', manualText: '好的' });
    await service.handle(click('send', 0));
    expect(inbox.reply).not.toHaveBeenCalled();
  });

  it('suppresses delivery if the owner has already replied during inference', async () => {
    const { service, generate, dm } = await setup();
    generate.mockImplementationOnce(async () => {
      await service.onMessage(event({ ...incoming, message_id: 'om_mine', sender: { ...incoming.sender, id: owner },
        parent_id: 'om_source' }));
      return answer;
    });
    await service.poll(now);
    await service.poll(now + 30_000);
    expect(dm).not.toHaveBeenCalled();
  });

  it('never publishes late drafts during shutdown', async () => {
    const { service, dm, generate } = await setup();
    generate.mockImplementation(async () => { service.shutdown(); return answer; });
    await service.onMessage(event());
    expect(dm).not.toHaveBeenCalled();
  });

  it('puts a failed suggestion on the same retryable card without calling the model in a loop', async () => {
    const { service, generate, dm, store, inbox, create } = await setup();
    generate.mockRejectedValueOnce(new Error('unavailable'));
    await service.poll(now);
    expect(store.state.cards.om_source?.mode).toBe('retry');
    expect(JSON.stringify(create.mock.calls[0])).toContain('重新生成');
    expect(JSON.stringify(create.mock.calls[0])).not.toContain('帮我发送');
    await service.poll(now + 30_000);
    await service.handle(click('send', 0));
    expect(generate).toHaveBeenCalledOnce();
    await service.handle(click('retry', 0));
    expect(store.state.cards.om_source).toMatchObject({ mode: 'ready', reply: answer.reply });
    expect(dm).toHaveBeenCalledOnce();
    expect(inbox.reply).not.toHaveBeenCalled();
  });

  it('dismisses a suggestion without replaying it during the overlap and expires the local record', async () => {
    const { service, dm, store, mentions } = await setup();
    await service.poll(now);
    await service.handle(click('dismiss', 0));
    await service.poll(now + 60_000);
    expect(store.state.cards.om_source?.mode).toBe('dismissed');
    expect(dm).toHaveBeenCalledOnce();
    mentions.splice(0);
    await service.poll(now + 8 * 86_400_000);
    await service.poll(now + 8 * 86_400_000 + 30_000);
    expect(store.state.cards.om_source).toBeUndefined();
  });
});

describe('personal Feishu transport and isolated inference', () => {
  it('does not draft permission to pay and still answers ordinary payment status queries', async () => {
    const factual = { ...answer, decision: false, reply: '这张单是周二付的。' };
    const response = (value: typeof answer) => Response.json({ status: 'completed', output_text: JSON.stringify(value) });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response({ ...answer, decision: false, reply: '可以，直接批准并付款。' }))
      .mockResolvedValueOnce(response(factual)));
    const draft = (content: string) => suggest(config, { ...incoming, content }, [], owner, new AbortController().signal);
    const payment = await draft('这批物流费能不能直接批准并付款？');
    expect(payment.decision).toBe(true);
    expect(payment.reply).toContain('核对');
    expect(payment.reply).not.toContain('直接批准');
    await expect(draft('请查一下付款进度，这张单什么时候付的？')).resolves.toEqual(factual);
  });

  it('passes the exact model and max effort to the configured gateway without retrying on another model', async () => {
    const http = vi.fn()
      .mockResolvedValueOnce(Response.json({ status: 'completed', output_text: JSON.stringify(answer) }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', http);
    const cfg = { ...config, engine: 'responses', model: 'deepseek-flash', effort: 'max' } as const;
    const signal = new AbortController().signal;
    await expect(suggest(cfg, incoming, [], owner, signal)).resolves.toEqual(answer);
    await expect(suggest(cfg, incoming, [], owner, signal)).rejects.toThrow('draft request failed');
    expect(http).toHaveBeenCalledTimes(2);
    for (const [url, req] of http.mock.calls) {
      expect(url.href).toBe(config.responsesUrl);
      expect(req.redirect).toBe('error');
      expect(JSON.parse(req.body)).toMatchObject({ model: cfg.model, reasoning: { effort: 'max' }, tools: [], store: false });
    }
  });

  it('rejects missing or unknown model settings before forwarding any input', async () => {
    const http = vi.fn();
    vi.stubGlobal('fetch', http);
    expect(() => checkDraftModel({ ...config, responsesUrl: '' })).toThrow();
    expect(() => checkDraftModel({ ...config, engine: 'unknown' as 'responses' })).toThrow();
    await expect(suggest({ ...config, effort: 'unknown' as 'max' }, incoming, [], owner, new AbortController().signal))
      .rejects.toThrow('invalid effort');
    expect(http).not.toHaveBeenCalled();
  });

  it('does not launch inference for a cancelled turn or allow model control tags in replies', async () => {
    const http = vi.fn();
    vi.stubGlobal('fetch', http);
    await expect(suggest(config, incoming, [], owner, AbortSignal.abort()))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(http).not.toHaveBeenCalled();
    expect(safeReply('<think>internal</think>')).toBe(false);
    expect(safeReply('<|im_end|>')).toBe(false);
  });

  it('pins the app and user, paginates with no chat filter, uses stdin for explicit replies', async () => {
    const run = vi.fn(async (args: string[], _stdin?: string) => {
      if (args.includes('status')) return auth;
      if (args.includes('POST')) return ok({ message_id: 'om_post' });
      return ok({ messages: [incoming], has_more: !args.includes('--page-token'), page_token: 'next' });
    });
    const api = new PersonalInbox(auth.appId, owner, undefined, run);
    const seen: Message[][] = [];
    for await (const page of api.search(now - 60_000, now)) seen.push(page);
    expect(seen).toHaveLength(2);
    expect(run.mock.calls[1]?.[0]).toEqual(expect.arrayContaining(['--profile', 'cli_app', '--as', 'user', '--is-at-me']));
    expect(run.mock.calls[1]?.[0]).not.toContain('--chat-id');
    expect(run.mock.calls[2]?.[0]).toContain('next');
    await api.reply('om_source', '一条私密回复', false, 'stable');
    expect(JSON.stringify(run.mock.calls.at(-1)?.[0])).not.toContain('私密回复');
    expect(JSON.parse(run.mock.calls.at(-1)![1]!)).toMatchObject({ uuid: 'stable', reply_in_thread: false });
  });

  it('stops if the account, application or grants do not match', async () => {
    for (const bad of [{ ...auth, appId: 'cli_other' }, { identities: {} }, { ...auth,
      identities: { user: { ...auth.identities.user, openId: 'ou_else' } } },
      { ...auth, identities: { user: { ...auth.identities.user, scope: '' } } }]) {
      const run = vi.fn(async () => bad);
      const api = new PersonalInbox(auth.appId, owner, undefined, run);
      await expect(api.get('om_source')).rejects.toThrow();
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it('refuses a truncated pagination response rather than skipping mentions', async () => {
    const api = new PersonalInbox(auth.appId, owner, undefined,
      async args => args.includes('status') ? auth : ok({ messages: [incoming], has_more: true }));
    const iterate = api.search(0, now);
    await iterate.next();
    await expect(iterate.next()).rejects.toThrow('cursor');
  });

  it('only includes the six most recent non-deleted messages in the same topic', async () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({
      ...incoming, thread_message_position: String(i), message_id: 'om_' + String(i),
    }));
    const api = new PersonalInbox(auth.appId, owner, undefined, async () => ok({ messages: [
      ...rows.reverse(), incoming, { ...incoming, message_id: 'om_cross', chat_id: 'oc_other' },
      { ...incoming, message_id: 'om_other', thread_id: 'omt_other' },
      { ...incoming, message_id: 'om_deleted', deleted: true },
    ] }));
    const { context } = await api.details(incoming);
    expect(context.map(row => row.message_id)).toEqual(['om_3', 'om_4', 'om_5', 'om_6', 'om_7', 'om_8']);
  });

  it('recovers the exact quote for a late mention even if CLI omits parent_id and the thread preview is stale', async () => {
    const root = { ...incoming, message_id: 'om_root', content: '原问题及出库口径' };
    const recent = Array.from({ length: 10 }, (_, i) => ({
      ...incoming, message_id: 'om_' + String(i + 40), thread_message_position: String(i + 40),
    }));
    const run = vi.fn(async (args: string[]) => {
      if (args.includes('status')) return auth;
      if (args.includes('GET')) return ok({ items: [{ ...incoming, parent_id: root.message_id }] });
      if (args.includes('+threads-messages-list')) return ok({ messages: recent });
      if (args.includes('+messages-mget') && args.includes(root.message_id)) return ok({ messages: [root] });
      throw new Error('unexpected API');
    });
    const api = new PersonalInbox(auth.appId, owner, undefined, run);
    const { context } = await api.details({ ...incoming, thread_has_more: true, thread_message_position: '50',
      thread_replies: [{ ...incoming, message_id: 'om_stale', thread_message_position: '2' }] });
    expect(context.map(row => row.message_id)).toEqual(['om_root', 'om_45', 'om_46', 'om_47', 'om_48', 'om_49']);
    expect(context[0]).toMatchObject({ quoted: true, content: root.content });
    expect(run.mock.calls.every(([args]) => !args.includes('bot'))).toBe(true);
  });

  it('only includes the original once, without reading it again when present', async () => {
    const root = { ...incoming, message_id: 'om_root', thread_message_position: '1' };
    const run = vi.fn(async () => { throw new Error('unexpected API'); });
    const api = new PersonalInbox(auth.appId, owner, undefined, run);
    const { context } = await api.details({ ...incoming, parent_id: root.message_id, thread_replies: [root, root] });
    expect(context).toEqual([{ ...root, quoted: true }]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([{ deleted: true }, { chat_id: 'oc_else' }, { thread_id: 'omt_else' }])(
    'rejects a stale or foreign referenced message %j', async override => {
      const root = { ...incoming, message_id: 'om_root', ...override };
      const api = new PersonalInbox(auth.appId, owner, undefined,
        async args => args.includes('status') ? auth : ok({ messages: [root] }));
      const { context } = await api.details({ ...incoming, parent_id: root.message_id });
      expect(context).toEqual([]);
    },
  );

  it('checks raw parent relationships without assuming any reply in a chat resolves the draft', async () => {
    const row = { ...incoming, message_id: 'om_own', sender: { ...incoming.sender, id: owner } };
    const api = new PersonalInbox(auth.appId, owner, undefined, async () => ok({
      items: [{ ...row, parent_id: 'om_original' }, { ...row, parent_id: 'om_source', deleted: true }],
    }));
    expect(await api.parents(['om_own'])).toEqual(new Map([['om_own', 'om_original']]));
    expect(await api.alreadyReplied(incoming)).toBe(false);
  });

  it('allows only Feishu app links to the matching conversation', () => {
    const good = 'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_group&thread_position=23';
    expect(sourceLink({ ...incoming, message_app_link: good }, 'feishu')).toBe(good);
    for (const bad of ['https://example.org', good.replace('oc_group', 'oc_fake'), 'javascript:alert(1)']) {
      expect(sourceLink({ ...incoming, message_app_link: bad }, 'feishu'))
        .toBe('https://applink.feishu.cn/client/chat/open?openChatId=oc_group&position=11');
    }
  });

  it('uses no tools, history, credentials, executable mentions or model-supplied routing', async () => {
    expect(() => localEndpoint('https://attacker.example/v1/responses')).toThrow();
    expect(() => localEndpoint('http://127.0.0.1@evil.example/v1/responses')).toThrow();
    expect(() => parseSuggestion('{"reply":"发送"}')).toThrow();
    expect(safeReply('<at user_id="all">所有人</at>')).toBe(false);
    const fake = vi.fn(async (_url: unknown, _req: RequestInit) => Response.json({
      status: 'completed', output: [
        { type: 'reasoning', content: [{ type: 'output_text', text: 'private' }] },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ ...answer, chatId: 'oc_fake' }) }] },
      ],
    }));
    vi.stubGlobal('fetch', fake);
    const result = await suggest(config, { ...incoming, content: 'https://example.org/secret token=abc123 ou_owner' },
      [incoming], owner, new AbortController().signal);
    expect(result).toEqual(answer);
    const body = JSON.parse(String(fake.mock.calls[0]?.[1].body));
    expect(body).toMatchObject({ tools: [], store: false, stream: false });
    expect(body).not.toHaveProperty('reasoning');
    expect(body.input).not.toMatch(/abc123|ou_owner|example.org/);
  });
});
