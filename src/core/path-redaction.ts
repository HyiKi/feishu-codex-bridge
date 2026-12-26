const LOCAL_PATH = '[本机路径]';
const TEMP_PATH = '[临时路径]';
const VOLUME_PATH = '[外部磁盘路径]';
const WORKSPACE_PATH = '[工作区路径]';

const QUOTED_ABSOLUTE = /(["'])((?:file:\/\/(?=\/))?(?:\/Users\/|\/home\/|\/root\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|\/Volumes\/)[^"']*?)\1/gu;
const ABSOLUTE = /(?<![\w:/.-])(?:file:\/\/(?=\/))?(?:\/Users\/|\/home\/|\/root\/|\/private\/var\/|\/var\/folders\/|\/tmp\/|\/Volumes\/)[^\s"'`<>]*/gu;
const QUOTED_WINDOWS = /(["'])([A-Za-z]:\\[^"']*?)\1/gu;
const WINDOWS = /(?<![\w])(?:[A-Za-z]:\\[^\s"'`<>]*)/gu;
const QUOTED_TILDE = /(["'])(~\/[^"']*?)\1/gu;
const TILDE = /(?<![\w:/.-])~\/[^\s"'`<>]*/gu;
const RELATIVE = /(?<![\w:/.-])(?:\.{1,2}\/)?(?:[A-Za-z0-9_@.+-]+\/)+[A-Za-z0-9_@.+-]+(?:\.[A-Za-z0-9_-]+)?/gu;
const URL_TOKEN = /https?:\/\/[^\s"'`<>]+/gu;

export function redactLocalPaths(value: string): string {
  if (!value) return value;
  const urls: string[] = [];
  let text = value.replace(URL_TOKEN, (url) => `\u0000${String(urls.push(url) - 1)}\u0000`);

  text = text
    .replace(QUOTED_ABSOLUTE, (_match, quote: string, path: string) => `${quote}${pathPlaceholder(path)}${quote}`)
    .replace(QUOTED_WINDOWS, (_match, quote: string) => `${quote}${LOCAL_PATH}${quote}`)
    .replace(QUOTED_TILDE, (_match, quote: string) => `${quote}${LOCAL_PATH}${quote}`)
    .replace(ABSOLUTE, (match) => replaceTrailingPunctuation(match, pathPlaceholder))
    .replace(WINDOWS, (match) => replaceTrailingPunctuation(match, () => LOCAL_PATH))
    .replace(TILDE, (match) => replaceTrailingPunctuation(match, () => LOCAL_PATH))
    .replace(RELATIVE, (match) => replaceTrailingPunctuation(match, (token) => (
      looksLikeWorkspacePath(token) ? WORKSPACE_PATH : token
    )));

  return text.replace(/\u0000(\d+)\u0000/gu, (_match, index: string) => urls[Number(index)] ?? '');
}

export function isRedactedPathOnly(value: string): boolean {
  return /^\[(?:本机路径|临时路径|外部磁盘路径|工作区路径)\]$/u.test(value.trim());
}

function pathPlaceholder(path: string): string {
  if (/^(?:file:\/\/\/)?\/(?:private\/)?var\/folders\//u.test(path) || /^(?:file:\/\/\/)?\/tmp\//u.test(path)) return TEMP_PATH;
  if (/^(?:file:\/\/\/)?\/Volumes\//u.test(path)) return VOLUME_PATH;
  return LOCAL_PATH;
}

function replaceTrailingPunctuation(match: string, replace: (value: string) => string): string {
  const punctuation = /[)\]},.;:!?]+$/u.exec(match)?.[0] ?? '';
  const body = punctuation ? match.slice(0, -punctuation.length) : match;
  return `${replace(body)}${punctuation}`;
}

function looksLikeWorkspacePath(token: string): boolean {
  if (token.includes('://')) return false;
  const normalized = token.replaceAll('\\', '/');
  if (normalized.startsWith('/')) return false;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length < 2) return false;
  if (segments[0] === '.' || segments[0] === '..') return true;
  if (segments.length >= 3) return true;
  return /\.[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/u.test(segments.at(-1) ?? '');
}
