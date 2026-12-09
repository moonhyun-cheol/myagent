#!/usr/bin/env node
/**
 * Scan live API/layout sources → core/config/defaults/product-facts.json
 * Product memory for the code agent (E) — prefer over model memory.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRulebookDocsDir, resolveRulebookRoot, rulebookMemoryFileRels } from './rulebook-paths.mjs';
import { readRouteSources, ROUTES_DIR_REL } from './route-sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readText(rel) {
  const abs = path.join(root, rel);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8');
}

const dispatchRel = 'core/src/routes/dispatch.ts';
// dispatch.ts holds the ordered ROUTE_TABLE; the route conditions live in routes/*-routes.ts.
const dispatch = existsSync(path.join(root, dispatchRel)) ? readRouteSources(root) : '';

const apiRoots = [];
const rootsBlock = dispatch.match(/const roots = \[([\s\S]*?)\];/);
if (rootsBlock) {
  for (const m of rootsBlock[1].matchAll(/'([^']+)'/g)) {
    apiRoots.push(m[1]);
  }
}

/** @type {{ method: string, path: string, match: 'exact' | 'prefix' }[]} */
const routes = [];
const seen = new Set();

function addRoute(method, p, match) {
  const key = `${method} ${match} ${p}`;
  if (seen.has(key)) return;
  seen.add(key);
  routes.push({ method, path: p, match });
}

for (const m of dispatch.matchAll(
  /method === '(GET|POST|PUT|DELETE|PATCH)' && url\.pathname === '([^']+)'/g,
)) {
  addRoute(m[1], m[2], 'exact');
}
for (const m of dispatch.matchAll(
  /method === '(GET|POST|PUT|DELETE|PATCH)' && url\.pathname\.startsWith\('([^']+)'\)/g,
)) {
  addRoute(m[1], m[2], 'prefix');
}
// Multi-or pathname equality: (url.pathname === '/a' || url.pathname === '/b')
for (const m of dispatch.matchAll(
  /method === '(GET|POST|PUT|DELETE|PATCH)' && \(([^)]+)\)/g,
)) {
  const method = m[1];
  for (const p of m[2].matchAll(/url\.pathname === '([^']+)'/g)) {
    addRoute(method, p[1], 'exact');
  }
  for (const p of m[2].matchAll(/url\.pathname\.startsWith\('([^']+)'\)/g)) {
    addRoute(method, p[1], 'prefix');
  }
}
// Pathname-only families: method is decided inside the route module (documents).
for (const m of dispatch.matchAll(
  /url\.pathname === '([^']+)' \|\| url\.pathname\.startsWith\('([^']+)'\)/g,
)) {
  for (const method of ['GET', 'POST', 'PUT']) {
    addRoute(method, m[1], 'exact');
    addRoute(method, m[2], 'prefix');
  }
}

routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

const rulebookDocs = resolveRulebookDocsDir(root);
const rulebookRoot = resolveRulebookRoot(root);

const layout = {
  primary_ui: existsSync(path.join(root, 'ui/workspace')) ? 'ui/workspace' : null,
  shell: existsSync(path.join(root, 'shell/CqrPa.Shell')) ? 'shell/CqrPa.Shell' : null,
  core_src: existsSync(path.join(root, 'core/src')) ? 'core/src' : null,
  api_dispatch: existsSync(path.join(root, dispatchRel)) ? dispatchRel : null,
  rulebook: rulebookDocs
    ? path.relative(root, rulebookDocs).replace(/\\/g, '/')
    : null,
  rulebook_canonical: rulebookRoot
    ? path.relative(root, rulebookRoot).replace(/\\/g, '/')
    : null,
  agents_md: existsSync(path.join(root, 'AGENTS.md')) ? 'AGENTS.md' : null,
  ui_facts: existsSync(path.join(root, 'core/config/defaults/ui-facts.json'))
    ? 'core/config/defaults/ui-facts.json'
    : null,
  skill_toggle: existsSync(path.join(root, 'ui/workspace/src/components/ChatPane.tsx'))
    ? 'ui/workspace/src/components/ChatPane.tsx'
    : null,
};

const memoryFiles = ['AGENTS.md', ...rulebookMemoryFileRels(root)].filter((rel, i, arr) => arr.indexOf(rel) === i);

const facts = {
  version: 1,
  generated_at: new Date().toISOString(),
  note: 'Build-generated. Prefer over memory. Re-run: node tools/sync-product-facts.mjs',
  layout,
  memory_files: memoryFiles,
  api: {
    source: ROUTES_DIR_REL,
    roots: apiRoots,
    route_count: routes.length,
    // N6 (B1): every route; the prompt sample is cut and noted by the prompt ledger instead.
    routes,
  },
};

const outDir = path.join(root, 'core', 'config', 'defaults');
mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'product-facts.json');
writeFileSync(outPath, `${JSON.stringify(facts, null, 2)}\n`, 'utf8');

console.log(
  `sync-product-facts: ${routes.length} routes, ${apiRoots.length} roots → ${path.relative(root, outPath)}`,
);
