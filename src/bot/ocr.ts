import { execFile } from 'node:child_process';
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { paths } from '../config/paths';
import { log } from '../core/logger';

const execFileAsync = promisify(execFile);

const OCR_TIMEOUT_MS = 20_000;
const OCR_COMPILE_TIMEOUT_MS = 60_000;
const MAX_OCR_IMAGES = 4;
const MAX_OCR_CHARS_PER_IMAGE = 2_000;
const MAX_OCR_CHARS_TOTAL = 6_000;

interface OcrCacheEntry {
  mtimeMs: number;
  size: number;
  text: string;
}

const ocrCache = new Map<string, OcrCacheEntry>();
let visionBinaryPromise: Promise<string | undefined> | undefined;

/**
 * macOS Vision OCR is used instead of tesseract: the local tesseract install has
 * only `eng`/`osd`, while card screenshots are usually Chinese. Vision supports
 * Simplified Chinese without downloading a language pack and keeps the whole
 * card readable when the model backend cannot consume images.
 *
 * Extraction is best-effort. A machine without Swift/visionOS tooling still
 * passes the image itself to a multimodal agent; OCR failure must never break
 * the turn.
 */
export async function ocrCardImages(pathsToImages: readonly string[], limit = MAX_OCR_IMAGES): Promise<string | undefined> {
  const unique = [...new Set(pathsToImages.filter(Boolean))].slice(0, limit);
  if (unique.length === 0) return undefined;

  const texts: string[] = [];
  for (const imagePath of unique) {
    const text = await ocrImage(imagePath);
    if (text) texts.push(text);
  }
  return formatCardOcrBlock(texts);
}

/** OCR one image. Repeated reads reuse the result until the file changes. */
export async function ocrImage(imagePath: string): Promise<string | undefined> {
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(imagePath);
  } catch {
    return undefined;
  }
  if (!fileStat.isFile() || fileStat.size === 0) return undefined;

  const cached = ocrCache.get(imagePath);
  if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
    return cached.text || undefined;
  }

  const binary = await visionOcrBinary();
  if (!binary) return undefined;

  try {
    const { stdout } = await execFileAsync(binary, [imagePath], {
      timeout: OCR_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const text = cleanOcrText(stdout);
    rememberOcr(imagePath, fileStat.mtimeMs, fileStat.size, text);
    return text || undefined;
  } catch (err) {
    log.warn('intake', 'card-ocr-failed', { image: imagePath, err: String(err) });
    rememberOcr(imagePath, fileStat.mtimeMs, fileStat.size, '');
    return undefined;
  }
}

/** Put OCR above the user's instruction with an explicit reliability caveat. */
export function weaveCardOcr(text: string, ocrBlock: string | undefined): string {
  if (!ocrBlock) return text;
  return text.trim() ? `${text.trim()}\n\n${ocrBlock}` : ocrBlock;
}

export function formatCardOcrBlock(texts: readonly string[]): string | undefined {
  const unique = [...new Set(texts.map((text) => text.trim()).filter(isMeaningfulOcr))];
  if (unique.length === 0) return undefined;

  const sections: string[] = [];
  let remaining = MAX_OCR_CHARS_TOTAL;
  for (const [index, text] of unique.entries()) {
    if (remaining <= 0) break;
    const clipped = text.slice(0, Math.min(MAX_OCR_CHARS_PER_IMAGE, remaining)).trim();
    if (!clipped) continue;
    remaining -= clipped.length;
    sections.push(`图片 ${String(index + 1)}：\n${clipped}`);
  }
  if (sections.length === 0) return undefined;
  return [
    '[卡片图片 OCR（本机识别，可能有误差；图片本身也已附上，冲突时以图片为准）]',
    ...sections,
  ].join('\n');
}

function cleanOcrText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    // Vision often inserts visual spaces between CJK glyphs; remove only the
    // gaps between two Han characters so English words and numbers stay intact.
    .replace(/(\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '$1')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function isMeaningfulOcr(text: string): boolean {
  return text.replace(/\s+/g, '').length >= 2 && /[\p{L}\p{N}]/u.test(text);
}

function rememberOcr(imagePath: string, mtimeMs: number, size: number, text: string): void {
  if (ocrCache.size >= 100) {
    const oldest = ocrCache.keys().next().value;
    if (oldest) ocrCache.delete(oldest);
  }
  ocrCache.set(imagePath, { mtimeMs, size, text });
}

async function visionOcrBinary(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  if (visionBinaryPromise) return visionBinaryPromise;

  visionBinaryPromise = compileVisionOcr().catch((err) => {
    log.warn('intake', 'card-ocr-compile-failed', { err: String(err) });
    visionBinaryPromise = undefined;
    return undefined;
  });
  return visionBinaryPromise;
}

async function compileVisionOcr(): Promise<string | undefined> {
  const dir = join(paths.appDir, 'ocr');
  const sourcePath = join(dir, 'feishu-vision-ocr.swift');
  const binaryPath = join(dir, 'feishu-vision-ocr');
  await mkdir(dir, { recursive: true });

  try {
    const [sourceStat, binaryStat] = await Promise.all([stat(sourcePath), stat(binaryPath)]);
    if (binaryStat.mtimeMs >= sourceStat.mtimeMs) return binaryPath;
  } catch {
    // First run (or source changed): write and compile below.
  }

  await writeFile(sourcePath, VISION_OCR_SWIFT, { mode: 0o600 });
  await execFileAsync('/usr/bin/swiftc', ['-O', sourcePath, '-o', binaryPath], {
    timeout: OCR_COMPILE_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
  });
  await chmod(binaryPath, 0o700);
  log.info('intake', 'card-ocr-ready', { binaryPath });
  return binaryPath;
}

const VISION_OCR_SWIFT = `
import Darwin
import Foundation
import Vision

guard CommandLine.arguments.count == 2 else {
  FileHandle.standardError.write(Data("usage: feishu-vision-ocr <image>\\n".utf8))
  exit(2)
}

let imageURL = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
request.minimumTextHeight = 0.003

let handler = VNImageRequestHandler(url: imageURL, options: [:])
do {
  try handler.perform([request])
} catch {
  FileHandle.standardError.write(Data("Vision OCR failed: \\(error)\\n".utf8))
  exit(1)
}

let observations = request.results ?? []
let sorted = observations.sorted { left, right in
  let dy = abs(left.boundingBox.midY - right.boundingBox.midY)
  if dy > 0.01 {
    return left.boundingBox.midY > right.boundingBox.midY
  }
  return left.boundingBox.minX < right.boundingBox.minX
}

for observation in sorted {
  guard let candidate = observation.topCandidates(1).first else { continue }
  let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
  if !text.isEmpty {
    print(text)
  }
}
`;
