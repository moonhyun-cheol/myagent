/**
 * Product memory (E): AGENTS.md + build-generated product-facts.json.
 * MY Agent self-edit only — never inject into external dev workspaces.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promptLimit, reportPromptCut } from './prompt-ledger.js';

export type ProductRouteFact = {
  method: string;
  path: string;
  match: 'exact' | 'prefix';
};

export type ProductFacts = {
  version: number;
  generated_at?: string;
  note?: string;
  layout?: {
    primary_ui?: string | null;
    shell?: string | null;
    core_src?: string | null;
    api_dispatch?: string | null;
    rulebook?: string | null;
    agents_md?: string | null;
    ui_facts?: string | null;
  };
  memory_files?: string[];
  api?: {
    source?: string;
    roots?: string[];
    route_count?: number;
    routes?: ProductRouteFact[];
  };
};

/** Windows-safe key for comparing roots (case + separators). */
function pathKey(target: string): string {
  return path.resolve(target).replace(/\//g, '\\').toLowerCase();
}

function isInsideRoot(target: string, root: string): boolean {
  const t = pathKey(target);
  const r = pathKey(root);
  if (t === r) return true;
  return t.startsWith(r.endsWith('\\') ? r : `${r}\\`);
}

/** Folder levels checked above the workspace when looking for a MY Agent tree root. */
const SELF_ROOT_MAX_DEPTH = 8;
/**
 * Top-level folders of a MY Agent tree. An ancestor tree only claims the workspace when it
 * sits under one of these — an unrelated project placed inside an install folder
 * (e.g. C:\\app\\vari6 next to an install at C:\\app) stays external.
 */
const SELF_TREE_TOP_DIRS = new Set(['core', 'ui', 'shell', 'tools', 'docs', 'deploy', 'modules', 'channels']);

/**
 * Structural marker of a MY Agent tree (running app or a source checkout opened as the
 * workspace): root manifest.json named "MY Agent" plus the core agent run loop.
 */
export function isMyAgentTreeRoot(dir: string): boolean {
  try {
    const manifestPath = path.join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) return false;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown };
    if (manifest?.name !== 'MY Agent') return false;
    return existsSync(path.join(dir, 'core', 'src', 'agent', 'agent-run-loop.ts'))
      || existsSync(path.join(dir, 'core', 'dist', 'agent', 'agent-run-loop.js'));
  } catch {
    return false;
  }
}

/**
 * Root of the MY Agent tree that contains the workspace, or null for external projects.
 * The running app root (cqrRoot) counts first; otherwise the nearest ancestor with the
 * MY Agent tree marker (a dev checkout differs from the installed app root).
 */
export function resolveSelfWorkspaceRoot(workspaceRoot: string, cqrRoot: string): string | null {
  if (!workspaceRoot?.trim()) return null;
  if (cqrRoot?.trim() && isInsideRoot(workspaceRoot, cqrRoot)) return path.resolve(cqrRoot);
  const ws = path.resolve(workspaceRoot);
  let dir = ws;
  for (let i = 0; i < SELF_ROOT_MAX_DEPTH; i += 1) {
    if (isMyAgentTreeRoot(dir)) {
      if (dir === ws) return dir;
      const top = path.relative(dir, ws).split(/[\\/]/)[0]?.toLowerCase() ?? '';
      return SELF_TREE_TOP_DIRS.has(top) ? dir : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * True when the agent workspace is a MY Agent tree (or a folder inside it).
 * External projects (e.g. C:\\app\\vari6) must not receive CQR product memory.
 */
export function isSelfWorkspace(workspaceRoot: string, cqrRoot: string): boolean {
  return resolveSelfWorkspaceRoot(workspaceRoot, cqrRoot) !== null;
}

export function loadProductFacts(cqrRoot: string): ProductFacts | null {
  const candidates = [
    path.join(cqrRoot, 'core', 'config', 'defaults', 'product-facts.json'),
    path.join(cqrRoot, 'core', 'dist', 'config', 'defaults', 'product-facts.json'),
  ];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as ProductFacts;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Project sections are atomic. Only explicit headings (not user intent) assign priority. */
function projectDigest(raw: string, max: number): string {
  const lines = raw.split(/\r?\n/);
  const sections: { start: number; heading: string; required: boolean }[] = [];
  let requiredDepth = 0;
  let fence = '';
  for (const [i, line] of lines.entries()) {
    if (fence) {
      const end = line.trim();
      if (end.startsWith(fence) && !end.split(fence[0]).join('')) fence = '';
      continue;
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? '';
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    if (!h && i !== 0) continue;
    if (h && h[1].length <= requiredDepth) requiredDepth = 0;
    if (h && !requiredDepth && /^(?:Hard rules(?: \(P0\))?|필수 규정(?: \(P0\))?|P0(?:\s.*)?)$/i.test(h[2].trim())) requiredDepth = h[1].length;
    sections.push({ start: i, heading: h ? line : '', required: Boolean(requiredDepth) });
  }
  const footer = `(AGENTS.md 요약본 — 원문 ${raw.length}자. 생략한 필수 규정은 작업 전, 참고는 필요할 때 read_file AGENTS.md 줄 범위로 확인)`;
  if (max <= footer.length) return footer.slice(0, Math.max(0, max));
  let left = max - footer.length - 2;
  const parts = sections.map(({ start, heading, required }, i) => {
    const end = sections[i + 1]?.start ?? lines.length;
    const full = lines.slice(start, end).join('\n');
    const index = `${heading}\n[${required ? '필수 규정' : '참고'} L${start + 1}-${end} 생략]`;
    return { full, index, required, start, end, text: '' };
  });
  // Reserve mandatory text first, then the reference index, then expand whole sections.
  let missing = false;
  for (const part of parts) {
    if (!part.required) continue;
    part.text = part.full.length + 1 <= left ? part.full : part.index;
    if (part.text.length + 1 > left) return `필수 규정 초과: 작업 전 read_file AGENTS.md L1-${lines.length}`.slice(0, max);
    left -= part.text.length + 1;
  }
  for (const part of parts) {
    if (part.required) continue;
    const text = part.full.length <= part.index.length ? part.full : part.index;
    if (text.length + 1 > left) { missing = true; continue; }
    part.text = text;
    left -= text.length + 1;
  }
  for (const part of parts) {
    if (!part.text || part.required) continue;
    const cost = part.full.length - part.text.length;
    if (cost <= left) { part.text = part.full; left -= cost; }
  }
  // Large lists: point to individual entries. For a flat file retain complete list items.
  for (const part of parts) {
    if (part.required || part.text !== part.index) continue;
    const entries: string[] = [];
    const body = lines.slice(part.start, part.end);
    const flat = body.every(line => !line.trim() || /^[-*] /.test(line));
    for (let j = 0; j < body.length; j++) {
      const title = /^[-*] \*\*([^*]+)\*\*/.exec(body[j])?.[1];
      const item = title ? `L${part.start + j + 1} ${title}` : flat ? body[j] : '';
      if (!item || item.length + 1 > left) continue;
      entries.push(item);
      left -= item.length + 1;
    }
    if (entries.length) part.text += '\n' + entries.join('\n');
  }
  return [...parts.map(p => p.text).filter(Boolean), ...(missing || sections.length === 1 ? ['…'] : []), footer].join('\n');
}

/** Personalization files retain their own digest policy. */
const AGENTS_MD_DIGEST_LINE_MAX = 200;

function digestLine(line: string): string {
  if (line.length <= AGENTS_MD_DIGEST_LINE_MAX) return line;
  // Prefer a sentence end ("." / "다." / "。" followed by space) between 80 and the cap.
  const window = line.slice(0, AGENTS_MD_DIGEST_LINE_MAX);
  let cut = -1;
  for (const m of window.matchAll(/[.。](?=\s)/g)) {
    if ((m.index ?? 0) >= 80) cut = (m.index ?? 0) + 1;
  }
  return cut > 0 ? `${line.slice(0, cut)} …` : `${window.trimEnd()}…`;
}

/**
 * Digest of a long Markdown memory file: every heading and line stays (structure and later
 * sections such as rules survive), long lines are shortened to their first sentences, and
 * a whole-line cut applies only when the digest is still over `maxChars`.
 */
export function digestMarkdownMemory(raw: string, maxChars: number, fileLabel = 'AGENTS.md'): string {
  if (raw.length <= maxChars) return raw;
  if (fileLabel === 'AGENTS.md') return projectDigest(raw, maxChars);
  const footer = `(${fileLabel} 요약본 — 원문 ${raw.length}자, 긴 줄은 앞부분만. 전문은 read_file ${fileLabel})`;
  const budget = Math.max(0, maxChars - footer.length - 1);
  const out: string[] = [];
  let used = 0;
  let cut = false;
  for (const line of raw.split(/\r?\n/).map(digestLine)) {
    if (used + line.length + 1 > budget) { cut = true; break; }
    out.push(line);
    used += line.length + 1;
  }
  if (cut) out.push('…');
  out.push(footer);
  return out.join('\n');
}

export function loadAgentsMd(root: string, maxChars = promptLimit('agents_md')): string {
  const p = path.join(root, 'AGENTS.md');
  if (!existsSync(p)) return '';
  try {
    const raw = readFileSync(p, 'utf8').trimEnd();
    if (!raw) return '';
    const digest = digestMarkdownMemory(raw, maxChars);
    if (digest !== raw) reportPromptCut('agents_md', { original: raw.length, kept: digest.length });
    return digest;
  } catch {
    return '';
  }
}

/** Compact system-prompt block from product facts + AGENTS.md. */
export function formatProductMemoryForPrompt(
  facts: ProductFacts | null,
  agentsMd: string,
): string {
  const lines: string[] = ['', '## Product memory (build + AGENTS.md — prefer over guesswork)'];
  if (facts?.generated_at) lines.push(`product_facts_at: ${facts.generated_at}`);

  const L = facts?.layout ?? {};
  if (L.primary_ui || L.shell || L.api_dispatch) {
    lines.push(
      [
        'layout:',
        L.primary_ui ? `  primary_ui=${L.primary_ui}` : '',
        L.shell ? `  shell=${L.shell}` : '',
        L.api_dispatch ? `  api=${L.api_dispatch}` : '',
        L.rulebook ? `  rulebook=${L.rulebook}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const allRoots = facts?.api?.roots ?? [];
  const rootLimit = promptLimit('product_api_roots');
  const roots = allRoots.slice(0, rootLimit);
  if (roots.length) {
    // N6: a cut root list ends with … like the route sample (was a silent cut).
    lines.push(`api_roots: ${roots.join(' ')}${allRoots.length > rootLimit ? ' …' : ''}`);
    if (allRoots.length > rootLimit) reportPromptCut('product_api_roots', { original: allRoots.length, kept: rootLimit });
  }
  const routes = facts?.api?.routes ?? [];
  if (routes.length) {
    const routeLimit = promptLimit('product_api_routes');
    const total = facts?.api?.route_count ?? routes.length;
    const sample = routes
      .slice(0, routeLimit)
      .map((r) => `${r.method} ${r.path}${r.match === 'prefix' ? '*' : ''}`)
      .join(', ');
    lines.push(`api_routes (${total}): ${sample}${total > routeLimit ? ', …' : ''}`);
    if (total > routeLimit) reportPromptCut('product_api_routes', { original: total, kept: Math.min(routeLimit, routes.length) });
  }

  lines.push(
    'RULE: Do not invent API paths or UI layout. Prefer product-facts.json / ui-facts.json / read_file.',
  );

  if (agentsMd.trim()) {
    lines.push('', '### AGENTS.md', agentsMd.trim());
  }

  return lines.filter((l, i) => !(i === 0 && l === '')).join('\n');
}

/** External workspace: no CQR layout paths; optional target-project AGENTS.md only. */
export function formatExternalWorkspaceMemory(agentsMd: string): string {
  const lines: string[] = [
    '',
    '## Target workspace memory (external project)',
    'Dev workspace is NOT the MY Agent product tree.',
    'Do NOT cite MY Agent paths (ui/workspace, shell/CqrPa.Shell, ChatPane.tsx, MainWindow.xaml,',
    'core/config/defaults/ui-facts.json, product-facts.json).',
    'Discover files via Repository map / search / read_file (workspace = chat context; absolute/UNC paths OK when the user points outside).',
  ];
  if (agentsMd.trim()) {
    lines.push('', '### Workspace AGENTS.md', agentsMd.trim());
  }
  return lines.join('\n');
}

export type ScopedProductMemory = {
  selfWorkspace: boolean;
  /** Prompt block (CQR product memory or external note). */
  promptBlock: string;
  productFacts: ProductFacts | null;
  agentsMd: string;
};

/** Load memory scoped to whether the agent is editing MY Agent itself. */
export function resolveScopedProductMemory(
  cqrRoot: string,
  workspaceRoot: string,
): ScopedProductMemory {
  const selfRoot = resolveSelfWorkspaceRoot(workspaceRoot, cqrRoot);
  if (selfRoot) {
    // Memory of the tree being edited (a dev checkout may be newer than the running app).
    const productFacts = loadProductFacts(selfRoot);
    const agentsMd = loadAgentsMd(selfRoot);
    return {
      selfWorkspace: true,
      productFacts,
      agentsMd,
      promptBlock: formatProductMemoryForPrompt(productFacts, agentsMd),
    };
  }
  const agentsMd = loadAgentsMd(workspaceRoot);
  return {
    selfWorkspace: false,
    productFacts: null,
    agentsMd,
    promptBlock: formatExternalWorkspaceMemory(agentsMd),
  };
}

/** Strip `<!-- MY_AGENT_SELF_BEGIN -->…<!-- MY_AGENT_SELF_END -->` from skill prompts for external WS. */
export function stripCqrSelfSkillSections(prompt: string): string {
  if (!prompt.includes('MY_AGENT_SELF_BEGIN')) return prompt;
  return prompt
    .replace(
      /<!--\s*MY_AGENT_SELF_BEGIN\s*-->[\s\S]*?<!--\s*MY_AGENT_SELF_END\s*-->/g,
      '',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function productFactsHasRoute(
  facts: ProductFacts | null,
  method: string,
  routePath: string,
): boolean {
  if (!facts?.api?.routes?.length) return false;
  const m = method.toUpperCase();
  return facts.api.routes.some(
    (r) => r.method === m && (r.path === routePath || routePath.startsWith(r.path)),
  );
}
