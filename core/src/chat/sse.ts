import type { ServerResponse } from 'node:http';
import { chatRunCanPublish, currentChatRun, stoppedRunNotice, type ChatRun } from './chat-runs.js';

const ssePings = new WeakMap<ServerResponse, ReturnType<typeof setInterval>>();

function clearSsePing(res: ServerResponse): void {
  const iv = ssePings.get(res);
  if (iv) {
    clearInterval(iv);
    ssePings.delete(res);
  }
}

/** Push buffered SSE frames (compression / proxy middleware) — P86 idle fetch flake. */
function flushSse(res: ServerResponse): void {
  const anyRes = res as ServerResponse & { flush?: () => void; flushHeaders?: () => void };
  try {
    if (typeof anyRes.flushHeaders === 'function' && !res.headersSent) anyRes.flushHeaders();
  } catch {
    /* ignore */
  }
  try {
    if (typeof anyRes.flush === 'function') anyRes.flush();
  } catch {
    /* ignore */
  }
}

export function initSse(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': ok\n\n');
  // Immediate ping so clients see traffic before the first LLM gap (P86 early idle).
  try {
    res.write(`data: ${JSON.stringify({ type: 'ping', t: Date.now() })}\n\n`);
    // Structured run state for the UI (redesign step 7): which run owns this stream and its clock.
    const run = currentChatRun();
    if (run) {
      res.write(`data: ${JSON.stringify({
        type: 'run_state',
        runId: run.runId,
        state: 'running',
        ...(run.clock ? { started_at: run.clock.startedAt, deadline_at: run.clock.deadlineAt } : {}),
      })}\n\n`);
    }
    flushSse(res);
  } catch {
    /* ignore */
  }
  // Comment + data ping frames keep the socket alive during long LLM/tool gaps (P86 fetch failed).
  // 8s beats common 15–30s idle proxies; tighter than prior 10s for long secretary turns.
  const iv = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      clearSsePing(res);
      return;
    }
    try {
      res.write(': ping\n\n');
      // Some clients/proxies ignore SSE comments — also send a data frame (P86 idle drop).
      res.write(`data: ${JSON.stringify({ type: 'ping', t: Date.now() })}\n\n`);
      flushSse(res);
    } catch {
      clearSsePing(res);
    }
  }, 8_000);
  ssePings.set(res, iv);
  res.on('close', () => clearSsePing(res));
}

export function sseEvent(res: ServerResponse, payload: unknown): void {
  if (res.destroyed || res.writableEnded || !chatRunCanPublish()) return;
  const run = currentChatRun();
  if (run && payload && typeof payload === 'object') {
    const event = payload as { type?: string; text?: string };
    if (typeof event.text === 'string') {
      if (event.type === 'token' || event.type === 'content_replace') {
        const hadBody = Boolean(run.partial.trim());
        run.partial = (event.type === 'token' ? run.partial + event.text : event.text).slice(-200_000);
        // A recent thought/tool checkpoint can still have an empty body. Persist the
        // first visible text before emitting it, then use the existing checkpoint cadence.
        run.checkpoint?.((!hadBody && Boolean(run.partial.trim())) || event.type === 'content_replace');
      }
    }
    payload = { ...payload, runId: run.runId };
  }
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  flushSse(res);
}

export function sseDone(res: ServerResponse): void {
  clearSsePing(res);
  if (!res.writableEnded) res.end();
}

/**
 * Terminal `stopped` event. A stopped run can no longer publish ordinary events, but its own
 * stream must still end with this one: otherwise a deadline / app-exit stop looks like a broken
 * connection to the UI. Carries the machine `stop_reason`; system stops add the reason text.
 */
export function sseStopped(
  res: ServerResponse,
  opts: { run?: ChatRun; partial?: string; usage?: { input_tokens: number; output_tokens: number } } = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  const run = opts.run ?? currentChatRun();
  const reason = run?.stopReason;
  const notice = reason === 'deadline' || reason === 'shutdown'
    ? stoppedRunNotice(reason, run?.clock ? run.clock.deadlineAt - run.clock.startedAt : undefined)
    : '';
  const partial = opts.partial?.trim() || notice || undefined;
  res.write(`data: ${JSON.stringify({
    type: 'stopped',
    ...(run ? { runId: run.runId } : {}),
    ...(reason ? { stop_reason: reason } : {}),
    ...(partial ? { partial } : {}),
    ...(opts.usage ? { usage: opts.usage } : {}),
  })}\n\n`);
  flushSse(res);
}
