import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { AttachmentService } from '../core/dist/attachments/attachment-service.js';
import {
  buildAttachmentContext,
  resolveAttachmentContextIds,
  historyReferenceOnlyIds,
  VISUAL_TURN_DOC_LOOKBACK_USER_TURNS,
} from '../core/dist/attachments/text-extract.js';
import { SessionStore } from '../core/dist/sessions/session-store.js';
import { collectLiveTempRefs, pruneSessionTemp } from '../core/dist/sessions/session-temp-gc.js';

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

  assert.equal(source.split('attachments: this.attachments.messageAttachments(req.attachments ?? [], sessionId)').length - 1, 5); // +1 video generation path (b2332f8)
  assert.equal(source.split('resolveAttachmentContextIds(').length - 1, 2);
  // Both tool-plane sites mark history docs reference-only (chat paths keep bodies).
  assert.equal(source.split('historyReferenceOnlyIds(req.attachments ?? [], attachmentContextIds)').length - 1, 2);
  console.log('PASS: scoped references, durable follow-up documents, current-upload priority, image exclusion, source-path context, GC retention');
} finally {
  rmSync(root, { recursive: true, force: true });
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
