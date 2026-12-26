import { codeSpans } from './md-scan';

// Feishu's card markdown parser only treats **text** as bold when the markers
// have whitespace on both sides. Models frequently write Chinese prose as
// "**重点：**说明" (no spaces), which renders the asterisks literally. Keep the
// authored text intact apart from adding the required boundary spaces.
const BOLD_RE = /(?<!\\)\*\*(?![\s*])([^*\n]+?)(?<!\s|\*)\*\*(?!\*)/gu;

export function normalizeFeishuMarkdown(content: string): string {
  if (!content.includes('**')) return content;
  const spans = codeSpans(content);
  if (spans.length === 0) return normalizeBoldSegment(content);

  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    out += normalizeBoldSegment(content.slice(cursor, start));
    out += content.slice(start, end);
    cursor = end;
  }
  return out + normalizeBoldSegment(content.slice(cursor));
}

function normalizeBoldSegment(segment: string): string {
  if (!segment.includes('**')) return segment;
  let out = '';
  let cursor = 0;
  for (const match of segment.matchAll(BOLD_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    out += segment.slice(cursor, start);
    if (start > 0 && !/\s/u.test(segment[start - 1]!)) out += ' ';
    out += match[0];
    if (end < segment.length && !/\s/u.test(segment[end]!)) out += ' ';
    cursor = end;
  }
  return out + segment.slice(cursor);
}
