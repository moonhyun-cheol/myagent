/**
 * Thin CLI probes for repomix / ast-grep (ADR-009 Wave 2 OSS-A09/A10).
 * Prefers runtime/oss-sidecars portable bins from install bootstrap.
 */
import { spawnSync } from 'node:child_process';
import type { SidecarResult } from './types.js';
import { resolveBundledAstGrepBinary, resolveBundledRepomixBinary } from './oss-paths.js';
import { spawnToolProcess } from '../agent/tool-process.js';

type SidecarProc = { status: number | null; stdout: string; stderr: string };

function repomixMissing(): SidecarResult {
  return {
    ok: false,
    engine: 'repomix',
    summaryKo:
      'repomix가 없습니다. install/START(oss-sidecars) 또는 `npm i -g repomix` 후 재시도하세요.',
    artifacts: [],
    mutations: [],
    evidence: [],
    error: 'REPOMIX_NOT_FOUND',
  };
}

const REPOMIX_TIMEOUT_MS = 120_000;
const REPOMIX_MAX_BUFFER = 16 * 1024 * 1024;

function repomixArgs(args?: string[]): string[] {
  return args?.length ? args : ['--stdout'];
}

export function runRepomixSidecar(opts: {
  workspaceRoot: string;
  args?: string[];
}): SidecarResult {
  const bin = resolveBundledRepomixBinary();
  if (!bin) return repomixMissing();
  const r = spawnSync(bin, repomixArgs(opts.args), {
    cwd: opts.workspaceRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: REPOMIX_TIMEOUT_MS,
    maxBuffer: REPOMIX_MAX_BUFFER,
    shell: process.platform === 'win32' && bin.endsWith('.cmd'),
  });
  return repomixResult(r);
}

/** Async repomix for the repomix_pack tool (step 4). */
export async function runRepomixSidecarAsync(opts: {
  workspaceRoot: string;
  args?: string[];
}): Promise<SidecarResult> {
  const bin = resolveBundledRepomixBinary();
  if (!bin) return repomixMissing();
  const r = await spawnToolProcess(bin, repomixArgs(opts.args), {
    cwd: opts.workspaceRoot,
    timeoutMs: REPOMIX_TIMEOUT_MS,
    maxBuffer: REPOMIX_MAX_BUFFER,
    shell: process.platform === 'win32' && bin.endsWith('.cmd'),
  });
  return repomixResult(r);
}

function repomixResult(r: SidecarProc): SidecarResult {
  const out = String(r.stdout || '');
  return {
    ok: r.status === 0,
    engine: 'repomix',
    summaryKo:
      r.status === 0
        ? `repomix 출력 ${out.length} chars (지식 컨텍스트용).`
        : `repomix 실패: ${String(r.stderr || '').slice(0, 300)}`,
    artifacts: [],
    mutations: [],
    evidence: [{ kind: 'stdout', detail: out.slice(0, 12_000) }],
    error: r.status === 0 ? undefined : 'REPOMIX_EXIT',
    rawLog: out.slice(0, 50_000),
  };
}

function astGrepMissing(): SidecarResult {
  return {
    ok: false,
    engine: 'ast-grep',
    summaryKo:
      'ast-grep(sg)가 없습니다. install/START가 runtime/oss-sidecars/bin에 설치합니다.',
    artifacts: [],
    mutations: [],
    evidence: [],
    error: 'AST_GREP_NOT_FOUND',
  };
}

const AST_GREP_TIMEOUT_MS = 60_000;
const AST_GREP_MAX_BUFFER = 8 * 1024 * 1024;

function astGrepArgs(pattern: string, lang?: string): string[] {
  const args = ['run', '--pattern', pattern];
  if (lang) args.push('--lang', lang);
  return args;
}

export function runAstGrepSidecar(opts: {
  workspaceRoot: string;
  pattern: string;
  lang?: string;
}): SidecarResult {
  const bin = resolveBundledAstGrepBinary();
  if (!bin) return astGrepMissing();
  const r = spawnSync(bin, astGrepArgs(opts.pattern, opts.lang), {
    cwd: opts.workspaceRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: AST_GREP_TIMEOUT_MS,
    maxBuffer: AST_GREP_MAX_BUFFER,
  });
  return astGrepResult(r);
}

/** Async ast-grep for the ast_grep_search tool (step 4). */
export async function runAstGrepSidecarAsync(opts: {
  workspaceRoot: string;
  pattern: string;
  lang?: string;
}): Promise<SidecarResult> {
  const bin = resolveBundledAstGrepBinary();
  if (!bin) return astGrepMissing();
  const r = await spawnToolProcess(bin, astGrepArgs(opts.pattern, opts.lang), {
    cwd: opts.workspaceRoot,
    timeoutMs: AST_GREP_TIMEOUT_MS,
    maxBuffer: AST_GREP_MAX_BUFFER,
  });
  return astGrepResult(r);
}

function astGrepResult(r: SidecarProc): SidecarResult {
  const out = String(r.stdout || '');
  return {
    ok: r.status === 0,
    engine: 'ast-grep',
    summaryKo:
      r.status === 0
        ? `ast-grep 매치 출력 ${out.length} chars.`
        : `ast-grep 실패: ${String(r.stderr || '').slice(0, 300)}`,
    artifacts: [],
    mutations: [],
    evidence: [{ kind: 'stdout', detail: out.slice(0, 12_000) }],
    error: r.status === 0 ? undefined : 'AST_GREP_EXIT',
    rawLog: out.slice(0, 50_000),
  };
}
