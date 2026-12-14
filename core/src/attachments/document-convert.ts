/**
 * Core-native conversion for markitdown_convert on Word/PDF.
 *
 * The bundled MarkItDown venv installs only the pptx/xlsx/xls/outlook extras
 * (`tools/requirements-oss-sidecars.txt`); Word and PDF are read by Core
 * (mammoth / pdf-parse). Routing those formats here keeps the tool working
 * and makes its character offsets identical to the chat attachment body, so
 * "continue at start_char=N" guidance stays exact.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { SidecarResult } from '../sidecars/types.js';
import { paginateMarkitdownText } from '../sidecars/markitdown-sidecar.js';
import { extractDocxDocument } from './docx-extract.js';
import { extractPdfDocument } from './pdf-extract.js';

const CORE_DOCUMENT_EXTENSIONS = new Set(['docx', 'pdf']);

export function isCoreConvertedDocument(filePath: string): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return CORE_DOCUMENT_EXTENSIONS.has(ext);
}

export async function convertCoreDocument(
  filePath: string,
  opts: { startChar?: number; maxChars?: number } = {},
): Promise<SidecarResult> {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const name = path.basename(filePath);
  const fail = (engine: string, error: string, summaryKo: string): SidecarResult => {
    const page = paginateMarkitdownText('', 0, 1);
    return {
      ok: false, engine, summaryKo, artifacts: [], mutations: [], evidence: [], error,
      coverage: { ...page.coverage, source_complete: false,
        warning: '본문을 읽지 못했습니다. 내용을 추측하지 말고 확인하지 못했다고 밝히세요.' },
    };
  };
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (err) {
    return fail(ext === 'pdf' ? 'pdf-parse' : 'mammoth', 'FILE_READ_FAILED', `파일을 읽지 못했습니다: ${(err as Error).message}`);
  }
  let text = '';
  let engine = 'mammoth';
  if (ext === 'docx') {
    const doc = await extractDocxDocument(bytes);
    if (!doc.ok) return fail(engine, 'DOCX_EXTRACT_FAILED', `Word 본문을 읽지 못했습니다 (${name}).`);
    text = doc.text;
  } else {
    const pdf = await extractPdfDocument(bytes);
    engine = pdf.engine === 'none' ? 'pdf-parse' : pdf.engine;
    if (pdf.status !== 'ok') {
      const pages = pdf.pages ? ` (전체 ${pdf.pages}쪽)` : '';
      return fail(engine, pdf.status === 'empty' ? 'PDF_NO_TEXT' : 'PDF_EXTRACT_FAILED',
        `${pdf.reason ?? 'PDF 텍스트 추출 실패'}${pages}`);
    }
    text = pdf.text;
  }
  const page = paginateMarkitdownText(text, opts.startChar, opts.maxChars);
  return {
    ok: true,
    engine,
    summaryKo: `${engine} → text ${text.length} chars (${name}).`,
    artifacts: [],
    mutations: [],
    evidence: [{ kind: 'stdout', detail: page.text }],
    rawLog: page.text,
    coverage: { ...page.coverage, source_complete: true },
  };
}
