import { describe, expect, it } from 'vitest';
import { buildAnswerCards } from '../src/card/answer-cards';

const textFence = '```feishu-card\n# 结论\n\n关键数据\n```';
const chartFence = '```feishu-chart\n' + JSON.stringify({
  title: '趋势',
  chart_spec: {
    type: 'line',
    data: [{ values: [{ date: '2026-11-01', value: 1 }] }],
  },
}) + '\n```';

describe('buildAnswerCards', () => {
  it('sends the text card before the chart card', () => {
    const delivery = buildAnswerCards(`${textFence}\n\n${chartFence}`);
    expect(delivery.cards.map((item) => item.kind)).toEqual(['text', 'chart']);
    const textCard: any = delivery.cards[0]!.card;
    const chartCard: any = delivery.cards[1]!.card;
    expect(textCard.header.title.content).toBe('结论');
    expect(chartCard.body.elements[0].tag).toBe('chart');
    expect(delivery.chartSkipped).toBeUndefined();
  });

  it('never emits a standalone chart without a text card', () => {
    const delivery = buildAnswerCards(chartFence);
    expect(delivery.cards).toEqual([]);
    expect(delivery.chartSkipped).toBe('no_text_card');
    expect(delivery.ignoredCharts).toBe(1);
  });

  it('uses the first valid chart and ignores extra chart fences', () => {
    const invalid = '```feishu-chart\nnot json\n```';
    const second = chartFence.replace('趋势', '第二张');
    const delivery = buildAnswerCards(`${textFence}\n${invalid}\n${second}`);
    expect(delivery.cards.map((item) => item.kind)).toEqual(['text', 'chart']);
    expect((delivery.cards[1]!.card as any).header.title.content).toBe('第二张');
    expect(delivery.ignoredCharts).toBe(1);
  });

  it('keeps the text card when every chart is invalid', () => {
    const delivery = buildAnswerCards(`${textFence}\n${'```feishu-chart\nnot json\n```'}\n${'```feishu-chart\nstill not json\n```'}`);
    expect(delivery.cards.map((item) => item.kind)).toEqual(['text']);
    expect(delivery.chartSkipped).toBe('invalid_chart');
    expect(delivery.ignoredCharts).toBe(2);
  });
});
