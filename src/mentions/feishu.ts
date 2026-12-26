import { spawnProcess } from '../platform/spawn';

export const MESSAGE_SCOPES = ['im:message.group_msg:get_as_user', 'im:message.p2p_msg:get_as_user'];
export const READ_SCOPES = ['search:message', ...MESSAGE_SCOPES];
export const SEND_SCOPE = 'im:message.send_as_user';

export interface Message {
  message_id: string;
  chat_id: string;
  chat_name?: string;
  chat_type?: string;
  thread_id?: string;
  parent_id?: string;
  root_id?: string;
  message_position?: string;
  thread_message_position?: string;
  message_app_link?: string;
  create_time: string;
  sender: { id: string; name?: string; sender_type: string; is_agent?: boolean };
  content: string;
  mentions?: { id: string; key?: string; name?: string }[];
  mention_all?: boolean;
  is_at_all?: boolean;
  deleted?: boolean;
  thread_replies?: Message[];
  thread_has_more?: boolean;
  /** Set locally for the message explicitly referenced by the question. */
  quoted?: boolean;
}

/** The SDK separates @all from the other mentions. CLI search and mget may
 * retain it only as a placeholder or formatted tag. Text may veto a broadcast
 * but never establishes that the owner was personally mentioned. */
export function addressesOwner(message: {
  content: string;
  mentions?: readonly { id?: string; openId?: string; userId?: string; key?: string; isBot?: boolean }[];
  mentionAll?: boolean;
  mention_all?: boolean;
  is_at_all?: boolean;
}, owner: string): boolean {
  if (!owner || message.mentionAll || message.mention_all || message.is_at_all) return false;
  const mentions = message.mentions ?? [];
  if (!mentions.some(m => !m.isBot && (m.openId ?? m.id) === owner)) return false;
  if (mentions.some(m => m.key === '@_all' || [m.openId, m.userId, m.id].some(id =>
    id === 'all' || id === 'all_members'))) return false;
  const text = message.content || '';
  return !/@_all\b|@所有人|(?:^|[^\w.])@all(?:_members)?\b/iu.test(text)
    && !/<at\b[^>]*\b(?:id|user_id|open_id)\s*=\s*["']?all(?:_members)?(?=["'\s/>])/iu.test(text);
}

export function directMention(m: Message, owner: string): boolean {
  return Boolean(!m.deleted && /^om_[\w-]+$/.test(m.message_id) && /^oc_[\w-]+$/.test(m.chat_id)
    && m.sender?.sender_type === 'user' && !m.sender.is_agent && m.sender.id && m.sender.id !== owner
    && addressesOwner(m, owner));
}

export class SourceError extends Error {
  constructor(readonly reason: string, readonly missing?: string[]) {
    super(reason);
  }
}

type RunCli = (args: string[], stdin?: string) => Promise<unknown>;

// Don't include the command, stderr, messages or device-login credentials in errors.
// The CLI owns refresh tokens. Never export them to the bridge or the model.
export const runCli: RunCli = (args, stdin) => new Promise((resolve, reject) => {
  const child = spawnProcess('lark-cli', args, { stdio: ['pipe', 'pipe', 'ignore'] });
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new SourceError('cli-timeout'));
  }, 25_000);
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (data: Buffer) => {
    size += data.length;
    if (size > 8 * 1024 * 1024) {
      child.kill('SIGKILL');
      reject(new SourceError('cli-response-too-large'));
    } else chunks.push(data);
  });
  child.stdin?.on('error', () => reject(new SourceError('cli-input')));
  child.stdin?.end(stdin);
  child.on('error', () => {
    clearTimeout(timer);
    reject(new SourceError('cli-unavailable'));
  });
  child.on('close', code => {
    clearTimeout(timer);
    if (code !== 0) return reject(new SourceError('cli-request'));
    try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
    catch { reject(new SourceError('cli-json')); }
  });
});

interface Page {
  messages: Message[];
  has_more?: boolean;
  page_token?: string;
}

function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d+Z$/, '+00:00');
}

export class PersonalInbox {
  constructor(
    private readonly appId: string,
    readonly owner: string,
    private readonly profile = appId,
    private readonly run: RunCli = runCli,
  ) {}

  async checkIdentity(scopes: string[] = READ_SCOPES): Promise<Set<string>> {
    const status = await this.run(['--profile', this.profile, 'auth', 'status']) as {
      appId?: string;
      identities?: { user?: { available?: boolean; openId?: string; scope?: string } };
    };
    const user = status?.identities?.user;
    if (!user?.available || status.appId !== this.appId || user.openId !== this.owner) {
      throw new SourceError('wrong-account');
    }
    const granted = new Set((user.scope ?? '').split(/\s+/));
    const missing = scopes.filter(scope => !granted.has(scope));
    if (missing.length) throw new SourceError('missing-scopes', missing);
    return granted;
  }

  private async user<T>(args: string[], stdin?: string): Promise<T> {
    const result = await this.run(['--profile', this.profile, ...args, '--as', 'user', '--format', 'json'], stdin) as {
      ok?: boolean; identity?: string; data?: T;
    };
    if (!result?.ok || result.identity !== 'user' || !result.data) throw new SourceError('user-api');
    return result.data;
  }

  /** No chat filter for mentions: group, topic and p2p conversations visible to this user.
   * Server filtering avoids copying an entire inbox into the bridge. */
  async *search(start: number, end: number, ownRepliesIn?: string[]): AsyncGenerator<Message[]> {
    await this.checkIdentity();
    const filter = ownRepliesIn
      ? ['--sender', this.owner, '--chat-id', ownRepliesIn.join(',')]
      : ['--is-at-me', '--sender-type', 'user'];
    const visited = new Set<string>();
    let token: string | undefined;
    do {
      const page: Page = await this.user<Page>([
        'im', '+messages-search', ...filter, '--start', timestamp(start), '--end', timestamp(end),
        '--page-size', '50', '--no-reactions', ...(token ? ['--page-token', token] : []),
      ]);
      if (!Array.isArray(page.messages)) throw new SourceError('search-format');
      yield page.messages;
      if (!page.has_more) return;
      token = page.page_token;
      if (!token || visited.has(token)) throw new SourceError('search-cursor');
      visited.add(token);
    } while (token);
  }

  async get(id: string): Promise<Message | undefined> {
    await this.checkIdentity(MESSAGE_SCOPES);
    const data = await this.user<Page>(['im', '+messages-mget', '--message-ids', id, '--no-reactions']);
    return data.messages.find(m => m.message_id === id);
  }

  /** Only read the referenced conversation. Avoid nearby unrelated group messages. */
  async details(m: Message): Promise<{ chat: string; context: Message[] }> {
    // The CLI formats away parent_id even on thread replies. For long topics
    // the question being discussed can be far outside the newest ten replies.
    const [chat, parentId, page] = await Promise.all([
      m.chat_name || (m.chat_type === 'p2p' ? '私聊' :
        this.user<{ name?: string }>(['im', 'chats', 'get', '--chat-id', m.chat_id])
          .then(info => info.name || '飞书会话').catch(() => '飞书会话')),
      m.parent_id || this.parents([m.message_id], m.sender.id)
        .then(edges => edges.get(m.message_id) || m.root_id).catch(() => m.root_id),
      m.thread_id && (!m.thread_replies?.length || m.thread_has_more)
        ? this.user<Page>(['im', '+threads-messages-list', '--thread', m.thread_id,
          '--order', 'desc', '--page-size', '10', '--no-reactions']).catch(() => undefined)
        : undefined,
    ]);
    const rows = new Map<string, Message>();
    for (const row of [...(m.thread_replies ?? []), ...(page?.messages ?? [])]) {
      if (row.chat_id === m.chat_id && row.message_id !== m.message_id) rows.set(row.message_id, row);
    }
    const context = [...rows.values()].filter(row => !row.deleted && row.message_id !== parentId
      && m.thread_id && row.thread_id === m.thread_id)
      .sort((a, b) => Number(a.thread_message_position) - Number(b.thread_message_position))
      .slice(-6);
    if (parentId && parentId !== m.message_id && /^om_[\w-]+$/.test(parentId)) {
      const parent = rows.get(parentId) ?? await this.get(parentId).catch(() => undefined);
      if (parent && parent.message_id === parentId && !parent.deleted && parent.chat_id === m.chat_id
        && !(m.thread_id && parent.thread_id && m.thread_id !== parent.thread_id)) {
        if (context.length === 6) context.shift();
        context.unshift({ ...parent, quoted: true });
      }
    }
    return { chat, context };
  }

  /** Formatted CLI results sometimes omit parent_id. Keep just the reply edges. */
  async parents(ids: string[], sender = this.owner): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (!ids.length) return result;
    const data = await this.user<{ items: Message[] }>([
      'api', 'GET', '/open-apis/im/v1/messages/mget', '--params', JSON.stringify({ message_ids: ids }),
    ]);
    for (const msg of data.items) {
      if (!msg.deleted && msg.sender?.id === sender && msg.parent_id) result.set(msg.message_id, msg.parent_id);
    }
    return result;
  }

  /** Check recent explicit replies without relying on the search index catching up. */
  async alreadyReplied(m: Message): Promise<boolean> {
    const params = {
      container_id_type: m.thread_id ? 'thread' : 'chat', container_id: m.thread_id || m.chat_id,
      sort_type: 'ByCreateTimeDesc', page_size: 50,
    };
    const data = await this.user<{ items: Message[] }>([
      'api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(params),
    ]);
    return data.items.some(row => row.chat_id === m.chat_id && !row.deleted
      && row.sender?.id === this.owner && row.parent_id === m.message_id);
  }

  /** Only invoked by the explicit owner click. Use stdin so process listings
   * never contain the reply. The destination and UUID come from local state. */
  async reply(id: string, text: string, thread: boolean, uuid: string): Promise<string> {
    if (!/^om_[\w-]+$/.test(id)) throw new SourceError('invalid-target');
    await this.checkIdentity([...READ_SCOPES, SEND_SCOPE]);
    const data = await this.user<{ message_id: string }>([
      'api', 'POST', `/open-apis/im/v1/messages/${id}/reply`, '--data', '-',
    ], JSON.stringify({ msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: thread, uuid }));
    if (!data.message_id) throw new SourceError('reply-unconfirmed');
    return data.message_id;
  }
}
