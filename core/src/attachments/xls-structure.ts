/**
 * Legacy Excel (.xls, BIFF8 in an OLE compound file) structure reader.
 *
 * MarkItDown reads .xls bodies through xlrd, which drops formulas, hidden
 * state, merged ranges, notes, pictures and charts. This reader recovers those
 * facts without extra dependencies so `.xls` gets the same structure memo as
 * `.xlsx`. Anything it cannot decode is reported as unreadable, never guessed.
 */

export interface XlsSheetFacts {
  name: string;
  state: 'visible' | 'hidden' | 'veryHidden';
  kind: 'worksheet' | 'chart' | 'other';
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
}

export interface XlsImage {
  label: string;
  mime: string;
  bytes: Buffer;
}

export interface XlsParseResult {
  /** Set when the file is a compound file but the structure could not be read (encrypted, BIFF5…). */
  unreadable?: string;
  sheets: XlsSheetFacts[];
  /** One line per chart (location, type, texts, series ranges and their values). */
  charts: string[];
  images: XlsImage[];
  unsupportedImages: number;
  tinyImages: number;
}

const MAX_FORMULAS = 60;
const MAX_NOTES = 20;
const MAX_CHART_POINTS = 24;
const MAX_CHART_SERIES = 8;
const MIN_IMAGE_BYTES = 1024;
const END_OF_CHAIN = 0xfffffffa;

// ---------------------------------------------------------------- compound file

function readCompoundFile(buf: Buffer): Map<string, Buffer> | null {
  if (buf.length < 512 || buf.readUInt32LE(0) !== 0xe011cfd0 || buf.readUInt32LE(4) !== 0xe11ab1a1) return null;
  const secSize = 1 << buf.readUInt16LE(0x1e);
  const miniSize = 1 << buf.readUInt16LE(0x20);
  if (secSize < 128 || secSize > 65536 || miniSize < 16 || miniSize > secSize) return null;
  const nFat = buf.readUInt32LE(0x2c);
  const dirStart = buf.readUInt32LE(0x30);
  const cutoff = buf.readUInt32LE(0x38);
  const miniFatStart = buf.readUInt32LE(0x3c);
  let difat = buf.readUInt32LE(0x44);
  const nDifat = buf.readUInt32LE(0x48);
  const maxSectors = Math.ceil(buf.length / secSize) + 1;
  const sector = (n: number): Buffer | null => {
    const off = (n + 1) * secSize;
    return off < buf.length ? buf.subarray(off, Math.min(buf.length, off + secSize)) : null;
  };

  const fatSectors: number[] = [];
  for (let i = 0; i < 109 && fatSectors.length < nFat; i += 1) {
    const s = buf.readUInt32LE(0x4c + i * 4);
    if (s >= END_OF_CHAIN) break;
    fatSectors.push(s);
  }
  for (let k = 0; k < nDifat && difat < END_OF_CHAIN && fatSectors.length < nFat; k += 1) {
    const sec = sector(difat);
    if (!sec || sec.length < secSize) break;
    const per = secSize / 4 - 1;
    for (let i = 0; i < per && fatSectors.length < nFat; i += 1) {
      const s = sec.readUInt32LE(i * 4);
      if (s < END_OF_CHAIN) fatSectors.push(s);
    }
    difat = sec.readUInt32LE(per * 4);
  }
  const fat: number[] = [];
  for (const fs of fatSectors) {
    const sec = sector(fs);
    if (!sec) return null;
    for (let i = 0; i + 4 <= sec.length; i += 4) fat.push(sec.readUInt32LE(i));
  }
  const chain = (start: number, table: number[], limit: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let n = start; n < END_OF_CHAIN && n < table.length && !seen.has(n) && out.length < limit; n = table[n]) {
      seen.add(n);
      out.push(n);
    }
    return out;
  };
  const readChain = (start: number): Buffer =>
    Buffer.concat(chain(start, fat, maxSectors).map(sector).filter((s): s is Buffer => Boolean(s)));

  const dir = readChain(dirStart);
  type Entry = { name: string; type: number; start: number; size: number };
  const entries: Entry[] = [];
  for (let off = 0; off + 128 <= dir.length; off += 128) {
    const nameLen = Math.min(64, dir.readUInt16LE(off + 0x40));
    entries.push({
      name: dir.toString('utf16le', off, off + Math.max(0, nameLen - 2)),
      type: dir[off + 0x42],
      start: dir.readUInt32LE(off + 0x74),
      size: dir.readUInt32LE(off + 0x78),
    });
  }
  const root = entries.find((e) => e.type === 5);
  const miniStream = root ? readChain(root.start).subarray(0, root.size) : Buffer.alloc(0);
  const miniFatBuf = readChain(miniFatStart);
  const miniFat: number[] = [];
  for (let i = 0; i + 4 <= miniFatBuf.length; i += 4) miniFat.push(miniFatBuf.readUInt32LE(i));

  const streams = new Map<string, Buffer>();
  for (const e of entries) {
    if (e.type !== 2) continue;
    let data: Buffer;
    if (e.size < cutoff) {
      const parts = chain(e.start, miniFat, Math.ceil(miniStream.length / miniSize) + 1)
        .map((n) => miniStream.subarray(n * miniSize, (n + 1) * miniSize));
      data = Buffer.concat(parts).subarray(0, e.size);
    } else {
      data = readChain(e.start).subarray(0, e.size);
    }
    streams.set(e.name, data);
  }
  return streams;
}

// ---------------------------------------------------------------- records

type Rec = { type: number; offset: number; data: Buffer; cont: Buffer[] };

function readRecords(stream: Buffer): Rec[] {
  const out: Rec[] = [];
  for (let off = 0; off + 4 <= stream.length; ) {
    const type = stream.readUInt16LE(off);
    const len = stream.readUInt16LE(off + 2);
    const data = stream.subarray(off + 4, Math.min(stream.length, off + 4 + len));
    if (type === 0x003c && out.length) out[out.length - 1].cont.push(data);
    else out.push({ type, offset: off, data, cont: [] });
    off += 4 + len;
  }
  return out;
}

/** Reads across a record and its CONTINUE parts (each later part of a string starts with a fresh flag byte). */
class Cursor {
  private part = 0;
  pos: number;
  constructor(private readonly parts: Buffer[], start = 0) {
    this.pos = start;
  }
  private get cur(): Buffer {
    return this.parts[this.part] ?? Buffer.alloc(0);
  }
  private ensure(): boolean {
    while (this.pos >= this.cur.length && this.part < this.parts.length - 1) {
      this.part += 1;
      this.pos = 0;
    }
    return this.pos < this.cur.length;
  }
  u8(): number {
    if (!this.ensure()) throw new Error('eof');
    return this.cur[this.pos++];
  }
  u16(): number {
    return this.u8() | (this.u8() << 8);
  }
  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }
  skip(n: number): void {
    for (let i = 0; i < n; i += 1) this.u8();
  }
  chars(cch: number, highByte: boolean): string {
    let out = '';
    let hb = highByte;
    let remaining = cch;
    while (remaining > 0) {
      if (this.pos >= this.cur.length) {
        if (this.part >= this.parts.length - 1) break;
        this.part += 1;
        this.pos = 0;
        if (!this.cur.length) continue;
        hb = (this.cur[this.pos++] & 1) === 1;
      }
      const avail = hb ? Math.floor((this.cur.length - this.pos) / 2) : this.cur.length - this.pos;
      const take = Math.min(avail, remaining);
      if (take <= 0) {
        this.pos = this.cur.length;
        continue;
      }
      out += hb
        ? this.cur.toString('utf16le', this.pos, this.pos + take * 2)
        : this.cur.toString('latin1', this.pos, this.pos + take);
      this.pos += take * (hb ? 2 : 1);
      remaining -= take;
    }
    return out;
  }
}

function shortString(buf: Buffer, off: number): string {
  if (off + 2 > buf.length) return '';
  const cch = buf[off];
  const high = (buf[off + 1] & 1) === 1;
  return new Cursor([buf], off + 2).chars(cch, high);
}

function unicodeString(parts: Buffer[], off: number): string {
  const c = new Cursor(parts, off);
  const cch = c.u16();
  const flags = c.u8();
  return c.chars(cch, (flags & 1) === 1);
}

function readSst(rec: Rec): string[] {
  const out: string[] = [];
  const c = new Cursor([rec.data, ...rec.cont]);
  try {
    c.u32();
    const unique = c.u32();
    for (let i = 0; i < unique; i += 1) {
      const cch = c.u16();
      const flags = c.u8();
      const runs = flags & 0x8 ? c.u16() : 0;
      const ext = flags & 0x4 ? c.u32() : 0;
      out.push(c.chars(cch, (flags & 1) === 1));
      c.skip(runs * 4 + ext);
    }
  } catch {
    /* keep what was read */
  }
  return out;
}

// ---------------------------------------------------------------- formulas

function colLetter(col: number): string {
  let n = col + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function cellRef(row: number, col: number): string {
  return `${colLetter(col)}${row + 1}`;
}

const ERROR_TEXT: Record<number, string> = {
  0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A',
};

/** Built-in function names (BIFF8 Ftab index); fixed argument count when known, -1 = variable. */
const FUNCTIONS: Record<number, [string, number]> = {
  0: ['COUNT', -1], 1: ['IF', -1], 2: ['ISNA', 1], 3: ['ISERROR', 1], 4: ['SUM', -1], 5: ['AVERAGE', -1],
  6: ['MIN', -1], 7: ['MAX', -1], 8: ['ROW', -1], 9: ['COLUMN', -1], 10: ['NA', 0], 15: ['SIN', 1],
  16: ['COS', 1], 19: ['PI', 0], 20: ['SQRT', 1], 24: ['ABS', 1], 25: ['INT', 1], 26: ['SIGN', 1],
  27: ['ROUND', 2], 29: ['INDEX', -1], 30: ['REPT', 2], 31: ['MID', 3], 32: ['LEN', 1], 33: ['VALUE', 1],
  34: ['TRUE', 0], 35: ['FALSE', 0], 36: ['AND', -1], 37: ['OR', -1], 38: ['NOT', 1], 39: ['MOD', 2],
  48: ['TEXT', 2], 63: ['RAND', 0], 64: ['MATCH', -1], 65: ['DATE', 3], 67: ['DAY', 1], 68: ['MONTH', 1],
  69: ['YEAR', 1], 74: ['NOW', 0], 100: ['CHOOSE', -1], 101: ['HLOOKUP', -1], 102: ['VLOOKUP', -1],
  111: ['CHAR', 1], 112: ['LOWER', 1], 113: ['UPPER', 1], 115: ['LEFT', -1], 116: ['RIGHT', -1],
  118: ['TRIM', 1], 120: ['SUBSTITUTE', -1], 124: ['FIND', -1], 129: ['ISBLANK', 1], 169: ['COUNTA', -1],
  183: ['PRODUCT', -1], 212: ['ROUNDUP', 2], 213: ['ROUNDDOWN', 2], 221: ['TODAY', 0], 227: ['MEDIAN', -1],
  228: ['SUMPRODUCT', -1], 336: ['CONCATENATE', -1], 344: ['SUBTOTAL', -1], 345: ['SUMIF', -1],
  346: ['COUNTIF', 2],
};

const BINARY_OPS: Record<number, string> = {
  0x03: '+', 0x04: '-', 0x05: '*', 0x06: '/', 0x07: '^', 0x08: '&', 0x09: '<', 0x0a: '<=', 0x0b: '=',
  0x0c: '>=', 0x0d: '>', 0x0e: '<>', 0x0f: ' ', 0x10: ',', 0x11: ':',
};

export type XlsArea = { sheet: number; r1: number; r2: number; c1: number; c2: number };

interface FormulaEnv {
  sheetName(ixti: number): { name: string; index: number } | null;
  definedName(index: number): string;
  externName(ixti: number, index: number): string;
  /** Cell that owns the formula (needed for relative RefN/AreaN in shared formulas). */
  base?: { row: number; col: number };
  /** Sheet index for plain (non-3D) references. */
  sheetIndex?: number;
}

class FormulaError extends Error {}

function refText(row: number, colField: number, base?: { row: number; col: number }, relative = false): string {
  const colRel = (colField & 0x4000) !== 0;
  const rowRel = (colField & 0x8000) !== 0;
  let r = row;
  let c = colField & 0x3fff;
  if (relative && base) {
    if (rowRel) r = (base.row + ((row << 16) >> 16)) & 0xffff;
    if (colRel) c = (base.col + ((c & 0xff) << 24 >> 24)) & 0xff;
  }
  return `${colRel ? '' : '$'}${colLetter(c)}${rowRel ? '' : '$'}${r + 1}`;
}

function quoteSheet(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

/** Decode a BIFF8 parsed formula (RPN) to A1 text. Throws FormulaError on unknown tokens. */
function decodeFormula(rgce: Buffer, env: FormulaEnv, areas?: XlsArea[]): string {
  const stack: string[] = [];
  const pop = (): string => {
    const v = stack.pop();
    if (v === undefined) throw new FormulaError('stack');
    return v;
  };
  let off = 0;
  const need = (n: number) => {
    if (off + n > rgce.length) throw new FormulaError('eof');
  };
  while (off < rgce.length) {
    const raw = rgce[off++];
    const ptg = raw >= 0x20 ? 0x20 + (raw & 0x1f) : raw;
    if (BINARY_OPS[ptg]) {
      const b = pop();
      const a = pop();
      stack.push(`${a}${BINARY_OPS[ptg]}${b}`);
      continue;
    }
    switch (ptg) {
      case 0x01: {
        need(4);
        const row = rgce.readUInt16LE(off);
        const col = rgce.readUInt16LE(off + 2);
        off += 4;
        throw Object.assign(new FormulaError('shared'), { master: cellRef(row, col) });
      }
      case 0x12: stack.push(`+${pop()}`); break;
      case 0x13: stack.push(`-${pop()}`); break;
      case 0x14: stack.push(`${pop()}%`); break;
      case 0x15: stack.push(`(${pop()})`); break;
      case 0x16: stack.push(''); break;
      case 0x17: {
        need(2);
        const cch = rgce[off];
        const high = (rgce[off + 1] & 1) === 1;
        const text = new Cursor([rgce], off + 2).chars(cch, high);
        off += 2 + cch * (high ? 2 : 1);
        stack.push(`"${text.replace(/"/g, '""')}"`);
        break;
      }
      case 0x19: {
        need(3);
        const grbit = rgce[off];
        const data = rgce.readUInt16LE(off + 1);
        off += 3;
        if (grbit & 0x04) off += (data + 1) * 2;
        if (grbit & 0x10) stack.push(`SUM(${pop()})`);
        break;
      }
      case 0x1c: need(1); stack.push(ERROR_TEXT[rgce[off]] ?? '#ERR'); off += 1; break;
      case 0x1d: need(1); stack.push(rgce[off] ? 'TRUE' : 'FALSE'); off += 1; break;
      case 0x1e: need(2); stack.push(String(rgce.readUInt16LE(off))); off += 2; break;
      case 0x1f: need(8); stack.push(formatNumber(rgce.readDoubleLE(off))); off += 8; break;
      case 0x20: need(7); off += 7; stack.push('{배열 상수}'); break;
      case 0x21:
      case 0x22: {
        let argc: number;
        let tab: number;
        if (ptg === 0x21) {
          need(2);
          tab = rgce.readUInt16LE(off);
          off += 2;
          const fn = FUNCTIONS[tab];
          if (!fn || fn[1] < 0) throw new FormulaError(`func ${tab}`);
          argc = fn[1];
        } else {
          need(3);
          argc = rgce[off] & 0x7f;
          tab = rgce.readUInt16LE(off + 1) & 0x7fff;
          off += 3;
        }
        const args: string[] = [];
        for (let i = 0; i < argc; i += 1) args.unshift(pop());
        if (tab === 255) {
          const name = args.shift() ?? '[함수]';
          stack.push(`${name}(${args.join(',')})`);
        } else {
          const name = FUNCTIONS[tab]?.[0];
          if (!name) throw new FormulaError(`func ${tab}`);
          stack.push(`${name}(${args.join(',')})`);
        }
        break;
      }
      case 0x23: need(4); stack.push(env.definedName(rgce.readUInt32LE(off))); off += 4; break;
      case 0x24:
      case 0x2c: {
        need(4);
        const row = rgce.readUInt16LE(off);
        const col = rgce.readUInt16LE(off + 2);
        off += 4;
        stack.push(refText(row, col, env.base, ptg === 0x2c));
        break;
      }
      case 0x25:
      case 0x2d: {
        need(8);
        const r1 = rgce.readUInt16LE(off);
        const r2 = rgce.readUInt16LE(off + 2);
        const c1 = rgce.readUInt16LE(off + 4);
        const c2 = rgce.readUInt16LE(off + 6);
        off += 8;
        const rel = ptg === 0x2d;
        stack.push(`${refText(r1, c1, env.base, rel)}:${refText(r2, c2, env.base, rel)}`);
        if (!rel && areas && env.sheetIndex !== undefined) {
          areas.push({ sheet: env.sheetIndex, r1, r2, c1: c1 & 0x3fff, c2: c2 & 0x3fff });
        }
        break;
      }
      case 0x26:
      case 0x27:
      case 0x28: need(6); off += 6; break;
      case 0x29: need(2); off += 2; break;
      case 0x2a: need(4); off += 4; stack.push('#REF!'); break;
      case 0x2b: need(8); off += 8; stack.push('#REF!'); break;
      case 0x39: {
        need(6);
        const ixti = rgce.readUInt16LE(off);
        const index = rgce.readUInt32LE(off + 2);
        off += 6;
        stack.push(env.externName(ixti, index));
        break;
      }
      case 0x3a: {
        need(6);
        const ixti = rgce.readUInt16LE(off);
        const sheet = env.sheetName(ixti);
        const row = rgce.readUInt16LE(off + 2);
        const col = rgce.readUInt16LE(off + 4);
        const text = refText(row, col);
        off += 6;
        stack.push(sheet ? `${quoteSheet(sheet.name)}!${text}` : '#REF!');
        if (sheet && sheet.index >= 0 && areas) areas.push({ sheet: sheet.index, r1: row, r2: row, c1: col & 0x3fff, c2: col & 0x3fff });
        break;
      }
      case 0x3b: {
        need(10);
        const ixti = rgce.readUInt16LE(off);
        const r1 = rgce.readUInt16LE(off + 2);
        const r2 = rgce.readUInt16LE(off + 4);
        const c1 = rgce.readUInt16LE(off + 6);
        const c2 = rgce.readUInt16LE(off + 8);
        off += 10;
        const sheet = env.sheetName(ixti);
        stack.push(sheet ? `${quoteSheet(sheet.name)}!${refText(r1, c1)}:${refText(r2, c2)}` : '#REF!');
        if (sheet && sheet.index >= 0 && areas) areas.push({ sheet: sheet.index, r1, r2, c1: c1 & 0x3fff, c2: c2 & 0x3fff });
        break;
      }
      case 0x3c: need(6); off += 6; stack.push('#REF!'); break;
      case 0x3d: need(10); off += 10; stack.push('#REF!'); break;
      default:
        throw new FormulaError(`ptg ${raw}`);
    }
  }
  if (stack.length !== 1) throw new FormulaError('stack');
  return stack[0];
}

function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  return String(Number(v.toPrecision(15)));
}

function rkValue(rk: number): number {
  let v: number;
  if (rk & 2) v = (rk | 0) >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    v = b.readDoubleLE(0);
  }
  return rk & 1 ? v / 100 : v;
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

// ---------------------------------------------------------------- pictures

function readBlips(data: Buffer, result: XlsParseResult): void {
  let count = 0;
  const walk = (start: number, end: number, depth: number) => {
    let off = start;
    while (off + 8 <= end && depth < 8) {
      const verInst = data.readUInt16LE(off);
      const type = data.readUInt16LE(off + 2);
      const len = data.readUInt32LE(off + 4);
      const body = off + 8;
      const next = body + len;
      if (next > end || next < body) return;
      const inst = verInst >> 4;
      if ((verInst & 0xf) === 0xf) walk(body, next, depth + 1);
      else if (type === 0xf007) {
        const cbName = data[body + 33] ?? 0;
        const blip = body + 36 + cbName;
        if (blip + 8 <= next) walk(blip, next, depth + 1);
      } else if (type >= 0xf018 && type <= 0xf117) {
        count += 1;
        let mime: string | null = null;
        let uids = 1;
        if (type === 0xf01d) {
          mime = 'image/jpeg';
          uids = inst === 0x46b || inst === 0x6e3 ? 2 : 1;
        } else if (type === 0xf01e) {
          mime = 'image/png';
          uids = inst === 0x6e1 ? 2 : 1;
        }
        if (!mime) result.unsupportedImages += 1;
        else {
          const bytes = data.subarray(body + 16 * uids + 1, next);
          if (bytes.length < MIN_IMAGE_BYTES) result.tinyImages += 1;
          else result.images.push({ label: `통합 문서 그림 ${count}`, mime, bytes: Buffer.from(bytes) });
        }
      }
      off = next;
    }
  };
  walk(0, data.length, 0);
}

// ---------------------------------------------------------------- workbook

const CHART_TYPES: Record<number, string> = {
  0x1017: '막대', 0x1018: '꺾은선', 0x1019: '원형', 0x101a: '영역', 0x101b: '분산형', 0x103e: '방사형',
  0x103f: '표면형', 0x1035: '원형 대 원형',
};

type PendingFormula = {
  ref: string; row: number; col: number; uncached: boolean; cached: string; error: boolean;
  decoded?: string; shared?: string; awaitString: boolean; awaitShared: boolean;
};

/** Parse a .xls file. Returns null when it is not an OLE compound file. */
export function parseXlsWorkbook(bytes: Buffer): XlsParseResult | null {
  const streams = readCompoundFile(bytes);
  if (!streams) return null;
  const result: XlsParseResult = { sheets: [], charts: [], images: [], unsupportedImages: 0, tinyImages: 0 };
  const stream = streams.get('Workbook') ?? streams.get('WORKBOOK') ?? streams.get('workbook');
  if (!stream) {
    result.unreadable = streams.has('Book')
      ? 'Excel 5.0/95 이전 형식이라 구조를 읽지 못했습니다.'
      : '통합 문서 스트림이 없어 구조를 읽지 못했습니다.';
    return result;
  }
  const recs = readRecords(stream);
  const byOffset = new Map(recs.map((r, i) => [r.offset, i]));

  let sst: string[] = [];
  const bounds: Array<{ offset: number; name: string; state: XlsSheetFacts['state']; kind: XlsSheetFacts['kind'] }> = [];
  const xti: Array<{ supbook: number; first: number }> = [];
  const supbooks: Array<{ self: boolean; sheets: string[]; names: string[] }> = [];
  const definedNames: string[] = [];
  const drawingGroup: Buffer[] = [];
  for (const rec of recs) {
    if (rec.type === 0x000a) break;
    const d = rec.data;
    if (rec.type === 0x002f) {
      result.unreadable = '암호가 걸린 파일이라 구조를 읽지 못했습니다.';
      return result;
    }
    if (rec.type === 0x0085 && d.length >= 8) {
      const stateByte = d[4] & 0x03;
      const dt = d[5];
      bounds.push({
        offset: d.readUInt32LE(0),
        state: stateByte === 1 ? 'hidden' : stateByte === 2 ? 'veryHidden' : 'visible',
        kind: dt === 0 ? 'worksheet' : dt === 2 ? 'chart' : 'other',
        name: shortString(d, 6),
      });
    } else if (rec.type === 0x00fc) sst = readSst(rec);
    else if (rec.type === 0x0017) {
      const c = new Cursor([d, ...rec.cont]);
      try {
        const n = c.u16();
        for (let i = 0; i < n; i += 1) {
          const supbook = c.u16();
          const first = (c.u16() << 16) >> 16;
          c.u16();
          xti.push({ supbook, first });
        }
      } catch {
        /* partial */
      }
    } else if (rec.type === 0x01ae && d.length >= 4) {
      const ctab = d.readUInt16LE(0);
      const cch = d.readUInt16LE(2);
      const book = { self: cch === 0x0401, sheets: [] as string[], names: [] as string[] };
      if (cch !== 0x0401 && cch !== 0x3a01) {
        // External workbook: virtual path, then its sheet names.
        try {
          const c = new Cursor([d, ...rec.cont], 4);
          c.chars(cch, (c.u8() & 1) === 1);
          for (let k = 0; k < ctab; k += 1) {
            const n = c.u16();
            book.sheets.push(c.chars(n, (c.u8() & 1) === 1));
          }
        } catch {
          /* names stay partial */
        }
      }
      supbooks.push(book);
    } else if (rec.type === 0x0023 && supbooks.length && d.length >= 7) {
      supbooks[supbooks.length - 1].names.push(shortString(d, 6).replace(/^_xlfn\./i, ''));
    } else if (rec.type === 0x0018 && d.length >= 15) {
      const builtin = (d.readUInt16LE(0) & 0x20) !== 0;
      const cch = d[3];
      const high = (d[14] & 1) === 1;
      const name = new Cursor([d], 15).chars(cch, high);
      definedNames.push(builtin ? `[기본 이름 ${name.charCodeAt(0)}]` : name.replace(/^_xlfn\./i, '') || '[이름]');
    } else if (rec.type === 0x00eb) drawingGroup.push(d, ...rec.cont);
  }
  if (drawingGroup.length) readBlips(Buffer.concat(drawingGroup), result);

  const cellsBySheet: Array<Map<string, string>> = bounds.map(() => new Map());
  const pendingCharts: Array<{ sheet: number; type: string; texts: string[]; series: Array<{ name?: string; nameArea?: XlsArea; values?: string; valueArea?: XlsArea; cats?: string; catArea?: XlsArea }> }> = [];

  const envFor = (sheetIndex: number, base?: { row: number; col: number }): FormulaEnv => ({
    sheetIndex,
    base,
    sheetName(ixti) {
      const entry = xti[ixti];
      if (!entry || entry.first < 0) return null;
      const book = supbooks[entry.supbook];
      if (book && !book.self) return { name: `[외부 파일]${book.sheets[entry.first] ?? '?'}`, index: -1 };
      if (!bounds[entry.first]) return null;
      return { name: bounds[entry.first].name, index: entry.first };
    },
    definedName(index) {
      return definedNames[index - 1] ?? '[이름]';
    },
    externName(ixti, index) {
      const entry = xti[ixti];
      return (entry && supbooks[entry.supbook]?.names[index - 1]) || '[외부 이름]';
    },
  });

  bounds.forEach((bound, sheetIndex) => {
    const facts: XlsSheetFacts = {
      name: bound.name, state: bound.state, kind: bound.kind, hiddenRows: [], hiddenRowPreview: [], hiddenCols: [],
      merged: [], formulas: [], formulaCount: 0, uncachedFormulas: 0, errorCells: [], pictures: 0, charts: 0, notes: [],
    };
    result.sheets.push(facts);
    const startIndex = byOffset.get(bound.offset);
    if (startIndex === undefined) return;
    const cells = cellsBySheet[sheetIndex];
    const hiddenRowSet = new Set<number>();
    const rowPreview = new Map<number, string[]>();
    const objText = new Map<number, string>();
    const noteRefs: Array<{ ref: string; id: number }> = [];
    let lastObj: { id: number; ot: number } | null = null;
    let pendingFormula: PendingFormula | null = null;
    /** SHRFMLA / ARRAY body by master cell, so later cells of the same shared formula decode at their own position. */
    const sharedBodies = new Map<string, { rgce: Buffer; array: boolean; base: { row: number; col: number } }>();
    let depth = 0;
    let chart: (typeof pendingCharts)[number] | null = null;
    let chartDepth = 0;
    let blockDepth = 0;
    let seriesBlock = -1;
    let textBlock = -1;
    let lastBrai: { id: number } | null = null;

    const setCell = (row: number, col: number, value: string) => {
      cells.set(`${row},${col}`, value);
      if (value) {
        const list = rowPreview.get(row) ?? [];
        if (list.length < 4) list.push(clip(value, 30));
        rowPreview.set(row, list);
      }
    };
    const finishFormula = () => {
      if (!pendingFormula) return;
      const f = pendingFormula;
      pendingFormula = null;
      facts.formulaCount += 1;
      if (f.uncached) facts.uncachedFormulas += 1;
      if (f.error) facts.errorCells.push(`${f.ref}(${f.cached})`);
      setCell(f.row, f.col, f.cached);
      if (facts.formulas.length < MAX_FORMULAS) {
        const formula = f.decoded ?? (f.shared && f.shared !== f.ref ? `[${f.shared} 셀과 같은 공유 수식]` : '[식을 해석하지 못함]');
        facts.formulas.push(`${f.ref} = ${clip(formula, 120)} → ${f.uncached ? '저장된 계산값 없음' : clip(f.cached, 60)}`);
      }
    };

    for (let i = startIndex; i < recs.length; i += 1) {
      const rec = recs[i];
      const d = rec.data;
      if (rec.type === 0x0809) {
        depth += 1;
        if (d.length >= 4 && d.readUInt16LE(2) === 0x0020) {
          chart = { sheet: sheetIndex, type: '', texts: [], series: [] };
          chartDepth = depth;
          blockDepth = 0;
          seriesBlock = -1;
          textBlock = -1;
          facts.charts += 1;
        }
        continue;
      }
      if (rec.type === 0x000a) {
        if (chart && depth === chartDepth) {
          pendingCharts.push(chart);
          chart = null;
        }
        depth -= 1;
        if (depth <= 0) break;
        continue;
      }
      if (pendingFormula && rec.type !== 0x0207 && rec.type !== 0x04bc && rec.type !== 0x0221) finishFormula();

      if (chart) {
        if (rec.type === 0x1033) blockDepth += 1;
        else if (rec.type === 0x1034) {
          blockDepth -= 1;
          if (seriesBlock >= 0 && blockDepth <= seriesBlock) seriesBlock = -1;
          if (textBlock >= 0 && blockDepth <= textBlock) textBlock = -1;
        } else if (rec.type === 0x1003) {
          chart.series.push({});
          seriesBlock = blockDepth;
        } else if (rec.type === 0x1025) textBlock = blockDepth;
        else if (CHART_TYPES[rec.type] && !chart.type) {
          chart.type = rec.type === 0x1017 && d.length >= 6 && d.readUInt16LE(4) & 1 ? '가로 막대' : CHART_TYPES[rec.type];
        } else if (rec.type === 0x1051 && d.length >= 8) {
          lastBrai = { id: d[0] };
          const series = seriesBlock >= 0 && textBlock < 0 ? chart.series[chart.series.length - 1] : undefined;
          const cce = d.readUInt16LE(6);
          if (series && d[1] === 2 && cce > 0) {
            const areas: XlsArea[] = [];
            let text: string;
            try {
              text = decodeFormula(d.subarray(8, 8 + cce), envFor(sheetIndex), areas);
            } catch {
              text = '[범위를 해석하지 못함]';
            }
            if (d[0] === 0) Object.assign(series, { name: text, nameArea: areas[0] });
            else if (d[0] === 1) Object.assign(series, { values: text, valueArea: areas[0] });
            else if (d[0] === 2) Object.assign(series, { cats: text, catArea: areas[0] });
          }
        } else if (rec.type === 0x100d && d.length >= 4) {
          const text = shortString(d, 2);
          if (textBlock >= 0) {
            if (text && chart.texts.length < 6) chart.texts.push(clip(text, 80));
          } else if (seriesBlock >= 0 && lastBrai?.id === 0) {
            const series = chart.series[chart.series.length - 1];
            if (series && !series.name) series.name = `"${clip(text, 60)}"`;
          }
        }
        continue;
      }
      if (depth !== 1) continue;

      try {
        switch (rec.type) {
          case 0x0208: {
            if (d.length >= 16 && d.readUInt32LE(12) & 0x20) hiddenRowSet.add(d.readUInt16LE(0));
            break;
          }
          case 0x007d: {
            if (d.length >= 10 && d.readUInt16LE(8) & 1) {
              const first = d.readUInt16LE(0);
              const last = Math.min(d.readUInt16LE(2), first + 200);
              for (let c = first; c <= last; c += 1) facts.hiddenCols.push(c + 1);
            }
            break;
          }
          case 0x00e5: {
            const n = d.readUInt16LE(0);
            for (let k = 0; k < n && 2 + k * 8 + 8 <= d.length; k += 1) {
              const o = 2 + k * 8;
              facts.merged.push(`${cellRef(d.readUInt16LE(o), d.readUInt16LE(o + 4))}:${cellRef(d.readUInt16LE(o + 2), d.readUInt16LE(o + 6))}`);
            }
            break;
          }
          case 0x0203: setCell(d.readUInt16LE(0), d.readUInt16LE(2), formatNumber(d.readDoubleLE(6))); break;
          case 0x027e: setCell(d.readUInt16LE(0), d.readUInt16LE(2), formatNumber(rkValue(d.readUInt32LE(6)))); break;
          case 0x00bd: {
            const row = d.readUInt16LE(0);
            const first = d.readUInt16LE(2);
            const n = Math.floor((d.length - 6) / 6);
            for (let k = 0; k < n; k += 1) setCell(row, first + k, formatNumber(rkValue(d.readUInt32LE(4 + k * 6 + 2))));
            break;
          }
          case 0x00fd: setCell(d.readUInt16LE(0), d.readUInt16LE(2), sst[d.readUInt32LE(6)] ?? ''); break;
          case 0x0204: setCell(d.readUInt16LE(0), d.readUInt16LE(2), unicodeString([d, ...rec.cont], 6)); break;
          case 0x0205: {
            const row = d.readUInt16LE(0);
            const col = d.readUInt16LE(2);
            if (d[7]) {
              const text = ERROR_TEXT[d[6]] ?? '#ERR';
              facts.errorCells.push(`${cellRef(row, col)}(${text})`);
              setCell(row, col, text);
            } else setCell(row, col, d[6] ? 'TRUE' : 'FALSE');
            break;
          }
          case 0x0006: {
            const row = d.readUInt16LE(0);
            const col = d.readUInt16LE(2);
            const ref = cellRef(row, col);
            let cached = '';
            let uncached = false;
            let error = false;
            let awaitString = false;
            if (d.readUInt16LE(12) === 0xffff) {
              const kind = d[6];
              if (kind === 0) awaitString = true;
              else if (kind === 1) cached = d[8] ? 'TRUE' : 'FALSE';
              else if (kind === 2) {
                cached = ERROR_TEXT[d[8]] ?? '#ERR';
                error = true;
              } else cached = '';
            } else cached = formatNumber(d.readDoubleLE(6));
            const cce = d.readUInt16LE(20);
            const rgce = d.subarray(22, 22 + cce);
            const pf: PendingFormula = {
              ref, row, col, cached, error, uncached: uncached || awaitString, awaitString, awaitShared: false,
            };
            try {
              pf.decoded = decodeFormula(rgce, envFor(sheetIndex, { row, col }));
            } catch (err) {
              const master = (err as { master?: string }).master;
              if (master) {
                pf.shared = master;
                pf.awaitShared = master === ref;
                const body = sharedBodies.get(master);
                if (body && master !== ref) {
                  try {
                    const text = decodeFormula(body.rgce, envFor(sheetIndex, body.array ? body.base : { row, col }));
                    pf.decoded = body.array ? `{=${text}}` : text;
                  } catch {
                    pf.decoded = undefined;
                  }
                }
              }
            }
            pendingFormula = pf;
            if (!pf.awaitString && !pf.awaitShared) finishFormula();
            break;
          }
          case 0x0207: {
            if (pendingFormula) {
              pendingFormula.cached = unicodeString([d, ...rec.cont], 0);
              pendingFormula.uncached = false;
              pendingFormula.awaitString = false;
              if (!pendingFormula.awaitShared) finishFormula();
            }
            break;
          }
          case 0x04bc:
          case 0x0221: {
            if (pendingFormula?.awaitShared) {
              const off = rec.type === 0x04bc ? 8 : 12;
              const cce = d.readUInt16LE(off);
              const base = { row: pendingFormula.row, col: pendingFormula.col };
              const rgce = Buffer.from(d.subarray(off + 2, off + 2 + cce));
              sharedBodies.set(pendingFormula.ref, { rgce, array: rec.type === 0x0221, base });
              try {
                const text = decodeFormula(rgce, envFor(sheetIndex, base));
                pendingFormula.decoded = rec.type === 0x0221 ? `{=${text}}` : text;
              } catch {
                pendingFormula.decoded = undefined;
              }
              pendingFormula.awaitShared = false;
              if (!pendingFormula.awaitString) finishFormula();
            }
            break;
          }
          case 0x005d: {
            if (d.length >= 8 && d.readUInt16LE(0) === 0x15) {
              lastObj = { ot: d.readUInt16LE(4), id: d.readUInt16LE(6) };
              if (lastObj.ot === 0x08) facts.pictures += 1;
            }
            break;
          }
          case 0x01b6: {
            if (lastObj && d.length >= 12 && rec.cont.length) {
              const cch = d.readUInt16LE(10);
              const c = new Cursor(rec.cont);
              const flag = c.u8();
              objText.set(lastObj.id, c.chars(cch, (flag & 1) === 1));
            }
            break;
          }
          case 0x001c: {
            if (d.length >= 8) noteRefs.push({ ref: cellRef(d.readUInt16LE(0), d.readUInt16LE(2)), id: d.readUInt16LE(6) });
            break;
          }
          default:
            break;
        }
      } catch {
        /* skip a malformed record */
      }
    }
    finishFormula();
    const hiddenRows = [...hiddenRowSet].sort((a, b) => a - b);
    facts.hiddenRows = hiddenRows.map((r) => r + 1);
    for (const r of hiddenRows) {
      const preview = rowPreview.get(r);
      if (preview?.length && facts.hiddenRowPreview.length < 10) facts.hiddenRowPreview.push(`${r + 1}행: ${preview.join(', ')}`);
    }
    for (const note of noteRefs.slice(0, MAX_NOTES)) {
      facts.notes.push(`${note.ref}: ${clip(objText.get(note.id) ?? '(내용 없음)', 120)}`);
    }
  });

  pendingCharts.forEach((c) => {
    const values = (area?: XlsArea): string[] => {
      if (!area) return [];
      const cells = cellsBySheet[area.sheet];
      if (!cells) return [];
      const out: string[] = [];
      for (let r = area.r1; r <= area.r2 && out.length <= MAX_CHART_POINTS; r += 1) {
        for (let col = area.c1; col <= area.c2 && out.length <= MAX_CHART_POINTS; col += 1) out.push(cells.get(`${r},${col}`) ?? '');
      }
      return out;
    };
    const sheet = result.sheets[c.sheet]?.name ?? '?';
    const head = `차트 ${result.charts.length + 1} (${sheet} 시트${c.type ? `, ${c.type}` : ''})${c.texts.length ? ` · 글자: ${c.texts.map((t) => `"${t}"`).join(', ')}` : ''}`;
    const lines = [head];
    for (const s of c.series.slice(0, MAX_CHART_SERIES)) {
      const name = s.nameArea ? values(s.nameArea)[0] || s.name : s.name;
      const vals = values(s.valueArea);
      const cats = values(s.catArea);
      const total = s.valueArea ? (s.valueArea.r2 - s.valueArea.r1 + 1) * (s.valueArea.c2 - s.valueArea.c1 + 1) : 0;
      const points = vals.slice(0, MAX_CHART_POINTS).map((v, k) => (cats[k] ? `${cats[k]}=${v}` : v));
      const more = total > MAX_CHART_POINTS ? ` 외 ${total - MAX_CHART_POINTS}개` : '';
      lines.push(`  계열 ${name ? `"${clip(String(name).replace(/^"|"$/g, ''), 60)}"` : '(이름 없음)'}${s.values ? ` [${s.values}]` : ''}: ${points.length ? `${points.join(', ')}${more}` : '값을 읽지 못함'}`);
    }
    if (c.series.length > MAX_CHART_SERIES) lines.push(`  계열 ${c.series.length - MAX_CHART_SERIES}개 더 있음`);
    result.charts.push(lines.join('\n'));
  });
  return result;
}
