/**
 * Office structure memo — facts the text converters drop.
 *
 * MarkItDown (Excel/PowerPoint) and mammoth (Word) return body text only. They silently
 * lose formulas, uncalculated formula cells (shown as NaN), hidden
 * sheets/rows/columns, merged ranges, cell notes, embedded pictures/charts and
 * Word headers/footers. This memo reports those facts next to the body so the
 * model does not mistake a missing value for an empty one. Chart data is read
 * from the values cached in the file; embedded pictures can be handed to the
 * model as images (`extractOfficeImages`) and the memo says which ones were.
 * Legacy `.xls` is read by `xls-structure.ts`.
 */
import { parseXlsWorkbook, type XlsParseResult } from './xls-structure.js';

type Zip = {
  file(name: string): { async(type: 'string'): Promise<string>; async(type: 'nodebuffer'): Promise<Buffer> } | null;
  files: Record<string, unknown>;
};

const MEMO_MAX_CHARS = 6_000;
const MAX_FORMULAS = 60;
const MAX_LIST_ITEMS = 30;
const MAX_NOTES = 20;
const CELL_PREVIEW_CHARS = 60;
const MAX_CHARTS = 10;
const MAX_CHART_SERIES = 8;
const MAX_CHART_POINTS = 24;
/** Smaller embedded pictures are icons, bullets or lines; not worth an image slot. */
const MIN_IMAGE_BYTES = 1024;
const VISION_IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

const OFFICE_STRUCTURE_EXTENSIONS = new Set(['xlsx', 'xlsm', 'docx', 'pptx', 'xls']);

function extOf(name: string): string {
  return name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
}

export function supportsOfficeStructure(name: string): boolean {
  return OFFICE_STRUCTURE_EXTENSIONS.has(extOf(name));
}

export interface OfficeImage {
  /** Where the picture sits (sheet / slide / body), shown in the memo. */
  label: string;
  mime: string;
  bytes: Buffer;
}

export interface OfficeStructureOptions {
  /** How many of this file's pictures (in `extractOfficeImages` order) were attached to the message as images. */
  attachedImages?: number;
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

type PartRef = { id: string; type: string; target: string };

/** Part XML plus the internal relationships it uses, in order of first use (r:embed / r:id). */
async function partRefs(zip: Zip, partPath: string): Promise<{ xml: string | null; refs: PartRef[] }> {
  const xml = await readEntry(zip, partPath);
  if (!xml) return { xml: null, refs: [] };
  const slash = partPath.lastIndexOf('/');
  const dir = partPath.slice(0, slash);
  const rels = await readRels(zip, `${dir}/_rels/${partPath.slice(slash + 1)}.rels`, dir);
  const byId = new Map(rels.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const refs: PartRef[] = [];
  for (const m of xml.matchAll(/\sr:(?:embed|id|pict)="([^"]+)"/g)) {
    const rel = byId.get(m[1]);
    if (!rel || seen.has(m[1])) continue;
    seen.add(m[1]);
    refs.push(rel);
  }
  return { xml, refs };
}

/** Pictures and charts found while walking a package, in reading order. */
class Visuals {
  readonly images = new Map<string, { path: string; label: string; places: number }>();
  readonly charts: Array<{ path: string; label: string; kind: 'chart' | 'chartEx' }> = [];

  addRefs(refs: PartRef[], label: string): void {
    for (const ref of refs) {
      if (ref.type === 'image') {
        const hit = this.images.get(ref.target);
        if (hit) hit.places += 1;
        else this.images.set(ref.target, { path: ref.target, label, places: 1 });
      } else if ((ref.type === 'chart' || ref.type === 'chartEx') && !this.charts.some((c) => c.path === ref.target)) {
        this.charts.push({ path: ref.target, label, kind: ref.type });
      }
    }
  }
}

type ImageInventory = { usable: OfficeImage[]; unsupported: number; tiny: number };

async function readImages(zip: Zip, visuals: Visuals): Promise<ImageInventory> {
  const inv: ImageInventory = { usable: [], unsupported: 0, tiny: 0 };
  for (const ref of visuals.images.values()) {
    const mime = VISION_IMAGE_MIME[extOf(ref.path)];
    if (!mime) {
      inv.unsupported += 1;
      continue;
    }
    const entry = zip.file(ref.path);
    if (!entry) continue;
    let bytes: Buffer;
    try {
      bytes = await entry.async('nodebuffer');
    } catch {
      continue;
    }
    if (bytes.length < MIN_IMAGE_BYTES) {
      inv.tiny += 1;
      continue;
    }
    inv.usable.push({ label: ref.places > 1 ? `${ref.label} 외 ${ref.places - 1}곳` : ref.label, mime, bytes });
  }
  return inv;
}

const CHART_KIND: Record<string, string> = {
  barChart: '막대', bar3DChart: '3차원 막대', lineChart: '꺾은선', line3DChart: '3차원 꺾은선', pieChart: '원형',
  pie3DChart: '3차원 원형', doughnutChart: '도넛형', areaChart: '영역', area3DChart: '3차원 영역', scatterChart: '분산형',
  radarChart: '방사형', bubbleChart: '거품형', stockChart: '주식형', surfaceChart: '표면형', surface3DChart: '3차원 표면형',
  ofPieChart: '원형 대 원형',
};

/** Cached point values (`<pt idx><v>`) of one data reference, by index. */
function pointValues(xml: string | undefined): { values: string[]; count: number } {
  if (!xml) return { values: [], count: 0 };
  const byIdx = new Map<number, string>();
  for (const m of xml.matchAll(/<pt\s([^>]*)>([\s\S]*?)<\/pt>/g)) {
    const idx = Number(attr(m[1], 'idx'));
    const v = /<v>([^<]*)<\/v>/.exec(m[2]);
    if (Number.isFinite(idx) && v && !byIdx.has(idx)) byIdx.set(idx, decodeXml(v[1]));
  }
  const declared = Number(/<ptCount\s+val="(\d+)"/.exec(xml)?.[1]);
  const count = Number.isFinite(declared) && declared > 0 ? declared : (byIdx.size ? Math.max(...byIdx.keys()) + 1 : 0);
  const values: string[] = [];
  for (let i = 0; i < Math.min(count, MAX_CHART_POINTS); i += 1) values.push(byIdx.get(i) ?? '');
  return { values, count };
}

function formatChartNumber(text: string): string {
  const n = Number(text);
  return text.trim() !== '' && Number.isFinite(n) ? String(Number(n.toPrecision(15))) : text;
}

async function describeChart(zip: Zip, chart: Visuals['charts'][number], index: number): Promise<string> {
  const head = `차트 ${index} (${chart.label}`;
  if (chart.kind === 'chartEx') return `${head}, 새 형식 차트(폭포·트리맵 등)) — 이 형식의 값은 읽지 않았습니다.`;
  const xml = await readEntry(zip, chart.path);
  if (!xml) return `${head}) — 차트 파일을 읽지 못했습니다.`;
  const kinds = [...new Set([...xml.matchAll(/<(\w+Chart)[\s>]/g)].map((m) => m[1]).filter((k) => CHART_KIND[k]))]
    .map((k) => (k === 'barChart' && /<barDir\s+val="bar"/.test(xml) ? '가로 막대' : CHART_KIND[k]));
  const beforePlot = xml.split(/<plotArea[\s>]/)[0];
  const titleXml = /<title>([\s\S]*?)<\/title>/.exec(beforePlot)?.[1];
  const title = titleXml ? clip(runText(titleXml) || pointValues(titleXml).values[0] || '', 80) : '';
  const lines = [`${head}${kinds.length ? `, ${kinds.join('+')}` : ''})${title ? ` · 제목 "${title}"` : ''}`];
  const series = [...xml.replace(/<dLbls>[\s\S]*?<\/dLbls>/g, '').matchAll(/<ser>([\s\S]*?)<\/ser>/g)].map((m) => m[1]);
  for (const ser of series.slice(0, MAX_CHART_SERIES)) {
    const tx = /<tx>([\s\S]*?)<\/tx>/.exec(ser)?.[1];
    const name = tx ? pointValues(tx).values[0] || decodeXml(/<v>([^<]*)<\/v>/.exec(tx)?.[1] ?? '') || runText(tx) : '';
    const catXml = /<(cat|xVal)>([\s\S]*?)<\/\1>/.exec(ser)?.[2];
    const valXml = /<(val|yVal)>([\s\S]*?)<\/\1>/.exec(ser)?.[2];
    const cats = pointValues(catXml).values;
    const vals = pointValues(valXml);
    const ref = valXml ? /<f>([^<]*)<\/f>/.exec(valXml)?.[1] : undefined;
    const points = vals.values.map((v, k) => (cats[k] ? `${cats[k]}=${formatChartNumber(v)}` : formatChartNumber(v)));
    const more = vals.count > MAX_CHART_POINTS ? ` 외 ${vals.count - MAX_CHART_POINTS}개` : '';
    lines.push(`  계열 ${name ? `"${clip(name, 60)}"` : '(이름 없음)'}${ref ? ` [${clip(decodeXml(ref), 80)}]` : ''}: ${points.length ? `${points.join(', ')}${more}` : '파일에 저장된 값 없음'}`);
  }
  if (series.length > MAX_CHART_SERIES) lines.push(`  계열 ${series.length - MAX_CHART_SERIES}개 더 있음`);
  if (!series.length) lines.push('  계열 없음');
  return lines.join('\n');
}

async function describeCharts(zip: Zip, visuals: Visuals): Promise<string[]> {
  const out: string[] = [];
  for (const [i, chart] of visuals.charts.slice(0, MAX_CHARTS).entries()) out.push(await describeChart(zip, chart, i + 1));
  if (visuals.charts.length > MAX_CHARTS) out.push(`차트 ${visuals.charts.length - MAX_CHARTS}개 더 있음 (값은 표시하지 않음)`);
  return out;
}

/** Memo lines about pictures (which were attached as images) and chart data. */
function visualLines(inv: ImageInventory, attached: number): string[] {
  const lines: string[] = [];
  const shown = Math.max(0, Math.min(attached, inv.usable.length));
  const labels = (list: OfficeImage[], from: number) => list.map((img, i) => `${from + i}) ${img.label}`).join(', ');
  if (shown > 0) {
    lines.push(`그림 ${inv.usable.length}개 중 ${shown}개를 이 메시지에 이미지로 함께 붙였습니다(사용자가 직접 첨부한 이미지 뒤, 첨부 파일 순서). 붙인 순서: ${labels(inv.usable.slice(0, shown), 1)}. 그림 안의 글자와 내용은 그 이미지를 직접 보고 판단하세요.`);
  }
  const unseen = inv.usable.length - shown;
  if (unseen > 0) {
    lines.push(shown > 0
      ? `나머지 그림 ${unseen}개(${labels(inv.usable.slice(shown), shown + 1)})는 이미지 수 한도 때문에 붙이지 못해 내용을 보지 못했습니다.`
      : `그림 ${unseen}개(${labels(inv.usable, 1)})는 이번 메시지에 이미지로 붙이지 않아 내용을 보지 못했습니다.`);
  }
  if (inv.unsupported) lines.push(`EMF·WMF처럼 이미지로 보낼 수 없는 형식의 그림 ${inv.unsupported}개는 내용을 보지 못했습니다.`);
  if (inv.tiny) lines.push(`1KB 미만의 아주 작은 그림 ${inv.tiny}개(아이콘·선 등)는 건너뛰었습니다.`);
  if (unseen > 0 || inv.unsupported) lines.push('보지 못한 그림 안의 내용이 필요한 답은 확인하지 못했다고 밝히세요.');
  return lines;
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
  kind?: 'worksheet' | 'chart' | 'other';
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

/** Shared Excel memo body (xlsx/xlsm and legacy xls). Picture/chart lines come right after the sheet list so the memo cap never cuts them. */
const CACHED_CHART_HEADER = '차트 내용 (파일에 저장된 마지막 계산값, 항목=값. 숨김 행·열은 Excel처럼 빠질 수 있음):';

function workbookMemo(sheets: SheetFacts[], visual: string[], chartLines: string[], chartHeader = CACHED_CHART_HEADER): string {
  const stateLabel = { visible: '보임', hidden: '숨김', veryHidden: '매우 숨김' } as const;
  const sheetLabel = (s: SheetFacts) => `${s.name}(${s.kind === 'chart' ? '차트 시트, ' : ''}${stateLabel[s.state]})`;
  const lines = [
    '[통합 문서 구조 — 아래 표만으로는 알 수 없는 정보]',
    `시트 ${sheets.length}개: ${sheets.map(sheetLabel).join(', ')}`,
  ];
  if (sheets.some((s) => s.state !== 'visible')) {
    lines.push('숨김 시트의 내용도 아래 표에 그대로 들어 있습니다. 화면에 보이는 내용과 구분해서 다루세요.');
  }
  lines.push(...visual);
  if (sheets.some((s) => s.uncachedFormulas > 0)) {
    lines.push('저장된 계산값이 없는 수식 셀은 아래 표에 NaN이나 빈칸으로 나옵니다. 0이나 빈 값으로 판단하지 말고, 수식을 근거로 설명하거나 계산값을 확인하지 못했다고 밝히세요.');
  }
  for (const s of sheets) {
    const items: string[] = [];
    if (s.hiddenRows.length) items.push(`- 숨김 행: ${listOrMore(compressRanges(s.hiddenRows))}`);
    if (s.hiddenRowPreview.length) items.push(`  (숨김 행 값: ${s.hiddenRowPreview.join(' | ')})`);
    if (s.hiddenCols.length) items.push(`- 숨김 열: ${listOrMore(compressRanges(s.hiddenCols).map((r) => r.split('-').map((n) => columnLetter(Number(n))).join('-')))}`);
    if (s.merged.length) items.push(`- 병합 셀: ${listOrMore(s.merged)}`);
    if (s.pictures || s.charts) items.push(`- 그림 ${s.pictures}개, 차트 ${s.charts}개`);
    if (s.errorCells.length) items.push(`- 오류 값 셀: ${listOrMore(s.errorCells)}`);
    if (s.notes.length) items.push(`- 셀 메모: ${s.notes.join(' | ')}`);
    if (s.formulaCount) {
      items.push(`- 수식 ${s.formulaCount}개 (셀 = 수식 → 파일에 저장된 계산값)${s.formulaCount > s.formulas.length ? `, 앞 ${s.formulas.length}개만 표시` : ''}:`);
      for (const f of s.formulas) items.push(`  ${f}`);
    }
    if (items.length) lines.push(`${s.name}:`, ...items);
  }
  if (chartLines.length) lines.push(chartHeader, ...chartLines);
  return finishMemo(lines);
}

async function describeWorkbook(zip: Zip, attached: number, wantImages: boolean): Promise<{ memo: string | null; images: OfficeImage[] }> {
  const workbook = await readEntry(zip, 'xl/workbook.xml');
  if (!workbook) return { memo: null, images: [] };
  const rels = await readRels(zip, 'xl/_rels/workbook.xml.rels', 'xl');
  const relTarget = new Map(rels.map((r) => [r.id, r.target]));
  const visuals = new Visuals();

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
    if (sheetPath?.includes('chartsheets/')) facts.kind = 'chart';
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
        const { xml: drawing, refs } = await partRefs(zip, rel.target);
        facts.pictures += (drawing?.match(/<pic[\s>]/g) ?? []).length;
        facts.charts += (drawing?.match(/<chart[\s>]/g) ?? []).length;
        visuals.addRefs(refs, `${name} 시트`);
      } else if (rel.type === 'comments') {
        const comments = (await readEntry(zip, rel.target)) ?? '';
        for (const cm of comments.matchAll(/<comment\s([^>]*?)>([\s\S]*?)<\/comment>/g)) {
          if (facts.notes.length >= MAX_NOTES) break;
          facts.notes.push(`${attr(cm[1], 'ref') ?? '?'}: ${clip(runText(cm[2]), 120)}`);
        }
      }
    }
  }
  if (!sheets.length) return { memo: null, images: [] };
  const inv = await readImages(zip, visuals);
  if (wantImages) return { memo: null, images: inv.usable };
  return { memo: workbookMemo(sheets, visualLines(inv, attached), await describeCharts(zip, visuals)), images: [] };
}

async function describeDocument(zip: Zip, attached: number, wantImages: boolean): Promise<{ memo: string | null; images: OfficeImage[] }> {
  const { xml: body, refs: bodyRefs } = await partRefs(zip, 'word/document.xml');
  if (body === null) return { memo: null, images: [] };
  const rels = await readRels(zip, 'word/_rels/document.xml.rels', 'word');
  const visuals = new Visuals();
  visuals.addRefs(bodyRefs, '본문');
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
    const { xml, refs } = await partRefs(zip, rel.target);
    if (!xml) continue;
    visuals.addRefs(refs, rel.type === 'header' ? '머리글' : '바닥글');
    pictures += pictureCount(xml);
    const text = clip(paragraphsText(xml), 300);
    if (text && !parts[rel.type].includes(text)) parts[rel.type].push(text);
  }
  const inv = await readImages(zip, visuals);
  if (wantImages) return { memo: null, images: inv.usable };

  const lines: string[] = [];
  if (parts.header.length) lines.push(`머리글: ${parts.header.join(' | ')}`);
  if (parts.footer.length) lines.push(`바닥글: ${parts.footer.join(' | ')}`);
  if (pictures || charts) {
    lines.push(`문서 안 그림 ${pictures}개${charts ? `, 차트 ${charts}개` : ''}`);
    const visual = visualLines(inv, attached);
    // A picture shape without an embedded raster (linked or empty) is still a picture the model did not see.
    lines.push(...(visual.length ? visual : ['그림 안의 글자와 내용은 보지 못했습니다. 그 내용이 필요한 답은 확인하지 못했다고 밝히세요.']));
  }
  const chartLines = await describeCharts(zip, visuals);
  if (chartLines.length) lines.push('차트 내용 (파일에 저장된 마지막 계산값, 항목=값):', ...chartLines);
  if (!lines.length) return { memo: null, images: [] };
  return { memo: finishMemo(['[문서 구조 — 아래 본문에 포함되지 않은 정보]', ...lines]), images: [] };
}

/** Notes placeholder text of one slide (the speaker notes body, not slide number/image placeholders). */
function notesText(xml: string): string {
  const shapes = xml.match(/<sp>[\s\S]*?<\/sp>/g) ?? [];
  return shapes
    .filter((sp) => /<ph\s[^>]*type="body"/.test(sp))
    .map((sp) => paragraphsText(sp))
    .filter(Boolean)
    .join(' / ');
}

async function describePresentation(zip: Zip, attached: number, wantImages: boolean): Promise<{ memo: string | null; images: OfficeImage[] }> {
  const pres = await readEntry(zip, 'ppt/presentation.xml');
  if (!pres) return { memo: null, images: [] };
  const rels = await readRels(zip, 'ppt/_rels/presentation.xml.rels', 'ppt');
  const relTarget = new Map(rels.map((r) => [r.id, r.target]));
  const slidePaths = [...pres.matchAll(/<sldId\s([^>]*?)\/?>/g)]
    .map((m) => relTarget.get(attr(m[1], 'r:id') ?? ''))
    .filter((p): p is string => Boolean(p));
  const visuals = new Visuals();
  const hidden: number[] = [];
  const notes: string[] = [];
  const perSlide: string[] = [];
  for (const [i, slidePath] of slidePaths.entries()) {
    const no = i + 1;
    const { xml, refs } = await partRefs(zip, slidePath);
    if (!xml) continue;
    if (/<sld\s[^>]*\bshow="(?:0|false)"/.test(xml)) hidden.push(no);
    visuals.addRefs(refs, `슬라이드 ${no}`);
    const pics = (xml.match(/<pic[\s>]/g) ?? []).length;
    const charts = refs.filter((r) => r.type === 'chart' || r.type === 'chartEx').length;
    if (pics || charts) perSlide.push(`${no}(그림 ${pics}${charts ? `, 차트 ${charts}` : ''})`);
    const slash = slidePath.lastIndexOf('/');
    const dir = slidePath.slice(0, slash);
    const slideRels = await readRels(zip, `${dir}/_rels/${slidePath.slice(slash + 1)}.rels`, dir);
    const notesRel = slideRels.find((r) => r.type === 'notesSlide');
    if (notesRel && notes.length < MAX_NOTES) {
      const text = clip(notesText((await readEntry(zip, notesRel.target)) ?? ''), 200);
      if (text) notes.push(`${no}: ${text}`);
    }
  }
  if (!slidePaths.length) return { memo: null, images: [] };
  const inv = await readImages(zip, visuals);
  if (wantImages) return { memo: null, images: inv.usable };

  const lines = ['[프레젠테이션 구조 — 아래 본문만으로는 알 수 없는 정보]', `슬라이드 ${slidePaths.length}개`];
  if (hidden.length) lines.push(`숨김 슬라이드: ${listOrMore(compressRanges(hidden))} — 발표할 때는 보이지 않지만 본문에는 들어 있습니다. 구분해서 다루세요.`);
  lines.push(...visualLines(inv, attached));
  if (perSlide.length) lines.push(`그림·차트가 있는 슬라이드: ${listOrMore(perSlide)}`);
  if (notes.length) lines.push(`발표자 메모: ${notes.join(' | ')}`);
  const chartLines = await describeCharts(zip, visuals);
  if (chartLines.length) lines.push('차트 내용 (파일에 저장된 마지막 계산값, 항목=값):', ...chartLines);
  return { memo: finishMemo(lines), images: [] };
}

function xlsInventory(parsed: XlsParseResult): ImageInventory {
  return {
    usable: parsed.images.map((img) => ({ label: img.label, mime: img.mime, bytes: img.bytes })),
    unsupported: parsed.unsupportedImages,
    tiny: parsed.tinyImages,
  };
}

function describeXls(bytes: Buffer, attached: number): string | null {
  const parsed = parseXlsWorkbook(bytes);
  if (!parsed) return null;
  if (parsed.unreadable) return `[통합 문서 구조]\n${parsed.unreadable}`;
  if (!parsed.sheets.length) return null;
  return workbookMemo(
    parsed.sheets,
    visualLines(xlsInventory(parsed), attached),
    parsed.charts,
    '차트 내용 (차트가 가리키는 셀 범위의 저장된 값, 항목=값. 숨김 행·열의 값도 포함되어 Excel 화면의 차트와 다를 수 있음):',
  );
}

async function inspectOoxml(bytes: Buffer, name: string, attached: number, wantImages: boolean): Promise<{ memo: string | null; images: OfficeImage[] }> {
  const zip = await loadZip(bytes);
  if (!zip) return { memo: null, images: [] };
  const ext = extOf(name);
  if (ext === 'docx') return describeDocument(zip, attached, wantImages);
  if (ext === 'pptx') return describePresentation(zip, attached, wantImages);
  return describeWorkbook(zip, attached, wantImages);
}

/**
 * Structure memo for xlsx/xlsm/xls/docx/pptx, or null when there is nothing beyond
 * the body text (or the file is not a readable Office file). `attachedImages`
 * tells the memo how many of `extractOfficeImages` were attached as images.
 */
export async function describeOfficeStructure(bytes: Buffer, name: string, opts?: OfficeStructureOptions): Promise<string | null> {
  if (!supportsOfficeStructure(name)) return null;
  const attached = Math.max(0, opts?.attachedImages ?? 0);
  try {
    if (extOf(name) === 'xls') return describeXls(bytes, attached);
    return (await inspectOoxml(bytes, name, attached, false)).memo;
  } catch {
    return null;
  }
}

/**
 * Embedded raster pictures (PNG/JPEG/GIF/WebP, 1KB or larger) in reading order:
 * sheets/slides/body order, each file once. Same order the memo numbers them.
 */
export async function extractOfficeImages(bytes: Buffer, name: string, max: number): Promise<OfficeImage[]> {
  if (!supportsOfficeStructure(name) || max <= 0) return [];
  try {
    if (extOf(name) === 'xls') return (parseXlsWorkbook(bytes)?.images ?? []).slice(0, max);
    return (await inspectOoxml(bytes, name, 0, true)).images.slice(0, max);
  } catch {
    return [];
  }
}
