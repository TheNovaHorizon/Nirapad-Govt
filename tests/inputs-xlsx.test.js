// Excel input (PDF section 5, slice G1.2): the in-house reader on a real workbook, and its refusals. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import * as inputs from '../services/api/inputs.js';
import { readFirstSheet } from '../services/api/xlsx.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(HERE, 'fixtures', 'sample.xlsx'));

test('the first sheet of a real workbook is read: shared strings, inline strings, numbers and sparse cells', () => {
  const sheet = readFirstSheet(FIXTURE);
  assert.deepEqual(sheet.headers, ['unit_id', 'note', 'note']);
  assert.deepEqual(sheet.rows[0], ['ward-w1', 'a & b, c', '42.5']);
  assert.deepEqual(sheet.rows[1], ['ward-w2', '', '7']);
});

test('a duplicate header in the workbook is refused, because rows would be ambiguous', () => {
  assert.throws(() => inputs.toCsvFromBytes(FIXTURE, 'sample.xlsx'), /appears twice/);
});

test('a workbook with unique headers converts to CSV with quoting', () => {
  // Build a second, valid workbook in memory with a zip writer (stored entries), so the test does not depend on a tool.
  const parts = {
    'xl/workbook.xml': '<workbook><sheets><sheet name="R" sheetId="1"/></sheets></workbook>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>unit_id</t></is></c><c r="B1" t="inlineStr"><is><t>value</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>ward-w1</t></is></c><c r="B2"><v>3</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>a, b</t></is></c><c r="B3"><v>4</v></c></row></sheetData></worksheet>',
  };
  const buf = makeZip(parts);
  const r = inputs.toCsvFromBytes(buf, 'units.xlsx');
  assert.equal(r.format, 'xlsx');
  assert.equal(r.csvText, 'unit_id,value\nward-w1,3\n"a, b",4\n');
});

test('a non-workbook zip is refused, and an extension that does not match is refused', () => {
  const notBook = makeZip({ 'readme.txt': 'hello' });
  assert.throws(() => readFirstSheet(notBook), /not an Excel workbook/);
  assert.throws(() => inputs.toCsvFromBytes(FIXTURE, 'sample.csv'), /does not match its content/);
  assert.throws(() => inputs.toCsvFromBytes(Buffer.from('plain text'), 'x.xlsx'), /binary content is refused/);
});

test('a zip that expands far beyond the limit is refused before it is read', () => {
  const big = makeZip({ 'xl/workbook.xml': '<w/>', 'xl/worksheets/sheet1.xml': 'x'.repeat(21 * 1024 * 1024) }, true);
  assert.throws(() => readFirstSheet(big), /size limit/);
});

// Minimal zip writer for tests: one entry per part, deflated unless `store` is set.
function makeZip(parts, store = false) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const data = Buffer.from(text, 'utf8');
    const method = store ? 0 : 8;
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const nameB = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameB.length, 26);
    locals.push(lh, nameB, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameB.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameB);
    offset += 30 + nameB.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(Object.keys(parts).length, 8); eocd.writeUInt16LE(Object.keys(parts).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
