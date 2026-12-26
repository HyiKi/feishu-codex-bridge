import { describe, expect, it } from 'vitest';
import { buildProcessBody } from '../src/card/run-process';
import type { CardElement } from '../src/card/cards';
import type { Block } from '../src/card/run-state';

function flattenElements(elements: readonly CardElement[]): CardElement[] {
  return elements.flatMap(element => [
    element,
    ...(Array.isArray(element.elements) ? flattenElements(element.elements) : []),
    ...(Array.isArray(element.columns) ? flattenElements(element.columns) : []),
  ]);
}

function markdown(elements: readonly CardElement[]): string {
  return flattenElements(elements)
    .filter(element => element.tag === 'markdown' && typeof element.content === 'string')
    .map(element => String(element.content))
    .join('\n');
}

describe('outbound process privacy', () => {
  it('redacts commands, arguments, reasoning, and output before rendering', () => {
    const blocks: Block[] = [
      { kind: 'reasoning', id: 'r1', streaming: false, content: 'read /Users/example-user/.codex/private.json then continue' },
      { kind: 'tool', tool: {
        id: 'one',
        kind: 'command',
        title: "/bin/zsh -lc 'cat /Users/example-user/secret.txt .agents/skills/platform/SKILL.md'",
        detail: JSON.stringify({
          cwd: '/Users/example-user/.feishu-codex-bridge/projects/demo-project',
          timeout_ms: 30_000,
        }),
        output: 'saved /Users/example-user/Documents/Demo/out.log',
        status: 'done',
        exitCode: 0,
      } },
    ];
    const text = markdown(buildProcessBody(blocks));

    expect(text).not.toContain('/Users/example-user');
    expect(text).not.toContain('.agents/skills');
    expect(text).not.toContain('"cwd"');
    expect(text).toContain('[本机路径]');
    expect(text).toContain('[工作区路径]');
    expect(text).toContain('timeout_ms');
    expect(text).toContain('30000');
  });

  it('does not render a label whose only value is the command working directory', () => {
    const blocks: Block[] = [{ kind: 'tool', tool: {
      id: 'one',
      kind: 'command',
      title: 'pwd',
      detail: '/Users/example-user/.feishu-codex-bridge/projects/demo-project',
      status: 'done',
    } }];
    const text = markdown(buildProcessBody(blocks));

    expect(text).not.toContain('/Users/example-user');
    expect(text).not.toContain('**调用参数**');
  });
});
