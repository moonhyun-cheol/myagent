// N5: core/src/routes/dispatch.ts is an ordered table of route groups (routes/*-routes.ts).
// Checks the table shape and that unmatched requests fall through every group to the 404,
// SPA fallback and removed UI paths still behave, and early groups still answer.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { routeSourceFiles } from './route-sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const routesDir = path.join(root, 'core', 'src', 'routes');
const dist = (rel) => import(pathToFileURL(path.join(root, 'core', 'dist', rel)).href);

let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`  FAIL ${name}\n       ${String(error?.message ?? error).split('\n').slice(0, 6).join('\n       ')}`);
  }
};

const EXPECTED_ORDER = [
  'system', 'automations', 'runtime-admin', 'config', 'fs', 'mcp', 'ssh', 'datasets', 'setup',
  'workspace-ui', 'attachments', 'models-providers', 'outputs', 'projects', 'organization', 'memory',
  'skills', 'profiles', 'agent-plugins', 'sessions', 'chat', 'research-browser',
];

const { ROUTE_TABLE, dispatchApiRequest } = await dist('routes/dispatch.js');
const { NEXT_ROUTE } = await dist('routes/route-context.js');

function fakeRes() {
  const res = { status: 0, headers: {}, body: '' };
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers ?? {}; return res; };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.end = (body) => { res.body = body == null ? '' : String(body); };
  return res;
}
const uiDir = mkdtempSync(path.join(os.tmpdir(), 'route-table-ui-'));
writeFileSync(path.join(uiDir, 'index.html'), '<html><head></head><body>ui</body></html>');
const ctx = { workspaceUiDir: uiDir, appVersion: 'test', cqrRoot: root, userConfigPath: path.join(uiDir, 'none.json') };
const request = async (method, pathname) => {
  const res = fakeRes();
  const req = { method, headers: {}, url: pathname };
  await dispatchApiRequest(ctx, req, res, new URL(`http://127.0.0.1${pathname}`), method);
  return res;
};

try {
  await check('ROUTE_TABLE lists every route group once, in the original match order', () => {
    assert.deepEqual(ROUTE_TABLE.map((row) => row.group), EXPECTED_ORDER);
    const modules = readdirSync(routesDir).filter((name) => name.endsWith('-routes.ts')).map((name) => name.replace(/-routes\.ts$/, ''));
    assert.deepEqual([...modules].sort(), [...EXPECTED_ORDER].sort());
  });

  await check('dispatch.ts keeps no route condition of its own', () => {
    const src = readFileSync(path.join(routesDir, 'dispatch.ts'), 'utf8');
    assert.doesNotMatch(src, /url\.pathname (===|\.startsWith)|\.match\(\/\^/);
    assert.ok(src.split('\n').length < 150, 'dispatch.ts should stay a small table');
  });

  await check('each group module exports one handler that falls through with NEXT_ROUTE', () => {
    for (const group of EXPECTED_ORDER) {
      const src = readFileSync(path.join(routesDir, `${group}-routes.ts`), 'utf8');
      assert.equal((src.match(/^export async function handle\w+Routes\(rc: RouteContext\): Promise<RouteOutcome> \{$/gm) ?? []).length, 1, group);
      assert.match(src.trimEnd(), /\n {2}return NEXT_ROUTE;\n\}$/, group);
    }
  });

  await check('route-sources helper reads dispatch.ts first, then groups in table order', () => {
    const files = routeSourceFiles(root).map((rel) => path.basename(rel));
    assert.equal(files[0], 'dispatch.ts');
    assert.deepEqual(files.slice(1, 1 + EXPECTED_ORDER.length), EXPECTED_ORDER.map((g) => `${g}-routes.ts`));
  });

  await check('an unmatched request passes through every group and gets the 404', async () => {
    const rc = { ctx, req: { method: 'GET', headers: {} }, res: fakeRes(), url: new URL('http://127.0.0.1/n5-unmatched.json'), method: 'GET', workspaceRootForRequest: () => null };
    for (const row of ROUTE_TABLE) assert.equal(await row.handle(rc), NEXT_ROUTE, row.group);
    const res = await request('GET', '/n5-unmatched.json');
    assert.equal(res.status, 404);
    assert.deepEqual(JSON.parse(res.body), { error: 'Not found' });
    assert.equal((await request('PATCH', '/health')).status, 404);
  });

  await check('first group still answers (GET /system/runs/active)', async () => {
    const res = await request('GET', '/system/runs/active');
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ['count', 'kinds', 'sessions']);
  });

  await check('workspace UI: SPA fallback serves index.html, removed and API paths do not', async () => {
    const spa = await request('GET', '/some/spa/page');
    assert.equal(spa.status, 200);
    assert.match(spa.body, /<body>ui<\/body>/);
    assert.equal((await request('GET', '/')).status, 200);
    for (const removed of ['/legacy', '/launcher/x', '/ui/x']) assert.equal((await request('GET', removed)).status, 404, removed);
    const api = await request('GET', '/nope-api-root/x');
    assert.equal(api.status, 200, 'unknown non-API root is still a SPA path');
    const apiRoot = await request('GET', '/memory-not-a-route');
    assert.equal(apiRoot.status, 404, 'paths under an API root never get the SPA page');
  });
} finally {
  rmSync(uiDir, { recursive: true, force: true });
}

if (failed) {
  console.error(`verify-route-table: ${failed} failed`);
  process.exit(1);
}
console.log('verify-route-table: PASS');
