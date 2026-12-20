// GeoPackage input (PDF section 5, slice G1.2). Reads a real GeoPackage fixture written by sqlite3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as inputs from '../services/api/inputs.js';
import * as gp from '../services/api/geopackage.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(HERE, 'fixtures', 'sample.gpkg'));

test('a GeoPackage feature table converts to CSV with attributes, lon and lat', () => {
  const r = inputs.toCsvFromBytes(FIXTURE, 'schools.gpkg');
  assert.equal(r.format, 'gpkg');
  assert.equal(r.accepted, 2);
  assert.deepEqual(r.errors, []);
  assert.match(r.csvText, /^fid,school_code,enrolment,lon,lat\n1,SCH0001,320,82.99,25.31\n/);
});

test('a non-point geometry is reported with its record, not dropped', () => {
  // GeoPackage header ('GP', version, flags 0x01 little endian, srs), then WKB for a LineString (type 2).
  const header = Buffer.concat([Buffer.from('GP'), Buffer.from([0, 0x01]), Buffer.alloc(4)]);
  const wkb = Buffer.alloc(9); wkb[0] = 1; wkb.writeUInt32LE(2, 1);
  const r = gp.decodeGeometry(Buffer.concat([header, wkb]));
  assert.match(r.error, /geometry type 2 is not accepted yet/);
});

test('a point with an envelope in the header is read past the envelope', () => {
  const header = Buffer.concat([Buffer.from('GP'), Buffer.from([0, 0x03]), Buffer.alloc(4), Buffer.alloc(32)]);
  const wkb = Buffer.alloc(21); wkb[0] = 1; wkb.writeUInt32LE(1, 1); wkb.writeDoubleLE(82.5, 5); wkb.writeDoubleLE(25.1, 13);
  assert.deepEqual(gp.decodeGeometry(Buffer.concat([header, wkb])), { type: 'Point', x: 82.5, y: 25.1 });
});

test('a point outside the valid range is reported', () => {
  const header = Buffer.concat([Buffer.from('GP'), Buffer.from([0, 0x01]), Buffer.alloc(4)]);
  const wkb = Buffer.alloc(21); wkb[0] = 1; wkb.writeUInt32LE(1, 1); wkb.writeDoubleLE(200, 5); wkb.writeDoubleLE(25, 13);
  assert.match(gp.decodeGeometry(Buffer.concat([header, wkb])).error, /outside the valid range/);
});

test('a file that is not SQLite is refused; a SQLite file with the wrong extension is refused', () => {
  assert.throws(() => gp.readFeatureTableFromBytes(Buffer.from('not a database at all, just text here')), /not a SQLite database/);
  assert.throws(() => inputs.toCsvFromBytes(FIXTURE, 'schools.sqlite'), /does not match its content/);
});

test('the temporary file used to read the GeoPackage is removed afterwards', () => {
  const before = fs.readdirSync(os_tmp()).filter((n) => n.startsWith('nirapad-gpkg-')).length;
  inputs.toCsvFromBytes(FIXTURE, 'schools.gpkg');
  const after = fs.readdirSync(os_tmp()).filter((n) => n.startsWith('nirapad-gpkg-')).length;
  assert.equal(after, before);
});

import os from 'node:os';
function os_tmp() { return os.tmpdir(); }
