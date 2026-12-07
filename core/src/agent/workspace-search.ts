/**
 * Continue-inspired workspace search: prefer ripgrep when available,
 * else a lightweight in-memory token index (FTS-like) with substring fallback.
 */
import { spawnSync } from 'node:child_process';
import { TOOL_LIMITS } from '../runtime/limits-ledger.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveDevWorkspaceReadPath } from '../security/dev-workspace-guard.js';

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

  const r = spawnSync('rg', args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
    timeout: TOOL_LIMITS.ripgrepSearchTimeoutMs,
  });
  // rg exits 1 when no matches
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;

  const hits: SearchHit[] = [];
  for (const line of (r.stdout || '').split(/\r?\n/)) {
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

function buildIndex(workspaceRoot: string, relDir: string): WorkspaceIndex {
  const key = `${path.resolve(workspaceRoot)}::${relDir}`;
  const cached = indexCache.get(key);
  if (cached && Date.now() - cached.builtAt < INDEX_TTL_MS) return cached;

  const entries: IndexEntry[] = [];
  const byToken = new Map<string, number[]>();

  let partial = false;
  walkWorkspaceFiles(workspaceRoot, relDir, Number.POSITIVE_INFINITY, (relFile, lines) => {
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
  });
  const built: WorkspaceIndex = { builtAt: Date.now(), entries, byToken, partial };
  indexCache.set(key, built);
  return built;
}

/**
 * Depth-first walk over readable text files under `relDir` using the shared skip rule.
 * `visit` returns true to stop. Returns timedOut when `deadline` (epoch ms) passed first.
 */
function walkWorkspaceFiles(
  workspaceRoot: string,
  relDir: string,
  deadline: number,
  visit: (relFile: string, lines: string[]) => boolean,
): { timedOut: boolean } {
  let stopped = false;
  let timedOut = false;

  function walk(rel: string): void {
    if (stopped) return;
    if (Date.now() > deadline) {
      timedOut = true;
      stopped = true;
      return;
    }
    let abs: string;
    try {
      abs = resolveDevWorkspaceReadPath(workspaceRoot, rel);
    } catch {
      return;
    }
    let st;
    try {
      st = statSync(abs);
    } catch {
      return;
    }
    if (st.isFile()) {
      if (st.size > MAX_READ_BYTES) return;
      let text: string;
      try {
        text = readFileSync(abs, 'utf8');
      } catch {
        return;
      }
      // Skip obvious binaries
      if (text.includes('\0')) return;
      if (visit(toPosix(path.relative(workspaceRoot, abs)), text.split(/\r?\n/))) stopped = true;
      return;
    }
    if (!st.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(abs);
    } catch {
      return;
    }
    for (const name of names) {
      if (skipWalkEntry(name)) continue;
      walk(rel === '.' ? name : path.join(rel, name));
      if (stopped) break;
    }
  }

  walk(relDir);
  return { timedOut };
}

function searchWithFts(
  workspaceRoot: string,
  query: string,
  relDir: string,
  maxHits: number,
): { hits: SearchHit[]; indexPartial: boolean } {
  const qTokens = tokenize(query);
  const needle = query.toLowerCase().trim();
  if (!needle) return { hits: [], indexPartial: false };

  const index = buildIndex(workspaceRoot, relDir);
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

function searchSubstringWalk(
  workspaceRoot: string,
  matches: (line: string) => boolean,
  relDir: string,
  maxHits: number,
  timeLimitMs: number,
  skip?: Set<string>,
): { hits: SearchHit[]; timedOut: boolean } {
  const hits: SearchHit[] = [];
  if (maxHits <= 0) return { hits, timedOut: false };
  const { timedOut } = walkWorkspaceFiles(workspaceRoot, relDir, Date.now() + timeLimitMs, (relFile, lines) => {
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
  });
  return { hits, timedOut };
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
  let pattern: RegExp;
  try {
    pattern = new RegExp(query, 'i');
  } catch (error) {
    throw new SearchPatternError(error instanceof Error ? error.message : String(error));
  }
  const walked = searchSubstringWalk(workspaceRoot, (line) => pattern.test(line), relDir, maxHits, walkMs);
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
