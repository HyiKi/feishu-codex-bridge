import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRunCard } from '../src/card/run-card';
import { RunRender } from '../src/card/run-render';
import { buildProcessBody } from '../src/card/run-process';
import { initialState, reduce, type Block } from '../src/card/run-state';

afterEach(() => vi.useRealTimers());

describe('ordered run process', () => {
  it('keeps reasoning snapshots in their original position and groups only adjacent tools', () => {
    let state = reduce(initialState, { type: 'thinking_delta', itemId: 'r', delta: 'draft' });
    state = reduce(state, { type: 'tool_use', itemId: 't1', title: 'pwd', kind: 'command' });
    state = reduce(state, { type: 'text', itemId: 'p', text: 'PROGRESS' });
    state = reduce(state, { type: 'tool_use', itemId: 't2', title: 'npm test', kind: 'command' });
    state = reduce(state, { type: 'thinking', itemId: 'r', text: 'REASONING' });
    state = reduce(state, { type: 'text', itemId: 'a', text: 'ANSWER' });
    expect(state.blocks.map(b => b.kind)).toEqual(['reasoning', 'tool', 'text', 'tool', 'text']);
    const card = buildRunCard({ rs: state });
    const body = card.body as { elements: Record<string, unknown>[] };
    const process = JSON.stringify(body.elements[0]);
    expect(process.indexOf('REASONING')).toBeLessThan(process.indexOf('pwd'));
    expect(process.indexOf('pwd')).toBeLessThan(process.indexOf('PROGRESS'));
    expect(process.indexOf('PROGRESS')).toBeLessThan(process.indexOf('npm test'));
    expect(process).not.toContain('ANSWER');
    expect(process).not.toContain('🧠');
    expect(body.elements[1]).toMatchObject({ tag: 'markdown', element_id: 'answer', content: 'ANSWER', text_size: 'normal' });
  });

  it('never renders reasoning text and uses the sidecar Chinese title', () => {
    let state = reduce(initialState, { type: 'thinking_delta', itemId: 'r1', delta: 'PRIVATE_DELTA' });
    state = reduce(state, { type: 'thinking', itemId: 'r1', text: 'PRIVATE_REASONING' });
    state = reduce(state, { type: 'tool_use', itemId: 't1', title: 'pwd', kind: 'command' });
    const card = buildRunCard({ rs: state, progressTitle: '检查当前目录' });
    const json = JSON.stringify(card);
    expect(json).not.toContain('PRIVATE_DELTA');
    expect(json).not.toContain('PRIVATE_REASONING');
    expect(json).toContain('检查当前目录');
  });

  it('uses a live elapsed clock and freezes the duration at completion', () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const render = new RunRender();
    vi.setSystemTime(4100);
    expect(JSON.stringify(buildRunCard({ rs: render.snapshot() }))).toContain('已处理 3秒');
    render.apply({ type: 'done', turnId: 't' });
    vi.setSystemTime(91000);
    expect(JSON.stringify(buildRunCard({ rs: render.snapshot() }))).toContain('用时 3秒');
  });

  it('bounds UTF-8 bytes and nested components while preserving a chronological prefix', () => {
    const blocks: Block[] = Array.from({ length: 200 }, (_, i) => ({ kind: 'text', id: String(i), content: `STEP_${i}：${'中'.repeat(4000)}`, streaming: false }));
    const body = buildProcessBody(blocks);
    const json = JSON.stringify(body);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(22000);
    expect(json).toContain('STEP_0');
    expect(json).not.toContain('STEP_199');
    expect(json).toContain('项过程已省略（卡片容量限制）');
  });

  it('keeps command/output fences closed even when the output contains fences', () => {
    const body = buildProcessBody([{ kind: 'tool', tool: { id: 'x', kind: 'command', title: 'echo hi', status: 'error', output: '```\ninner\n```', exitCode: 1 } }]);
    const panel = body[0] as { elements: { content: string }[] };
    expect(panel.elements[0]!.content).toContain('```bash\necho hi\n```');
    expect(panel.elements[0]!.content).toContain('````\n```\ninner\n```\n````');
    expect(panel.elements[0]!.content).toContain('**退出码** `1`');
  });

  it('business mode keeps only plain-language steps and drops commands, paths, and outputs', () => {
    const blocks: Block[] = [
      {
        kind: 'tool',
        tool: {
          id: 'cmd',
          kind: 'command',
          title: '/bin/zsh -lc "cat /Users/alice/订单.xlsx"',
          status: 'done',
          output: 'PRIVATE_OUTPUT',
          exitCode: 0,
        },
      },
      {
        kind: 'tool',
        tool: {
          id: 'file',
          kind: 'file',
          title: '读取 /Users/alice/订单.xlsx',
          status: 'done',
        },
      },
      {
        kind: 'tool',
        tool: {
          id: 'search',
          kind: 'search',
          title: '搜索订单',
          status: 'done',
        },
      },
      {
        kind: 'tool',
        tool: {
          id: 'mcp',
          kind: 'tool',
          title: 'mcp__erp__query',
          status: 'done',
        },
      },
      {
        kind: 'text',
        id: 'stage',
        content: '阶段性结论：已确认任务在 15:34 触发，目前仍在核对完成码。',
        streaming: false,
      },
    ];

    const json = JSON.stringify(buildProcessBody(blocks, undefined, undefined, { business: true }));
    expect(json).toContain('已核对业务资料');
    expect(json).toContain('已查找业务资料');
    expect(json).toContain('已查询业务系统');
    expect(json).toContain('阶段性记录');
    expect(json).toContain('已确认任务在 15:34 触发');
    expect(json).not.toContain('/Users/alice');
    expect(json).not.toContain('PRIVATE_OUTPUT');
    expect(json).not.toContain('cat /Users');
    expect(json).not.toContain('echo');
  });

  it('business mode keeps stage text even when the turn had no tool call', () => {
    const json = JSON.stringify(buildProcessBody([
      {
        kind: 'text',
        id: 'stage-only',
        content: '阶段性结论：配置存在，但尚未确认当前是否启用。',
        streaming: false,
      },
    ], undefined, undefined, { business: true }));
    expect(json).toContain('阶段性记录');
    expect(json).toContain('尚未确认当前是否启用');
  });

  it('business mode lists every stage record without omitting older entries', () => {
    const blocks: Block[] = Array.from({ length: 7 }, (_, index) => ({
      kind: 'text',
      id: `stage-${String(index)}`,
      content: `阶段 ${String(index + 1)} 已完成`,
      streaming: false,
    }));
    const json = JSON.stringify(buildProcessBody(blocks, undefined, undefined, { business: true }));
    for (let index = 1; index <= 7; index += 1) expect(json).toContain(`阶段 ${String(index)} 已完成`);
    expect(json).not.toContain('已省略');
  });
});
