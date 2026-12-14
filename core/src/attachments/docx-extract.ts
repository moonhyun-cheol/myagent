/**
 * DOCX text extract — prefer mammoth (OSS), fall back to OOXML w:t regex.
 */
/** Keep paragraph breaks (mammoth separates paragraphs/table cells with blank lines); squeeze spaces only. */
function normalizeDocxText(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Full DOCX body text (not truncated), paragraph breaks kept. `ok:false` when
 * nothing readable was found. Headers/footers/pictures are reported separately
 * by `describeOfficeStructure`.
 */
export async function extractDocxDocument(bytes: Buffer): Promise<{ ok: boolean; text: string }> {
  try {
    const mammoth = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer: bytes });
    const text = normalizeDocxText(String(result.value || ''));
    if (text.length > 0) return { ok: true, text };
  } catch {
    /* fall through */
  }
  const legacy = extractDocxTextLegacy(bytes, Number.MAX_SAFE_INTEGER);
  return legacy.startsWith('[DOCX') ? { ok: false, text: '' } : { ok: true, text: legacy };
}

export async function extractDocxText(bytes: Buffer, maxChars: number): Promise<string> {
  try {
    const mammoth = await import('mammoth');
    const result = await mammoth.extractRawText({ buffer: bytes });
    const text = String(result.value || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 0) {
      return text.slice(0, maxChars);
    }
  } catch {
    /* fall through */
  }
  return extractDocxTextLegacy(bytes, maxChars);
}

/** Sync legacy path for callers that cannot await (tests / peek). */
export function extractDocxTextLegacy(bytes: Buffer, maxChars: number): string {
  const raw = bytes.toString('latin1');
  const parts: string[] = [];
  const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const t = m[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .trim();
    if (t) parts.push(t);
    if (parts.join(' ').length >= maxChars) break;
  }
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (text.length > 0) return text.slice(0, maxChars);
  return `[DOCX — 텍스트 추출 실패 (${bytes.length} bytes)]`;
}
