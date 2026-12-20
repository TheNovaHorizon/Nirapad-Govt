import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  readGeoTiffMetadata,
  validateGeoTiff,
  buildMinimalTiff,
  GeoTiffError,
} from '../services/api/geotiff.js';
import * as inputs from '../services/api/inputs.js';

test('readGeoTiffMetadata reads width, height and endianness from a minimal TIFF', () => {
  const buf = buildMinimalTiff({ width: 4, height: 3 });
  const m = readGeoTiffMetadata(buf);
  assert.equal(m.width, 4);
  assert.equal(m.height, 3);
  assert.equal(m.littleEndian, true);
  assert.equal(m.samplesPerPixel, 1);
  assert.equal(m.tiled, false);
  assert.equal(m.isCogCandidate, false);
});

test('COG candidate requires tiles and at least one overview IFD', () => {
  const plain = buildMinimalTiff({ width: 4, height: 4, tiled: true, withOverview: false });
  assert.equal(readGeoTiffMetadata(plain).isCogCandidate, false);
  const cog = buildMinimalTiff({ width: 4, height: 4, tiled: true, withOverview: true });
  const m = readGeoTiffMetadata(cog);
  assert.equal(m.tiled, true);
  assert.ok(m.overviewCount >= 1);
  assert.equal(m.isCogCandidate, true);
});

test('validateGeoTiff refuses non-TIFF bytes', () => {
  const r = validateGeoTiff(Buffer.from('not a tiff'));
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /not a TIFF|too small/i);
});

test('validateGeoTiff can require COG layout', () => {
  const buf = buildMinimalTiff({ width: 2, height: 2, tiled: false });
  const r = validateGeoTiff(buf, { requireCog: true });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /COG/i.test(e)));
});

test('scanBinary recognises GeoTIFF and returns metadata', () => {
  const buf = buildMinimalTiff({ width: 8, height: 8, tiled: true, withOverview: true });
  const s = inputs.scanBinary(buf, 'rain.tif');
  assert.equal(s.format, 'cog');
  assert.equal(s.metadata.width, 8);
  assert.equal(s.metadata.isCogCandidate, true);
});

test('scanBinary rejects random binary that is not TIFF or GeoPackage', () => {
  assert.throws(() => inputs.scanBinary(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]), 'x.bin'), /unrecognised/);
});

test('geotiffProvenance returns a registry-ready summary', () => {
  const buf = buildMinimalTiff({ width: 16, height: 16 });
  const p = inputs.geotiffProvenance(buf, 'demo.tiff');
  assert.equal(p.width, 16);
  assert.equal(p.height, 16);
  assert.equal(p.filename, 'demo.tiff');
  assert.ok(['geotiff', 'cog'].includes(p.format));
});

test('readGeoTiffMetadata throws GeoTiffError on empty buffer', () => {
  assert.throws(() => readGeoTiffMetadata(Buffer.alloc(0)), (e) => e instanceof GeoTiffError);
});
