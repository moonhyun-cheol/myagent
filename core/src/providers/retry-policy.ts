/**
 * One retry table for model HTTP calls on every wire path (B48, B51, B44).
 *
 * - Retry decisions use the HTTP status carried on the error, not message wording.
 *   Wording is only a fallback when an error carries no status (connection errors).
 * - In-call retries cover fast server answers (408/429/5xx/529). Timeouts and connection
 *   drops are not retried inside the call; the agent step / run layers own those (B44).
 * - Responses, Chat Completions and Messages share the same count, delays and wait cap.
 *   Once the in-call budget is spent the error is marked so outer layers do not multiply it.
 */

export const RETRYABLE_HTTP_STATUSES: readonly number[] = [408, 429, 500, 502, 503, 504, 529];
export const NON_RETRYABLE_HTTP_STATUSES: readonly number[] = [400, 401, 403, 404];

/** Upper bound for the summed waits of one call's retries. */
export const PROVIDER_RETRY_TOTAL_WAIT_CAP_MS = 300_000;
const MAX_SINGLE_DELAY_MS = 300_000;

const EXHAUSTED = Symbol.for('my-agent.providerRetriesExhausted');

/** Model HTTP failure with its status; message wording is unchanged per wire path. */
export class ProviderHttpError extends Error {
  /** Redacted, bounded provider explanation (B49); never part of `message`. */
  providerMessage?: string;

  constructor(readonly status: number, message: string, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}

export function isRetryableHttpStatus(status: number | undefined): boolean {
  return typeof status === 'number' && RETRYABLE_HTTP_STATUSES.includes(status);
}

function errorChain(err: unknown): Record<string | symbol, unknown>[] {
  const out: Record<string | symbol, unknown>[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur && typeof cur === 'object'; i += 1) {
    const rec = cur as Record<string | symbol, unknown>;
    out.push(rec);
    cur = rec.cause ?? rec.causeRaw;
  }
  return out;
}

const STATUS_IN_MESSAGE_RE = /(?:\b[A-Z]+_HTTP_|\bHTTP\s)(\d{3})\b|\b(?:OWUI_GATEWAY_TIMEOUT|UPSTREAM_HTML_ERROR) \((\d{3})\)/;

/** HTTP status carried by the error (or its cause); message wording only as a fallback. */
export function providerErrorStatus(err: unknown): number | undefined {
  for (const rec of errorChain(err)) {
    const status = rec.status;
    if (typeof status === 'number' && status >= 100 && status <= 599) return status;
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const m = STATUS_IN_MESSAGE_RE.exec(message);
  const parsed = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function providerRetryAfterMs(err: unknown): number | undefined {
  for (const rec of errorChain(err)) {
    if (typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs)) return rec.retryAfterMs;
  }
  return undefined;
}

export function markProviderRetriesExhausted<T>(err: T): T {
  if (err && typeof err === 'object' && !(EXHAUSTED in (err as object))) {
    try {
      Object.defineProperty(err, EXHAUSTED, { value: true, enumerable: false, configurable: true });
    } catch { /* frozen errors stay unmarked */ }
  }
  return err;
}

/** True when the call already spent its retry budget for this failure. */
export function providerRetriesExhausted(err: unknown): boolean {
  return errorChain(err).some((rec) => rec[EXHAUSTED] === true);
}

/** Retries per call (default 3, 0 disables, max 5). Honors the older Responses setting. */
export function providerRetryLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = String(env.MY_AGENT_PROVIDER_RETRIES ?? env.MY_AGENT_RESPONSES_RATE_LIMIT_RETRIES ?? '').trim();
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.min(5, Math.max(0, n)) : 3;
}

function envBase(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(String(raw ?? '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Wait before retry `attempt` (1-based). 429: 30 s, 60 s, 120 s or a larger Retry-After.
 * Other retryable statuses: 2 s, 4 s, 8 s or a larger Retry-After. Each wait ≤ 5 min.
 */
export function providerRetryDelayMs(
  attempt: number,
  status: number | undefined,
  retryAfterMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const base = status === 429
    ? envBase(env.MY_AGENT_RESPONSES_RATE_LIMIT_BASE_MS, 30_000)
    : envBase(env.MY_AGENT_PROVIDER_RETRY_BASE_MS, 2_000);
  const backoff = base * 2 ** Math.max(0, attempt - 1);
  return Math.min(MAX_SINGLE_DELAY_MS, Math.max(backoff, retryAfterMs ?? 0));
}

export function parseRetryAfterHeader(response: Pick<Response, 'headers'>): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortError = () => new DOMException('Aborted', 'AbortError');
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function providerRetryStatusText(status: number | undefined, delayMs: number, retry: number, limit: number): string {
  const sec = Math.round(delayMs / 1000);
  return status === 429
    ? `모델 요청 한도 초과 — ${sec}초 뒤 같은 요청 재시도 (${retry}/${limit})…`
    : `모델 서버 일시 오류(HTTP ${status ?? '?'}) — ${sec}초 뒤 같은 요청 재시도 (${retry}/${limit})…`;
}

export interface ProviderRetryOptions {
  signal?: AbortSignal;
  onRetryStatus?: (text: string) => void;
}

/**
 * Plan the next in-call retry for one failure: the wait, or null when the failure is not
 * retryable here or the count / wait budget is spent.
 */
export function planProviderRetry(
  status: number | undefined,
  retryAfterMs: number | undefined,
  retriesDone: number,
  waitedMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  if (!isRetryableHttpStatus(status)) return null;
  if (retriesDone >= providerRetryLimit(env)) return null;
  const delay = providerRetryDelayMs(retriesDone + 1, status, retryAfterMs, env);
  if (waitedMs + delay > PROVIDER_RETRY_TOTAL_WAIT_CAP_MS) return null;
  return delay;
}

/** Responses whose retryable status was already retried up to the in-call budget. */
const exhaustedResponses = new WeakSet<object>();

/**
 * Send one model HTTP request; re-send it while the server answers with a retryable status
 * (retry-policy table, shared count / waits). Thrown errors (timeouts, connection drops)
 * are not retried here (B44). Returns the last response; build its error with
 * `providerHttpErrorFor` so the status and the exhausted mark travel with the error.
 */
export async function fetchWithProviderRetry(
  doFetch: (attempt: number) => Promise<Response>,
  opts: ProviderRetryOptions = {},
): Promise<Response> {
  let waited = 0;
  for (let retry = 0; ; retry += 1) {
    const response = await doFetch(retry + 1);
    if (response.ok) return response;
    const delay = planProviderRetry(response.status, parseRetryAfterHeader(response), retry, waited);
    if (delay === null) {
      if (isRetryableHttpStatus(response.status)) exhaustedResponses.add(response);
      return response;
    }
    try { await response.body?.cancel(); } catch { /* discarded attempt */ }
    opts.onRetryStatus?.(providerRetryStatusText(response.status, delay, retry + 1, providerRetryLimit()));
    await abortableSleep(delay, opts.signal);
    waited += delay;
  }
}

/** Error for a failed model HTTP response: status, Retry-After and exhausted mark attached. */
export function providerHttpErrorFor(response: Pick<Response, 'status' | 'headers'>, message: string): ProviderHttpError {
  const error = new ProviderHttpError(response.status, message, parseRetryAfterHeader(response));
  if (exhaustedResponses.has(response as object)) markProviderRetriesExhausted(error);
  return error;
}

/**
 * Re-send one model call after a retryable failure that arrived before any output.
 * `statusOf` returns the retryable status (or undefined to stop). The final error is
 * marked exhausted when it was retryable, so outer layers do not retry it again.
 */
export async function withProviderRetry<T>(
  opts: ProviderRetryOptions | undefined,
  operation: (attempt: number) => Promise<T>,
  statusOf: (err: unknown) => number | undefined = providerErrorStatus,
): Promise<T> {
  let waited = 0;
  for (let retry = 0; ; retry += 1) {
    try {
      return await operation(retry + 1);
    } catch (error) {
      if (opts?.signal?.aborted) throw error;
      const status = statusOf(error);
      const delay = planProviderRetry(status, providerRetryAfterMs(error), retry, waited);
      if (delay === null) {
        if (isRetryableHttpStatus(status)) markProviderRetriesExhausted(error);
        throw error;
      }
      opts?.onRetryStatus?.(providerRetryStatusText(status, delay, retry + 1, providerRetryLimit()));
      await abortableSleep(delay, opts?.signal);
      waited += delay;
    }
  }
}
