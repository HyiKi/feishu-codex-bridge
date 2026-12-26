import { describe, expect, it } from 'vitest';
import { formatCardOcrBlock, weaveCardOcr } from '../src/bot/ocr';

describe('card OCR formatting', () => {
  it('keeps unique meaningful OCR text with a reliability caveat', () => {
    const block = formatCardOcrBlock([
      '提单号 000-00000001',
      '提单号 000-00000001',
      '   ',
      '包裹数 2',
    ]);
    expect(block).toContain('本机识别，可能有误差');
    expect(block).toContain('图片 1');
    expect(block).toContain('提单号 000-00000001');
    expect(block).toContain('图片 2');
    expect(block).toContain('包裹数 2');
    expect(block?.match(/提单号 000-00000001/g)).toHaveLength(1);
  });

  it('omits empty or non-text OCR noise', () => {
    expect(formatCardOcrBlock(['', '   ', '—'])).toBeUndefined();
  });

  it('appends OCR after the user prompt without losing the prompt', () => {
    expect(weaveCardOcr('帮我看这个卡片', '[卡片图片 OCR]\n内容')).toBe(
      '帮我看这个卡片\n\n[卡片图片 OCR]\n内容',
    );
    expect(weaveCardOcr('', '[卡片图片 OCR]\n内容')).toBe('[卡片图片 OCR]\n内容');
    expect(weaveCardOcr('原文', undefined)).toBe('原文');
  });
});
