/**
 * PDF text extract — pdf-parse v2 (`PDFParse` class). The raw stream scrape is a
 * last resort only when the library cannot load, and its output is accepted only
 * when it reads like text (compressed streams otherwise yield binary garbage).
 */

export type PdfExtractStatus = 'ok' | 'empty' | 'failed';

export interface PdfExtractResult {
  status: PdfExtractStatus;
  /** Full extracted text (page-marked), not truncated. Empty unless status is ok. */
  text: string;
  /** Total pages when the parser reported it. */
  pages?: number;
  /** Engine that produced the text. */
  engine: 'pdf-parse' | 'legacy-scrape' | 'none';
  /** Short reason for empty/failed results (user/model facing, Korean). */
  reason?: string;
}

type PdfParseCtor = new (opts: { data: Uint8Array; verbosity?: number }) => {
  getText(params?: Record<string, unknown>): Promise<{
    text?: string;
    total?: number;
    pages?: Array<{ num: number; text: string }>;
  }>;
  destroy(): Promise<void>;
};

function normalizePageText(text: string): string {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Readable-text heuristic for the legacy scrape (letters/digits/space/punct, incl. Hangul/CJK). */
export function looksLikeReadableText(text: string): boolean {
  const sample = text.slice(0, 4000);
  if (sample.length < 8) return false;
  let good = 0;
  for (const ch of sample) {
    if (/[\p{L}\p{N}\s.,:;!?'"()\-\/%&+#@[\]]/u.test(ch)) good += 1;
  }
  if (good / sample.length < 0.9) return false;
  // Require at least a few word-like runs so stray glyph names do not pass.
  return (sample.match(/[\p{L}\p{N}]{3,}/gu) ?? []).length >= 3;
}

async function loadPdfParse(): Promise<PdfParseCtor | null> {
  try {
    const mod = (await import('pdf-parse')) as unknown as { PDFParse?: PdfParseCtor; default?: { PDFParse?: PdfParseCtor } };
    return mod.PDFParse ?? mod.default?.PDFParse ?? null;
  } catch {
    return null;
  }
}

export async function extractPdfDocument(bytes: Buffer): Promise<PdfExtractResult> {
  const PDFParse = await loadPdfParse();
  if (PDFParse) {
    let parser: InstanceType<PdfParseCtor> | null = null;
    try {
      parser = new PDFParse({ data: new Uint8Array(bytes), verbosity: 0 });
      const result = await parser.getText();
      const pages = Array.isArray(result.pages) ? result.pages : [];
      const total = typeof result.total === 'number' ? result.total : pages.length || undefined;
      const pageTexts = pages
        .map((page) => ({ num: page.num, text: normalizePageText(page.text) }))
        .filter((page) => page.text.length > 0);
      // Joined `result.text` carries page-joiner markers ("-- 1 of 1 --") even for
      // image-only PDFs, so it is used only when the parser gave no page list.
      const text = pages.length
        ? pageTexts.map((page) => `[p.${page.num}]\n${page.text}`).join('\n\n')
        : normalizePageText(String(result.text ?? '').replace(/^--\s*\d+\s+of\s+\d+\s*--$/gm, ''));
      if (text.length > 0) return { status: 'ok', text, pages: total, engine: 'pdf-parse' };
      return {
        status: 'empty',
        text: '',
        pages: total,
        engine: 'pdf-parse',
        reason: '텍스트 층이 없습니다(스캔·이미지로만 된 PDF일 수 있음). 글자를 읽으려면 페이지 이미지를 봐야 합니다.',
      };
    } catch (error) {
      return {
        status: 'failed',
        text: '',
        engine: 'pdf-parse',
        reason: `PDF 해석 실패: ${String((error as Error)?.message ?? error).slice(0, 200)}`,
      };
    } finally {
      await parser?.destroy().catch(() => undefined);
    }
  }
  const legacy = scrapePdfStrings(bytes);
  if (legacy && looksLikeReadableText(legacy)) {
    return { status: 'ok', text: legacy, engine: 'legacy-scrape' };
  }
  return {
    status: 'failed',
    text: '',
    engine: 'none',
    reason: 'PDF 읽기 라이브러리(pdf-parse)를 불러오지 못했고, 단순 추출로도 읽을 수 있는 글자를 얻지 못했습니다.',
  };
}

/** Back-compat string API: extracted text (truncated) or a bracketed failure note. */
export async function extractPdfText(bytes: Buffer, maxChars: number): Promise<string> {
  const result = await extractPdfDocument(bytes);
  if (result.status === 'ok') return result.text.slice(0, Math.max(1, maxChars));
  return `[PDF — ${result.reason ?? '텍스트 추출 실패'} (${bytes.length} bytes)]`;
}

function scrapePdfStrings(bytes: Buffer, maxChars = 200_000): string {
  const raw = bytes.toString('latin1');
  const parts: string[] = [];
  let length = 0;
  const paren = /\(([^\\)]*(?:\\.[^\\)]*)*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = paren.exec(raw)) !== null && length < maxChars) {
    let t = m[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')');
    t = t.replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    if (t.trim()) {
      parts.push(t.trim());
      length += t.length + 1;
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export function extractPdfTextLegacy(bytes: Buffer, maxChars: number): string {
  const text = scrapePdfStrings(bytes, maxChars);
  if (text.length > 32 && looksLikeReadableText(text)) return text.slice(0, maxChars);
  return `[PDF — 텍스트 추출 실패 또는 스캔 PDF (${bytes.length} bytes)]`;
}
