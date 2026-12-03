import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from '../ui/workspace/node_modules/vite/dist/node/index.js';

// Isolated browser fixture for the composer 「생성 옵션」 panel (contract-driven controls).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const video = {
  value: 'provider:custom@google%2Fgemini-omni-1.2-flash', label: 'Omni · 동영상', kind: 'provider', access_mode: 'managed', provider_id: 'custom', category: 'video',
  media_options: { kind: 'video', source: 'openrouter', defaults: { duration: 4 },
    pricing_skus: { duration_seconds_with_audio_360p: '0.023172', duration_seconds_with_audio_720p: '0.069504' },
    options: [
      { name: 'resolution', type: 'enum', values: ['720p', '360p'], label: '해상도' },
      { name: 'duration', type: 'enum', values: [3, 4, 8], label: '길이(초)' },
      { name: 'generate_audio', type: 'boolean', label: '오디오 생성' },
      { name: 'upscale_factor', type: 'range', min: 1.5, max: 3 },
      { name: 'n', type: 'range', min: 1, max: 1 },
    ] },
};
const image = {
  value: 'provider:custom@google%2Fgemini-nano-banana-2.1', label: 'Banana · 이미지', kind: 'provider', access_mode: 'managed', provider_id: 'custom', category: 'image',
  media_options: { kind: 'image', source: 'openrouter', references: { min: 0, max: 14 }, options: [{ name: 'aspect_ratio', type: 'enum', values: ['1:1', '9:16'], label: '화면비' }] },
};
const chat = { value: 'provider:custom@vendor%2Fchat', label: '채팅 모델', kind: 'provider', access_mode: 'managed', provider_id: 'custom' };
// Old-format catalog snapshot: the contract arrives with no option descriptors yet.
const empty = {
  value: 'provider:custom@vendor%2Fnew-image', label: 'New · 이미지', kind: 'provider', access_mode: 'managed', provider_id: 'custom', category: 'image',
  media_options: { kind: 'image', source: 'openrouter', options: [] },
};
const payload = { options: [{ value: 'auto', label: '기본 (자동)', access_mode: 'auto' }, chat, video, image, empty], company_models: { selected: [], defaults: [], featured: [], recent: [], available: [] } };
const entry = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { ChatPane } from '/src/components/ChatPane.tsx';
  import { useWorkspaceStore } from '/src/store/workspaceStore.ts';
  import { mediaOptionsForRequest } from '/src/lib/mediaOptions.ts';
  import '/src/index.css';
  window.fixtureStore = useWorkspaceStore;
  window.mediaOptionsForRequest = mediaOptionsForRequest;
  createRoot(document.getElementById('root')).render(React.createElement(ChatPane));
`;
const chromiumPath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find((p) => p && existsSync(p));
let server;
let browser;
try {
  server = await createServer({
    root: path.join(root, 'ui/workspace'), configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0 },
    plugins: [{
      name: 'media-options-fixture',
      resolveId(id) { if (id === '/media-entry.js') return '\0media-entry'; },
      load(id) { if (id === '\0media-entry') return entry; },
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          const url = new URL(req.url, 'http://127.0.0.1');
          const json = (data) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
          if (url.pathname === '/test') { res.setHeader('Content-Type', 'text/html'); res.end('<html><body><div id="root" style="height:100vh"></div><script type="module" src="/media-entry.js"></script></body></html>'); return; }
          if (url.pathname === '/models/picker') return json(payload);
          if (url.pathname === '/providers') return json({ providers: [] });
          if (url.pathname.startsWith('/config')) return json({});
          if (url.pathname === '/skills/selectable') return json({ skills: [] });
          if (url.pathname.startsWith('/sessions')) return json({ sessions: [], attachments: [] });
          next();
        });
      },
    }],
  });
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, ...(chromiumPath ? { executablePath: chromiumPath } : {}) });
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${origin}/test`);
  await page.getByTestId('chat-model-select').waitFor();
  await page.evaluate(async () => { await window.fixtureStore.getState().refreshModelPicker(); });
  const pick = async (name) => { await page.getByTestId('chat-model-select').click(); await page.getByRole('option', { name, exact: true }).click(); };

  await pick('채팅 모델');
  assert.equal(await page.getByTestId('chat-media-options-button').count(), 0, 'no panel for chat models');
  await pick('Omni · 동영상');
  await page.getByTestId('chat-media-options-button').click();
  const panel = page.getByTestId('chat-media-options-panel');
  await panel.waitFor();
  assert.equal(await panel.locator('[data-option="n"]').count(), 0, 'no control when the contract leaves no choice');
  assert.equal(await panel.locator('[data-option="upscale_factor"]').getAttribute('step'), 'any', 'fractional range');
  assert.match(await panel.locator('[data-option="duration"] option').first().innerText(), /기본 4/);
  assert.match(await panel.getByTestId('chat-media-options-model').innerText(), /^Omni ·/, 'panel names the model without the kind suffix');
  // Booleans are a 3-way segment (default / on / off), not a dropdown.
  await panel.locator('[data-option="generate_audio"] [role="radio"]', { hasText: '끔' }).click();
  assert.equal(await panel.locator('[data-option="generate_audio"] [aria-checked="true"]').innerText(), '끔');
  await panel.locator('[data-option="generate_audio"] [role="radio"]').first().click();
  // Cost/reset footer stays inside the viewport of the panel (not scrolled away).
  const foot = await panel.locator('.media-options-foot').boundingBox();
  const box = await panel.boundingBox();
  assert.ok(foot && box && foot.y + foot.height <= box.y + box.height + 1, 'footer visible');
  await panel.locator('[data-option="resolution"]').selectOption('360p');
  await panel.getByTestId('chat-media-options-estimate').filter({ hasText: '$0.093' }).waitFor();
  await panel.locator('[data-option="duration"]').selectOption('8');
  await panel.getByTestId('chat-media-options-estimate').filter({ hasText: '$0.185' }).waitFor();
  await panel.getByTestId('chat-media-options-interpret').check();
  const req = await page.evaluate((c) => window.mediaOptionsForRequest(c.value, c.media_options), video);
  assert.deepEqual(req, { values: { resolution: '360p', duration: 8 }, interpret: true }, 'only explicit choices are sent');
  assert.match(await page.getByTestId('chat-media-options-button').innerText(), /생성 옵션 2 · 문장 읽기/);
  await page.keyboard.press('Escape');

  // Switching to another model carries only what its contract accepts.
  await pick('Banana · 이미지');
  await page.getByTestId('chat-media-options-button').click();
  await panel.waitFor();
  await panel.getByText('참고 이미지 0~14개 첨부 가능').waitFor();
  const imageReq = await page.evaluate((c) => window.mediaOptionsForRequest(c.value, c.media_options), image);
  assert.equal(imageReq, undefined, 'video choices do not leak into an image model');
  await panel.locator('[data-option="aspect_ratio"]').selectOption('9:16');
  await panel.getByTestId('chat-media-options-reset').click();
  assert.equal(await page.evaluate((c) => window.mediaOptionsForRequest(c.value, c.media_options), image), undefined);
  await page.keyboard.press('Escape');

  // A contract without descriptors is not a silently disabled button: it explains and offers a reload.
  await pick('New · 이미지');
  assert.equal(await page.getByTestId('chat-media-options-button').isDisabled(), false, 'button stays usable');
  await page.getByTestId('chat-media-options-button').click();
  await panel.getByTestId('chat-media-options-empty').waitFor();
  await panel.getByTestId('chat-media-options-reload').waitFor();
  assert.deepEqual(errors, []);
  console.log('verify-media-options-ui: contract controls, estimate, explicit-only request, model switch, reset OK');
} finally {
  await browser?.close();
  await server?.close();
}
