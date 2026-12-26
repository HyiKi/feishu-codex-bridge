import { describe, expect, it } from 'vitest';
import {
  MAX_CHART_ENVELOPE_BYTES,
  buildChartCard,
  buildChartCardFromFence,
  parseChartEnvelope,
} from '../src/card/chart-render';

const validEnvelope = JSON.stringify({
  title: '出库时效',
  source: '示例查询 · 近 30 天',
  chart_spec: {
    type: 'line',
    data: [{ values: [{ date: '2026-11-01', days: 2.1 }] }],
    axes: [],
    legends: [],
  },
});

describe('chart-render', () => {
  it('parses a full VChart envelope and renders a native chart card', () => {
    const envelope = parseChartEnvelope(validEnvelope);
    expect(envelope?.chart_spec.type).toBe('line');

    const card: any = buildChartCard(envelope!);
    expect(card.schema).toBe('2.0');
    expect(card.header.title.content).toBe('出库时效');
    expect(card.config.summary.content).toBe('出库时效');
    expect(card.body.elements[0].tag).toBe('chart');
    expect(card.body.elements[0].chart_spec.type).toBe('line');
    expect(card.body.elements[1].text.content).toContain('数据来源：');
  });

  it('leaves chart-type compatibility to Feishu instead of whitelisting types', () => {
    const envelope = parseChartEnvelope(JSON.stringify({
      chart_spec: { type: 'pie', data: { values: [{ name: 'A', value: 1 }] } },
    }));
    expect(envelope?.chart_spec.type).toBe('pie');
  });

  it('rejects malformed, empty-data and oversized envelopes', () => {
    expect(buildChartCardFromFence('not json')).toBeUndefined();
    expect(buildChartCardFromFence(JSON.stringify({ chart_spec: { type: '', data: [] } }))).toBeUndefined();
    expect(
      buildChartCardFromFence(JSON.stringify({ chart_spec: { type: 'line', data: [] } })),
    ).toBeUndefined();
    expect(
      buildChartCardFromFence(JSON.stringify({
        chart_spec: { type: 'line', data: [] },
        padding: 'x'.repeat(MAX_CHART_ENVELOPE_BYTES),
      })),
    ).toBeUndefined();
  });
});
