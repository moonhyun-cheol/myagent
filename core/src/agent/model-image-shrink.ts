/**
 * Shrink images once before they enter an agent run's model context.
 *
 * Responses client replay (store=false) resends the whole conversation every step, so an
 * image added at step 3 is uploaded again at steps 4..N. Vision models downscale large
 * inputs themselves (long side ~1568px), so sending the original bytes only costs upload
 * time. Images are re-encoded here exactly once, before their first send: the bytes stay
 * identical for the rest of the run and the provider prompt cache is not disturbed.
 *
 * - Small images (long side <= MAX_SIDE and <= KEEP_BYTES) pass unchanged.
 * - GIF (possibly animated) and unreadable data pass unchanged.
 * - Transparency is flattened onto white (JPEG has no alpha).
 * - The re-encoded copy is used only when it is a real reduction or a resize was needed.
 * - Generation references (`fitReferenceImageBytes`) keep full 4K resolution and untouched
 *   bytes up to 12 MiB, re-encoding oversized PNG/WebP/JPEG inputs as high-quality JPEG so
 *   20–25 MiB 4K outputs never fail the 20 MiB wire ceiling.
 *
 * `@napi-rs/canvas` ships with the install (pdf-parse dependency). When it cannot be
 * loaded the images pass unchanged.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readImageSize } from './decision-image-fit.js';

export const MODEL_IMAGE_MAX_SIDE = 1568;
export const MODEL_IMAGE_KEEP_BYTES = 512 * 1024;
export const REFERENCE_IMAGE_KEEP_BYTES = 12 * 1024 * 1024;
export const REFERENCE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const REFERENCE_MAX_SIDE = 8192;
const JPEG_QUALITY = 85;
const MAX_DECODE_PIXELS = 40_000_000;
const CACHE_MAX = 64;
const REF_CACHE_MAX = 16;

interface CanvasLike {
  getContext(kind: '2d'): {
    fillStyle: string;
    fillRect(x: number, y: number, w: number, h: number): void;
    drawImage(image: unknown, x: number, y: number, w: number, h: number): void;
  };
  encode(format: 'jpeg', quality: number): Promise<Buffer>;
}
interface CanvasModule {
  createCanvas(width: number, height: number): CanvasLike;
  loadImage(source: Buffer): Promise<{ width: number; height: number }>;
}

let canvasModule: CanvasModule | null | undefined;
function loadCanvas(): CanvasModule | null {
  if (canvasModule !== undefined) return canvasModule;
  try {
    canvasModule = createRequire(import.meta.url)('@napi-rs/canvas') as CanvasModule;
  } catch {
    canvasModule = null;
  }
  return canvasModule;
}

/** Test hook: force the "canvas unavailable" path. */
export function setModelImageCanvasForTest(mod: CanvasModule | null | undefined): void {
  canvasModule = mod;
}

const cache = new Map<string, string>();

export interface ShrinkResult {
  url: string;
  changed: boolean;
  beforeBytes: number;
  afterBytes: number;
}

function parseDataUrl(url: string): { mime: string; bytes: Buffer } | null {
  const m = /^data:(image\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,(.*)$/is.exec(url);
  if (!m) return null;
  try {
    return { mime: m[1].toLowerCase(), bytes: Buffer.from(m[2], 'base64') };
  } catch {
    return null;
  }
}

export async function shrinkImageForModel(url: string): Promise<ShrinkResult> {
  const parsed = typeof url === 'string' ? parseDataUrl(url) : null;
  const unchanged = (bytes = parsed?.bytes.length ?? 0): ShrinkResult => ({ url, changed: false, beforeBytes: bytes, afterBytes: bytes });
  if (!parsed || parsed.mime === 'image/gif' || parsed.mime === 'image/svg+xml') return unchanged();
  const size = readImageSize(parsed.bytes);
  if (!size || !size.width || !size.height || size.width * size.height > MAX_DECODE_PIXELS) return unchanged();
  const longSide = Math.max(size.width, size.height);
  const needResize = longSide > MODEL_IMAGE_MAX_SIDE;
  if (!needResize && parsed.bytes.length <= MODEL_IMAGE_KEEP_BYTES) return unchanged();
  const key = createHash('sha256').update(parsed.bytes).digest('hex');
  const hit = cache.get(key);
  if (hit) return { url: hit, changed: hit !== url, beforeBytes: parsed.bytes.length, afterBytes: Buffer.byteLength(hit.split(',')[1] ?? '', 'base64') };
  const canvas = loadCanvas();
  if (!canvas) return unchanged();
  try {
    const image = await canvas.loadImage(parsed.bytes);
    const scale = Math.min(1, MODEL_IMAGE_MAX_SIDE / Math.max(image.width, image.height));
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const surface = canvas.createCanvas(width, height);
    const ctx = surface.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    const out = await surface.encode('jpeg', JPEG_QUALITY);
    const useOut = out.length > 0 && (needResize || out.length < parsed.bytes.length);
    const result = useOut ? `data:image/jpeg;base64,${out.toString('base64')}` : url;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, result);
    return { url: result, changed: useOut, beforeBytes: parsed.bytes.length, afterBytes: useOut ? out.length : parsed.bytes.length };
  } catch {
    return unchanged();
  }
}

/** Shrink every image of one batch; order and count are preserved. */
export async function shrinkImagesForModel(urls: readonly string[] | undefined): Promise<string[]> {
  if (!urls?.length) return [];
  const out: string[] = [];
  for (const url of urls) out.push((await shrinkImageForModel(url)).url);
  return out;
}

const referenceCache = new Map<string, string>();

/**
 * Fit a reference/frame image for image or video generation APIs without losing 4K detail.
 * Inputs <= min(12 MiB, maxBytes) stay bit-identical; larger PNG/WebP/JPEG inputs are
 * re-encoded at full resolution (up to 8192px) as high-quality JPEG within `maxBytes`.
 */
export async function fitReferenceImageBytes(
  bytes: Buffer,
  mime: string,
  maxBytes: number = REFERENCE_IMAGE_MAX_BYTES,
): Promise<string | null> {
  if (!bytes?.length) return null;
  const normMime = (mime || '').toLowerCase().split(';')[0]?.trim() ?? '';
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(normMime)) return null;
  const outMime = normMime === 'image/jpg' ? 'image/jpeg' : normMime;
  // Animated GIF frames cannot be preserved on a single canvas; pass through if within cap.
  if (outMime === 'image/gif') {
    return bytes.length <= maxBytes ? `data:image/gif;base64,${bytes.toString('base64')}` : null;
  }
  const keepCap = Math.min(REFERENCE_IMAGE_KEEP_BYTES, maxBytes);
  if (bytes.length <= keepCap) {
    return `data:${outMime};base64,${bytes.toString('base64')}`;
  }
  const size = readImageSize(bytes);
  if (!size || !size.width || !size.height || size.width * size.height > MAX_DECODE_PIXELS) {
    return bytes.length <= maxBytes ? `data:${outMime};base64,${bytes.toString('base64')}` : null;
  }
  const canvas = loadCanvas();
  if (!canvas) {
    return bytes.length <= maxBytes ? `data:${outMime};base64,${bytes.toString('base64')}` : null;
  }
  const key = `${createHash('sha256').update(bytes).digest('hex')}:${maxBytes}`;
  const hit = referenceCache.get(key);
  if (hit) return hit;
  try {
    const image = await canvas.loadImage(bytes);
    const plans: Array<{ maxSide: number; quality: number }> = [
      { maxSide: REFERENCE_MAX_SIDE, quality: 92 },
      { maxSide: 4096, quality: 86 },
      { maxSide: 2560, quality: 82 },
    ];
    for (const plan of plans) {
      const scale = Math.min(1, plan.maxSide / Math.max(image.width, image.height));
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      const surface = canvas.createCanvas(width, height);
      const ctx = surface.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
      const out = await surface.encode('jpeg', plan.quality);
      if (out.length > 0 && out.length <= maxBytes) {
        const result = `data:image/jpeg;base64,${out.toString('base64')}`;
        if (referenceCache.size >= REF_CACHE_MAX) {
          referenceCache.delete(referenceCache.keys().next().value as string);
        }
        referenceCache.set(key, result);
        return result;
      }
    }
  } catch {
    // Fall through to raw size check below.
  }
  return bytes.length <= maxBytes ? `data:${outMime};base64,${bytes.toString('base64')}` : null;
}

