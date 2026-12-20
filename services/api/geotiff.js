// GeoTIFF / Cloud Optimized GeoTIFF (COG) metadata reader (Architecture v3.0 §5).
// Pure Node: reads TIFF IFDs and GeoTIFF keys only. Does not decode pixel rasters.
// Used for upload scanning, CRS detection, bounds, resolution, nodata and COG layout checks.
// Full pixel pipelines live in pipelines/batch (Python); this gate refuses bad files before storage.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export class GeoTiffError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GeoTiffError';
  }
}

// Common TIFF tags
const T = {
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  PhotometricInterpretation: 262,
  StripOffsets: 273,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  PlanarConfiguration: 284,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  SampleFormat: 339,
  ModelPixelScale: 33550,
  ModelTiepoint: 33922,
  GeoKeyDirectory: 34735,
  GeoDoubleParams: 34736,
  GeoAsciiParams: 34737,
  GDAL_NODATA: 42113,
};

// GeoKeys
const GK = {
  GTModelTypeGeoKey: 1024,
  GTRasterTypeGeoKey: 1025,
  GeographicTypeGeoKey: 2048,
  ProjectedCSTypeGeoKey: 3072,
  ProjLinearUnitsGeoKey: 3076,
  GeogAngularUnitsGeoKey: 2054,
};

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 12: 8 };

function readValue(buf, type, count, offset, le) {
  const size = TYPE_SIZE[type];
  if (!size) return null;
  const total = size * count;
  let dataOff = offset;
  if (total > 4) dataOff = le ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
  if (dataOff + total > buf.length) return null;
  const rd = {
    1: (o) => buf[o],
    2: (o) => buf[o],
    3: (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)),
    4: (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o)),
    5: (o) => {
      const n = le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
      const d = le ? buf.readUInt32LE(o + 4) : buf.readUInt32BE(o + 4);
      return d ? n / d : n;
    },
    7: (o) => buf[o],
    12: (o) => (le ? buf.readDoubleLE(o) : buf.readDoubleBE(o)),
  }[type];
  if (!rd) return null;
  if (count === 1) return rd(dataOff);
  const out = [];
  for (let i = 0; i < count; i++) out.push(rd(dataOff + i * size));
  if (type === 2) return String.fromCharCode(...out).replace(/\0+$/, '');
  return out;
}

function parseIfd(buf, ifdOffset, le) {
  if (ifdOffset + 2 > buf.length) throw new GeoTiffError('IFD offset is outside the file');
  const n = le ? buf.readUInt16LE(ifdOffset) : buf.readUInt16BE(ifdOffset);
  const tags = {};
  let p = ifdOffset + 2;
  for (let i = 0; i < n; i++) {
    if (p + 12 > buf.length) break;
    const tag = le ? buf.readUInt16LE(p) : buf.readUInt16BE(p);
    const type = le ? buf.readUInt16LE(p + 2) : buf.readUInt16BE(p + 2);
    const count = le ? buf.readUInt32LE(p + 4) : buf.readUInt32BE(p + 4);
    const value = readValue(buf, type, count, p + 8, le);
    tags[tag] = { type, count, value };
    p += 12;
  }
  const next = p + 4 <= buf.length ? (le ? buf.readUInt32LE(p) : buf.readUInt32BE(p)) : 0;
  return { tags, next };
}

function parseGeoKeys(tags) {
  const dir = tags[T.GeoKeyDirectory]?.value;
  if (!Array.isArray(dir) || dir.length < 4) return {};
  const [version, rev, minor, nKeys] = dir;
  const doubles = tags[T.GeoDoubleParams]?.value;
  const ascii = tags[T.GeoAsciiParams]?.value;
  const keys = {};
  for (let i = 0; i < nKeys; i++) {
    const base = 4 + i * 4;
    if (base + 3 >= dir.length) break;
    const keyId = dir[base];
    const location = dir[base + 1];
    const count = dir[base + 2];
    const valueOffset = dir[base + 3];
    if (location === 0) keys[keyId] = valueOffset;
    else if (location === T.GeoDoubleParams && Array.isArray(doubles)) {
      keys[keyId] = count === 1 ? doubles[valueOffset] : doubles.slice(valueOffset, valueOffset + count);
    } else if (location === T.GeoAsciiParams && typeof ascii === 'string') {
      keys[keyId] = ascii.slice(valueOffset, valueOffset + count).replace(/\|/g, '').trim();
    }
  }
  return keys;
}

function epsgOf(geoKeys) {
  const projected = geoKeys[GK.ProjectedCSTypeGeoKey];
  if (typeof projected === 'number' && projected > 0 && projected < 32767) return projected;
  const geographic = geoKeys[GK.GeographicTypeGeoKey];
  if (typeof geographic === 'number' && geographic > 0 && geographic < 32767) return geographic;
  return null;
}

function boundsFrom(tags) {
  const scale = tags[T.ModelPixelScale]?.value;
  const tie = tags[T.ModelTiepoint]?.value;
  const width = tags[T.ImageWidth]?.value;
  const height = tags[T.ImageLength]?.value;
  if (!Array.isArray(scale) || scale.length < 2 || !Array.isArray(tie) || tie.length < 6) return null;
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  // tie: I,J,K,X,Y,Z — pixel (0,0) maps to (X,Y)
  const originX = tie[3];
  const originY = tie[4];
  const px = scale[0];
  const py = scale[1];
  // North-up: Y decreases as row increases
  return {
    west: originX,
    north: originY,
    east: originX + width * px,
    south: originY - height * py,
    resolutionX: px,
    resolutionY: py,
  };
}

/**
 * Parse GeoTIFF / COG metadata from a Buffer.
 * @returns {{
 *   littleEndian: boolean,
 *   width: number,
 *   height: number,
 *   samplesPerPixel: number,
 *   bitsPerSample: number|number[],
 *   compression: number,
 *   tiled: boolean,
 *   tileWidth?: number,
 *   tileHeight?: number,
 *   overviewCount: number,
 *   isCogCandidate: boolean,
 *   nodata: string|null,
 *   epsg: number|null,
 *   bounds: object|null,
 *   geoKeys: object,
 *   ifdCount: number,
 * }}
 */
export function readGeoTiffMetadata(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new GeoTiffError('content must be a binary buffer');
  }
  const buf = Buffer.from(buffer);
  if (buf.length < 8) throw new GeoTiffError('file is too small to be a TIFF');
  const le = buf[0] === 0x49 && buf[1] === 0x49;
  const be = buf[0] === 0x4d && buf[1] === 0x4d;
  if (!le && !be) throw new GeoTiffError('not a TIFF file (missing byte-order mark)');
  const magic = le ? buf.readUInt16LE(2) : buf.readUInt16BE(2);
  if (magic !== 42) throw new GeoTiffError(`unsupported TIFF version marker ${magic}`);
  let ifdOffset = le ? buf.readUInt32LE(4) : buf.readUInt32BE(4);
  const ifds = [];
  const seen = new Set();
  while (ifdOffset && ifds.length < 64) {
    if (seen.has(ifdOffset)) throw new GeoTiffError('TIFF IFD chain loops');
    seen.add(ifdOffset);
    const ifd = parseIfd(buf, ifdOffset, le);
    ifds.push(ifd);
    ifdOffset = ifd.next;
  }
  if (!ifds.length) throw new GeoTiffError('no IFD found');
  const primary = ifds[0].tags;
  const width = primary[T.ImageWidth]?.value;
  const height = primary[T.ImageLength]?.value;
  if (typeof width !== 'number' || typeof height !== 'number' || width < 1 || height < 1) {
    throw new GeoTiffError('ImageWidth and ImageLength are required');
  }
  const tiled = primary[T.TileWidth] != null && primary[T.TileLength] != null;
  const tileWidth = primary[T.TileWidth]?.value;
  const tileHeight = primary[T.TileLength]?.value;
  const overviewCount = Math.max(0, ifds.length - 1);
  // COG candidate: tiled primary image with at least one overview IFD (common COG layout)
  const isCogCandidate = tiled === true && overviewCount >= 1;
  const geoKeys = parseGeoKeys(primary);
  const nodataTag = primary[T.GDAL_NODATA]?.value;
  const nodata = nodataTag != null ? String(nodataTag).trim() : null;
  return {
    littleEndian: le,
    width,
    height,
    samplesPerPixel: primary[T.SamplesPerPixel]?.value ?? 1,
    bitsPerSample: primary[T.BitsPerSample]?.value ?? 8,
    compression: primary[T.Compression]?.value ?? 1,
    tiled,
    tileWidth: tiled ? tileWidth : undefined,
    tileHeight: tiled ? tileHeight : undefined,
    overviewCount,
    isCogCandidate,
    nodata,
    epsg: epsgOf(geoKeys),
    bounds: boundsFrom(primary),
    geoKeys,
    ifdCount: ifds.length,
  };
}

/** Validate a GeoTIFF for platform ingestion. Returns { ok, metadata, errors[] }. */
export function validateGeoTiff(buffer, { requireCog = false, maxBytes = 50 * 1024 * 1024 } = {}) {
  const errors = [];
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    return { ok: false, metadata: null, errors: ['content must be a binary buffer'] };
  }
  const buf = Buffer.from(buffer);
  if (buf.length > maxBytes) errors.push(`file exceeds ${maxBytes} bytes`);
  let metadata = null;
  try {
    metadata = readGeoTiffMetadata(buf);
  } catch (err) {
    return { ok: false, metadata: null, errors: [err.message] };
  }
  if (requireCog && !metadata.isCogCandidate) {
    errors.push('file is not a COG candidate (need tiled layout and overviews)');
  }
  if (metadata.width > 100000 || metadata.height > 100000) {
    errors.push('raster dimensions exceed platform limits');
  }
  return { ok: errors.length === 0, metadata, errors };
}

/** Convenience: read metadata from a file path. */
export function readGeoTiffFile(filePath) {
  const buf = fs.readFileSync(filePath);
  return readGeoTiffMetadata(buf);
}

/** Write buffer to a temp file, read, clean up (for parity with GeoPackage path). */
export function readGeoTiffFromBytes(buffer) {
  return readGeoTiffMetadata(Buffer.from(buffer));
}

// Minimal synthetic little-endian TIFF builder for tests (1x1, no geo keys unless provided).
export function buildMinimalTiff({ width = 2, height = 2, tiled = false, withOverview = false, epsg = null } = {}) {
  // Uncompressed grayscale strip image; optional second IFD as a stub overview.
  const le = true;
  const header = Buffer.alloc(8);
  header.write('II', 0); // little-endian
  header.writeUInt16LE(42, 2);
  // IFD0 will start after header + image data
  const pixels = Buffer.alloc(width * height, 128);
  const ifd0Offset = 8 + pixels.length;
  header.writeUInt32LE(ifd0Offset, 4);

  function writeIfd(tags, nextIfd = 0) {
    const n = tags.length;
    const buf = Buffer.alloc(2 + n * 12 + 4);
    buf.writeUInt16LE(n, 0);
    let p = 2;
    for (const [tag, type, count, valueBuf] of tags) {
      buf.writeUInt16LE(tag, p);
      buf.writeUInt16LE(type, p + 2);
      buf.writeUInt32LE(count, p + 4);
      // inline if <=4 bytes
      if (valueBuf.length <= 4) {
        valueBuf.copy(buf, p + 8);
      } else {
        throw new Error('test helper only supports inline values');
      }
      p += 12;
    }
    buf.writeUInt32LE(nextIfd, p);
    return buf;
  }

  // Tags: width, height, bits=8, compression=1, photo=1, stripOffsets, samples=1, rowsPerStrip, stripByteCounts
  const stripOff = Buffer.alloc(4); stripOff.writeUInt32LE(8, 0);
  const stripCnt = Buffer.alloc(4); stripCnt.writeUInt32LE(pixels.length, 0);
  const u16 = (n) => { const b = Buffer.alloc(4); b.writeUInt16LE(n, 0); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n, 0); return b; };

  const tags0 = [
    [256, 3, 1, u16(width)],
    [257, 3, 1, u16(height)],
    [258, 3, 1, u16(8)],
    [259, 3, 1, u16(1)],
    [262, 3, 1, u16(1)],
    [273, 4, 1, stripOff],
    [277, 3, 1, u16(1)],
    [278, 3, 1, u16(height)],
    [279, 4, 1, stripCnt],
  ];
  if (tiled) {
    tags0.push([322, 3, 1, u16(width)]);
    tags0.push([323, 3, 1, u16(height)]);
  }
  let next = 0;
  let overviewBuf = Buffer.alloc(0);
  if (withOverview) {
    // Second IFD immediately after first IFD
    const ifd0Size = 2 + tags0.length * 12 + 4;
    next = ifd0Offset + ifd0Size;
    const tags1 = [
      [256, 3, 1, u16(Math.max(1, width >> 1))],
      [257, 3, 1, u16(Math.max(1, height >> 1))],
      [258, 3, 1, u16(8)],
      [259, 3, 1, u16(1)],
      [262, 3, 1, u16(1)],
      [273, 4, 1, stripOff],
      [277, 3, 1, u16(1)],
      [278, 3, 1, u16(1)],
      [279, 4, 1, u32(1)],
    ];
    overviewBuf = writeIfd(tags1, 0);
  }
  const ifd0 = writeIfd(tags0, next);
  return Buffer.concat([header, pixels, ifd0, overviewBuf]);
}
