// Reads the first sheet of an .xlsx workbook into CSV text (PDF section 5, slice G1.2). No dependencies: the
// workbook is a zip of XML parts, read with Node's built-in zlib. Zip bombs and non-workbook archives are refused.
import zlib from 'node:zlib';

export const XLSX_MAX_UNCOMPRESSED = 20 * 1024 * 1024;

export class XlsxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'XlsxError';
  }
}

const EOCD = 0x06054b50;
const CDIR = 0x02014b50;
const LOCAL = 0x04034b50;

function readZip(buf) {
  if (buf.length < 22) throw new XlsxError('file is too small to be a workbook');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new XlsxError('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== CDIR) throw new XlsxError('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    total += usize;
    if (total > XLSX_MAX_UNCOMPRESSED) throw new XlsxError('workbook expands beyond the size limit; it is refused');
    entries.set(name, { method, csize, usize, offset });
    p += 46 + nlen + xlen + clen;
  }
  return { entries, read(name) {
    const e = entries.get(name);
    if (!e) return null;
    if (buf.readUInt32LE(e.offset) !== LOCAL) throw new XlsxError('corrupt zip entry');
    const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(start, start + e.csize);
    if (e.method === 0) return raw.toString('utf8');
    if (e.method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: XLSX_MAX_UNCOMPRESSED }).toString('utf8');
    throw new XlsxError(`compression method ${e.method} is not supported`);
  } };
}

const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

function colIndex(ref) {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sharedStrings(xml) {
  if (!xml) return [];
  const out = [];
  for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    out.push([...si[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join(''));
  }
  return out;
}

function sheetRows(xml, strings) {
  const rows = [];
  for (const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /t="([^"]+)"/.exec(attrs)?.[1];
      const body = cm[2] ?? '';
      let value = '';
      if (type === 's') value = strings[Number(/<v>(\d+)<\/v>/.exec(body)?.[1] ?? -1)] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join('');
      else if (type === 'str' || type === 'b') value = unescape(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      else value = unescape(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      if (ref) row[colIndex(ref)] = value;
    }
    rows.push(Array.from(row, (v) => (v === undefined ? '' : v)));
  }
  return rows;
}

/** Returns { headers, rows } for the first sheet. Rows are arrays of strings; the first row is the header. */
export function readFirstSheet(buffer) {
  const zip = readZip(buffer);
  if (!zip.entries.has('xl/workbook.xml')) throw new XlsxError('this archive is not an Excel workbook');
  const sheetName = [...zip.entries.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  if (!sheetName) throw new XlsxError('the workbook has no worksheet');
  const strings = sharedStrings(zip.read('xl/sharedStrings.xml'));
  const rows = sheetRows(zip.read(sheetName), strings);
  const headers = (rows[0] ?? []).map((h) => String(h).trim());
  return { headers, rows: rows.slice(1).filter((r) => r.some((c) => String(c).trim() !== '')) };
}
