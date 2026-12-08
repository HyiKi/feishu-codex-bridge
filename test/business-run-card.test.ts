import { describe, expect, it } from 'vitest';
import { buildRunCard } from '../src/card/run-card';
import { initialState, markInterrupted, reduce, type RunState } from '../src/card/run-state';
import type { AgentEvent } from '../src/agent/types';

function run(events: AgentEvent[]): RunState {
  return events.reduce(reduce, initialState);
}

function elements(state: RunState) {
  return buildRunCard({ rs: state, cardKey: 'test-card', businessMode: true, progressTitle: '核验原运单面单' })
    .body as { elements: Array<Record<string, unknown>> };
}

const progress: AgentEvent[] = [
  { type: 'text', itemId: 'start', text: '我会重新获取原运单面单。' },
  { type: 'tool_use', itemId: 'restore', title: 'restore-original-label', kind: 'command' },
  { type: 'tool_result', itemId: 'restore', exitCode: 0 },
  { type: 'text', itemId: 'verify', text: '面单已取回，正在核验扫码结果。' },
  { type: 'tool_use', itemId: 'scan', title: 'read-scan-status', kind: 'command' },
];

describe('business run cards', () => {
  it('keeps only current progress visible while tools continue', () => {
    const body = elements(run(progress));
    const json = JSON.stringify(body);
    expect(json).toContain('面单已取回，正在核验扫码结果。');
    expect(json).not.toContain('我会重新获取');
    expect(json).not.toContain('restore-original-label');
    expect(json).not.toContain('阶段性记录');
    expect(body.elements.some(element => element.tag === 'collapsible_panel')).toBe(false);
    expect(json).toContain('run.stop');
  });

  it('puts the verified result and download first without accumulating stage text', () => {
    const state = run([
      ...progress,
      { type: 'tool_result', itemId: 'scan', exitCode: 0 },
      { type: 'text', itemId: 'answer', text: '原运单 TEST-SF-001 面单已恢复，文件与运单号一致，系统扫码通过。\n\n[下载面单](https://example.invalid/label.pdf)' },
      { type: 'done', turnId: 'one-turn' },
    ]);
    const body = elements(state);
    expect(body.elements[0]).toMatchObject({ tag: 'markdown', content: expect.stringContaining('系统扫码通过') });
    const json = JSON.stringify(body);
    expect(json).toContain('https://example.invalid/label.pdf');
    expect(json).not.toContain('我会重新获取');
    expect(json).not.toContain('正在核验扫码结果');
    expect(json).not.toContain('阶段性记录');
    expect(body.elements.find(element => element.tag === 'collapsible_panel')).toMatchObject({ expanded: false });
  });

  it('preserves interruption and actual failure indicators', () => {
    const interrupted = JSON.stringify(elements(markInterrupted(run(progress))));
    expect(interrupted).toContain('已被中断');
    const failed = JSON.stringify(elements(run([
      ...progress,
      { type: 'tool_result', itemId: 'scan', exitCode: 1 },
      { type: 'error', message: '扫码服务不可用', willRetry: false },
    ])));
    expect(failed).toContain('扫码服务不可用');
    expect(failed).toContain('1 次调用未成功');
    expect(failed).not.toContain('系统扫码通过');
  });

  it('keeps detailed process available in technical mode', () => {
    const card = buildRunCard({ rs: run(progress), businessMode: false });
    expect(JSON.stringify(card)).toContain('restore-original-label');
    expect(JSON.stringify(card)).toContain('我会重新获取');
  });
});
