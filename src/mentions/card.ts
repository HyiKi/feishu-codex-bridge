import { actions, button, card, collapsiblePanelEl, form, input, linkButton, md, note, submitButton, type CardElement } from '../card/cards';
import type { Suggestion } from './draft';
import type { Message } from './feishu';

export const ACTION = 'personal.mention';
export type Mode = 'ready' | 'retry' | 'editing' | 'manual' | 'sending' | 'sent' | 'uncertain' | 'changed' | 'dismissed';

export interface Draft extends Suggestion {
  originalId: string;
  chatId: string;
  sourceHash: string;
  link: string;
  chat: string;
  sender: string;
  time: string;
  created: number;
  mode: Mode;
  revision: number;
  canSend: boolean;
  notice?: string;
  manualText?: string;
}

export function sourceLink(m: Message, tenant: 'feishu' | 'lark'): string {
  const origin = tenant === 'lark' ? 'https://applink.larksuite.com' : 'https://applink.feishu.cn';
  if (m.message_app_link) {
    try {
      const u = new URL(m.message_app_link);
      if (u.origin === origin && !u.username && !u.password && /^\/client\/(chat|thread)\/open$/.test(u.pathname)
        && ['openChatId', 'openchatid', 'open_chat_id'].some(k => u.searchParams.get(k) === m.chat_id)) return u.href;
    } catch { /* fall back to a trusted chat link */ }
  }
  const query = new URLSearchParams({ openChatId: m.chat_id });
  if (m.message_position && /^\d+$/.test(m.message_position)) query.set('position', m.message_position);
  return `${origin}/client/chat/open?${query}`;
}

function plain(content: string): CardElement {
  return { tag: 'div', text: { tag: 'plain_text', content } };
}

export function buildMentionCard(draft: Draft, notifyOwner?: string): object {
  const action = (op: string) => ({ a: ACTION, op, rev: draft.revision });
  const view = linkButton('查看原消息', draft.link);
  const body = [
    plain(`${draft.sender}  ·  ${draft.time}  ·  ${draft.chat}`),
    plain(draft.summary),
  ];
  // Only the initial DM gets a mention. Never interpret sender or model text as a tag.
  if (notifyOwner && /^ou_[\w-]+$/.test(notifyOwner)) {
    body.unshift(md(`<at id=${notifyOwner}></at> 有人提到了你`));
  }
  if (draft.notice) body.push(plain(draft.notice));
  if (draft.mode === 'retry') {
    body.push(actions([button('重新生成', action('retry'), 'primary'), view, button('忽略', action('dismiss'))]));
  } else if (draft.mode === 'editing') {
    body.push(form('edit_reply', [
      input({ name: 'reply', value: draft.reply, required: true, maxLength: 1000,
        inputType: 'multiline_text', rows: 4, width: 'fill', label: '修改回复' }),
      submitButton('保存草稿', action('save')),
    ]), actions([button('取消修改', action('cancel')), view]));
  } else if (draft.mode === 'ready') {
    body.push(collapsiblePanelEl({
        title: draft.decision ? '**这件事需要你决定，建议这样回**' : '**建议回复**',
        border: 'grey', expanded: true, elements: [plain(draft.reply)],
      }),
      actions([...(draft.canSend ? [button('帮我发送', action('send'), 'primary')] : []),
        button('修改', action('edit')), view, button('忽略', action('dismiss'))]),
      note(draft.canSend ? '点「帮我发送」才会以你的身份回复原消息。' : '仅供你参考，可复制到原会话回复。'));
  } else {
    const labels = {
      manual: '你已在原会话回复', sent: '已以你的身份回复原消息', dismissed: '已忽略',
      sending: '正在发送，请勿重复操作', uncertain: '发送结果待核实，请查看原会话。不会自动重发。',
      changed: '原消息已变更或不可见，请在原会话核对。',
    };
    body.push(plain(labels[draft.mode]));
    if (draft.mode === 'manual' && draft.manualText) body.push(plain(draft.manualText));
    if (draft.mode === 'sent' || draft.mode === 'uncertain') body.push(plain(draft.reply));
    body.push(actions([view]));
  }
  return card(body, {
    header: { title: draft.title, template: ['manual', 'sent'].includes(draft.mode) ? 'green' : 'blue' },
    summary: '私人回复建议', forward: false,
  });
}
