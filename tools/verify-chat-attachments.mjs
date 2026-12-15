import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AttachmentService } from '../core/dist/attachments/attachment-service.js';
import {
  buildAttachmentContext,
  collectAttachmentImageDataUrls,
  resolveAttachmentContextIds,
  historyReferenceOnlyIds,
  VISUAL_TURN_DOC_LOOKBACK_USER_TURNS,
} from '../core/dist/attachments/text-extract.js';
import { SessionStore } from '../core/dist/sessions/session-store.js';
import { collectLiveTempRefs, pruneSessionTemp } from '../core/dist/sessions/session-temp-gc.js';
import { describeOfficeStructure, extractOfficeImages } from '../core/dist/attachments/office-structure.js';
import { convertCoreDocument } from '../core/dist/attachments/document-convert.js';
import JSZip from 'jszip';

const base = path.resolve('data/outputs/verify-chat-attachments');
mkdirSync(base, { recursive: true });
const root = mkdtempSync(path.join(base, 'run-'));
try {
  const sessionsDir = path.join(root, 'data/sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const store = new SessionStore(sessionsDir, root);
  const service = new AttachmentService(path.join(root, 'data/attachments'), root, 1024);
  const session = store.ensure('attachment-regression');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9S8AAAAASUVORK5CYII=', 'base64');
  const file = service.saveFile(session.id, '한글 image.png', png);
  const refs = service.messageAttachments([file.id, file.id, 'missing'], session.id);
  assert.equal(refs.length, 1);
  assert.equal(service.messageAttachments([file.id], 'other-chat').length, 0);
  assert.equal(service.listSession('../').length, 0);
  store.append(session.id, { role: 'user', content: '이미지 확인', at: new Date().toISOString(), attachments: refs });
  const reloaded = new SessionStore(sessionsDir, root).load(session.id);
  assert.deepEqual(reloaded.messages[0].attachments, refs);
  const restarted = new AttachmentService(path.join(root, 'data/attachments'), root, 1024);
  assert.deepEqual(restarted.readBytes(file.id, session.id), png);
  assert.deepEqual(restarted.listSession(session.id), refs);
  assert(collectLiveTempRefs(reloaded.messages).attachments.has(file.id));
  pruneSessionTemp(root, session.id, [reloaded]);
  assert.deepEqual(restarted.readBytes(file.id, session.id), png);
  const legacy = service.saveFile(session.id, 'legacy.png', png);
  assert(restarted.listSession(session.id).some((item) => item.id === legacy.id));
  assert(!reloaded.messages[0].attachments.some((item) => item.id === legacy.id));

  const workbook = service.saveFile(session.id, 'design-dates.xlsx', Buffer.from('xlsx-placeholder'));
  const workbookRef = service.messageAttachments([workbook.id], session.id);
  const currentWins = resolveAttachmentContextIds(['new-upload', 'new-upload'], reloaded.messages);
  assert.deepEqual(currentWins, ['new-upload']);
  const restoredWorkbook = resolveAttachmentContextIds([], [
    ...reloaded.messages,
    { role: 'user', content: '엑셀 첨부', at: new Date().toISOString(), attachments: workbookRef },
  ]);
  assert.deepEqual(restoredWorkbook, [workbook.id]);
  // Visual-only turns never hide an earlier document (scan continues past them).
  const imageOnlyKeepsOlderDocs = resolveAttachmentContextIds([], [
    { role: 'user', content: '엑셀 첨부', at: new Date().toISOString(), attachments: workbookRef },
    { role: 'user', content: '이미지 첨부', at: new Date().toISOString(), attachments: refs },
  ]);
  assert.deepEqual(imageOnlyKeepsOlderDocs, [workbook.id]);
  const describe = (id) => {
    const rec = service.get(id, session.id);
    return rec ? { name: rec.original_name, mime: rec.mime } : null;
  };
  const docHistory = [{ role: 'user', content: '엑셀 첨부', at: new Date().toISOString(), attachments: workbookRef }];
  // Current upload is image-only: keep it first and add the latest earlier document.
  assert.deepEqual(resolveAttachmentContextIds([file.id], docHistory, 6, describe), [file.id, workbook.id]);
  // Current upload has a document: current stays authoritative.
  const fresh = service.saveFile(session.id, 'fresh.log', Buffer.from('ERR 1'));
  assert.deepEqual(resolveAttachmentContextIds([file.id, fresh.id], docHistory, 6, describe), [file.id, fresh.id]);
  // Without metadata lookup the legacy current-only rule holds.
  assert.deepEqual(resolveAttachmentContextIds([file.id], docHistory), [file.id]);

  const note = service.saveFile(session.id, 'design-dates.txt', Buffer.from('HKJ001,2026-09-12'));
  const context = await buildAttachmentContext([note.id], service, session.id);
  assert.match(context, /대화 첨부 원본/);
  assert.match(context, /작업 폴더 밖의 전용 첨부 저장소/);
  assert(context.includes(note.stored_path));
  assert.match(context, /HKJ001,2026-09-12/);

  // Visual-only upload: documents older than the lookback window stay out.
  const plain = (n) => Array.from({ length: n }, () => ({ role: 'user', content: '질문', at: new Date().toISOString() }));
  const withinWindow = [...docHistory, ...plain(VISUAL_TURN_DOC_LOOKBACK_USER_TURNS - 1)];
  assert.deepEqual(resolveAttachmentContextIds([file.id], withinWindow, 6, describe), [file.id, workbook.id]);
  const beyondWindow = [...docHistory, ...plain(VISUAL_TURN_DOC_LOOKBACK_USER_TURNS)];
  assert.deepEqual(resolveAttachmentContextIds([file.id], beyondWindow, 6, describe), [file.id]);
  // No-upload follow-up keeps the unlimited legacy restore.
  assert.deepEqual(resolveAttachmentContextIds([], beyondWindow, 6, describe), [workbook.id]);

  // History docs next to a current upload are reference-only; no-upload follow-up keeps bodies.
  assert.deepEqual(historyReferenceOnlyIds([file.id], [file.id, note.id]), [note.id]);
  assert.deepEqual(historyReferenceOnlyIds([], [note.id]), []);
  const refCtx = await buildAttachmentContext([file.id, note.id], service, session.id, 12000, { referenceOnlyIds: [note.id] });
  assert.match(refCtx, /이전 턴 문서 첨부 — 참조만, 본문 미포함/);
  assert(refCtx.includes(note.stored_path));
  assert(refCtx.includes(`attachment_id: ${note.id}`));
  assert(!refCtx.includes('HKJ001,2026-09-12'));
  assert.match(refCtx, /이미지 첨부: 한글 image\.png/);

  const source = readFileSync('core/src/chat/chat-orchestrator.ts', 'utf8');

  const docs = new AttachmentService(path.join(root, 'data/attachments-docs'), root, 1024 * 1024);
  // PDF: pdf-parse v2 class API reads every page; image/no-text PDFs report "no text" instead of scraped garbage.
  const pdfDoc = docs.saveFile(session.id, 'pages.pdf', minimalPdf(['PAGEMARK0 first', 'PAGEMARK1 second', 'PAGEMARK2 third']));
  const pdfCtx = await buildAttachmentContext([pdfDoc.id], docs, session.id);
  for (const mark of ['PAGEMARK0', 'PAGEMARK1', 'PAGEMARK2', '[p.3]']) assert(pdfCtx.includes(mark), `pdf missing ${mark}`);
  assert.match(pdfCtx, /읽기 상태: 전체 포함/);
  const blankPdf = docs.saveFile(session.id, 'blank.pdf', minimalPdf(['']));
  const blankCtx = await buildAttachmentContext([blankPdf.id], docs, session.id);
  assert.match(blankCtx, /읽기 상태: 글자 없음/);
  assert(!/읽기 상태: 전체 포함/.test(blankCtx));

  // Shared 12,000-char budget: a long first file no longer hides later ones, and truncation is stated.
  const longBody = Array.from({ length: 1600 }, (_, i) => `ROW${i}`.padEnd(9, 'x')).join('\n') + '\nLONG_TAIL';
  const longDoc = docs.saveFile(session.id, 'long.txt', Buffer.from(longBody));
  const shortDoc = docs.saveFile(session.id, 'short.txt', Buffer.from('SHORT_BODY_MARK'));
  for (const ids of [[longDoc.id, shortDoc.id], [shortDoc.id, longDoc.id]]) {
    const ctx = await buildAttachmentContext(ids, docs, session.id);
    assert(ctx.length <= 12000, `budget exceeded: ${ctx.length}`);
    assert(ctx.includes('SHORT_BODY_MARK'));
    assert(ctx.includes('### long.txt'));
    assert(!ctx.includes('LONG_TAIL'));
    assert.match(ctx, /읽기 상태: 일부만 포함 — 앞 \d+자 \/ 전체 \d+자/);
    assert.match(ctx, /^\[첨부 2개/);
  }
  // Too many headers for the budget: trailing files are named as excluded, never silently dropped.
  const crowd = Array.from({ length: 6 }, (_, i) => docs.saveFile(session.id, `crowd-${i}.txt`, Buffer.from(longBody)).id);
  const tight = await buildAttachmentContext(crowd, docs, session.id, 1500);
  assert(tight.length <= 1500, `tight budget exceeded: ${tight.length}`);
  assert.match(tight, /제외된 첨부 \d+개: .*crowd-5\.txt/);

  // Word: paragraph breaks kept; header/footer and pictures reported (mammoth drops them).
  const docxDoc = docs.saveFile(session.id, 'spec.docx', await minimalDocx());
  const docxCtx = await buildAttachmentContext([docxDoc.id], docs, session.id);
  assert.match(docxCtx, /머리글: 머리글표시 HEADER-MARK/);
  assert.match(docxCtx, /바닥글: FOOTER-MARK/);
  assert.match(docxCtx, /문서 안 그림 1개/);
  assert.match(docxCtx, /BODY-ONE\n+BODY-TWO/);
  assert(docxCtx.indexOf('[문서 구조') < docxCtx.indexOf('BODY-ONE'));
  // markitdown_convert on Word/PDF uses the same Core text, so "start_char=N" from a partial attachment is exact.
  const docxPage = await convertCoreDocument(docxDoc.stored_path, { startChar: 3, maxChars: 5 });
  assert.equal(docxPage.ok, true);
  assert.equal(docxPage.rawLog, 'Y-ONE');
  const pdfPage = await convertCoreDocument(pdfDoc.stored_path);
  assert.equal(pdfPage.ok, true);
  assert(pdfPage.rawLog.includes('PAGEMARK2'));
  assert.equal((await convertCoreDocument(blankPdf.stored_path)).error, 'PDF_NO_TEXT');
  const partialPdf = await buildAttachmentContext([pdfDoc.id, longDoc.id], docs, session.id, 700);
  assert.match(partialPdf, /start_char=\d+/);

  // Excel structure memo (MarkItDown shows neither formulas nor hidden state). Prefixed (x:) XML as Open XML SDK writes.
  const memo = await describeOfficeStructure(await minimalXlsx(), 'order.xlsx');
  assert(memo, 'xlsx memo missing');
  assert.match(memo, /시트 3개: 주문\(보임\), Secret\(숨김\), Deep\(매우 숨김\)/);
  assert.match(memo, /숨김 행: 3/);
  assert.match(memo, /숨김 행 값: 3행: 숨은SKU/);
  assert.match(memo, /숨김 열: C-D/);
  assert.match(memo, /병합 셀: A5:B5/);
  assert.match(memo, /C2 = A2\*B2 → 1860/);
  assert.match(memo, /C3 = \[C2 셀과 같은 공유 수식\] → 저장된 계산값 없음/);
  assert.match(memo, /오류 값 셀: D2\(#DIV\/0!\)/);
  assert.match(memo, /NaN이나 빈칸/);
  // Without MarkItDown (default install) the xlsx body fails, but the jszip-only structure memo still reaches the model.
  const bareRoot = path.join(root, 'no-markitdown');
  mkdirSync(bareRoot, { recursive: true });
  const xlsxDoc = docs.saveFile(session.id, 'order.xlsx', await minimalXlsx());
  const savedPath = process.env.PATH;
  const savedPin = process.env.MY_AGENT_MARKITDOWN_BIN;
  process.env.PATH = '';
  delete process.env.MY_AGENT_MARKITDOWN_BIN;
  let bareCtx;
  try {
    bareCtx = await buildAttachmentContext([xlsxDoc.id], docs, session.id, 12000, { cqrRoot: bareRoot });
  } finally {
    process.env.PATH = savedPath;
    if (savedPin !== undefined) process.env.MY_AGENT_MARKITDOWN_BIN = savedPin;
  }
  assert.match(bareCtx, /읽기 상태: 본문 추출 실패 — MarkItDown 변환 실패 \(MARKITDOWN_NOT_FOUND\)/);
  assert.match(bareCtx, /설정 → 추가 기능/);
  assert.match(bareCtx, /구조 메모만 읽었습니다/);
  assert.match(bareCtx, /C2 = A2\*B2 → 1860/);
  assert.match(bareCtx, /Secret\(숨김\)/);
  assert(!bareCtx.includes('이 파일의 내용은 확인되지 않았습니다'));
  assert.equal(await describeOfficeStructure(Buffer.from('not a zip'), 'broken.xlsx'), null);
  assert.equal(await describeOfficeStructure(Buffer.from('plain'), 'notes.txt'), null);
  assert.equal(await describeOfficeStructure(Buffer.from('not an ole file'), 'broken.xls'), null);

  // Real Office files (saved by Excel/PowerPoint 16): chart values, pictures, legacy .xls, slides.
  const fixture = (name) => readFileSync(path.join('tools/fixtures/office', name));
  const realXlsx = await describeOfficeStructure(fixture('structure-sample.xlsx'), 'a.xlsx');
  assert.match(realXlsx, /차트 1 \(Sales 시트, 막대\) · 제목 "Monthly Qty"/);
  assert.match(realXlsx, /계열 "Qty" \[Sales!\$B\$2:\$B\$4\]: Jan=10, Mar=40/);
  assert.match(realXlsx, /그림 1개\(1\) Sales 시트\)는 이번 메시지에 이미지로 붙이지 않아/);
  const xlsImages = await extractOfficeImages(fixture('structure-sample.xls'), 'a.xls', 4);
  assert.equal(xlsImages.length, 1);
  assert.equal(xlsImages[0].mime, 'image/png');
  assert.deepEqual(xlsImages[0].bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const xlsMemo = await describeOfficeStructure(fixture('structure-sample.xls'), 'a.xls', { attachedImages: 1 });
  assert.match(xlsMemo, /시트 2개: Sales\(보임\), Secret\(숨김\)/);
  assert.match(xlsMemo, /숨김 행: 3/);
  assert.match(xlsMemo, /숨김 행 값: 3행: Feb, 25, 50, 25/);
  assert.match(xlsMemo, /숨김 열: D/);
  assert.match(xlsMemo, /병합 셀: E1:F1/);
  assert.match(xlsMemo, /셀 메모: B2: MEMO-MARK check/);
  assert.match(xlsMemo, /C2 = B2\*2 → 20/);
  assert.match(xlsMemo, /C4 = B4\*2 → 80/);
  assert.match(xlsMemo, /G4 = IFERROR\(B2\/0,"none"\) → none/);
  assert.match(xlsMemo, /G6 = VLOOKUP\("Feb",A2:B4,2,FALSE\) → 25/);
  assert.match(xlsMemo, /G5 = '\[외부 파일\]Secret'!A1&"x" → #REF!/);
  assert.match(xlsMemo, /계열 "Qty" \[Sales!\$B\$2:\$B\$4\]: Jan=10, Feb=25, Mar=40/);
  assert.match(xlsMemo, /그림 1개 중 1개를 이 메시지에 이미지로 함께 붙였습니다.*1\) 통합 문서 그림 1/);
  const pptxMemo = await describeOfficeStructure(fixture('structure-sample.pptx'), 'a.pptx');
  assert.match(pptxMemo, /슬라이드 3개/);
  assert.match(pptxMemo, /숨김 슬라이드: 3/);
  assert.match(pptxMemo, /발표자 메모: 1: NOTE-MARK speaker memo/);
  assert.match(pptxMemo, /그림·차트가 있는 슬라이드: 2\(그림 1, 차트 1\)/);
  assert.match(pptxMemo, /차트 1 \(슬라이드 2, 막대\) · 제목 "Slide Chart"/);
  assert.match(pptxMemo, /\[Sheet1!\$B\$2:\$B\$5\]: 항목 1=4\.3, 항목 2=2\.5/);

  // Chat path: this turn's Office pictures go out as images after the user's own images, and the memo says so.
  const pptxDoc = docs.saveFile(session.id, 'deck.pptx', fixture('structure-sample.pptx'));
  const shotDoc = docs.saveFile(session.id, 'shot.png', png);
  const turnIds = [shotDoc.id, pptxDoc.id];
  const visionCtx = await buildAttachmentContext(turnIds, docs, session.id, 12000, { cqrRoot: bareRoot, visionIds: turnIds });
  assert.match(visionCtx, /그림 1개 중 1개를 이 메시지에 이미지로 함께 붙였습니다\(사용자가 직접 첨부한 이미지 뒤/);
  const visionUrls = await collectAttachmentImageDataUrls(turnIds, docs, session.id);
  assert.equal(visionUrls.length, 2);
  assert.equal(visionUrls[0], `data:image/png;base64,${png.toString('base64')}`);
  const pptxImage = (await extractOfficeImages(fixture('structure-sample.pptx'), 'deck.pptx', 4))[0];
  assert.equal(visionUrls[1], `data:image/png;base64,${pptxImage.bytes.toString('base64')}`);
  // History-restored documents (no new upload) keep the memo but send no pictures.
  const historyCtx = await buildAttachmentContext([pptxDoc.id], docs, session.id, 12000, { cqrRoot: bareRoot, visionIds: [] });
  assert.match(historyCtx, /이번 메시지에 이미지로 붙이지 않아 내용을 보지 못했습니다/);
  // Legacy .xls without MarkItDown: body fails, structure memo (formulas, chart values) still arrives.
  const xlsDoc = docs.saveFile(session.id, 'legacy.xls', fixture('structure-sample.xls'));
  process.env.PATH = '';
  delete process.env.MY_AGENT_MARKITDOWN_BIN;
  let xlsCtx;
  try {
    xlsCtx = await buildAttachmentContext([xlsDoc.id], docs, session.id, 12000, { cqrRoot: bareRoot, visionIds: [xlsDoc.id] });
  } finally {
    process.env.PATH = savedPath;
    if (savedPin !== undefined) process.env.MY_AGENT_MARKITDOWN_BIN = savedPin;
  }
  assert.match(xlsCtx, /구조 메모만 읽었습니다/);
  assert.match(xlsCtx, /G6 = VLOOKUP/);
  assert.match(xlsCtx, /Jan=10, Feb=25, Mar=40/);

  // Image caps: 4 per file, 6 across this turn's documents; EMF and tiny pictures are reported, never sent.
  const bigDoc = docs.saveFile(session.id, 'many.docx', await pictureDocx(5, { emf: true, tiny: true }));
  const nextDoc = docs.saveFile(session.id, 'more.docx', await pictureDocx(3));
  const capIds = [bigDoc.id, nextDoc.id];
  const capCtx = await buildAttachmentContext(capIds, docs, session.id, 12000, { visionIds: capIds });
  assert.match(capCtx, /그림 5개 중 4개를 이 메시지에 이미지로/);
  assert.match(capCtx, /나머지 그림 1개\(5\) 본문\)는 이미지 수 한도/);
  assert.match(capCtx, /EMF·WMF처럼 이미지로 보낼 수 없는 형식의 그림 1개/);
  assert.match(capCtx, /1KB 미만의 아주 작은 그림 1개/);
  assert.match(capCtx, /그림 3개 중 2개를 이 메시지에 이미지로/);
  assert.match(capCtx, /차트 1 \(본문, 꺾은선\) · 제목 "DOC-CHART"/);
  assert.match(capCtx, /계열 "판매" \[Sheet1!\$B\$2:\$B\$3\]: 1월=7, 2월=9\.5/);
  const capUrls = await collectAttachmentImageDataUrls(capIds, docs, session.id);
  assert.equal(capUrls.length, 6);
  assert(capUrls.every((u) => u.startsWith('data:image/png;base64,')));

  assert.equal(source.split('attachments: this.attachments.messageAttachments(req.attachments ?? [], sessionId)').length - 1, 5); // +1 video generation path (b2332f8)
  assert.equal(source.split('resolveAttachmentContextIds(').length - 1, 2);
  // Both tool-plane sites mark history docs reference-only (chat paths keep bodies).
  assert.equal(source.split('historyReferenceOnlyIds(req.attachments ?? [], attachmentContextIds)').length - 1, 2);
  // Every chat path that builds attachment context tells it which uploads send pictures as images.
  assert.equal(source.split('visionIds: req.attachments ?? []').length - 1, 4);
  assert.equal(source.split('await collectAttachmentImageDataUrls(').length - 1, 5);
  console.log('PASS: scoped references, durable follow-up documents, current-upload priority, image exclusion, source-path context, GC retention');
} finally {
  rmSync(root, { recursive: true, force: true });
}

/** Word file with `count` distinct PNG-named pictures (≥1KB), optional EMF + tiny picture, and a cached line chart. */
async function pictureDocx(count, extra = {}) {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
  const zip = new JSZip();
  const rels = [];
  const runs = [];
  const pic = (rid) => `<w:p><w:r><w:drawing><pic:pic><pic:blipFill><a:blip r:embed="${rid}"/></pic:blipFill></pic:pic></w:drawing></w:r></w:p>`;
  for (let i = 1; i <= count; i += 1) {
    zip.file(`word/media/image${i}.png`, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2048, i)]));
    rels.push(`<Relationship Id="rI${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i}.png"/>`);
    runs.push(pic(`rI${i}`));
  }
  if (extra.emf) {
    zip.file('word/media/vector.emf', Buffer.alloc(4096, 1));
    rels.push('<Relationship Id="rE" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/vector.emf"/>');
    runs.push(pic('rE'));
  }
  if (extra.tiny) {
    zip.file('word/media/dot.png', Buffer.alloc(64, 2));
    rels.push('<Relationship Id="rT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/dot.png"/>');
    runs.push(pic('rT'));
  }
  rels.push('<Relationship Id="rC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="charts/chart1.xml"/>');
  runs.push('<w:p><w:r><w:drawing><a:graphic><a:graphicData><c:chart r:id="rC"/></a:graphicData></a:graphic></w:drawing></w:r></w:p>');
  zip.file('word/_rels/document.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`);
  zip.file('word/document.xml', `<w:document ${W}><w:body><w:p><w:r><w:t>PICTURES</w:t></w:r></w:p>${runs.join('')}</w:body></w:document>`);
  const cache = (pts) => `<c:ptCount val="${pts.length}"/>${pts.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}`;
  zip.file('word/charts/chart1.xml', `<c:chartSpace ${W}><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>DOC-CHART</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:lineChart><c:ser><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache>${cache(['판매'])}</c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:f>Sheet1!$A$2:$A$3</c:f><c:strCache>${cache(['1월', '2월'])}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>Sheet1!$B$2:$B$3</c:f><c:numCache>${cache([7, 9.5])}</c:numCache></c:numRef></c:val></c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Minimal Word package: two paragraphs, a picture, header + footer. */
async function minimalDocx() {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/_rels/document.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document ${W}><w:body><w:p><w:r><w:t>BODY-ONE</w:t></w:r></w:p><w:p><w:r><w:t>BODY-TWO</w:t></w:r></w:p><w:p><w:r><w:drawing><pic:pic><pic:nvPicPr/></pic:pic></w:drawing></w:r></w:p></w:body></w:document>`);
  zip.file('word/header1.xml', `<?xml version="1.0"?><w:hdr ${W}><w:p><w:r><w:t xml:space="preserve">머리글표시 </w:t></w:r><w:r><w:t>HEADER-MARK</w:t></w:r></w:p></w:hdr>`);
  zip.file('word/footer1.xml', `<?xml version="1.0"?><w:ftr ${W}><w:p><w:r><w:t>FOOTER-MARK</w:t></w:r></w:p></w:ftr>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Minimal workbook with x:-prefixed elements, shared formula, hidden sheets/rows/columns, merge, error cell. */
async function minimalXlsx() {
  const X = 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const zip = new JSZip();
  zip.file('xl/workbook.xml', `<x:workbook ${X}><x:sheets><x:sheet name="주문" sheetId="1" r:id="rId1"/><x:sheet name="Secret" sheetId="2" state="hidden" r:id="rId2"/><x:sheet name="Deep" sheetId="3" state="veryHidden" r:id="rId3"/></x:sheets></x:workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet3.xml"/></Relationships>');
  zip.file('xl/sharedStrings.xml', `<x:sst ${X}><x:si><x:t>숨은SKU</x:t></x:si></x:sst>`);
  zip.file('xl/worksheets/sheet1.xml', `<x:worksheet ${X}><x:cols><x:col min="3" max="4" hidden="1"/></x:cols><x:sheetData>`
    + '<x:row r="2"><x:c r="A2"><x:v>120</x:v></x:c><x:c r="B2"><x:v>15.5</x:v></x:c><x:c r="C2"><x:f t="shared" ref="C2:C3" si="0">A2*B2</x:f><x:v>1860</x:v></x:c><x:c r="D2" t="e"><x:f>1/0</x:f><x:v>#DIV/0!</x:v></x:c></x:row>'
    + '<x:row r="3" hidden="1"><x:c r="A3" t="s"><x:v>0</x:v></x:c><x:c r="C3"><x:f t="shared" si="0"/></x:c></x:row>'
    + `</x:sheetData><x:mergeCells count="1"><x:mergeCell ref="A5:B5"/></x:mergeCells></x:worksheet>`);
  zip.file('xl/worksheets/sheet2.xml', `<x:worksheet ${X}><x:sheetData/></x:worksheet>`);
  zip.file('xl/worksheets/sheet3.xml', `<x:worksheet ${X}><x:sheetData/></x:worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

/** Hand-built uncompressed PDF (one Helvetica text line per page; '' = page without text). */
function minimalPdf(pageTexts) {
  const objs = [];
  const kids = pageTexts.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pageTexts.forEach((text, i) => {
    const stream = text ? `BT /F1 18 Tf 72 720 Td (${text}) Tj ET` : '';
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let body = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}
