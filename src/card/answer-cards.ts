import type { CardObject } from './cards';
import { buildChartCardFromFence } from './chart-render';
import { buildCleanCard } from './clean-card';
import { extractCardFences, extractChartFences } from './md-scan';

export type ChartSkipReason = 'no_text_card' | 'invalid_chart';

export interface AnswerCard {
  kind: 'text' | 'chart';
  card: CardObject;
}

export interface AnswerCardDelivery {
  /** In send order: all text cards first, then at most one chart card. */
  cards: AnswerCard[];
  /** Present only when a chart fence was found but could not be delivered. */
  chartSkipped?: ChartSkipReason;
  /** Extra chart fences beyond the one selected for delivery. */
  ignoredCharts?: number;
}

/**
 * Turn the terminal answer's fences into the cards sent after the run card.
 *
 * Ordering is deliberately fixed: text cards first (in their original order),
 * then one chart card. A chart is never sent standalone because it has no
 * textual context without the preceding feishu-card. Multiple chart fences are
 * reduced to the first valid one.
 */
export function buildAnswerCards(
  text: string,
  images: ReadonlyMap<string, string> = new Map(),
): AnswerCardDelivery {
  const { fences: textFences } = extractCardFences(text);
  const { fences: chartFences } = extractChartFences(text);
  const cards: AnswerCard[] = textFences.map((fence) => ({
    kind: 'text',
    card: buildCleanCard(fence, images),
  }));

  if (chartFences.length === 0) return { cards };
  if (textFences.length === 0) {
    return { cards, chartSkipped: 'no_text_card', ignoredCharts: chartFences.length };
  }

  for (const fence of chartFences) {
    const chartCard = buildChartCardFromFence(fence);
    if (chartCard) {
      cards.push({ kind: 'chart', card: chartCard });
      const ignored = chartFences.length - 1;
      return ignored > 0 ? { cards, ignoredCharts: ignored } : { cards };
    }
  }
  return { cards, chartSkipped: 'invalid_chart', ignoredCharts: chartFences.length };
}
