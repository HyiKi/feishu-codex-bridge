import { card, hr, md, note, type CardElement, type CardObject, type HeaderTemplate } from './cards';
import { renderRichText } from './markdown-render';
import { hasMarkdownTable, renderReport } from './report-render';

type ImageMap = ReadonlyMap<string, string>;
const NO_IMAGES: ImageMap = new Map();

/**
 * Build a standalone clean card from one ```feishu-card fence's markdown. A
 * leading heading becomes the card header (blue); the rest is split into
 * blocks on blank lines and mapped element-by-element. Table blocks use the
 * report renderer so a text card can carry native Feishu `table` elements
 * before a following chart card.
 */
export function buildCleanCard(
  fenceMarkdown: string,
  images: ImageMap = NO_IMAGES,
  template: HeaderTemplate = 'blue',
): CardObject {
  const lines = fenceMarkdown.split('\n');
  let start = 0;
  while (start < lines.length && lines[start]?.trim() === '') start++;
  const headingMatch = lines[start]?.match(/^#{1,6}\s+(.+?)\s*$/);
  const title = headingMatch ? headingMatch[1] : '';
  if (headingMatch) start++;

  const bodyMarkdown = lines.slice(start).join('\n').trim();
  const elements = renderCleanBody(bodyMarkdown, images);
  // A card needs at least one body element — fall back to the title (or a
  // spacer) so a title-only fence still produces a valid card.
  const body = elements.length > 0 ? elements : [md(title || ' ')];

  return card(body, {
    ...(title ? { header: { title, template } } : {}),
    summary: title || '卡片',
  });
}

/** Split clean-card body markdown into blocks (on blank lines) and map each to
 * an element: a markdown rule → hr, a `> …` quote block → note, a table block
 * → native table, anything else → image-aware markdown. */
function renderCleanBody(bodyMarkdown: string, images: ImageMap): CardElement[] {
  const out: CardElement[] = [];
  for (const raw of bodyMarkdown.split(/\n{2,}/)) {
    const block = raw.trim();
    if (!block) continue;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(block)) {
      out.push(hr());
      continue;
    }
    const blockLines = block.split('\n');
    if (blockLines.every((l) => l.trim() === '' || /^\s*>\s?/.test(l))) {
      const noteText = blockLines
        .map((l) => l.replace(/^\s*>\s?/, ''))
        .join('\n')
        .trim();
      if (noteText) out.push(note(noteText));
      continue;
    }
    if (hasMarkdownTable(block)) {
      out.push(...renderReport(block, { images }));
      continue;
    }
    out.push(...renderRichText(block, images));
  }
  return out;
}
