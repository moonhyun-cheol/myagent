import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { resolveBundledMarkitdownBinary } from '../sidecars/oss-paths.js';

export const OPTIONAL_RUNTIME_IDS = ['playwright', 'ffmpeg', 'markitdown', 'repomix', 'ast_grep'] as const;
export type OptionalRuntimeId = (typeof OPTIONAL_RUNTIME_IDS)[number];

function expandOptionalRuntimeId(id: string): OptionalRuntimeId[] {
  const clean = id.trim().toLowerCase();
  if (clean === 'oss_sidecars') return ['markitdown', 'repomix', 'ast_grep'];
  if ((OPTIONAL_RUNTIME_IDS as readonly string[]).includes(clean)) return [clean as OptionalRuntimeId];
  return [];
}

export interface CatalogFeature {
  id: string;
  label: string;
  summary: string;
  detail?: string;
}

export interface CatalogOptionalRuntime extends CatalogFeature {
  size_hint?: string;
  bootstrap: string;
  markers: string[];
  default_selected?: boolean;
}

export interface OptionalRuntimeCatalog {
  version: number;
  core_features: CatalogFeature[];
  license_features: CatalogFeature[];
  later_streams: CatalogFeature[];
  optional_runtimes: CatalogOptionalRuntime[];
}

export interface OptionalRuntimeSelection {
  version: number;
  selected: string[];
  skipped: string[];
  updated_at?: string;
}

export interface OptionalRuntimeStatusItem {
  id: string;
  label: string;
  summary: string;
  detail?: string;
  size_hint?: string;
  selected: boolean;
  installed: boolean;
  missing_markers: string[];
}

let installLock: Promise<unknown> | null = null;

function catalogPath(cqrRoot: string): string {
  return path.join(cqrRoot, 'core', 'config', 'defaults', 'optional-runtimes.json');
}

function selectionPath(cqrRoot: string): string {
  return path.join(cqrRoot, 'data', 'config', 'optional-runtimes.json');
}

export function loadOptionalRuntimeCatalog(cqrRoot: string): OptionalRuntimeCatalog {
  const raw = JSON.parse(readFileSync(catalogPath(cqrRoot), 'utf8')) as OptionalRuntimeCatalog;
  if (!Array.isArray(raw.optional_runtimes) || !Array.isArray(raw.core_features)) {
    throw new Error('optional-runtimes catalog is invalid');
  }
  return raw;
}

function catalogDefaultIds(cqrRoot: string): OptionalRuntimeId[] {
  try {
    return loadOptionalRuntimeCatalog(cqrRoot)
      .optional_runtimes.filter((item) => item.default_selected)
      .map((item) => item.id)
      .filter((id): id is OptionalRuntimeId => (OPTIONAL_RUNTIME_IDS as readonly string[]).includes(id));
  } catch {
    return ['repomix', 'ast_grep'];
  }
}

function emptySelection(cqrRoot: string): OptionalRuntimeSelection {
  const selected = catalogDefaultIds(cqrRoot);
  return {
    version: 1,
    selected,
    skipped: OPTIONAL_RUNTIME_IDS.filter((id) => !selected.includes(id)),
  };
}

export function loadOptionalRuntimeSelection(cqrRoot: string): OptionalRuntimeSelection {
  const fp = selectionPath(cqrRoot);
  if (!existsSync(fp)) {
    return emptySelection(cqrRoot);
  }
  try {
    const doc = JSON.parse(readFileSync(fp, 'utf8').replace(/^\uFEFF/, '')) as Partial<OptionalRuntimeSelection>;
    const selected = [
      ...new Set(
        (Array.isArray(doc.selected) ? doc.selected : []).flatMap((id) =>
          typeof id === 'string' ? expandOptionalRuntimeId(id) : [],
        ),
      ),
    ];
    const skipped = OPTIONAL_RUNTIME_IDS.filter((id) => !selected.includes(id));
    return {
      version: 1,
      selected,
      skipped,
      updated_at: typeof doc.updated_at === 'string' ? doc.updated_at : undefined,
    };
  } catch {
    return emptySelection(cqrRoot);
  }
}

export function saveOptionalRuntimeSelection(
  cqrRoot: string,
  selected: string[],
): OptionalRuntimeSelection {
  const unique = [...new Set(selected.flatMap((id) => expandOptionalRuntimeId(id)))];
  const doc: OptionalRuntimeSelection = {
    version: 1,
    selected: unique,
    skipped: OPTIONAL_RUNTIME_IDS.filter((id) => !unique.includes(id)),
    updated_at: new Date().toISOString(),
  };
  const dest = selectionPath(cqrRoot);
  mkdirSync(path.dirname(dest), { recursive: true });
  // Keep the original installer diagnostics; update only the user's selection.
  const prior = existsSync(dest) ? JSON.parse(readFileSync(dest, 'utf8').replace(/^\uFEFF/, '')) : {};
  const temp = `${dest}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ ...prior, ...doc, version: prior.version ?? doc.version }, null, 2)}\n`, 'utf8');
  renameSync(temp, dest);
  return doc;
}

function markersMissing(cqrRoot: string, markers: string[]): string[] {
  return markers.filter((rel) => !existsSync(path.join(cqrRoot, ...rel.split('/'))));
}

export function describeOptionalRuntimes(cqrRoot: string): {
  catalog: OptionalRuntimeCatalog;
  selection: OptionalRuntimeSelection;
  optionals: OptionalRuntimeStatusItem[];
} {
  const catalog = loadOptionalRuntimeCatalog(cqrRoot);
  const selection = loadOptionalRuntimeSelection(cqrRoot);
  const optionals = catalog.optional_runtimes.map((item) => {
    const missing = markersMissing(cqrRoot, item.markers ?? []);
    return {
      id: item.id,
      label: item.label,
      summary: item.summary,
      detail: item.detail,
      size_hint: item.size_hint,
      selected: selection.selected.includes(item.id),
      installed: missing.length === 0,
      missing_markers: missing,
    };
  });
  return { catalog, selection, optionals };
}

function documentReaderWorks(root: string): Promise<boolean> {
  const exe = path.join(root, 'runtime/oss-sidecars/venv/Scripts/markitdown.exe');
  return new Promise((resolve) => {
    execFile(exe, ['--help'], { windowsHide: true, timeout: 15000 }, err => resolve(!err));
  });
}

export async function optionalRuntimeStatus(root: string) {
  const doc = describeOptionalRuntimes(root);
  const reader = doc.optionals.find(item => item.id === 'markitdown');
  const external = !reader?.installed && !!resolveBundledMarkitdownBinary(process.env, root);
  const broken = reader?.installed && !installLock && !await documentReaderWorks(root);
  if (reader && broken) reader.installed = false;
  return { ...doc, busy: !!installLock, readerExternal: external, readerBroken: !!broken };
}

function powershellExe(): string {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function runPowershellFile(
  cqrRoot: string,
  script: string,
  extraArgs: string[],
): Promise<{ ok: boolean; code: number; log: string }> {
  if (!existsSync(script)) {
    return Promise.resolve({ ok: false, code: 1, log: `missing ${script}` });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const child = spawn(
      powershellExe(),
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extraArgs],
      {
        cwd: cqrRoot,
        windowsHide: true,
        env: { ...process.env, MY_AGENT_INSTALL_SKIP_OPTIONAL: '0' },
      },
    );
    child.stdout?.on('data', (d: Buffer) => chunks.push(d));
    child.stderr?.on('data', (d: Buffer) => chunks.push(d));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, 20 * 60 * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const log = Buffer.concat(chunks).toString('utf8').trim();
      resolve({ ok: (code ?? 1) === 0, code: code ?? 1, log });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: 1, log: err.message });
    });
  });
}

export async function installOptionalRuntimes(
  cqrRoot: string,
  ids: string[],
): Promise<{ ok: boolean; installed: string[]; log: string; selection: OptionalRuntimeSelection }> {
  const wanted = [...new Set(ids.flatMap((id) => expandOptionalRuntimeId(id)))];
  if (wanted.length === 0) {
    return {
      ok: false,
      installed: [],
      log: 'No valid optional runtime ids',
      selection: loadOptionalRuntimeSelection(cqrRoot),
    };
  }
  if (installLock) {
    const err = new Error('OPTIONAL_RUNTIME_BUSY');
    (err as Error & { code?: string }).code = 'OPTIONAL_RUNTIME_BUSY';
    throw err;
  }
  const catalog = loadOptionalRuntimeCatalog(cqrRoot);
  const work = (async () => {
    const logs: string[] = [];
    const installed: string[] = [];
    for (const id of wanted) {
      const item = catalog.optional_runtimes.find((entry) => entry.id === id);
      if (!item?.markers?.length) return { ok: false, installed, log: '설치 정보를 확인할 수 없습니다.' };
      const script = path.join(cqrRoot, 'tools', `bootstrap-${id.replace('_', '-')}-if-needed.ps1`);
      const args = ['-Root', cqrRoot];
      if (id === 'markitdown' && !markersMissing(cqrRoot, item.markers).length && !await documentReaderWorks(cqrRoot)) {
        args.push('-Repair');
      }
      const result = await runPowershellFile(cqrRoot, script, args);
      logs.push(result.log || `${id} exit ${result.code}`);
      if (!result.ok || markersMissing(cqrRoot, item.markers).length || (id === 'markitdown' && !await documentReaderWorks(cqrRoot))) {
        return { ok: false, installed, log: `${item.label} 설치를 확인하지 못했습니다. 인터넷 연결과 설치 권한을 확인하고 다시 시도하세요.` };
      }
      saveOptionalRuntimeSelection(cqrRoot, [...loadOptionalRuntimeSelection(cqrRoot).selected, id]);
      installed.push(id);
    }

    return { ok: true, installed, log: logs.join('\n').slice(-4000) };
  })();
  installLock = work;
  try {
    const result = await work;
    return { ...result, selection: loadOptionalRuntimeSelection(cqrRoot) };
  } finally {
    installLock = null;
  }
}
