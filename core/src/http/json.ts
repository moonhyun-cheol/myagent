import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_LIMITS } from '../runtime/limits-ledger.js';

export const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/** Request body larger than `HTTP_LIMITS.jsonBodyMaxBytes` (B35); answered with 413. */
export class RequestBodyTooLargeError extends Error {
  readonly code = 'REQUEST_BODY_TOO_LARGE';
  constructor(readonly limitBytes: number, readonly receivedBytes: number) {
    super(`request body exceeds ${limitBytes} bytes`);
    this.name = 'RequestBodyTooLargeError';
  }
}

/** Declared Content-Length, or null when absent/invalid (chunked bodies are counted while read). */
export function declaredContentLength(req: IncomingMessage): number | null {
  const raw = req.headers['content-length'];
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : null;
}

export function readBody(req: IncomingMessage, maxBytes: number = HTTP_LIMITS.jsonBodyMaxBytes): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = declaredContentLength(req);
    if (declared !== null && declared > maxBytes) {
      // Drain without buffering so the socket can still carry the 413 answer.
      req.resume();
      reject(new RequestBodyTooLargeError(maxBytes, declared));
      return;
    }
    const chunks: Buffer[] = [];
    let received = 0;
    let overflow = false;
    req.on('data', (c: Buffer) => {
      if (overflow) return;
      received += c.length;
      if (received > maxBytes) {
        overflow = true;
        chunks.length = 0;
        reject(new RequestBodyTooLargeError(maxBytes, received));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!overflow) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export function sessionFromReq(req: IncomingMessage): string {
  const h = req.headers['x-cqr-session'];
  if (typeof h === 'string' && h.trim()) return h.trim().slice(0, 64);
  return 'default';
}
