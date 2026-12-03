/**
 * Read the actual size/length of a saved image or video from its own bytes, so the reply
 * reports what the provider returned (not what was requested).
 * Header parsing only; unknown formats return {}.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface MediaProbe {
  width?: number;
  height?: number;
  duration_seconds?: number;
}

function readAt(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const n = readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, n);
}

function imageDims(b: Buffer): MediaProbe {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = b.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i += 1; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return {};
}

/** Walk ISO-BMFF boxes: moov/mvhd → duration, first video tkhd → width/height. */
function mp4Probe(fd: number, size: number): MediaProbe {
  let offset = 0;
  for (let guard = 0; offset + 8 <= size && guard < 10_000; guard++) {
    const head = readAt(fd, offset, 16);
    if (head.length < 8) break;
    let boxSize = head.readUInt32BE(0);
    const type = head.toString('ascii', 4, 8);
    let headerLen = 8;
    if (boxSize === 1 && head.length >= 16) { boxSize = Number(head.readBigUInt64BE(8)); headerLen = 16; }
    else if (boxSize === 0) boxSize = size - offset;
    if (boxSize < headerLen) break;
    if (type === 'moov') {
      const len = Math.min(boxSize - headerLen, 32 * 1024 * 1024);
      return parseMoov(readAt(fd, offset + headerLen, len));
    }
    offset += boxSize;
  }
  return {};
}

function children(buf: Buffer, start: number, end: number): { type: string; start: number; end: number }[] {
  const out: { type: string; start: number; end: number }[] = [];
  let i = start;
  while (i + 8 <= end && out.length < 4_000) {
    let size = buf.readUInt32BE(i);
    let header = 8;
    if (size === 1 && i + 16 <= end) { size = Number(buf.readBigUInt64BE(i + 8)); header = 16; }
    else if (size === 0) size = end - i;
    if (size < header || i + size > end) break;
    out.push({ type: buf.toString('ascii', i + 4, i + 8), start: i + header, end: i + size });
    i += size;
  }
  return out;
}

function parseMoov(buf: Buffer): MediaProbe {
  const out: MediaProbe = {};
  for (const box of children(buf, 0, buf.length)) {
    if (box.type === 'mvhd' && box.end - box.start >= 20) {
      const v = buf[box.start];
      const timescale = v === 1 ? buf.readUInt32BE(box.start + 20) : buf.readUInt32BE(box.start + 12);
      const duration = v === 1 ? Number(buf.readBigUInt64BE(box.start + 24)) : buf.readUInt32BE(box.start + 16);
      if (timescale > 0 && duration > 0) out.duration_seconds = Math.round((duration / timescale) * 100) / 100;
    }
    if (box.type === 'trak' && out.width === undefined) {
      const tkhd = children(buf, box.start, box.end).find((c) => c.type === 'tkhd');
      if (!tkhd) continue;
      const v = buf[tkhd.start];
      const at = tkhd.start + (v === 1 ? 88 : 76);
      if (at + 8 > tkhd.end) continue;
      const width = buf.readUInt32BE(at) >>> 16;
      const height = buf.readUInt32BE(at + 4) >>> 16;
      if (width > 0 && height > 0) { out.width = width; out.height = height; }
    }
  }
  return out;
}

export function probeMediaFile(file: string, kind: 'image' | 'video'): MediaProbe {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (kind === 'image') return imageDims(readAt(fd, 0, Math.min(size, 512 * 1024)));
    const head = readAt(fd, 0, 12);
    return head.toString('ascii', 4, 8) === 'ftyp' ? mp4Probe(fd, size) : {};
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function describeProbe(p: MediaProbe): string | null {
  const parts = [
    p.width && p.height ? `${p.width}×${p.height}` : null,
    p.duration_seconds ? `${p.duration_seconds.toFixed(1)}초` : null,
  ].filter(Boolean);
  return parts.length ? `실제 결과: ${parts.join(' · ')}` : null;
}
