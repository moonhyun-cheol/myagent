/**
 * Model request deadline (B45) and product-defined fetch waits (B37).
 *
 * B45: `AbortSignal.any([signal, AbortSignal.timeout(ms)])` loses the timeout on node
 * v22.15.0 once the combined source is garbage-collected, so a request that only receives
 * keep-alive bytes never ends. Here the deadline is a plain timer that strongly holds its
 * AbortController, merged with the caller's stop signal by an explicit listener.
 *
 * B37: Node's fetch (undici) also cuts headers / body gaps at its own ~300 s defaults,
 * which no product setting controlled. Requests now carry a dispatcher whose waits come
 * from product values: headers within the request deadline (stream requests: within the
 * first-output window), body gaps within the first-output window.
 */
import { resolveStreamIdleTimeoutMs } from './stream-idle.js';

export interface RequestDeadline {
  signal: AbortSignal;
  /** Clear the timer and detach from the caller's signal. Idempotent. */
  dispose(): void;
}

/** Same reason object `AbortSignal.timeout` uses, so downstream classification is unchanged. */
function timeoutReason(): DOMException {
  return new DOMException('The operation was aborted due to timeout', 'TimeoutError');
}

export function createRequestDeadline(userSignal: AbortSignal | undefined, timeoutMs: number): RequestDeadline {
  const controller = new AbortController();
  let disposed = false;
  const onUserAbort = () => {
    controller.abort(userSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
    dispose();
  };
  const timer = setTimeout(() => {
    controller.abort(timeoutReason());
    dispose();
  }, Math.max(1, timeoutMs));
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    userSignal?.removeEventListener('abort', onUserAbort);
  }
  if (userSignal?.aborted) onUserAbort();
  else userSignal?.addEventListener('abort', onUserAbort, { once: true });
  return { signal: controller.signal, dispose };
}

/** Keep the deadline alive until the response body ends, errors, or is cancelled. */
function disposeWhenBodyEnds(response: Response, dispose: () => void): Response {
  if (!response.body) {
    dispose();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          dispose();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        dispose();
        controller.error(error);
      }
    },
    cancel(reason) {
      dispose();
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

const DISPATCHER_KEY = Symbol.for('undici.globalDispatcher.1');
type DispatcherCtor = new (opts: { headersTimeout: number; bodyTimeout: number }) => object;
let dispatcherCtor: DispatcherCtor | null | undefined;
const dispatchers = new Map<string, object>();

/**
 * Node's built-in fetch creates its global undici Agent lazily; a `data:` fetch creates it
 * without network access. Its constructor builds agents with product waits. Unavailable on
 * other runtimes, in which case requests keep the runtime defaults.
 */
async function resolveDispatcherCtor(): Promise<DispatcherCtor | null> {
  if (dispatcherCtor !== undefined) return dispatcherCtor;
  try {
    if (!(globalThis as Record<symbol, unknown>)[DISPATCHER_KEY]) await (await fetch('data:,')).arrayBuffer();
    const current = (globalThis as Record<symbol, unknown>)[DISPATCHER_KEY] as { constructor?: unknown } | undefined;
    const ctor = current?.constructor;
    dispatcherCtor = typeof ctor === 'function' && ctor !== Object ? ctor as DispatcherCtor : null;
  } catch {
    dispatcherCtor = null;
  }
  return dispatcherCtor;
}

/** Product waits for one request (ms). Exported for verification. */
export function providerFetchWaits(timeoutMs: number, stream: boolean, env: NodeJS.ProcessEnv = process.env): {
  headersTimeout: number;
  bodyTimeout: number;
} {
  const firstOutput = resolveStreamIdleTimeoutMs(false, env) || timeoutMs;
  // Slack keeps the product deadline (a TimeoutError) the one that fires when values tie.
  const slack = 5_000;
  return {
    headersTimeout: (stream ? Math.min(timeoutMs, firstOutput) : timeoutMs) + slack,
    bodyTimeout: firstOutput + slack,
  };
}

async function providerDispatcher(timeoutMs: number, stream: boolean): Promise<object | undefined> {
  const Ctor = await resolveDispatcherCtor();
  if (!Ctor) return undefined;
  const waits = providerFetchWaits(timeoutMs, stream);
  const key = `${waits.headersTimeout}:${waits.bodyTimeout}`;
  let dispatcher = dispatchers.get(key);
  if (!dispatcher) {
    try {
      dispatcher = new Ctor(waits);
      dispatchers.set(key, dispatcher);
    } catch {
      return undefined;
    }
  }
  return dispatcher;
}

function requestIsStream(init: RequestInit): boolean {
  if (typeof init.body !== 'string' || !init.body.includes('"stream"')) return false;
  try {
    return (JSON.parse(init.body) as { stream?: unknown }).stream === true;
  } catch {
    return false;
  }
}

/**
 * Run one model HTTP request under the product deadline. `doFetch` receives the init to
 * send (signal + dispatcher). The deadline stays active until the body is fully read.
 */
export async function fetchWithDeadline(
  init: RequestInit,
  opts: { signal?: AbortSignal; timeoutMs: number },
  doFetch: (init: RequestInit) => Promise<Response>,
): Promise<Response> {
  const deadline = createRequestDeadline(opts.signal, opts.timeoutMs);
  let response: Response;
  try {
    const dispatcher = await providerDispatcher(opts.timeoutMs, requestIsStream(init));
    response = await doFetch({ ...init, signal: deadline.signal, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
  } catch (error) {
    deadline.dispose();
    throw error;
  }
  return disposeWhenBodyEnds(response, deadline.dispose);
}
