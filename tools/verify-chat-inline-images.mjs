import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from '../ui/workspace/node_modules/vite/dist/node/index.js';

const chromiumPath = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const entry = `import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {MessageMarkdown} from '/src/components/MessageMarkdown.tsx';
import {resolveChatImageSrc} from '/src/lib/chatImageSrc.ts';
window.resolveChatImageSrc=resolveChatImageSrc;
function App(){
const [text,setText]=useState('');
const [cfg,setCfg]=useState({filesRoot:'C:/work/작지',sessionId:'S1',mode:'workspace'});
window.fixture=setText;window.setConfig=setCfg;
const resolver=cfg.mode==='workspace'?(s)=>resolveChatImageSrc(s,{filesRoot:cfg.filesRoot,sessionId:cfg.sessionId}):cfg.mode==='broken'?()=>({src:'data:image/png;base64,AAAA'}):undefined;
return React.createElement(MessageMarkdown,{text,onOpenUrl:u=>window.opened=u,copyText:async()=>true,resolveImageSrc:resolver,onOpenImage:(src,alt)=>{window.openedImage={src,alt};}});
}
createRoot(document.getElementById('root')).render(React.createElement(App));`;

const server = await createServer({
  root: path.join(root, 'ui/workspace'),
  configFile: false,
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 0 },
  plugins: [{
    name: 'chat-image-test',
    resolveId(id) { if (id === '/test-entry.js') return '\0test-entry'; },
    load(id) { if (id === '\0test-entry') return entry; },
    configureServer(s) {
      s.middlewares.use((req, res, next) => {
        if (req.url !== '/test') return next();
        res.setHeader('Content-Type', 'text/html');
        res.end('<html><body style="margin:8px"><div id="root"></div><script type="module" src="/test-entry.js"></script></body></html>');
      });
    },
  }],
});

let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, ...(chromiumPath ? { executablePath: chromiumPath } : {}) });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Serve a real 1x1 PNG for the paths the answer asks for, and record every request URL.
  const fetched = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (/\/(fs\/workspace-raw|outputs\/browser|attachments)\b/.test(url)) {
      fetched.push(url.replace(/^https?:\/\/[^/]+/, ''));
      return route.fulfill({ status: 200, contentType: 'image/png', body: png });
    }
    return route.continue();
  });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/test`);
  await page.waitForFunction(() => !!window.fixture && !!window.resolveChatImageSrc);

  // 1) Path resolution rules (pure function).
  const resolved = await page.evaluate(() => {
    const r = window.resolveChatImageSrc;
    const ctx = { filesRoot: 'C:/work/작지', sessionId: 'S1' };
    return {
      absInside: r('C:/work/작지/TXS103_허벅지포켓.png', ctx),
      absInsideBackslash: r('C:\\work\\작지\\TXS103_허벅지포켓.png', ctx),
      absEncoded: r('C:/work/%EC%9E%91%EC%A7%80/TXS103_%ED%97%88%EB%B2%85%EC%A7%80%ED%8F%AC%EC%BC%93.png', ctx),
      relSimple: r('TXS103_허벅지포켓.png', ctx),
      relNested: r('./작지/x.PNG', ctx),
      relEscape: r('../secret.png', ctx),
      absOutside: r('C:/Windows/win.ini', ctx),
      absOutsideImg: r('C:/other/x.png', ctx),
      noRoot: r('x.png', { sessionId: 'S1' }),
      remote: r('https://example.invalid/tracker.png', ctx),
      protocolRelative: r('//example.invalid/x.png', ctx),
      dataUrl: r('data:image/png;base64,AAAA', ctx),
      unc: r('//nas/share/a.png', ctx),
      svg: r('logo.svg', ctx),
      outputs: r('/outputs/browser/sid/downloads/x.png', ctx),
      outputsOther: r('/outputs/videos/sid/x.mp4', ctx),
      attachment: r('/attachments/abc123', ctx),
      attachmentNoSession: r('/attachments/abc123', { filesRoot: 'C:/work/작지' }),
      rootItself: r('C:/work/작지', ctx),
      empty: r('', ctx),
      angle: r('<C:/work/작지/a b.png>', ctx),
      rawInside: r('/fs/workspace-raw?path=a%20b.png&session=OTHER', ctx),
      rawOutside: r('/fs/workspace-raw?path=C%3A%2Fother%2Fx.png&session=S1', ctx),
      rawEscape: r('/fs/workspace-raw?path=..%2Fsecret.png', ctx),
      rawUnc: r('/fs/workspace-raw?path=%2F%2Fnas%2Fshare%2Fa.png', ctx),
    };
  });
  const rawUrl = (rel, session = 'S1') => {
    const params = new URLSearchParams({ path: rel });
    if (session) params.set('session', session);
    return `/fs/workspace-raw?${params.toString()}`;
  };
  assert.deepEqual(resolved.absInside, { src: rawUrl('TXS103_허벅지포켓.png') });
  assert.deepEqual(resolved.absInsideBackslash, { src: rawUrl('TXS103_허벅지포켓.png') });
  assert.deepEqual(resolved.absEncoded, { src: rawUrl('TXS103_허벅지포켓.png') });
  assert.deepEqual(resolved.relSimple, { src: rawUrl('TXS103_허벅지포켓.png') });
  assert.deepEqual(resolved.relNested, { src: rawUrl('작지/x.PNG') });
  assert.equal(resolved.relEscape.src, null);
  assert.equal(resolved.absOutside.src, null);
  assert.equal(resolved.absOutsideImg.src, null);
  assert.match(resolved.absOutsideImg.message, /작업 폴더 밖/);
  assert.equal(resolved.noRoot.src, null);
  assert.match(resolved.noRoot.message, /작업 폴더를 연결/);
  assert.equal(resolved.remote.src, null);
  assert.match(resolved.remote.message, /외부 이미지 주소/);
  assert.equal(resolved.protocolRelative.src, null);
  assert.equal(resolved.dataUrl.src, null);
  assert.equal(resolved.unc.src, null);
  assert.equal(resolved.svg.src, null);
  assert.deepEqual(resolved.outputs, { src: '/outputs/browser/sid/downloads/x.png' });
  assert.equal(resolved.outputsOther.src, null);
  assert.deepEqual(resolved.attachment, { src: '/attachments/abc123?session=S1' });
  assert.deepEqual(resolved.attachmentNoSession, { src: '/attachments/abc123' });
  assert.equal(resolved.rootItself.src, null);
  assert.equal(resolved.empty.src, null);
  assert.deepEqual(resolved.angle, { src: rawUrl('a b.png') });
  // A hand-written app URL follows the same folder rule and always uses this conversation.
  assert.deepEqual(resolved.rawInside, { src: rawUrl('a b.png') });
  assert.equal(resolved.rawOutside.src, null);
  assert.equal(resolved.rawEscape.src, null);
  assert.equal(resolved.rawUnc.src, null);

  const render = async (text) => {
    await page.evaluate((t) => window.fixture(t), text);
    await page.waitForTimeout(120);
  };
  const setConfig = async (cfg) => {
    await page.evaluate((c) => window.setConfig(c), cfg);
    await page.waitForTimeout(60);
  };

  // 2) Absolute work-folder path in an answer becomes a loadable image, click opens the preview.
  await render('![TXS103 허벅지 포켓 상세도](C:/work/작지/TXS103_허벅지포켓.png)');
  assert.equal(await page.locator('.message-markdown .message-image-label').count(), 0);
  assert.equal(await page.locator('.message-image-failed').count(), 0);
  const img = page.locator('.chat-image img');
  await img.first().waitFor({ timeout: 4000 });
  assert.equal(await img.count(), 1);
  assert.equal(await img.getAttribute('src'), rawUrl('TXS103_허벅지포켓.png'));
  assert.equal(await img.getAttribute('alt'), 'TXS103 허벅지 포켓 상세도');
  assert.equal(await img.getAttribute('loading'), 'lazy');
  assert.ok(fetched.includes(rawUrl('TXS103_허벅지포켓.png')), `image was requested: ${fetched.join(' | ')}`);
  await page.locator('.chat-image-button').click();
  assert.deepEqual(await page.evaluate(() => window.openedImage), {
    src: rawUrl('TXS103_허벅지포켓.png'),
    alt: 'TXS103 허벅지 포켓 상세도',
  });

  // 3) Relative path and several images in one answer.
  await render('![a](pocket.png)\n\n![b](/outputs/browser/sid/downloads/b.png)');
  await page.waitForSelector('.chat-image img');
  assert.equal(await page.locator('.chat-image img').count(), 2);
  assert.equal(await page.locator('.chat-image img').nth(0).getAttribute('src'), rawUrl('pocket.png'));
  assert.equal(await page.locator('.chat-image img').nth(1).getAttribute('src'), '/outputs/browser/sid/downloads/b.png');

  // 4) Blocked sources keep a reason label and never create an <img> request.
  await render('![outside](C:/other/x.png)\n\n![remote](https://example.invalid/tracker.png)\n\n![svg](logo.svg)');
  assert.equal(await page.locator('.message-markdown img').count(), 0);
  const labels = await page.locator('.message-image-label').allInnerTexts();
  assert.equal(labels.length, 3);
  assert.match(labels[0], /작업 폴더 밖의 이미지는 표시하지 않습니다/);
  assert.match(labels[1], /외부 이미지 주소는 자동으로 불러오지 않습니다/);
  assert.match(labels[2], /표시할 수 없는 형식입니다/);
  assert.ok(!fetched.some((u) => u.includes('example.invalid') || u.includes('other/x.png')), 'blocked paths must not be requested');

  // 5) Loading failure offers a retry that re-requests the same file (no model call).
  await setConfig({ filesRoot: 'C:/work/작지', sessionId: 'S1', mode: 'broken' });
  await render('![깨진 이미지](x.png)');
  await page.waitForSelector('.message-image-failed', { timeout: 4000 });
  assert.match(await page.locator('.message-image-failed').innerText(), /불러오지 못했습니다/);
  assert.equal(await page.locator('.message-image-failed button').count(), 1);
  await page.locator('.message-image-failed button').click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.message-image-failed').count(), 1, 'retry keeps the failure state while the file still fails');

  // 6) Without a resolver (other markdown surfaces) the old label remains.
  await setConfig({ filesRoot: 'C:/work/작지', sessionId: 'S1', mode: 'none' });
  await render('![x](pocket.png)');
  assert.equal(await page.locator('.message-markdown img').count(), 0);
  assert.match(await page.locator('.message-image-label').innerText(), /자동 로딩 안 함/);

  assert.deepEqual(errors, []);
  console.log('PASS Chat inline images: work-folder paths (absolute/relative/encoded/backslash) resolve, blocked sources show a reason, click opens preview, failed load offers retry');
} finally {
  await browser?.close();
  await server.close();
}
