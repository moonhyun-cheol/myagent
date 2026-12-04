/**
 * Head + tail output limiting for tool results handed to the model.
 *
 * Long command output keeps its first part (what started) and its last part (the final
 * result, error, or test summary). The omitted middle is reported with its exact UTF-8
 * byte count. The live display log (tool-activity.ts) keeps only the recent tail.
 */

/** Share of the byte budget kept from the start; the rest is kept from the end. */
const HEAD_SHARE = 0.2;

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/** First `maxBytes` UTF-8 bytes of `text`, never splitting a code point. */
export function utf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && isUtf8Continuation(buf[end])) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/** Last `maxBytes` UTF-8 bytes of `text`, never splitting a code point. */
export function utf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - Math.max(0, maxBytes);
  while (start < buf.length && isUtf8Continuation(buf[start])) start += 1;
  return buf.subarray(start).toString('utf8');
}

export function omittedMarker(omittedBytes: number): string {
  return `\n… (${omittedBytes} bytes omitted from the middle; showing the first and last output) …\n`;
}

export interface HeadTailResult {
  text: string;
  truncated: boolean;
  omittedBytes: number;
}

/** Limit `text` to about `maxBytes` UTF-8 bytes, keeping its start and its end. */
export function limitHeadTail(text: string, maxBytes: number): HeadTailResult {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return { text, truncated: false, omittedBytes: 0 };
  const headBytes = Math.floor(maxBytes * HEAD_SHARE);
  const head = utf8Head(text, headBytes);
  const tail = utf8Tail(text, maxBytes - headBytes);
  const omittedBytes = total - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8');
  return { text: `${head}${omittedMarker(omittedBytes)}${tail}`, truncated: true, omittedBytes };
}

/**
 * Bounded streaming capture: memory stays O(maxBytes) however long the stream runs, and
 * `result()` returns the same head + tail shape as `limitHeadTail` would on the full stream.
 */
export class HeadTailCapture {
  private head = '';
  private tail = '';
  private totalBytes = 0;
  private readonly headBytes: number;
  private readonly tailBytes: number;

  constructor(private readonly maxBytes: number, initial = '') {
    this.headBytes = Math.floor(maxBytes * HEAD_SHARE);
    this.tailBytes = maxBytes - this.headBytes;
    if (initial) this.push(initial);
  }

  push(chunk: string): void {
    if (!chunk) return;
    this.totalBytes += Buffer.byteLength(chunk, 'utf8');
    let rest = chunk;
    // One char is at least one byte, so `headBytes` chars always cover `headBytes` bytes.
    if (!this.tail && this.head.length < this.headBytes) {
      const take = rest.slice(0, this.headBytes - this.head.length);
      this.head += take;
      rest = rest.slice(take.length);
    }
    if (!rest) return;
    this.tail += rest;
    if (this.tail.length > this.tailBytes * 2) this.tail = this.tail.slice(-this.tailBytes);
  }

  get byteLength(): number {
    return this.totalBytes;
  }

  result(): HeadTailResult {
    if (this.totalBytes <= this.maxBytes) {
      return { text: this.head + this.tail, truncated: false, omittedBytes: 0 };
    }
    const head = utf8Head(this.head, this.headBytes);
    const tail = utf8Tail(this.tail, this.tailBytes);
    const omittedBytes = this.totalBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8');
    return { text: `${head}${omittedMarker(omittedBytes)}${tail}`, truncated: true, omittedBytes };
  }
}
