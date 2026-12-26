import { describe, expect, it } from 'vitest';
import { isRedactedPathOnly, redactLocalPaths } from '../src/core/path-redaction';

describe('outbound path redaction', () => {
  it('redacts absolute, quoted, file, and temporary local paths', () => {
    const text = [
      'cat /Users/example-user/secret/app.ts',
      "'/Users/example-user/My Files/report.xlsx'",
      'file:///Users/example-user/private/token.txt',
      '/var/folders/aa/T/codex/out.log',
      '/tmp/render.png',
      'C:\\Users\\example-user\\secret.txt',
      '~/Documents/private.md',
    ].join(' ');
    const redacted = redactLocalPaths(text);

    expect(redacted).not.toContain('/Users/');
    expect(redacted).not.toContain('/var/folders/');
    expect(redacted).not.toContain('/tmp/');
    expect(redacted).not.toContain('C:\\Users');
    expect(redacted).not.toContain('~/Documents');
    expect(redacted).toContain('[本机路径]');
    expect(redacted).toContain('[临时路径]');
  });

  it('redacts workspace paths but leaves IDs, URLs, and system executables intact', () => {
    const text = [
      'cat .agents/skills/platform/SKILL.md',
      'service/AGENTS.md',
      '5-5/gpt-6-luna',
      'https://example.com/api/v1/message',
      '/bin/zsh -lc',
    ].join(' ');
    const redacted = redactLocalPaths(text);

    expect(redacted).not.toContain('.agents/skills');
    expect(redacted).not.toContain('service/AGENTS.md');
    expect(redacted).toContain('[工作区路径]');
    expect(redacted).toContain('5-5/gpt-6-luna');
    expect(redacted).toContain('https://example.com/api/v1/message');
    expect(redacted).toContain('/bin/zsh -lc');
  });

  it('preserves punctuation and detects path-only details', () => {
    expect(redactLocalPaths('see /Users/example-user/a.md, now')).toBe('see [本机路径], now');
    expect(isRedactedPathOnly('[本机路径]')).toBe(true);
    expect(isRedactedPathOnly('[工作区路径]')).toBe(true);
    expect(isRedactedPathOnly('查看 [本机路径]')).toBe(false);
  });
});
