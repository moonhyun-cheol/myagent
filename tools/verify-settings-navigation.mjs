import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chromium } from 'playwright';
import { createServer } from '../ui/workspace/node_modules/vite/dist/node/index.js';

const assets = 'ui/workspace/dist/assets';
assert.ok(readdirSync(assets).some(name => name.endsWith('.js') && readFileSync(`${assets}/${name}`, 'utf8').includes('settings-diagnostics')));
const server = await createServer({ root: 'ui/workspace', configFile: false, logLevel: 'error', server: { host: '127.0.0.1', port: 0 }, plugins: [{
  name: 'settings-test',
  resolveId(id) { if (id === '/test-entry.js') return '\0settings'; },
  load(id) { if (id === '\0settings') return `import React from 'react'; import {createRoot} from 'react-dom/client'; import {SettingsModal} from '/src/components/SettingsModal.tsx'; createRoot(document.getElementById('app')).render(React.createElement(SettingsModal,{open:true,onClose:()=>{}}));`; },
}] });
let browser;
try {
  await server.listen();
  const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p => p && existsSync(p));
  browser = await chromium.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 940, height: 640 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', e => { console.error(e.message); errors.push(e.message); });
  const personal = { content: 'before', template_content: 'template', max_chars: 5000, path: 'fixture' };
  const writes = [];
  await page.route('**/*', route => {
    const req = route.request();
    if (req.resourceType() === 'document') return route.fulfill({contentType:'text/html',body:'<div id="app"></div><script type="module" src="/test-entry.js"></script>'});
    if (!['fetch','xhr'].includes(req.resourceType())) return route.continue();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') writes.push(path);
    if (path === '/config/user-agents' && req.method() === 'PUT') personal.content = req.postDataJSON().content;
    const data = {
      '/config': { agent_reasoning:'auto', approval_delegation:'off' },
      '/config/user-agents': personal,
      '/config/approval-reviewer': { candidates:[], selected:'fixture', default:'fixture', card_triage:true },
    }[path];
    return data ? route.fulfill({json:data}) : route.fulfill({status:404,json:{}});
  });
  await page.goto(server.resolvedUrls.local[0]);
  const test = name => page.getByTestId('settings-' + name);
  const search = async text => { const input = page.getByLabel('설정 검색'); await input.fill(text); await input.press('Enter'); };
  await test('nav-general').waitFor();
  assert.equal(await page.locator('nav button').count(),7);
  await search('진단');
  assert.equal(await test('diagnostics').evaluate(el => el.open),true);
  await search('판단 모델');
  await test('approval-reviewer-model').waitFor();
  assert.ok(await test('approval-card-triage').isChecked());
  assert.equal(await test('approval-delegation-mode').inputValue(),'off');
  await search('추론');
  await test('reasoning-level').waitFor();
  const heading = await page.getByRole('heading',{name:'AI 모델',exact:true}).boundingBox();
  assert.ok((await test('reasoning-level').boundingBox()).y > heading.y + heading.height);
  await page.locator('summary').filter({hasText:'개인 모델 추가'}).click();
  await search('agents.md');
  await test('user-agents-textarea').fill('after');
  await test('user-agents-save').click();
  await page.getByRole('status').waitFor();
  await page.reload();
  await search('개인화');
  assert.equal(await test('user-agents-textarea').inputValue(),'after');
  await test('nav-workspaces').click();
  await test('tab-data').click();
  await test('nav-general').click();
  await test('manage-features').click();
  await page.getByText('← 일반으로 돌아가기').click();
  await search('엑셀');
  await page.getByText('← 일반으로 돌아가기').waitFor();
  await page.getByRole('button',{name:'고급 설정'}).click();
  await test('nav-skills').click();
  await test('nav-mcp').waitFor();
  await search('ssh');
  await page.getByRole('heading',{name:'SSH 서버',exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  assert.deepEqual(writes,['/config/user-agents']);
  console.log('settings-navigation PASS');
} finally { await browser?.close(); await server.close(); }
