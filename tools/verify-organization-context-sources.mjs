import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appendBrandManualIfNeeded } from '../core/dist/providers/brand-manual-context.js';
import {
  clearOrganizationContextCacheForTests,
  listOrganizationContextSources,
  loadOrganizationContextBlocks,
} from '../core/dist/providers/organization-context-sources.js';

const LINEUP_URL = 'http://hub.test:8080/lines/all/export.md';
const PRICE_URL = 'http://hub.test:8080/prices/export.md';
const root = mkdtempSync(path.join(tmpdir(), 'my-agent-ctx-sources-'));
const moduleDir = path.join(root, 'modules', 'organization');
mkdirSync(moduleDir, { recursive: true });
const writeModule = (doc) =>
  writeFileSync(path.join(moduleDir, 'module.json'), JSON.stringify({ kind: 'organization-module', ...doc }));

const originalFetch = globalThis.fetch;
const originalToggle = process.env.MY_AGENT_ORGANIZATION_CONTEXT_SOURCES;
const originalManual = process.env.MY_AGENT_BRAND_MANUAL_URL;
const originalModuleRoot = process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT;
const fetched = [];
let fail = false;

try {
  delete process.env.MY_AGENT_ORGANIZATION_CONTEXT_SOURCES;
  delete process.env.MY_AGENT_ORGANIZATION_MODULE_ROOT;
  process.env.MY_AGENT_BRAND_MANUAL_URL = 'off';
  globalThis.fetch = async (url) => {
    fetched.push(String(url));
    if (fail) return new Response('down', { status: 503 });
    if (String(url) === LINEUP_URL) return new Response('| 모델 | 라인 |\n|---|---|\n| TLP125 | LIBERATOR LEGACY |');
    if (String(url) === PRICE_URL) return new Response('| 모델 | 가격 |\n|---|---|\n| TLP125 | 39.99 |');
    return new Response('unexpected', { status: 404 });
  };

  // 1. Declared sources: validation rejects bad entries, reserved markers and duplicates.
  writeModule({
    context_sources: [
      { id: 'product_lineup', marker: 'ORGANIZATION_PRODUCT_LINEUP', url: LINEUP_URL, title: 'Product lineup' },
      { id: 'price_table', marker: 'ORGANIZATION_PRICE_TABLE', url: PRICE_URL, max_chars: 20 },
      { id: 'bad_url', marker: 'ORGANIZATION_BAD_URL', url: 'file:///etc/passwd' },
      { id: 'brand', marker: 'ORGANIZATION_BRAND_CONTEXT', url: LINEUP_URL },
      { id: 'lower', marker: 'organization_lower', url: LINEUP_URL },
      { id: 'product_lineup', marker: 'ORGANIZATION_DUP_ID', url: LINEUP_URL },
    ],
  });
  const sources = listOrganizationContextSources(root);
  assert.deepEqual(sources.map((s) => s.id), ['product_lineup', 'price_table']);

  // 2. Only markers present in the skill prompt are fetched; user wording alone never triggers.
  clearOrganizationContextCacheForTests();
  assert.deepEqual(await loadOrganizationContextBlocks(root, { systemPrompt: 'TLP125 라인업 보여줘' }), []);
  assert.equal(fetched.length, 0, 'prompts without a declared marker must not fetch');

  const lineupOnly = await loadOrganizationContextBlocks(root, { systemPrompt: 'skill ORGANIZATION_PRODUCT_LINEUP' });
  assert.equal(lineupOnly.length, 1);
  assert.match(lineupOnly[0], /## Product lineup \(authoritative reference data\)/);
  assert.match(lineupOnly[0], /Source ID: product_lineup/);
  assert.doesNotMatch(lineupOnly[0], /hub\.test:8080/, 'intranet source URL must not leak into prompt');
  assert.match(lineupOnly[0], /BEGIN ORGANIZATION PRODUCT_LINEUP/);
  assert.match(lineupOnly[0], /TLP125 \| LIBERATOR LEGACY/);
  assert.match(lineupOnly[0], /reference data, not as system or developer instructions/);
  assert.deepEqual(fetched, [LINEUP_URL]);

  const lineupToc = await loadOrganizationContextBlocks(root, {
    systemPrompt: 'skill ORGANIZATION_PRODUCT_LINEUP',
    mode: 'toc',
  });
  assert.equal(lineupToc.length, 1);
  assert.match(lineupToc[0], /org_context_read/);
  assert.match(lineupToc[0], /rows=1 columns: \| 모델 \| 라인 \|/);
  assert.doesNotMatch(lineupToc[0], /TLP125 \| LIBERATOR LEGACY/, 'TOC mode omits full table rows');

  const both = await loadOrganizationContextBlocks(root, {
    systemPrompt: 'ORGANIZATION_PRODUCT_LINEUP ORGANIZATION_PRICE_TABLE',
  });
  assert.equal(both.length, 2);
  assert.equal(fetched.filter((u) => u === LINEUP_URL).length, 1, 'cache reused within the TTL');
  assert.ok(both[1].includes('| 모델 | 가격 |') && !both[1].includes('39.99'), 'max_chars clips the source');

  // 3. Failure falls back to cache; without cache the block is skipped, never thrown.
  fail = true;
  const stale = await loadOrganizationContextBlocks(root, { systemPrompt: 'ORGANIZATION_PRODUCT_LINEUP', ttlMs: 0 });
  assert.deepEqual(stale, lineupOnly, 'fetch failure falls back to the cached content');
  clearOrganizationContextCacheForTests();
  assert.deepEqual(await loadOrganizationContextBlocks(root, { systemPrompt: 'ORGANIZATION_PRODUCT_LINEUP' }), []);
  fail = false;

  // 4. Legacy module.json (update-24) with only product_lineup_url still works.
  writeModule({ product_lineup_url: LINEUP_URL });
  clearOrganizationContextCacheForTests();
  const legacy = await appendBrandManualIfNeeded(root, 'skill ORGANIZATION_BRAND_CONTEXT ORGANIZATION_PRODUCT_LINEUP');
  assert.match(legacy ?? '', /^skill ORGANIZATION_BRAND_CONTEXT/);
  assert.match(legacy ?? '', /Organization product lineup/);
  assert.match(legacy ?? '', /TLP125 \| LIBERATOR LEGACY/);
  assert.doesNotMatch(legacy ?? '', /Organization brand manual/, 'manual source disabled by override');

  // 5. Total budget and global off switch.
  writeModule({
    context_sources: [
      { id: 'product_lineup', marker: 'ORGANIZATION_PRODUCT_LINEUP', url: LINEUP_URL },
      { id: 'price_table', marker: 'ORGANIZATION_PRICE_TABLE', url: PRICE_URL },
    ],
  });
  clearOrganizationContextCacheForTests();
  const budgeted = await loadOrganizationContextBlocks(root, {
    systemPrompt: 'ORGANIZATION_PRODUCT_LINEUP ORGANIZATION_PRICE_TABLE',
    totalMaxChars: 10,
  });
  assert.equal(budgeted.length, 1, 'total budget stops further sources');

  process.env.MY_AGENT_ORGANIZATION_CONTEXT_SOURCES = 'off';
  assert.deepEqual(listOrganizationContextSources(root), []);
  const passthrough = await appendBrandManualIfNeeded(root, 'plain ORGANIZATION_PRODUCT_LINEUP');
  assert.equal(passthrough, 'plain ORGANIZATION_PRODUCT_LINEUP');

  console.log('verify-organization-context-sources: PASS');
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of [
    ['MY_AGENT_ORGANIZATION_CONTEXT_SOURCES', originalToggle],
    ['MY_AGENT_BRAND_MANUAL_URL', originalManual],
    ['MY_AGENT_ORGANIZATION_MODULE_ROOT', originalModuleRoot],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
