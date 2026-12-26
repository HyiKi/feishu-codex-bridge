import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../src/agent/types';
import { buildRunCard } from '../src/card/run-card';
import { initialState, markInterrupted, reduce, type RunState } from '../src/card/run-state';

const progress: AgentEvent[] = [
  { type: 'text', itemId: 'start', text: '正在取回文件。' },
  { type: 'tool_use', itemId: 'fetch', title: 'fetch-demo-file', kind: 'command' },
  { type: 'tool_result', itemId: 'fetch', exitCode: 0 },
  { type: 'text', itemId: 'verify', text: '已取回文件，正在核对编号。' },
  { type: 'tool_use', itemId: 'check', title: 'check-demo-id', kind: 'command' },
];

function run(...events: AgentEvent[]): RunState {
  return [...progress, ...events].reduce(reduce, initialState);
}

function elements(rs: RunState, businessMode = true) {
  const card = buildRunCard({ rs, cardKey: 'test-card', businessMode, progressTitle: '核验文件' });
  return (card.body as { elements: Array<Record<string, unknown>> }).elements;
}

describe('business run cards', () => {
  it('shows business progress and the stop control while a command is active', () => {
    const body = elements(run());
    const json = JSON.stringify(body);
    expect(json).toContain('已取回文件');
    expect(json).not.toMatch(/fetch-demo-file|check-demo-id/);
    expect(json).toContain('run.stop');
  });

  it('folds all stage messages, keeping the answer and file link outside the panel', () => {
    const body = elements(run(
      { type: 'tool_result', itemId: 'check', exitCode: 0 },
      { type: 'text', itemId: 'answer', text: '编号核对通过。\n\n[下载文件](https://example.invalid/file.pdf)' },
      { type: 'done', turnId: 'one-turn' },
    ));
    const panel = body.find(el => el.tag === 'collapsible_panel');
    expect(panel).toMatchObject({ expanded: false });
    expect(JSON.stringify(panel)).toMatch(/正在取回文件.*已取回文件/);
    const answer = JSON.stringify(body.filter(el => el !== panel));
    expect(answer).toContain('编号核对通过');
    expect(answer).toContain('https://example.invalid/file.pdf');
    expect(answer).not.toMatch(/正在取回文件|已取回文件|阶段性记录/);
    expect(JSON.stringify(body)).not.toMatch(/fetch-demo-file|check-demo-id/);
  });

  it('preserves interruption and failure indicators', () => {
    expect(JSON.stringify(elements(markInterrupted(run())))).toContain('已被中断');
    const failed = JSON.stringify(elements(run(
      { type: 'tool_result', itemId: 'check', exitCode: 1 },
      { type: 'error', message: '核验服务不可用', willRetry: false },
    )));
    expect(failed).toContain('核验服务不可用');
    expect(failed).not.toContain('编号核对通过');
  });

  it('retains detailed tool panels in technical mode', () => {
    const json = JSON.stringify(elements(run(), false));
    expect(json).toContain('fetch-demo-file');
    expect(json).toContain('正在取回文件');
  });
});
