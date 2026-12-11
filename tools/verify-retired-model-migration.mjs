// Verifies GPT Sol 5.6 -> 6.1 -> 6.2 & current default matrix: bundled default list + one-time migration of saved picks.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrateRetiredModelDefaults } from '../core/dist/config/retired-model-migration.js';
import { defaultCompanyModelIds, loadCurateConfig } from '../core/dist/providers/remote-model-curate.js';

const defaults = defaultCompanyModelIds(loadCurateConfig(true));
assert.ok(defaults.includes('openai/gpt-6.2-sol'), 'default company list must include 6.2 Sol');
assert.ok(!defaults.includes('openai/gpt-6.1-sol'), 'default company list must drop 6.1 Sol');
assert.ok(!defaults.includes('openai/gpt-5.6-sol'), 'default company list must drop 5.6 Sol');

const providersDoc = JSON.parse(readFileSync(new URL('../core/config/defaults/providers.json', import.meta.url), 'utf8'));
const providers = providersDoc.providers ?? providersDoc;
const byId = Object.fromEntries((Array.isArray(providers) ? providers : []).map((p) => [p.id, p]));
if (byId.openai) assert.equal(byId.openai.default_model, 'gpt-6.2-sol');
if (byId.anthropic) assert.equal(byId.anthropic.default_model, 'claude-sonnet-5-5');
if (byId.google) assert.equal(byId.google.default_model, 'gemini-4-neon');
if (byId.custom) assert.equal(byId.custom.default_model, 'openai/gpt-6.2-sol');

function fakeStore(entries) {
  return {
    entries,
    calls: 0,
    migrateSavedModelIds(map) {
      this.calls += 1;
      const changed = [];
      for (const [id, e] of Object.entries(this.entries)) {
        const next = map[id]?.[e.model_id];
        if (next) { e.model_id = next; changed.push(id); }
      }
      return changed;
    },
  };
}

const root = mkdtempSync(path.join(os.tmpdir(), 'retired-model-'));
try {
  const cfgDir = path.join(root, 'config');
  mkdirSync(cfgDir, { recursive: true });
  const cfg = path.join(cfgDir, 'user-overrides.json');
  const oldPick = `provider:custom@${encodeURIComponent('openai/gpt-5.6-sol')}`;
  writeFileSync(cfg, JSON.stringify({
    default_model: oldPick,
    scheduler_default_model: `provider:custom@${encodeURIComponent('openai/gpt-5.6-luna')}`,
    company_model_ids: ['openai/gpt-5.6-sol', 'anthropic/claude-fable-5.1', 'openai/gpt-6.1-sol', 'x-ai/grok-4.6'],
  }));
  const store = fakeStore({
    custom: { model_id: 'openai/gpt-5.6-sol' },
    openai: { model_id: 'gpt-5.6-sol' },
    anthropic: { model_id: 'claude-opus-4-8' },
    google: { model_id: 'gemini-3.1-pro-preview' },
    x: { model_id: 'keep' },
  });

  const r1 = migrateRetiredModelDefaults({ userConfigPath: cfg, cqrRoot: root, providerStore: store });
  assert.deepEqual(r1.applied, ['sol-5.6-to-6.1', 'sol-6.1-to-6.2']);
  const saved = JSON.parse(readFileSync(cfg, 'utf8'));
  assert.equal(saved.default_model, `provider:custom@${encodeURIComponent('openai/gpt-6.2-sol')}`);
  assert.equal(saved.scheduler_default_model, `provider:custom@${encodeURIComponent('openai/gpt-6-luna')}`);
  assert.deepEqual(saved.company_model_ids, ['openai/gpt-6.2-sol', 'anthropic/claude-fable-5.2', 'x-ai/grok-4.7']);
  assert.deepEqual(saved.model_migrations, ['sol-5.6-to-6.1', 'sol-6.1-to-6.2']);
  assert.equal(store.entries.custom.model_id, 'openai/gpt-6.2-sol');
  assert.equal(store.entries.openai.model_id, 'gpt-6.2-sol');
  assert.equal(store.entries.anthropic.model_id, 'claude-sonnet-5-5');
  assert.equal(store.entries.google.model_id, 'gemini-4-neon');
  assert.equal(store.entries.x.model_id, 'keep');

  // Runs once: a later deliberate 6.1 or 5.6 pick is respected.
  const deliberate61 = `provider:custom@${encodeURIComponent('openai/gpt-6.1-sol')}`;
  writeFileSync(cfg, JSON.stringify({ ...saved, default_model: deliberate61 }));
  const callsAfterFirst = store.calls;
  const r2 = migrateRetiredModelDefaults({ userConfigPath: cfg, cqrRoot: root, providerStore: store });
  assert.deepEqual(r2.applied, []);
  assert.equal(JSON.parse(readFileSync(cfg, 'utf8')).default_model, deliberate61);
  assert.equal(store.calls, callsAfterFirst);

  // Install already on sol-5.6-to-6.1 upgrades only sol-6.1-to-6.2 and preserves explicit custom image models.
  const cfg61 = path.join(root, 'from61', 'user-overrides.json');
  mkdirSync(path.dirname(cfg61), { recursive: true });
  writeFileSync(cfg61, JSON.stringify({
    default_model: deliberate61,
    company_model_ids: ['openai/gpt-6.2-sol', 'google/gemini-3-pro-image', 'google/gemini-nano-banana-3'],
    model_migrations: ['sol-5.6-to-6.1'],
  }));
  const store61 = fakeStore({ custom: { model_id: 'openai/gpt-6.1-sol' } });
  const r61 = migrateRetiredModelDefaults({ userConfigPath: cfg61, cqrRoot: root, providerStore: store61 });
  assert.deepEqual(r61.applied, ['sol-6.1-to-6.2']);
  const saved61 = JSON.parse(readFileSync(cfg61, 'utf8'));
  assert.equal(saved61.default_model, `provider:custom@${encodeURIComponent('openai/gpt-6.2-sol')}`);
  assert.deepEqual(saved61.company_model_ids, ['openai/gpt-6.2-sol', 'google/gemini-3-pro-image', 'google/gemini-nano-banana-3']);
  assert.equal(store61.entries.custom.model_id, 'openai/gpt-6.2-sol');

  // Fresh install: no overrides file is created when nothing changed.
  const fresh = path.join(root, 'fresh', 'user-overrides.json');
  mkdirSync(path.dirname(fresh), { recursive: true });
  migrateRetiredModelDefaults({ userConfigPath: fresh, cqrRoot: root, providerStore: fakeStore({}) });
  assert.equal(existsSync(fresh), false);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify({ ok: true, checks: ['default list 6.2 Sol', 'saved picks migrated (5.6->6.1->6.2 & 6.1->6.2)', 'runs once', 'fresh install untouched'] }));
