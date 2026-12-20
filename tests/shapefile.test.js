// Shapefile upload (G3): points convert to lon and lat with their attributes; other geometry is reported, never dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { toCsvFromBytes } from '../services/api/inputs.js';
import { readZipEntries, MAX_UNCOMPRESSED_BYTES } from '../services/api/shapefile.js';

// ---- builders -------------------------------------------------------------
function buildShp(records) {
  // records: [{ type: 1, x, y }] for points, or { type: 5 } for a polygon stub
  const parts = records.map((r, i) => {
    const content = Buffer.alloc(r.type === 1 ? 20 : 20);
    content.writeInt32LE(r.type, 0);
    if (r.type === 1) { content.writeDoubleLE(r.x, 4); content.writeDoubleLE(r.y, 12); }
    const head = Buffer.alloc(8);
    head.writeInt32BE(i + 1, 0);
    head.writeInt32BE(content.length / 2, 4);
    return Buffer.concat([head, content]);
  });
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(100);
  header.writeInt32BE(9994, 0);
  header.writeInt32BE((100 + body.length) / 2, 24);
  header.writeInt32LE(1000, 28);
  header.writeInt32LE(records.some((r) => r.type === 1) ? 1 : 5, 32);
  return Buffer.concat([header, body]);
}

function buildDbf(fields, rows, { deleted = [] } = {}) {
  // fields: [{ name, len }] all character fields
  const recLen = 1 + fields.reduce((a, f) => a + f.len, 0);
  const headerLen = 32 + 32 * fields.length + 1;
  const head = Buffer.alloc(32);
  head[0] = 0x03;
  head.writeUInt32LE(rows.length, 4);
  head.writeUInt16LE(headerLen, 8);
  head.writeUInt16LE(recLen, 10);
  const descs = fields.map((f) => {
    const d = Buffer.alloc(32);
    d.write(f.name, 0, 'latin1');
    d.write('C', 11, 'latin1');
    d[16] = f.len;
    return d;
  });
  const recs = rows.map((row, i) => {
    const b = Buffer.alloc(recLen, 0x20);
    b[0] = deleted.includes(i) ? 0x2a : 0x20;
    let o = 1;
    for (const f of fields) { b.write(String(row[f.name] ?? ''), o, f.len, 'latin1'); o += f.len; }
    return b;
  });
  return Buffer.concat([head, ...descs, Buffer.from([0x0d]), ...recs]);
}

function buildZip(files, { method = 0, flags = 0, claimedSize = null } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = method === 8 ? zlib.deflateRawSync(data) : data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(claimedSize ?? data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const lbuf = Buffer.concat([local, nameBuf, comp]);
    locals.push(lbuf);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(comp.length, 20);
    c.writeUInt32LE(claimedSize ?? data.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    c.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([c, nameBuf]));
    offset += lbuf.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(centrals.length, 8);
  eocd.writeUInt16LE(centrals.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const SAMPLE = {
  shp: buildShp([{ type: 1, x: 77.2, y: 28.6 }, { type: 5 }, { type: 1, x: 78.1, y: 27.9 }]),
  dbf: buildDbf([{ name: 'NAME', len: 12 }, { name: 'CODE', len: 6 }], [
    { NAME: 'Well A', CODE: 'W1' }, { NAME: 'Area B', CODE: 'A2' }, { NAME: 'Well C', CODE: 'W3' },
  ]),
};

// ---- tests ----------------------------------------------------------------
test('a zipped shapefile converts its points to lon and lat with their attributes, and reports the polygon', () => {
  const zip = buildZip({ 'sites.shp': SAMPLE.shp, 'sites.dbf': SAMPLE.dbf });
  const r = toCsvFromBytes(zip, 'sites.zip');
  assert.equal(r.format, 'shapefile');
  assert.equal(r.accepted, 2);
  const lines = r.csvText.trim().split('\n');
  assert.equal(lines[0], 'NAME,CODE,lon,lat');
  assert.match(lines[1], /^Well A,W1,77\.2,28\.6$/);
  assert.match(lines[2], /^Well C,W3,78\.1,27\.9$/);
  assert.ok(r.errors.some((e) => e.line === 2 && /polygon/.test(e.reason)), 'the polygon is reported with its record number');
});

test('deflated entries are read as well as stored ones', () => {
  const zip = buildZip({ 'sites.shp': SAMPLE.shp, 'sites.dbf': SAMPLE.dbf }, { method: 8 });
  assert.equal(toCsvFromBytes(zip, 'deflated.zip').accepted, 2);
});

test('a bare .shp converts its points, without attributes', () => {
  const r = toCsvFromBytes(SAMPLE.shp, 'points.shp');
  assert.equal(r.format, 'shapefile');
  assert.equal(r.csvText.trim().split('\n')[0], 'lon,lat');
  assert.equal(r.accepted, 2);
});

test('a deleted attribute record is reported and not converted', () => {
  const dbf = buildDbf([{ name: 'NAME', len: 12 }, { name: 'CODE', len: 6 }], [
    { NAME: 'Well A', CODE: 'W1' }, { NAME: 'Area B', CODE: 'A2' }, { NAME: 'Well C', CODE: 'W3' },
  ], { deleted: [0] });
  const r = toCsvFromBytes(buildZip({ 'sites.shp': SAMPLE.shp, 'sites.dbf': dbf }), 'sites.zip');
  assert.equal(r.accepted, 1);
  assert.ok(r.errors.some((e) => /deleted/.test(e.reason)));
});

test('an extension that contradicts the content is refused', () => {
  assert.throws(() => toCsvFromBytes(SAMPLE.shp, 'points.geojson'), /does not match its content \(shp\)/);
});

test('a ZIP with no shapefile in it is refused, and so is an encrypted entry', () => {
  assert.throws(() => toCsvFromBytes(buildZip({ 'notes.txt': Buffer.from('hello') }), 'notes.zip'), /holds no shapefile/);
  assert.throws(() => readZipEntries(buildZip({ 'sites.shp': SAMPLE.shp }, { flags: 1 })), /encrypted/);
});

test('a .dbf whose record count does not match the .shp is refused, not joined by position', () => {
  const short = buildDbf([{ name: 'NAME', len: 12 }], [{ NAME: 'only one' }]);
  assert.throws(() => toCsvFromBytes(buildZip({ 'sites.shp': SAMPLE.shp, 'sites.dbf': short }), 'sites.zip'), /has 1 records but the \.shp has 3/);
});

test('an archive that would expand beyond the size limit is refused before it is read', () => {
  const zip = buildZip({ 'big.shp': SAMPLE.shp }, { claimedSize: MAX_UNCOMPRESSED_BYTES + 1 });
  assert.throws(() => readZipEntries(zip), /size limit/);
});
