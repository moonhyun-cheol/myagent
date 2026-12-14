/**
 * Office (OOXML) structure memo — facts the text converters drop.
 *
 * MarkItDown (Excel) and mammoth (Word) return body text only. They silently
 * lose formulas, uncalculated formula cells (shown as NaN), hidden
 * sheets/rows/columns, merged ranges, cell notes, embedded pictures/charts and
 * Word headers/footers. This memo reports those facts next to the body so the
 * model does not mistake a missing value for an empty one.
 */

type Zip = {
  file(name: string): { async(type: 'string'): Promise<string> } | null;
  files: Record<string, unknown>;
};

const MEMO_MAX_CHARS = 4_000;
const MAX_FORMULAS = 60;
const MAX_LIST_ITEMS = 30;
const MAX_NOTES = 20;
const CELL_PREVIEW_CHARS = 60;

const OFFICE_STRUCTURE_EXTENSIONS = new Set(['xlsx', 'xlsm', 'docx']);

export function supportsOfficeStructure(name: string): boolean {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  return OFFICE_STRUCTURE_EXTENSIONS.has(ext);
}

async function loadZip(bytes: Buffer): Promise<Zip | null> {
  try {
    const { default: JSZip } = await import('jszip');
    return (await JSZip.loadAsync(bytes)) as unknown as Zip;
  } catch {
    return null;
  }
}

/**
 * Read one part with element-name prefixes removed (`<x:c>` / `<w:p>` / `<xdr:pic>` → `<c>` / `<p>` / `<pic>`),
 * so files from Excel, LibreOffice, openpyxl and Open XML SDK parse the same. Attribute prefixes (`r:id`) stay.
 */
async function readEntry(zip: Zip, name: string): Promise<string | null> {
  const entry = zip.file(name);
  if (!entry) return null;
  try {
    const xml = await entry.async('string');
    return xml.replace(/<(\/?)[A-Za-z_][\w.-]*:(?=[A-Za-z_])/g, '<$1');
  } catch {
    return null;
  }
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&');
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? decodeXml(m[1]) : undefined;
}

function clip(text: string, max = CELL_PREVIEW_CHARS): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** Text of every <t> run inside `xml` (prefixes already stripped). */
function runText(xml: string): string {
  const re = /<t(?:\s[^>]*)?>([^<]*)<\/t>/g;
  let out = '';
  for (let m = re.exec(xml); m; m = re.exec(xml)) out += decodeXml(m[1]);
  return out;
}

function paragraphsText(xml: string): string {
  const paras = xml.match(/<p[\s>][\s\S]*?<\/p>/g) ?? [];
  return paras.map((p) => runText(p).trim()).filter(Boolean).join(' / ');
}

function resolveTarget(baseDir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = `${baseDir}/${target}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

async function readRels(zip: Zip, relsPath: string, baseDir: string): Promise<Array<{ id: string; type: string; target: string }>> {
  const xml = await readEntry(zip, relsPath);
  if (!xml) return [];
  const out: Array<{ id: string; type: string; target: string }> = [];
  for (const m of xml.matchAll(/<Relationship\s([^>]*?)\/?>/g)) {
    const id = attr(m[1], 'Id') ?? '';
    const type = (attr(m[1], 'Type') ?? '').split('/').pop() ?? '';
    const target = attr(m[1], 'Target') ?? '';
    if (attr(m[1], 'TargetMode') === 'External') continue;
    out.push({ id, type, target: resolveTarget(baseDir, target) });
  }
  return out;
}

function columnLetter(index: number): string {
  let n = index;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function listOrMore(items: string[], max = MAX_LIST_ITEMS): string {
  if (items.length <= max) return items.join(', ');
  return `${items.slice(0, max).join(', ')} 외 ${items.length - max}개`;
}

/** Collapse consecutive numbers (4,5,6,9 → 4-6, 9). */
function compressRanges(nums: number[]): string[] {
  const sorted = [...new Set(nums)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1;
    out.push(i === j ? String(sorted[i]) : `${sorted[i]}-${sorted[j]}`);
    i = j;
  }
  return out;
}

function finishMemo(lines: string[]): string {
  let text = lines.join('\n');
  if (text.length > MEMO_MAX_CHARS) {
    text = `${text.slice(0, MEMO_MAX_CHARS)}\n(구조 메모가 길어 ${MEMO_MAX_CHARS}자에서 잘렸습니다. 나머지 구조 정보는 확인되지 않았습니다.)`;
  }
  return text;
}

type SheetFacts = {
  name: string;
  state: 'visible' | 'hidden' | 'veryHidden';
  hiddenRows: number[];
  hiddenRowPreview: string[];
  hiddenCols: number[];
  merged: string[];
  formulas: string[];
  formulaCount: number;
  uncachedFormulas: number;
  errorCells: string[];
  pictures: number;
  charts: number;
  notes: string[];
};

async function describeWorkbook(zip: Zip): Promise<string | null> {
  const workbook = await readEntry(zip, 'xl/workbook.xml');
  if (!workbook) return null;
  const rels = await readRels(zip, 'xl/_rels/workbook.xml.rels', 'xl');
  const relTarget = new Map(rels.map((r) => [r.id, r.target]));

  const sharedXml = (await readEntry(zip, 'xl/sharedStrings.xml')) ?? '';
  // Phonetic guides (<rPh>) are not part of the cell text.
  const shared = (sharedXml.match(/<si>[\s\S]*?<\/si>|<si\/>/g) ?? [])
    .map((si) => runText(si.replace(/<rPh[\s>][\s\S]*?<\/rPh>/g, '')));

  const sheets: SheetFacts[] = [];
  for (const m of workbook.matchAll(/<sheet\s([^>]*?)\/?>/g)) {
    const name = attr(m[1], 'name') ?? '?';
    const stateRaw = attr(m[1], 'state');
    const state = stateRaw === 'hidden' || stateRaw === 'veryHidden' ? stateRaw : 'visible';
    const rid = attr(m[1], 'r:id') ?? '';
    const sheetPath = relTarget.get(rid);
    const facts: SheetFacts = {
      name, state, hiddenRows: [], hiddenRowPreview: [], hiddenCols: [], merged: [], formulas: [],
      formulaCount: 0, uncachedFormulas: 0, errorCells: [], pictures: 0, charts: 0, notes: [],
    };
    sheets.push(facts);
    if (!sheetPath) continue;
    const xml = await readEntry(zip, sheetPath);
    if (!xml) continue;

    for (const c of xml.matchAll(/<col\s([^>]*?)\/?>/g)) {
      if (attr(c[1], 'hidden') !== '1' && attr(c[1], 'hidden') !== 'true') continue;
      const min = Number(attr(c[1], 'min'));
      const max = Number(attr(c[1], 'max'));
      if (!Number.isFinite(min) || !Number.isFinite(max)) continue;
      // Whole-sheet hidden tails (e.g. max=16384) collapse to one range below.
      for (let i = min; i <= Math.min(max, min + 200); i += 1) facts.hiddenCols.push(i);
    }
    for (const mc of xml.matchAll(/<mergeCell\s([^>]*?)\/?>/g)) {
      const ref = attr(mc[1], 'ref');
      if (ref) facts.merged.push(ref);
    }

    const sharedMasters = new Map<string, string>();
    for (const row of xml.matchAll(/<row\s([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const rowNo = Number(attr(row[1], 'r'));
      const rowHidden = attr(row[1], 'hidden') === '1' || attr(row[1], 'hidden') === 'true';
      const preview: string[] = [];
      for (const cell of (row[2] ?? '').matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(cell[1], 'r') ?? '?';
        const type = attr(cell[1], 't');
        const inner = cell[2] ?? '';
        const vMatch = /<v>([^<]*)<\/v>/.exec(inner);
        let value = vMatch ? decodeXml(vMatch[1]) : '';
        if (type === 's' && value) value = shared[Number(value)] ?? value;
        if (type === 'inlineStr') value = runText(inner);
        if (rowHidden && value && preview.length < 4) preview.push(clip(value, 30));
        if (type === 'e' && value) facts.errorCells.push(`${ref}(${value})`);

        const fMatch = /<f(\s[^>]*)?(?:\/>|>([^<]*)<\/f>)/.exec(inner);
        if (!fMatch) continue;
        facts.formulaCount += 1;
        const fAttrs = fMatch[1] ?? '';
        let formula = decodeXml(fMatch[2] ?? '');
        const si = attr(fAttrs, 'si');
        if (attr(fAttrs, 't') === 'shared' && si !== undefined) {
          if (formula) sharedMasters.set(si, ref);
          else formula = `[${sharedMasters.get(si) ?? '다른'} 셀과 같은 공유 수식]`;
        }
        if (!vMatch || vMatch[1] === '') facts.uncachedFormulas += 1;
        if (facts.formulas.length < MAX_FORMULAS) {
          const cached = !vMatch || vMatch[1] === '' ? '저장된 계산값 없음' : clip(value);
          facts.formulas.push(`${ref} = ${clip(formula, 120)} → ${cached}`);
        }
      }
      if (rowHidden && Number.isFinite(rowNo)) {
        facts.hiddenRows.push(rowNo);
        if (preview.length && facts.hiddenRowPreview.length < 10) {
          facts.hiddenRowPreview.push(`${rowNo}행: ${preview.join(', ')}`);
        }
      }
    }

    const slash = sheetPath.lastIndexOf('/');
    const dir = sheetPath.slice(0, slash);
    const sheetRels = await readRels(zip, `${dir}/_rels/${sheetPath.slice(slash + 1)}.rels`, dir);
    for (const rel of sheetRels) {
      if (rel.type === 'drawing') {
        const drawing = (await readEntry(zip, rel.target)) ?? '';
        facts.pictures += (drawing.match(/<pic[\s>]/g) ?? []).length;
        facts.charts += (drawing.match(/<chart[\s>]/g) ?? []).length;
      } else if (rel.type === 'comments') {
        const comments = (await readEntry(zip, rel.target)) ?? '';
        for (const cm of comments.matchAll(/<comment\s([^>]*?)>([\s\S]*?)<\/comment>/g)) {
          if (facts.notes.length >= MAX_NOTES) break;
          facts.notes.push(`${attr(cm[1], 'ref') ?? '?'}: ${clip(runText(cm[2]), 120)}`);
        }
      }
    }
  }
  if (!sheets.length) return null;

  const stateLabel = { visible: '보임', hidden: '숨김', veryHidden: '매우 숨김' } as const;
  const lines = [
    '[통합 문서 구조 — 아래 표만으로는 알 수 없는 정보]',
    `시트 ${sheets.length}개: ${sheets.map((s) => `${s.name}(${stateLabel[s.state]})`).join(', ')}`,
  ];
  if (sheets.some((s) => s.state !== 'visible')) {
    lines.push('숨김 시트의 내용도 아래 표에 그대로 들어 있습니다. 화면에 보이는 내용과 구분해서 다루세요.');
  }
  let anyUncached = false;
  for (const s of sheets) {
    const items: string[] = [];
    if (s.hiddenRows.length) items.push(`- 숨김 행: ${listOrMore(compressRanges(s.hiddenRows))}`);
    if (s.hiddenRowPreview.length) items.push(`  (숨김 행 값: ${s.hiddenRowPreview.join(' | ')})`);
    if (s.hiddenCols.length) items.push(`- 숨김 열: ${listOrMore(compressRanges(s.hiddenCols).map((r) => r.split('-').map((n) => columnLetter(Number(n))).join('-')))}`);
    if (s.merged.length) items.push(`- 병합 셀: ${listOrMore(s.merged)}`);
    if (s.pictures || s.charts) items.push(`- 그림 ${s.pictures}개, 차트 ${s.charts}개 (그림·차트 안의 내용은 읽지 않았습니다)`);
    if (s.errorCells.length) items.push(`- 오류 값 셀: ${listOrMore(s.errorCells)}`);
    if (s.notes.length) items.push(`- 셀 메모: ${s.notes.join(' | ')}`);
    if (s.formulaCount) {
      items.push(`- 수식 ${s.formulaCount}개 (셀 = 수식 → 파일에 저장된 계산값)${s.formulaCount > s.formulas.length ? `, 앞 ${s.formulas.length}개만 표시` : ''}:`);
      for (const f of s.formulas) items.push(`  ${f}`);
      if (s.uncachedFormulas) anyUncached = true;
    }
    if (items.length) lines.push(`${s.name}:`, ...items);
  }
  if (anyUncached) {
    lines.push('저장된 계산값이 없는 수식 셀은 아래 표에 NaN이나 빈칸으로 나옵니다. 0이나 빈 값으로 판단하지 말고, 수식을 근거로 설명하거나 계산값을 확인하지 못했다고 밝히세요.');
  }
  return finishMemo(lines);
}

async function describeDocument(zip: Zip): Promise<string | null> {
  const body = await readEntry(zip, 'word/document.xml');
  if (body === null) return null;
  const rels = await readRels(zip, 'word/_rels/document.xml.rels', 'word');
  // mc:AlternateContent repeats a drawing as a VML fallback; count the primary only.
  const pictureCount = (raw: string) => {
    const xml = raw.replace(/<Fallback[\s>][\s\S]*?<\/Fallback>/g, '');
    return (xml.match(/<pic[\s>]/g) ?? []).length + (xml.match(/<imagedata[\s>]/g) ?? []).length;
  };

  const parts: Record<'header' | 'footer', string[]> = { header: [], footer: [] };
  let pictures = pictureCount(body);
  const charts = (body.match(/<chart[\s>]/g) ?? []).length;
  for (const rel of rels) {
    if (rel.type !== 'header' && rel.type !== 'footer') continue;
    const xml = await readEntry(zip, rel.target);
    if (!xml) continue;
    pictures += pictureCount(xml);
    const text = clip(paragraphsText(xml), 300);
    if (text && !parts[rel.type].includes(text)) parts[rel.type].push(text);
  }

  const lines: string[] = [];
  if (parts.header.length) lines.push(`머리글: ${parts.header.join(' | ')}`);
  if (parts.footer.length) lines.push(`바닥글: ${parts.footer.join(' | ')}`);
  if (pictures || charts) {
    lines.push(`문서 안 그림 ${pictures}개${charts ? `, 차트 ${charts}개` : ''} — 그림·차트 안의 글자와 내용은 읽지 않았습니다. 그 내용이 필요한 답은 확인하지 못했다고 밝히세요.`);
  }
  if (!lines.length) return null;
  return finishMemo(['[문서 구조 — 아래 본문에 포함되지 않은 정보]', ...lines]);
}

/**
 * Structure memo for xlsx/xlsm/docx, or null when there is nothing beyond the
 * body text (or the file is not a readable OOXML package).
 */
export async function describeOfficeStructure(bytes: Buffer, name: string): Promise<string | null> {
  if (!supportsOfficeStructure(name)) return null;
  const zip = await loadZip(bytes);
  if (!zip) return null;
  const ext = name.split('.').pop()!.toLowerCase();
  try {
    return ext === 'docx' ? await describeDocument(zip) : await describeWorkbook(zip);
  } catch {
    return null;
  }
}
