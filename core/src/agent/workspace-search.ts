/**
 * Continue-inspired workspace search: prefer ripgrep when available,
 * else a lightweight in-memory token index (FTS-like) with substring fallback.
 */
import { spawnSync } from 'node:child_process';
import { opendir } from 'node:fs/promises';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveDevWorkspaceReadPath } from '../security/dev-workspace-guard.js';
import { currentToolSignal, spawnToolProcess, yieldToEventLoop } from './tool-process.js';

/** Literal basename lookup. Never read file bodies or follow directory links. */
export async function searchWorkspaceNames(root: string, rel: string, query: string,
  target: 'file_name' | 'folder_name', signal?: AbortSignal) {
  const base = resolveDevWorkspaceReadPath(root, rel);
  const needle = query.toLowerCase();
  const pending = [base];
  const hits: string[] = [];
  const skipped = { excluded: 0, links: 0, inaccessible: 0 };
  const deadline = Date.now() + SEARCH_WALK_TIME_LIMIT_MS;
  let scanned = 0;
  let stop: 'timeout' | 'hit_limit' | 'entry_limit' | null = null;
  function check() {
    if (signal?.aborted) throw new SearchAbortedError();
    if (Date.now() >= deadline) stop = 'timeout';
    else if (scanned >= INDEX_MAX_ENTRIES) stop = 'entry_limit';
    return stop !== null;
  }
  while (pending.length && !check()) {
    const dir = pending.pop()!;
    try {
      for await (const entry of await opendir(dir)) {
        if (check()) break;
        scanned++;
        if (entry.isSymbolicLink()) { skipped.links++; continue; }
        if (skipWalkEntry(entry.name)) { skipped.excluded++; continue; }
        const full = path.join(dir, entry.name);
        const folder = entry.isDirectory();
        const match = (target === 'folder_name' ? folder : entry.isFile()) && entry.name.toLowerCase().includes(needle);
        if (!folder && !match) continue;
        try { resolveDevWorkspaceReadPath(root, full); }
        catch { skipped.inaccessible++; continue; }
        if (folder) pending.push(full);
        if (!match) continue;
        hits.push(path.isAbsolute(rel.trim()) ? full : path.relative(root, full));
        if (hits.length >= MAX_HITS) { stop = 'hit_limit'; break; }
      }
    } catch (error) {
      if (error instanceof SearchAbortedError || dir === base) throw error;
      skipped.inaccessible++;
    }
    if (stop) break;
  }
  return { target, path: rel, partial: !!stop || Object.values(skipped).some(Boolean), stop, skipped, scanned, hits };
}

const MAX_HITS = 50;
const MAX_READ_BYTES = 200_000;
/** Token index stops after this many indexed lines; past it the index is partial (B15). */
const INDEX_MAX_ENTRIES = 20_000;
/** Wall-clock cap for one fallback traversal (no ripgrep); past it results are partial (B16). */
export const SEARCH_WALK_TIME_LIMIT_MS = TOOL_LIMITS.searchWalkTimeLimitMs;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  'coverage',
  '.cache',
]);

/**
 * Single traversal rule shared by the token index and the full walk (B16):
 * skip build/vendor folders and dot entries (.git, .tmp, …) except `.env`.
 * An explicit start path inside such a folder is still searched.
 */
function skipWalkEntry(name: string): boolean {
  return SKIP_DIRS.has(name) || (name.startsWith('.') && name !== '.env');
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
  score?: number;
}

export interface SearchOptions {
  path?: string;
  maxHits?: number;
  /** Prefer regex when true (ripgrep -e). Default: literal substring / FTS tokens. */
  regex?: boolean;
  /**
   * When the token index is partial and results are short, fill them with a timed full
   * walk (B15). Off by default so automatic prompt hints never pay for a walk.
   */
  fillFromWalk?: boolean;
  /** Override SEARCH_WALK_TIME_LIMIT_MS (tests). */
  walkTimeLimitMs?: number;
}

/** Completeness flags for one search; absent flags mean the search was complete. */
export interface SearchStatus {
  /** Token index hit its line cap; a full walk was used to fill missing results. */
  indexPartial?: boolean;
  /** The fallback walk stopped at SEARCH_WALK_TIME_LIMIT_MS before visiting every file. */
  walkTimedOut?: boolean;
}

export class SearchPatternError extends Error {
  readonly code = 'INVALID_REGEX';
  constructor(message: string) {
    super(message);
    this.name = 'SearchPatternError';
  }
}

/** The async search was stopped by its AbortSignal (step 4). */
export class SearchAbortedError extends Error {
  readonly code = 'SEARCH_ABORTED';
  constructor() {
    super('search stopped');
    this.name = 'SearchAbortedError';
  }
}

export interface AsyncSearchOptions extends SearchOptions {
  /** Stop signal; defaults to the current tool's signal. */
  signal?: AbortSignal;
}

/** Async walks give the event loop a turn at least this often. */
const WALK_YIELD_EVERY_MS = 15;

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function hasRipgrep(): boolean {
  try {
    const r = spawnSync('rg', ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: TOOL_LIMITS.ripgrepProbeTimeoutMs,
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

let rgAvailable: boolean | null = null;

function ripgrepAvailable(): boolean {
  if (rgAvailable === null) rgAvailable = hasRipgrep();
  return rgAvailable;
}

async function ripgrepAvailableAsync(signal?: AbortSignal): Promise<boolean> {
  if (rgAvailable === null) {
    const r = await spawnToolProcess('rg', ['--version'], { timeoutMs: TOOL_LIMITS.ripgrepProbeTimeoutMs, signal });
    if (r.aborted) throw new SearchAbortedError();
    rgAvailable = r.status === 0;
  }
  return rgAvailable;
}

function ripgrepArgs(query: string, absRoot: string, maxHits: number, regex: boolean): string[] {
  const args = [
    '--json',
    '--max-count',
    String(maxHits),
    '--glob',
    '!node_modules',
    '--glob',
    '!.git',
    '--glob',
    '!.venv',
    '--glob',
    '!dist',
    '--glob',
    '!build',
    '--glob',
    '!.next',
    '-i',
  ];
  if (!regex) args.push('-F');
  args.push('--', query, absRoot);
  return args;
}

const RG_MAX_BUFFER = 4 * 1024 * 1024;

function searchWithRipgrep(
  workspaceRoot: string,
  query: string,
  relDir: string,
  maxHits: number,
  regex: boolean,
): SearchHit[] | null {
  if (!ripgrepAvailable()) return null;
  let absRoot: string;
  try {
    absRoot = resolveDevWorkspaceReadPath(workspaceRoot, relDir);
  } catch {
    return null;
  }
  const r = spawnSync('rg', ripgrepArgs(query, absRoot, maxHits, regex), {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: RG_MAX_BUFFER,
    timeout: TOOL_LIMITS.ripgrepSearchTimeoutMs,
  });
  // rg exits 1 when no matches
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  return parseRipgrepJson(workspaceRoot, r.stdout || '', maxHits);
}

async function searchWithRipgrepAsync(
  workspaceRoot: string,
  query: string,
  relDir: string,
  maxHits: number,
  regex: boolean,
  signal?: AbortSignal,
): Promise<SearchHit[] | null> {
  if (!(await ripgrepAvailableAsync(signal))) return null;
  let absRoot: string;
  try {
    absRoot = resolveDevWorkspaceReadPath(workspaceRoot, relDir);
  } catch {
    return null;
  }
  const r = await spawnToolProcess('rg', ripgrepArgs(query, absRoot, maxHits, regex), {
    maxBuffer: RG_MAX_BUFFER,
    timeoutMs: TOOL_LIMITS.ripgrepSearchTimeoutMs,
    signal,
  });
  if (r.aborted) throw new SearchAbortedError();
  // rg exits 1 when no matches
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;
  return parseRipgrepJson(workspaceRoot, r.stdout || '', maxHits);
}

function parseRipgrepJson(workspaceRoot: string, stdout: string, maxHits: number): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || hits.length >= maxHits) break;
    try {
      const row = JSON.parse(line) as {
        type?: string;
        data?: {
          path?: { text?: string };
          line_number?: number;
          lines?: { text?: string };
        };
      };
      if (row.type !== 'match' || !row.data) continue;
      const abs = row.data.path?.text;
      if (!abs) continue;
      const rel = toPosix(path.relative(workspaceRoot, abs));
      hits.push({
        path: rel,
        line: row.data.line_number ?? 0,
        text: (row.data.lines?.text ?? '').trim().slice(0, 240),
        score: 1,
      });
    } catch {
      /* skip bad json line */
    }
  }
  return hits;
}

/** Simple inverted index cache per workspace root. */
type IndexEntry = { path: string; line: number; text: string; tokens: Set<string> };
type WorkspaceIndex = {
  builtAt: number;
  entries: IndexEntry[];
  byToken: Map<string, number[]>;
  partial: boolean;
};

const indexCache = new Map<string, WorkspaceIndex>();
const INDEX_TTL_MS = 60_000;

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_\uac00-\ud7a3]{2,}/g) ?? []).slice(0, 40);
}

type WalkFile = { relFile: string; lines: string[] };
type WalkVisit = (relFile: string, lines: string[]) => boolean;

/**
 * Depth-first traversal over readable text files under `relDir` using the shared skip rule.
 * Same visit order and per-node deadline check as the former recursive walk; written as a
 * generator so the async variant can give the event loop a turn between nodes (step 4).
 * Yields `undefined` once per visited node and a WalkFile for each readable text file.
 */
function* walkNodes(
  workspaceRoot: string,
  relDir: string,
  deadline: number,
  out: { timedOut: boolean },
): Generator<WalkFile | undefined> {
  const stack = [relDir];
  while (stack.length) {
    const rel = stack.pop()!;
    if (Date.now() > deadline) {
      out.timedOut = true;
      return;
    }
    yield undefined;
    let abs: string;
    try {
      abs = resolveDevWorkspaceReadPath(workspaceRoot, rel);
    } catch {
      continue;
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isFile()) {
      if (st.size > MAX_READ_BYTES) continue;
      let text: string;
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      // Skip obvious binaries
      if (text.includes('\0')) continue;
      yield { relFile: toPosix(path.relative(workspaceRoot, abs)), lines: text.split(/\r?\n/) };
      continue;
    }
    if (!st.isDirectory()) continue;
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      continue;
    }
    // Push in reverse so the first name is visited first (recursive order).
    for (let i = names.length - 1; i >= 0; i--) {
      const name = names[i];
      if (skipWalkEntry(name)) continue;
      stack.push(rel === '.' ? name : path.join(rel, name));
    }
  }
}

/** Synchronous walk. `visit` returns true to stop. Returns timedOut when `deadline` passed first. */
function walkWorkspaceFiles(
  workspaceRoot: string,
  relDir: string,
  deadline: number,
  visit: WalkVisit,
): { timedOut: boolean } {
  const out = { timedOut: false };
  for (const node of walkNodes(workspaceRoot, relDir, deadline, out)) {
    if (node && visit(node.relFile, node.lines)) break;
  }
  return out;
}

/** Same walk, but yields to the event loop every few ms and stops on `signal` (step 4). */
async function walkWorkspaceFilesAsync(
  workspaceRoot: string,
  relDir: string,
  deadline: number,
  visit: WalkVisit,
  signal?: AbortSignal,
): Promise<{ timedOut: boolean }> {
  const out = { timedOut: false };
  let lastYield = Date.now();
  for (const node of walkNodes(workspaceRoot, relDir, deadline, out)) {
    if (node && visit(node.relFile, node.lines)) break;
    if (Date.now() - lastYield >= WALK_YIELD_EVERY_MS) {
      await yieldToEventLoop();
      lastYield = Date.now();
    }
    if (signal?.aborted) throw new SearchAbortedError();
  }
  return out;
}

function indexKey(workspaceRoot: string, relDir: string): string {
  return `${path.resolve(workspaceRoot)}::${relDir}`;
}

function cachedIndex(key: string): WorkspaceIndex | undefined {
  const cached = indexCache.get(key);
  return cached && Date.now() - cached.builtAt < INDEX_TTL_MS ? cached : undefined;
}

/** Index builder state shared by the sync and async builds. */
function createIndexBuilder(): { visit: WalkVisit; done: () => WorkspaceIndex } {
  const entries: IndexEntry[] = [];
  const byToken = new Map<string, number[]>();
  let partial = false;
  const visit: WalkVisit = (relFile, lines) => {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      const tokens = new Set(tokenize(line));
      if (!tokens.size) continue;
      if (entries.length >= INDEX_MAX_ENTRIES) {
        partial = true;
        return true;
      }
      const idx = entries.length;
      entries.push({
        path: relFile,
        line: i + 1,
        text: line.trim().slice(0, 240),
        tokens,
      });
      for (const t of tokens) {
        const list = byToken.get(t);
        if (list) list.push(idx);
        else byToken.set(t, [idx]);
      }
    }
    return false;
  };
  return { visit, done: () => ({ builtAt: Date.now(), entries, byToken, partial }) };
}

function buildIndex(workspaceRoot: string, relDir: string): WorkspaceIndex {
  const key = indexKey(workspaceRoot, relDir);
  const cached = cachedIndex(key);
  if (cached) return cached;
  const builder = createIndexBuilder();
  walkWorkspaceFiles(workspaceRoot, relDir, Number.POSITIVE_INFINITY, builder.visit);
  const built = builder.done();
  indexCache.set(key, built);
  return built;
}

async function buildIndexAsync(workspaceRoot: string, relDir: string, signal?: AbortSignal): Promise<WorkspaceIndex> {
  const key = indexKey(workspaceRoot, relDir);
  const cached = cachedIndex(key);
  if (cached) return cached;
  const builder = createIndexBuilder();
  // An aborted build throws before caching, so no partial index is ever stored.
  await walkWorkspaceFilesAsync(workspaceRoot, relDir, Number.POSITIVE_INFINITY, builder.visit, signal);
  const built = builder.done();
  indexCache.set(key, built);
  return built;
}

function rankFts(index: WorkspaceIndex, query: string, maxHits: number): { hits: SearchHit[]; indexPartial: boolean } {
  const qTokens = tokenize(query);
  const needle = query.toLowerCase().trim();
  const scores = new Map<number, number>();

  if (qTokens.length) {
    for (const t of qTokens) {
      const idxs = index.byToken.get(t);
      if (!idxs) continue;
      for (const i of idxs) {
        scores.set(i, (scores.get(i) ?? 0) + 1);
      }
    }
  }

  // Also boost exact substring matches
  for (let i = 0; i < index.entries.length; i++) {
    const e = index.entries[i];
    if (e.text.toLowerCase().includes(needle)) {
      scores.set(i, (scores.get(i) ?? 0) + 3);
    }
  }

  const ranked = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, maxHits);

  const hits = ranked.map(([i, score]) => {
    const e = index.entries[i];
    return { path: e.path, line: e.line, text: e.text, score };
  });
  return { hits, indexPartial: index.partial };
}

function searchWithFts(
  workspaceRoot: string,
  query: string,
  relDir: string,
  maxHits: number,
): { hits: SearchHit[]; indexPartial: boolean } {
  if (!query.toLowerCase().trim()) return { hits: [], indexPartial: false };
  return rankFts(buildIndex(workspaceRoot, relDir), query, maxHits);
}

async function searchWithFtsAsync(
  workspaceRoot: string,
  query: string,
  relDir: string,
  maxHits: number,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; indexPartial: boolean }> {
  if (!query.toLowerCase().trim()) return { hits: [], indexPartial: false };
  return rankFts(await buildIndexAsync(workspaceRoot, relDir, signal), query, maxHits);
}

/** Collects substring/regex hits; shared by the sync and async walks. */
function createSubstringCollector(
  matches: (line: string) => boolean,
  maxHits: number,
  skip?: Set<string>,
): { hits: SearchHit[]; visit: WalkVisit } {
  const hits: SearchHit[] = [];
  const visit: WalkVisit = (relFile, lines) => {
    for (let i = 0; i < lines.length; i++) {
      if (!matches(lines[i])) continue;
      if (skip?.has(`${relFile}:${i + 1}`)) continue;
      hits.push({
        path: relFile,
        line: i + 1,
        text: lines[i].trim().slice(0, 240),
        score: 1,
      });
      if (hits.length >= maxHits) return true;
    }
    return false;
  };
  return { hits, visit };
}

function searchSubstringWalk(
  workspaceRoot: string,
  matches: (line: string) => boolean,
  relDir: string,
  maxHits: number,
  timeLimitMs: number,
  skip?: Set<string>,
): { hits: SearchHit[]; timedOut: boolean } {
  if (maxHits <= 0) return { hits: [], timedOut: false };
  const c = createSubstringCollector(matches, maxHits, skip);
  const { timedOut } = walkWorkspaceFiles(workspaceRoot, relDir, Date.now() + timeLimitMs, c.visit);
  return { hits: c.hits, timedOut };
}

async function searchSubstringWalkAsync(
  workspaceRoot: string,
  matches: (line: string) => boolean,
  relDir: string,
  maxHits: number,
  timeLimitMs: number,
  skip: Set<string> | undefined,
  signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; timedOut: boolean }> {
  if (maxHits <= 0) return { hits: [], timedOut: false };
  const c = createSubstringCollector(matches, maxHits, skip);
  const { timedOut } = await walkWorkspaceFilesAsync(workspaceRoot, relDir, Date.now() + timeLimitMs, c.visit, signal);
  return { hits: c.hits, timedOut };
}

function compileSearchRegex(query: string): RegExp {
  try {
    return new RegExp(query, 'i');
  } catch (error) {
    throw new SearchPatternError(error instanceof Error ? error.message : String(error));
  }
}

/** Search plus completeness flags. Throws SearchPatternError for an invalid regex (no ripgrep). */
export function searchWorkspaceFilesWithStatus(
  workspaceRoot: string,
  query: string,
  opts: SearchOptions = {},
): { hits: SearchHit[]; status: SearchStatus } {
  const relDir = opts.path?.trim() || '.';
  const maxHits = opts.maxHits ?? MAX_HITS;
  const regex = opts.regex === true;
  const walkMs = opts.walkTimeLimitMs ?? SEARCH_WALK_TIME_LIMIT_MS;
  if (!query.trim()) return { hits: [], status: {} };

  const rg = searchWithRipgrep(workspaceRoot, query, relDir, maxHits, regex);
  if (rg) return { hits: rg, status: {} };

  if (!regex) {
    const fts = searchWithFts(workspaceRoot, query, relDir, maxHits);
    // A full page of hits is complete for this request even from a partial index.
    if (!fts.indexPartial || fts.hits.length >= maxHits) return { hits: fts.hits, status: {} };
    if (opts.fillFromWalk !== true) return { hits: fts.hits, status: { indexPartial: true } };
    // The index stopped early: fill the rest with a literal full walk (B15).
    const needle = query.toLowerCase().trim();
    const seen = new Set(fts.hits.map((h) => `${h.path}:${h.line}`));
    const walked = searchSubstringWalk(
      workspaceRoot, (line) => line.toLowerCase().includes(needle), relDir, maxHits - fts.hits.length, walkMs, seen,
    );
    return {
      hits: [...fts.hits, ...walked.hits],
      status: { indexPartial: true, ...(walked.timedOut ? { walkTimedOut: true } : {}) },
    };
  }

  // Regex without rg: compile once, test line by line (B16). Case-insensitive like `rg -i`.
  const pattern = compileSearchRegex(query);
  const walked = searchSubstringWalk(workspaceRoot, (line) => pattern.test(line), relDir, maxHits, walkMs);
  return { hits: walked.hits, status: walked.timedOut ? { walkTimedOut: true } : {} };
}

/**
 * Async twin of searchWorkspaceFilesWithStatus for the search_files tool (step 4): same
 * results and flags, but ripgrep runs as an async process and the fallback walk yields to
 * the event loop. Throws SearchAbortedError when the signal fires.
 */
export async function searchWorkspaceFilesWithStatusAsync(
  workspaceRoot: string,
  query: string,
  opts: AsyncSearchOptions = {},
): Promise<{ hits: SearchHit[]; status: SearchStatus }> {
  const signal = opts.signal ?? currentToolSignal();
  if (signal?.aborted) throw new SearchAbortedError();
  const relDir = opts.path?.trim() || '.';
  const maxHits = opts.maxHits ?? MAX_HITS;
  const regex = opts.regex === true;
  const walkMs = opts.walkTimeLimitMs ?? SEARCH_WALK_TIME_LIMIT_MS;
  if (!query.trim()) return { hits: [], status: {} };

  const rg = await searchWithRipgrepAsync(workspaceRoot, query, relDir, maxHits, regex, signal);
  if (rg) return { hits: rg, status: {} };

  if (!regex) {
    const fts = await searchWithFtsAsync(workspaceRoot, query, relDir, maxHits, signal);
    if (!fts.indexPartial || fts.hits.length >= maxHits) return { hits: fts.hits, status: {} };
    if (opts.fillFromWalk !== true) return { hits: fts.hits, status: { indexPartial: true } };
    const needle = query.toLowerCase().trim();
    const seen = new Set(fts.hits.map((h) => `${h.path}:${h.line}`));
    const walked = await searchSubstringWalkAsync(
      workspaceRoot, (line) => line.toLowerCase().includes(needle), relDir, maxHits - fts.hits.length, walkMs, seen, signal,
    );
    return {
      hits: [...fts.hits, ...walked.hits],
      status: { indexPartial: true, ...(walked.timedOut ? { walkTimedOut: true } : {}) },
    };
  }

  const pattern = compileSearchRegex(query);
  const walked = await searchSubstringWalkAsync(
    workspaceRoot, (line) => pattern.test(line), relDir, maxHits, walkMs, undefined, signal,
  );
  return { hits: walked.hits, status: walked.timedOut ? { walkTimedOut: true } : {} };
}

export function searchWorkspaceFilesAdvanced(
  workspaceRoot: string,
  query: string,
  opts: SearchOptions = {},
): SearchHit[] {
  return searchWorkspaceFilesWithStatus(workspaceRoot, query, opts).hits;
}

/** Invalidate FTS cache (e.g. after large writes). */
export function invalidateWorkspaceSearchCache(workspaceRoot?: string): void {
  if (!workspaceRoot) {
    indexCache.clear();
    return;
  }
  const prefix = `${path.resolve(workspaceRoot)}::`;
  for (const key of indexCache.keys()) {
    if (key.startsWith(prefix)) indexCache.delete(key);
  }
}
