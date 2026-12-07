/**
 * Stream stall detection for model responses.
 *
 * This is a per-read limit, separate from the provider request deadline. That deadline is
 * per attempt, not a cap on the whole turn or on retries. An idle read is cancelled with
 * STREAM_IDLE_TIMEOUT and is treated as a retryable infrastructure timeout by the agent.
 *
 * Any bytes reset the window, including SSE keep-alive comments (OpenRouter sends
 * `: OPENROUTER PROCESSING` while a model is thinking). Before the first output delta the
 * window is longer, because some providers stay silent while reasoning without a summary.
 */
import { PROVIDER_LIMITS, streamIdleTimeout } from '../runtime/limits-ledger.js';

export const STREAM_IDLE_TIMEOUT_MS = PROVIDER_LIMITS.streamIdleTimeoutMs;
export const STREAM_FIRST_OUTPUT_IDLE_TIMEOUT_MS = PROVIDER_LIMITS.streamFirstOutputIdleTimeoutMs;

export class StreamIdleTimeoutError extends Error {
  readonly idleMs: number;
  constructor(idleMs: number) {
    super(`STREAM_IDLE_TIMEOUT: no data from the model for ${Math.round(idleMs / 1000)}s`);
    this.name = 'StreamIdleTimeoutError';
    this.idleMs = idleMs;
  }
}

/** Idle window for the current read: longer until the first output delta has arrived. */
export function resolveStreamIdleTimeoutMs(sawOutput: boolean, env: NodeJS.ProcessEnv = process.env): number {
  return streamIdleTimeout(sawOutput, env);
}

/** reader.read() that rejects with StreamIdleTimeoutError (and cancels the stream) after idleMs of silence. */
export async function readWithIdleTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  idleMs: number,
): Promise<ReadableStreamReadResult<T>> {
  if (!(idleMs > 0)) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const idle = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new StreamIdleTimeoutError(idleMs);
      // Reject before cancelling: cancel() settles the pending read as done, which would win the race.
      reject(error);
      reader.cancel(error).catch(() => { /* already closed */ });
    }, idleMs);
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
