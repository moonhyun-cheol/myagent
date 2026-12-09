import { agentToolOutputOk } from './agent-tool-result.js';
import { SESSION_LIMITS } from '../runtime/limits-ledger.js';

/**
 * Per-row display output cap (characters). Live rows, pending partial lines and imported
 * rows share it. Past the cap the head is dropped and the most recent output is kept.
 */
export const MAX_TOOL_ACTIVITY_OUTPUT_CHARS: number = SESSION_LIMITS.toolActivityOutputChars;

const DROPPED_MARKER_RE = /^\[앞부분 ([\d,]+)자 생략 · 최근 출력만 표시\]\n/;

export function toolActivityDroppedMarker(dropped: number): string {
  return `[앞부분 ${dropped.toLocaleString('en-US')}자 생략 · 최근 출력만 표시]\n`;
}

/** Split an existing leading drop marker off a stored output (imported rows). */
function splitDroppedMarker(text: string): { dropped: number; body: string } {
  const m = DROPPED_MARKER_RE.exec(text);
  if (!m) return { dropped: 0, body: text };
  return { dropped: Number(m[1].replace(/,/g, '')) || 0, body: text.slice(m[0].length) };
}

/** Keep the newest `limit` chars; start on a line boundary when one is close. */
function keepTail(body: string, limit: number): { body: string; dropped: number } {
  if (body.length <= limit) return { body, dropped: 0 };
  let cut = body.length - limit;
  const nl = body.indexOf('\n', cut);
  if (nl >= 0 && nl - cut < 2_000) cut = nl + 1;
  return { body: body.slice(cut), dropped: cut };
}

const REDACT_PIECE_CHARS = 4_000;
const REDACT_BOUNDARY_RE = /[\s,;&"'`]/;

/**
 * redactActivity on bounded pieces. The key=value rule backtracks quadratically on a long
 * run of word characters, so a multi-MB line without spaces would stall the event loop.
 * Pieces end on a separator when one is near, so `key=value` pairs and tokens stay whole;
 * only a separator-free run longer than a piece is hard-cut (no key=value can live there).
 */
export function redactActivityBounded(text: string, secrets: readonly string[] = secretEnvValues()): string {
  // Enumerating process.env is a native call per variable; callers streaming many chunks pass
  // the values once (B19). Pieces share the same list.
  if (text.length <= REDACT_PIECE_CHARS * 2) return redactActivity(text, secrets);
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + REDACT_PIECE_CHARS);
    if (end < text.length) {
      for (let i = end; i > start + REDACT_PIECE_CHARS / 2; i--) {
        if (REDACT_BOUNDARY_RE.test(text[i - 1]!)) { end = i; break; }
      }
    }
    out.push(redactActivity(text.slice(start, end), secrets));
    start = end;
  }
  return out.join('');
}

/**
 * Clip stored/imported output to the recent part. `redact` runs on a bounded window
 * (2× limit) so a secret cut at the window edge is dropped with the head, not kept half-masked.
 */
export function clipToolActivityOutput(
  raw: string,
  redact: (text: string) => string = redactActivityBounded,
  limit = MAX_TOOL_ACTIVITY_OUTPUT_CHARS,
): { output: string; truncated: boolean } {
  const { dropped: prior, body } = splitDroppedMarker(raw);
  const windowStart = Math.max(0, body.length - limit * 2);
  let redacted = redact(body.slice(windowStart));
  let lead = 0;
  if (windowStart > 0) {
    // The window may start inside a token; drop that partial line/token.
    const nl = redacted.indexOf('\n');
    lead = nl >= 0 && nl < 2_000 ? nl + 1 : redacted.search(/\s/) + 1;
    redacted = redacted.slice(lead);
  }
  const tail = keepTail(redacted, limit);
  const dropped = prior + windowStart + lead + tail.dropped;
  return {
    output: dropped > 0 ? `${toolActivityDroppedMarker(dropped)}${tail.body}` : tail.body,
    truncated: dropped > 0,
  };
}

export interface ToolActivity {
  id: string;
  /** Stable id shared by every tool call returned by the same model response. */
  activityGroupId?: string;
  tool: string;
  target: string;
  state: 'running' | 'success' | 'failed' | 'cancelled';
  cancelSessionId?: string;
  cancelRequested?: boolean;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  lastOutputAt?: number;
  output: string;
  truncated: boolean;
  exitCode?: number | null;
  /** failed only: command ran and exited non-zero vs. the tool call itself failed. */
  failureKind?: 'command_failed' | 'call_failed';
}


/** Values of secret-looking environment variables (name has token/secret/password/api key/credential). */
function secretEnvValues(): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (/(?:token|secret|password|api_?key|credential)/i.test(key) && value && value.length >= 4) values.push(value);
  }
  return values;
}

/** Display-only redaction. Never rewrite tool evidence or commands being executed. */
export function redactActivity(text: string, secrets: readonly string[] = secretEnvValues()): string {
  let clean = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  for (const value of secrets) {
    if (clean.includes(value)) clean = clean.split(value).join('[REDACTED]');
  }
  clean = clean
    .replace(/-----BEGIN[\s\S]*?(?:PRIVATE KEY-----[\s\S]*?(?:-----END[^\n]*|$))/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, '$1 [REDACTED]');
  // The key=value rule can only match text containing one of its keywords. Checking first
  // skips its quadratic backtracking on long word runs (e.g. 1,000 'x' per line) (B19).
  if (/(?:token|secret|password|api[_-]?key|credential)/i.test(clean)) {
    clean = clean.replace(/((?:["']?(?:[\w-]*(?:token|secret|password|api[_-]?key|credential)[\w-]*)["']?)\s*(?:=|:|\s)\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&}]+)/gi, '$1[REDACTED]');
  }
  return clean.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
}

/** Remote command line: `[server_id] <cwd> $ <command>` so the log shows where it ran. */
function sshActivityTarget(args: Record<string, unknown>): string {
  const part = (key: string) => (typeof args[key] === 'string' ? (args[key] as string).trim() : '');
  const cwd = part('cwd');
  return `[${part('server_id') || '?'}]${cwd ? ` ${cwd}` : ''} $ ${part('command')}`;
}

/** Full redacted snapshots make duplicate SSE deliveries idempotent without discarding output. */
export function createToolActivity(
  id: string, tool: string, args: Record<string, unknown>,
  emit?: (row: ToolActivity) => void,
  cancelSessionId?: string,
  activityGroupId?: string,
) {
  const target = tool === 'ssh_exec'
    ? sshActivityTarget(args)
    : ['command', 'path', 'query', 'url'].map((key) => args[key]).find((v) => typeof v === 'string') ?? '';
  const row: ToolActivity = {
    id, ...(activityGroupId ? { activityGroupId } : {}),
    tool, target: redactActivity(String(target)).slice(0, 600), state: 'running',
    startedAt: Date.now(), updatedAt: Date.now(), output: '', truncated: false, cancelSessionId,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const pending = { stdout: '', stderr: '' };
  const privateKey = { stdout: false, stderr: false };
  const limit = MAX_TOOL_ACTIVITY_OUTPUT_CHARS;
  // One env enumeration per row, not per stdout chunk (a pipe can deliver 1 KB chunks) (B19).
  const secrets = secretEnvValues();
  // Redacted output kept so far, and how many leading chars were dropped (B19).
  let body = '';
  let dropped = 0;
  const trimBody = () => {
    const tail = keepTail(body, limit);
    body = tail.body;
    dropped += tail.dropped;
  };
  const publish = () => {
    timer = undefined;
    if (body.length > limit) trimBody();
    row.output = dropped > 0 ? `${toolActivityDroppedMarker(dropped)}${body}` : body;
    row.truncated = dropped > 0;
    row.updatedAt = Date.now();
    try { emit?.({ ...row }); } catch { /* observer cannot fail execution */ }
  };
  const append = (stream: 'stdout' | 'stderr', text: string) => {
    if (/-----BEGIN .*PRIVATE KEY/.test(text)) privateKey[stream] = true;
    if (privateKey[stream]) {
      if (/-----END .*PRIVATE KEY/.test(text)) privateKey[stream] = false;
      text = '[REDACTED PRIVATE KEY]\n';
    }
    // Only the newest `limit` chars of one line can ever be shown; drop the rest unredacted.
    if (text.length > limit) {
      dropped += text.length - limit;
      text = text.slice(-limit);
      const ws = text.search(/\s/);
      if (ws > 0 && ws < 2_000) { dropped += ws + 1; text = text.slice(ws + 1); }
    }
    const chunk = `${stream === 'stderr' ? '[stderr] ' : ''}${redactActivityBounded(text, secrets)}`;
    body += chunk;
    // Amortized: trim to the cap only after doubling, and always before publishing.
    if (body.length > limit * 2) trimBody();
    if (!timer) timer = setTimeout(publish, 120);
  };
  /**
   * A line still open past the cap: only its newest `limit` chars can be shown, so the head
   * is counted as dropped without being redacted or stored. A private-key marker in the head
   * still switches masking on for the rest of the stream.
   */
  const trimOversizedPending = (stream: 'stdout' | 'stderr') => {
    const text = pending[stream];
    const cut = text.length - limit;
    if (cut <= 0) return;
    if (/-----BEGIN .*PRIVATE KEY/.test(text.slice(0, cut + 64))) privateKey[stream] = true;
    dropped += cut;
    pending[stream] = text.slice(cut);
  };
  publish();
  return {
    requestCancel() {
      if (closed) return;
      row.cancelRequested = true;
      if (timer) clearTimeout(timer);
      publish();
    },
    output(stream: 'stdout' | 'stderr', chunk: string) {
      if (closed) return;
      row.lastOutputAt = Date.now();
      // Buffer complete lines so secrets split across process chunks never leak.
      for (const part of chunk.split(/(?<=\n)/)) {
        if (!part) continue;
        pending[stream] += part;
        if (part.endsWith('\n')) {
          append(stream, pending[stream]);
          pending[stream] = '';
        } else if (pending[stream].length > limit) {
          trimOversizedPending(stream);
        }
      }
      if (!timer) timer = setTimeout(publish, 120);
    },
    finish(output: string, cancelled = false) {
      if (closed) return;
      closed = true;
      for (const stream of ['stdout', 'stderr'] as const) {
        if (pending[stream]) append(stream, pending[stream]);
      }
      let result: Record<string, unknown> = {};
      try { result = JSON.parse(output); } catch { /* plain-text tool result */ }
      row.state = result.termination_unconfirmed === true ? 'failed'
        : cancelled || result.cancelled === true ? 'cancelled'
        : !agentToolOutputOk(output) || result.skipped === true ? 'failed' : 'success';
      if (typeof result.exit_code === 'number' || result.exit_code === null) row.exitCode = result.exit_code;
      if (row.state === 'failed') {
        row.failureKind = result.failure_kind === 'command_failed' ? 'command_failed' : 'call_failed';
      }
      row.finishedAt = Date.now();
      if (timer) clearTimeout(timer);
      publish();
    },
  };
}
