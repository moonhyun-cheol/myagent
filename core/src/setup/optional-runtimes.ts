import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { resolveBundledMarkitdownBinary } from '../sidecars/oss-paths.js';
import { probePlaywright } from '../browser/playwright-probe.js';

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

/** Browser automation is usable when the app can load Playwright + Chromium, even from a dev checkout fallback. */
function runtimeUsable(cqrRoot: string, id: string, markers: string[]): boolean {
  if (!markersMissing(cqrRoot, markers).length) return true;
  return id === 'playwright' && probePlaywright(cqrRoot).available;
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
      installed: runtimeUsable(cqrRoot, item.id, item.markers ?? []),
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
): Promise<{
  ok: boolean;
  installed: string[];
  failed: OptionalRuntimeInstallFailure[];
  log: string;
  selection: OptionalRuntimeSelection;
}> {
  const wanted = [...new Set(ids.flatMap((id) => expandOptionalRuntimeId(id)))];
  if (wanted.length === 0) {
    return {
      ok: false,
      installed: [],
      failed: [],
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
    const installed: string[] = [];
    const failed: OptionalRuntimeInstallFailure[] = [];
    const lines: string[] = [];
    for (const id of wanted) {
      const item = catalog.optional_runtimes.find((entry) => entry.id === id);
      if (!item?.markers?.length) {
        failed.push({ id, label: id, reason: '설치 정보를 확인할 수 없습니다.' });
        lines.push(`· ${id}: 실패 — 설치 정보를 확인할 수 없습니다.`);
        continue;
      }
      const keep = () => {
        saveOptionalRuntimeSelection(cqrRoot, [...loadOptionalRuntimeSelection(cqrRoot).selected, id]);
        installed.push(id);
      };
      if (id === 'playwright' && runtimeUsable(cqrRoot, id, item.markers)) {
        keep();
        continue;
      }
      const script = path.join(cqrRoot, 'tools', `bootstrap-${id.replace('_', '-')}-if-needed.ps1`);
      const args = ['-Root', cqrRoot];
      if (id === 'markitdown' && !markersMissing(cqrRoot, item.markers).length && !await documentReaderWorks(cqrRoot)) {
        args.push('-Repair');
      }
      const result = await runPowershellFile(cqrRoot, script, args);
      writeInstallLog(cqrRoot, id, result);
      const missing = markersMissing(cqrRoot, item.markers);
      let reason = '';
      if (!result.ok) reason = installFailureReason(result.log, result.code);
      else if (!runtimeUsable(cqrRoot, id, item.markers)) reason = `설치는 끝났지만 필요한 파일이 없습니다: ${missing.join(', ')}`;
      else if (id === 'markitdown' && !await documentReaderWorks(cqrRoot)) reason = '설치는 끝났지만 문서 변환 프로그램이 실행되지 않습니다. 다시 시도하세요.';
      if (reason) {
        failed.push({ id, label: item.label, reason });
        lines.push(`· ${item.label}: 실패 — ${reason}`);
        continue;
      }
      keep();
      lines.push(`· ${item.label}: 설치됨`);
    }
    const header = failed.length
      ? `${failed.length}개 항목을 설치하지 못했습니다.${installed.length ? ` (${installed.length}개는 설치됨)` : ''}`
      : '';
    const tail = failed.length ? '자세한 기록: logs/optional-runtime-install.log' : '';
    return {
      ok: failed.length === 0,
      installed,
      failed,
      log: [header, ...lines, tail].filter(Boolean).join('\n'),
    };
  })();
  installLock = work;
  try {
    const result = await work;
    return { ...result, selection: loadOptionalRuntimeSelection(cqrRoot) };
  } finally {
    installLock = null;
  }
}

export interface OptionalRuntimeInstallFailure {
  id: string;
  label: string;
  reason: string;
}

function writeInstallLog(cqrRoot: string, id: string, result: { code: number; log: string }): void {
  try {
    const dir = path.join(cqrRoot, 'logs');
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, 'optional-runtime-install.log'),
      `\n=== ${new Date().toISOString()} ${id} exit ${result.code}\n${result.log.slice(-20000)}\n`,
      'utf8',
    );
  } catch {
    /* diagnostics only */
  }
}

/** Turn a bootstrap script log into one user-readable cause instead of a generic retry hint. */
export function installFailureReason(log: string, code: number): string {
  const text = log || '';
  if (/RUNTIME_PREREQ_MISSING:npm/i.test(text)) {
    return '앱에 들어 있어야 할 npm 구성 요소가 없습니다. 전체 설치 ZIP의 install.bat으로 앱을 복구한 뒤 다시 시도하세요.';
  }
  if (/RUNTIME_PREREQ_MISSING:node|Node missing/i.test(text)) {
    return '앱에 들어 있어야 할 Node 실행 파일이 없습니다. 전체 설치 ZIP의 install.bat으로 앱을 복구한 뒤 다시 시도하세요.';
  }
  if (/no write permission|Access to the path .* is denied|EACCES|UnauthorizedAccess/i.test(text)) {
    return '설치 폴더에 쓸 수 없습니다. 백신이나 Windows 폴더 보호 기능이 막고 있는지 확인하세요.';
  }
  if (/NPM_FILE_LOCKED|EPERM|EBUSY/i.test(text)) {
    return '다른 프로그램(백신 등)이 설치 파일을 사용 중입니다. 잠시 후 다시 시도하세요.';
  }
  if (/timed out/i.test(text)) {
    return '다운로드 시간이 초과됐습니다. 인터넷·프록시 연결을 확인하고 다시 시도하세요.';
  }
  if (/DOWNLOAD_FAILED|offline install mode|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|getaddrinfo|Unable to connect|could not be resolved/i.test(text)) {
    return '다운로드에 실패했습니다. 인터넷 연결을 확인하고 다시 시도하세요.';
  }
  if (/^missing .*\.ps1$/m.test(text)) {
    return '설치 스크립트가 앱 폴더에 없습니다. 앱을 최신 버전으로 업데이트하거나 다시 설치하세요.';
  }
  const last = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(\+|At |위치 |CategoryInfo|FullyQualifiedErrorId|~)/.test(line))
    .pop();
  return last ? `${last.slice(0, 200)} (종료 코드 ${code})` : `설치 스크립트가 종료 코드 ${code}로 끝났습니다.`;
}
