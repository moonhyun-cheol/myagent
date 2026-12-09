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
  if (!chatRunCanPublish()) return;
  const run = currentChatRun();
  // N7: the run outlives the screen's connection. Its draft, last status and open approval card
  // are kept even when nobody is listening, so a reopened view (GET /sessions/:id) sees them.
  if (run && payload && typeof payload === 'object') {
    const event = payload as { type?: string; text?: string; reset?: boolean };
    if (typeof event.text === 'string') {
      if (event.type === 'token' || event.type === 'content_replace') {
        const hadBody = Boolean(run.partial.trim());
        // `reset`: a new agent step's text replaces the previous step's (same as the screen).
        const replace = event.type === 'content_replace' || event.reset === true;
        run.partial = (replace ? event.text : run.partial + event.text).slice(-200_000);
        // A recent thought/tool checkpoint can still have an empty body. Persist the
        // first visible text before emitting it, then use the existing checkpoint cadence.
        run.checkpoint?.((!hadBody && Boolean(run.partial.trim())) || event.type === 'content_replace');
      } else if (event.type === 'status' && event.text.trim()) {
        run.lastStatus = event.text.trim().slice(0, 300);
      }
    }
    if (event.type === 'tool_approval') rememberPendingApproval(run, payload as Record<string, unknown>);
    payload = { ...payload, runId: run.runId };
  }
  if (res.destroyed || res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
  flushSse(res);
}

function rememberPendingApproval(run: ChatRun, card: Record<string, unknown>): void {
  if (typeof card.id !== 'string') return;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const timeoutMs = typeof card.timeout_ms === 'number' && card.timeout_ms > 0 ? card.timeout_ms : 0;
  run.pendingApproval = {
    id: card.id,
    tool: str(card.tool) ?? 'tool',
    summary: (str(card.summary) ?? str(card.tool) ?? '').slice(0, 2_000),
    ...(str(card.kind) ? { kind: str(card.kind) } : {}),
    ...(typeof card.danger === 'boolean' ? { danger: card.danger } : {}),
    ...(str(card.access) ? { access: str(card.access) } : {}),
    ...(Array.isArray(card.targets) ? { targets: card.targets.map((t) => String(t ?? '')).filter(Boolean).slice(0, 10) } : {}),
    ...(str(card.expires) ? { expires: str(card.expires) } : {}),
    ...(str(card.budget_trigger) ? { budget_trigger: str(card.budget_trigger) } : {}),
    ...(str(card.session_title) ? { session_title: str(card.session_title) } : {}),
    ...(timeoutMs ? { timeout_ms: timeoutMs } : {}),
    expires_at: Date.now() + (timeoutMs || 5 * 60_000),
  };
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
