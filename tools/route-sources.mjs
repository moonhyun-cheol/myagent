// API route sources (N5): core/src/routes/dispatch.ts holds the ordered ROUTE_TABLE and each
// route group lives in its own core/src/routes/*-routes.ts module. Source scanners (product
// facts, source-shape tests) read all of them through this helper instead of dispatch.ts alone.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROUTES_DIR_REL = 'core/src/routes';

/**
 * Relative paths of every route source: dispatch.ts first, then the route groups in
 * ROUTE_TABLE (match) order, then the remaining helper modules by name.
 */
export function routeSourceFiles(root) {
  const base = root instanceof URL ? fileURLToPath(root) : root;
  const dir = path.join(base, ROUTES_DIR_REL);
  const names = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'));
  const dispatch = readFileSync(path.join(dir, 'dispatch.ts'), 'utf8');
  const tableOrder = [...dispatch.matchAll(/from '\.\/([\w-]+-routes)\.js'/g)].map((m) => `${m[1]}.ts`);
  const ordered = ['dispatch.ts', ...tableOrder.filter((name) => names.includes(name))];
  const rest = names.filter((name) => !ordered.includes(name)).sort();
  return [...ordered, ...rest].map((name) => `${ROUTES_DIR_REL}/${name}`);
}

/** All route sources joined into one text (each file prefixed with a marker comment). */
export function readRouteSources(root) {
  const base = root instanceof URL ? fileURLToPath(root) : root;
  return routeSourceFiles(base)
    .map((rel) => `// ==== ${rel}\n${readFileSync(path.join(base, rel), 'utf8')}`)
    .join('\n');
}
