/**
 * Install-root pointer — producer side of the WorkKitLauncher contract
 * (company repo `manager/INSTALL-ROOT-POINTER.md`).
 *
 * File: %LOCALAPPDATA%\MYAgent\install-root.json (outside the install root).
 * Written by the installer right after INSTALL-DONE.txt (always) and by the core on boot.
 * Core boot only heals (B30): it never takes over a pointer that names another existing
 * install, and a development tree (root contains `.git`) only refreshes a pointer that
 * already names itself — booting a checkout/worktree must not redirect the real install.
 *
 * Contract: never throw — a pointer failure must not block install or startup.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const INSTALL_ROOT_POINTER_DIR = 'MYAgent';
export const INSTALL_ROOT_POINTER_FILE = 'install-root.json';

export interface InstallRootPointerDoc {
  install_root: string;
  cqr_root?: string;
  updated_at?: string;
  manifest_version?: string;
}

export interface InstallRootPointerResult {
  ok: boolean;
  path: string | null;
  error?: string;
  doc?: InstallRootPointerDoc;
  /** true when the boot rule left an existing pointer untouched (no write happened). */
  skipped?: boolean;
  skipReason?: 'dev_tree' | 'other_install_present';
}

export interface InstallRootPointerOptions {
  /** Override %LOCALAPPDATA% (tests). Defaults to process.env.LOCALAPPDATA. */
  localAppData?: string;
  now?: Date;
  /** Optional sink for the failure log line (never required). */
  log?: (line: string) => void;
}

export function resolveInstallRootPointerPath(localAppData = process.env.LOCALAPPDATA): string | null {
  const base = localAppData?.trim();
  if (!base) return null;
  return path.join(base, INSTALL_ROOT_POINTER_DIR, INSTALL_ROOT_POINTER_FILE);
}

function readManifestVersion(cqrRoot: string): string | undefined {
  try {
    const doc = JSON.parse(readFileSync(path.join(cqrRoot, 'manifest.json'), 'utf8')) as { version?: unknown };
    return typeof doc.version === 'string' && doc.version.trim() ? doc.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** A development checkout or git worktree (`.git` is a folder or a worktree file). */
export function isDevelopmentTree(root: string): boolean {
  try {
    return existsSync(path.join(root, '.git'));
  } catch {
    return false;
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** Root currently named by the pointer, or null when missing/unreadable/invalid. */
function readPointedRoot(target: string): string | null {
  try {
    const doc = JSON.parse(readFileSync(target, 'utf8')) as { install_root?: unknown; cqr_root?: unknown };
    const raw = typeof doc.install_root === 'string' && doc.install_root.trim()
      ? doc.install_root
      : typeof doc.cqr_root === 'string' && doc.cqr_root.trim() ? doc.cqr_root : '';
    return raw ? path.resolve(raw.trim()) : null;
  } catch {
    return null;
  }
}

/**
 * B30 boot rule. Returns null when the boot may write, otherwise the reason to leave it.
 * - pointer names this root → refresh (keeps manifest_version current)
 * - this root is a development tree → never claim a missing or foreign pointer
 * - pointer names another root that still holds an install (manifest.json) → leave it
 * - otherwise (missing, unreadable, or stale target) → heal
 */
function bootSkipReason(target: string, root: string): InstallRootPointerResult['skipReason'] | null {
  const pointed = readPointedRoot(target);
  if (pointed && samePath(pointed, root)) return null;
  if (isDevelopmentTree(root)) return 'dev_tree';
  if (pointed && existsSync(path.join(pointed, 'manifest.json'))) return 'other_install_present';
  return null;
}

/** Atomic (temp write + rename) pointer write. Swallows every error. */
export function writeInstallRootPointer(
  cqrRoot: string,
  opts: InstallRootPointerOptions = {},
): InstallRootPointerResult {
  let target: string | null = null;
  let temp: string | null = null;
  try {
    target = resolveInstallRootPointerPath(opts.localAppData ?? process.env.LOCALAPPDATA);
    if (!target) throw new Error('LOCALAPPDATA_UNSET');
    const root = path.resolve(cqrRoot);
    const skipReason = bootSkipReason(target, root);
    if (skipReason) return { ok: true, path: target, skipped: true, skipReason };
    const doc: InstallRootPointerDoc = {
      install_root: root,
      cqr_root: root,
      updated_at: (opts.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
    const version = readManifestVersion(root);
    if (version) doc.manifest_version = version;
    mkdirSync(path.dirname(target), { recursive: true });
    temp = `${target}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    renameSync(temp, target);
    temp = null;
    return { ok: true, path: target, doc };
  } catch (e: unknown) {
    const error = e instanceof Error ? e.message : String(e);
    if (temp) {
      try {
        rmSync(temp, { force: true });
      } catch {
        /* ignore */
      }
    }
    try {
      opts.log?.(`install-root-pointer write failed: ${error}`);
    } catch {
      /* ignore */
    }
    return { ok: false, path: target, error };
  }
}
