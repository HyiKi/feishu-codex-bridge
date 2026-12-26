import { card, note, type CardElement, type CardObject } from './cards';

/**
 * A chart reply is deliberately separate from the run card: the agent first
 * emits a `feishu-card` text card (summary/table/source), then a
 * `feishu-chart` envelope. The bridge validates the envelope and emits a
 * static CardKit 2.0 card with Feishu's native `chart` element.
 */
export interface ChartEnvelope {
  title?: string;
  source?: string;
  chart_spec: Record<string, unknown>;
}

/** Keep one chart card below a safe interactive-card payload size. */
export const MAX_CHART_ENVELOPE_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Reject clearly empty data without pretending to understand every VChart
 * shape. A spec may put values under `data[{values}]`, `data.values`, or
 * directly under a series; unknown shapes are left to Feishu's validator.
 */
function chartSpecHasData(spec: Record<string, unknown>): boolean {
  const data = spec.data;
  if (Array.isArray(data)) {
    if (data.length === 0) return false;
    return data.some((item) => {
      if (!isRecord(item)) return true;
      if (Array.isArray(item.values)) return item.values.length > 0;
      return true;
    });
  }
  if (isRecord(data)) {
    return !Array.isArray(data.values) || data.values.length > 0;
  }
  if (data !== undefined) return true;
  const series = spec.series;
  if (Array.isArray(series)) {
    return series.some((item) => {
      if (!isRecord(item)) return true;
      return !Array.isArray(item.data) || item.data.length > 0;
    });
  }
  return false;
}

/** Parse and validate one `feishu-chart` fence body. */
export function parseChartEnvelope(raw: string): ChartEnvelope | undefined {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CHART_ENVELOPE_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.chart_spec)) return undefined;
  const spec = parsed.chart_spec;
  if (!nonEmptyString(spec.type) || !chartSpecHasData(spec)) return undefined;
  const title = nonEmptyString(parsed.title) ? parsed.title.trim().slice(0, 120) : undefined;
  const source = nonEmptyString(parsed.source) ? parsed.source.trim().slice(0, 300) : undefined;
  return { ...(title ? { title } : {}), ...(source ? { source } : {}), chart_spec: spec };
}

/** Build the standalone static card appended after the text card. */
export function buildChartCard(envelope: ChartEnvelope): CardObject {
  const chartEl: CardElement = {
    tag: 'chart',
    chart_spec: envelope.chart_spec,
  };
  const elements: CardElement[] = [chartEl];
  if (envelope.source) elements.push(note(`数据来源：${envelope.source}`));
  return card(elements, {
    ...(envelope.title ? { header: { title: envelope.title, template: 'blue' } } : {}),
    summary: envelope.title ?? '图表',
  });
}

/** Convenience for delivery code: invalid/empty chart fences yield undefined. */
export function buildChartCardFromFence(raw: string): CardObject | undefined {
  const envelope = parseChartEnvelope(raw);
  return envelope ? buildChartCard(envelope) : undefined;
}
