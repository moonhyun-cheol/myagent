import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { digestMarkdownMemory } from '../agent/agent-product-memory.js';
import { promptLimit, reportPromptCut } from '../agent/prompt-ledger.js';

export const USER_AGENTS_REL_PATH = 'data/config/AGENTS.md';
const USER_AGENTS_META_FILENAME = 'agents-md.meta.json';
const TEMPLATE_FILENAME = 'user-agents.template.md';
const PRODUCT_MEMORY_HEADER = '# AGENTS.md — MY Agent product memory';

export interface UserAgentsMeta {
  version: 1;
  /** Normalized LF SHA-256 of the shipped template last seeded or acknowledged. */
  base_template_sha256: string;
  /** True when seeded once from a legacy user-created `<cqrRoot>/AGENTS.md`. */
  migrated_from_root?: boolean;
  updated_at: string;
}

export interface UserAgentsState {
  path: string;
  content: string;
  template_content: string;
  is_customized: boolean;
  template_update_available: boolean;
  migrated_from_root: boolean;
  max_chars: number;
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

export function sha256NormalizedText(text: string): string {
  return createHash('sha256').update(normalizeLf(text).trim(), 'utf8').digest('hex');
}

function resolveTemplateCandidates(cqrRoot: string): string[] {
  return [
    path.join(cqrRoot, 'core', 'config', 'defaults', TEMPLATE_FILENAME),
    path.join(cqrRoot, 'core', 'dist', 'config', 'defaults', TEMPLATE_FILENAME),
  ];
}

export function loadShippedUserAgentsTemplate(cqrRoot: string): string {
  for (const candidate of resolveTemplateCandidates(cqrRoot)) {
    if (!existsSync(candidate)) continue;
    try {
      return normalizeLf(readFileSync(candidate, 'utf8'));
    } catch {
      /* try next */
    }
  }
  return [
    '# 개인화 지침 (AGENTS.md)',
    '',
    '## 답변 스타일',
    '- 결론과 핵심 결과를 먼저 간결하게 답한다.',
    '- 추측으로 단정하지 않고 확인된 근거와 미확인 영역을 구분한다.',
    '',
  ].join('\n');
}

export function resolveUserConfigDir(cqrRoot: string, userConfigPath?: string): string {
  if (userConfigPath?.trim()) {
    return path.dirname(path.resolve(userConfigPath));
  }
  return path.join(path.resolve(cqrRoot), 'data', 'config');
}

function atomicWriteUtf8(targetPath: string, content: string): void {
  mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  try {
    renameSync(tmpPath, targetPath);
  } catch {
    copyFileSync(tmpPath, targetPath);
  }
}

function readMeta(metaPath: string): UserAgentsMeta | null {
  if (!existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<UserAgentsMeta>;
    if (raw && typeof raw.base_template_sha256 === 'string' && raw.base_template_sha256.length === 64) {
      return {
        version: 1,
        base_template_sha256: raw.base_template_sha256,
        migrated_from_root: raw.migrated_from_root === true,
        updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : new Date().toISOString(),
      };
    }
  } catch {
    /* corrupt meta -> treat user file as customized to avoid overwriting */
  }
  return null;
}

function writeMeta(metaPath: string, meta: UserAgentsMeta): void {
  atomicWriteUtf8(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
}

function isSourceCheckoutProductAgentsMd(cqrRoot: string, rawRootAgents: string): boolean {
  if (normalizeLf(rawRootAgents).trimStart().startsWith(PRODUCT_MEMORY_HEADER)) {
    return true;
  }
  // Source checkout has core/src/agent/agent-run-loop.ts; end-user installs forbid root AGENTS.md.
  return existsSync(path.join(cqrRoot, 'core', 'src', 'agent', 'agent-run-loop.ts'));
}

/**
 * Idempotent 3-state lifecycle for Layer 1 `data/config/AGENTS.md`:
 * 1) Missing file: migrate legacy `<cqrRoot>/AGENTS.md` once if user-authored; else seed template.
 * 2) Unmodified file (hash == recorded base_template_sha256): auto-upgrade when template changes.
 * 3) Customized file (hash != base_template_sha256 or missing meta): NEVER overwrite or merge;
 *    surface `template_update_available` so the user can inspect/compare in Settings.
 */
export function ensureUserAgentsMd(cqrRoot: string, userConfigPath?: string): UserAgentsState {
  const configDir = resolveUserConfigDir(cqrRoot, userConfigPath);
  const agentsPath = path.join(configDir, 'AGENTS.md');
  const metaPath = path.join(configDir, USER_AGENTS_META_FILENAME);
  const templateContent = loadShippedUserAgentsTemplate(cqrRoot);
  const templateHash = sha256NormalizedText(templateContent);
  const maxChars = promptLimit('user_agents_md');
  const now = new Date().toISOString();

  if (!existsSync(agentsPath)) {
    const legacyRootAgents = path.join(cqrRoot, 'AGENTS.md');
    if (existsSync(legacyRootAgents)) {
      try {
        const legacyRaw = readFileSync(legacyRootAgents, 'utf8');
        if (legacyRaw.trim() && !isSourceCheckoutProductAgentsMd(cqrRoot, legacyRaw)) {
          const normalizedLegacy = normalizeLf(legacyRaw);
          atomicWriteUtf8(agentsPath, normalizedLegacy);
          const legacyHash = sha256NormalizedText(normalizedLegacy);
          const customized = legacyHash !== templateHash;
          writeMeta(metaPath, {
            version: 1,
            base_template_sha256: templateHash,
            migrated_from_root: true,
            updated_at: now,
          });
          return {
            path: agentsPath,
            content: normalizedLegacy,
            template_content: templateContent,
            is_customized: customized,
            template_update_available: false,
            migrated_from_root: true,
            max_chars: maxChars,
          };
        }
      } catch {
        /* fall through to template seed */
      }
    }

    atomicWriteUtf8(agentsPath, templateContent);
    writeMeta(metaPath, {
      version: 1,
      base_template_sha256: templateHash,
      migrated_from_root: false,
      updated_at: now,
    });
    return {
      path: agentsPath,
      content: templateContent,
      template_content: templateContent,
      is_customized: false,
      template_update_available: false,
      migrated_from_root: false,
      max_chars: maxChars,
    };
  }

  let currentContent = normalizeLf(readFileSync(agentsPath, 'utf8'));
  let currentHash = sha256NormalizedText(currentContent);
  const meta = readMeta(metaPath);

  if (meta && currentHash === meta.base_template_sha256) {
    // User has never edited the file since it was seeded -> safe to auto-refresh on update.
    if (templateHash !== meta.base_template_sha256) {
      atomicWriteUtf8(agentsPath, templateContent);
      currentContent = templateContent;
      currentHash = templateHash;
      writeMeta(metaPath, {
        version: 1,
        base_template_sha256: templateHash,
        migrated_from_root: meta.migrated_from_root === true,
        updated_at: now,
      });
    }
    return {
      path: agentsPath,
      content: currentContent,
      template_content: templateContent,
      is_customized: false,
      template_update_available: false,
      migrated_from_root: meta.migrated_from_root === true,
      max_chars: maxChars,
    };
  }

  // If the file happens to match the current shipped template even without meta, record clean meta.
  if (!meta && currentHash === templateHash) {
    writeMeta(metaPath, {
      version: 1,
      base_template_sha256: templateHash,
      migrated_from_root: false,
      updated_at: now,
    });
    return {
      path: agentsPath,
      content: currentContent,
      template_content: templateContent,
      is_customized: false,
      template_update_available: false,
      migrated_from_root: false,
      max_chars: maxChars,
    };
  }

  // User-modified file: preserve 100% intact. Never overwrite or auto-merge.
  const templateUpdateAvailable = Boolean(
    currentHash !== templateHash && (!meta || meta.base_template_sha256 !== templateHash),
  );
  return {
    path: agentsPath,
    content: currentContent,
    template_content: templateContent,
    is_customized: currentHash !== templateHash,
    template_update_available: templateUpdateAvailable,
    migrated_from_root: meta?.migrated_from_root === true,
    max_chars: maxChars,
  };
}

export function saveUserAgentsMd(
  cqrRoot: string,
  content: string,
  userConfigPath?: string,
): UserAgentsState {
  const configDir = resolveUserConfigDir(cqrRoot, userConfigPath);
  const agentsPath = path.join(configDir, 'AGENTS.md');
  const metaPath = path.join(configDir, USER_AGENTS_META_FILENAME);
  const prevMeta = readMeta(metaPath);
  const templateContent = loadShippedUserAgentsTemplate(cqrRoot);
  const templateHash = sha256NormalizedText(templateContent);
  const normalized = normalizeLf(content);
  const nextWithNewline = normalized.endsWith('\n') || normalized.length === 0 ? normalized : `${normalized}\n`;

  atomicWriteUtf8(agentsPath, nextWithNewline);
  writeMeta(metaPath, {
    version: 1,
    base_template_sha256: templateHash,
    migrated_from_root: prevMeta?.migrated_from_root === true,
    updated_at: new Date().toISOString(),
  });
  return ensureUserAgentsMd(cqrRoot, userConfigPath);
}

export function resetUserAgentsMdToTemplate(
  cqrRoot: string,
  userConfigPath?: string,
): UserAgentsState {
  const templateContent = loadShippedUserAgentsTemplate(cqrRoot);
  return saveUserAgentsMd(cqrRoot, templateContent, userConfigPath);
}

/**
 * Read-only Layer 1 Personalization block for system prompt assembly.
 * Disk seeding/migration happens at server boot (`ensureUserAgentsMd`) and Settings API,
 * keeping `buildAgentMessages` side-effect-free for isolated test workspaces.
 * Empty files omit the section header completely (Rule 3: no empty headers).
 */
export function loadUserAgentsPromptBlock(
  cqrRoot: string | undefined,
  userConfigPath?: string,
): string {
  if (!cqrRoot) return '';
  try {
    const configDir = resolveUserConfigDir(cqrRoot, userConfigPath);
    const agentsPath = path.join(configDir, 'AGENTS.md');
    let raw = '';
    if (existsSync(agentsPath)) {
      raw = normalizeLf(readFileSync(agentsPath, 'utf8')).trim();
    } else {
      for (const candidate of resolveTemplateCandidates(cqrRoot)) {
        if (existsSync(candidate)) {
          raw = normalizeLf(readFileSync(candidate, 'utf8')).trim();
          break;
        }
      }
    }
    if (!raw) return '';
    const maxChars = promptLimit('user_agents_md');
    const digest = digestMarkdownMemory(raw, maxChars, USER_AGENTS_REL_PATH);
    if (digest !== raw) {
      reportPromptCut('user_agents_md', { original: raw.length, kept: digest.length });
    }
    return [
      '## Layer 1 — User Personalization (data/config/AGENTS.md)',
      'Applies to tone, explanation depth, shorthand interpretation, and work habits. Never overrides safety, truthfulness, runtime mode/approval boundaries, or required domain output fields.',
      digest,
    ].join('\n');
  } catch {
    return '';
  }
}
