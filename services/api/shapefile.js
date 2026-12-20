// Shapefile upload (defect G3). A shapefile arrives as a ZIP holding the .shp geometry and .dbf attributes, or as a bare
// .shp. Only point geometry is converted, to lon and lat, the same policy as GeoPackage: other geometry is reported per
// record, never dropped silently. ZIP reading is dependency-free: stored and deflated entries only, no encryption, and a
// total size cap so a small archive cannot expand into memory.
import zlib from 'node:zlib';

export class ShapefileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ShapefileError';
  }
}

export const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const SHP_CODE = 9994;
const POINT_TYPES = new Set([1, 11, 21]); // Point, PointZ, PointM
const TYPE_NAMES = { 3: 'polyline', 5: 'polygon', 8: 'multipoint', 13: 'polylineZ', 15: 'polygonZ', 18: 'multipointZ', 23: 'polylineM', 25: 'polygonM', 28: 'multipointM', 31: 'multipatch' };

/** Reads the named entries of a ZIP archive. Refuses encrypted entries and archives that expand beyond the cap. */
export function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ShapefileError('the archive is too small to be a ZIP file');
  // End of central directory: search backwards (the comment can be up to 65535 bytes).
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ShapefileError('the archive has no central directory');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let total = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ShapefileError('the archive directory is damaged');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 0x1) throw new ShapefileError(`entry ${name} is encrypted; upload it unencrypted`);
    if (name.endsWith('/')) continue;
    total += size;
    if (total > MAX_UNCOMPRESSED_BYTES) throw new ShapefileError('the archive expands beyond the size limit; split it');
    const lh = localOffset;
    if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) throw new ShapefileError(`entry ${name} has a damaged header`);
    const start = lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28);
    const raw = buf.subarray(start, start + compSize);
    if (raw.length !== compSize) throw new ShapefileError(`entry ${name} is truncated`);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNCOMPRESSED_BYTES }); } catch { throw new ShapefileError(`entry ${name} could not be decompressed`); }
    } else throw new ShapefileError(`entry ${name} uses an unsupported compression method (${method})`);
    if (data.length !== size) throw new ShapefileError(`entry ${name} has the wrong size`);
    entries.set(name, data);
  }
  return entries;
}

/** Reads the geometry of a .shp file. Returns the point records as rows and the others as per-record errors. */
export function readShp(shp) {
  if (!Buffer.isBuffer(shp) || shp.length < 100) throw new ShapefileError('the .shp file is too short');
  if (shp.readInt32BE(0) !== SHP_CODE) throw new ShapefileError('the .shp file header is not a shapefile');
  const fileBytes = shp.readInt32BE(24) * 2;
  if (fileBytes !== shp.length) throw new ShapefileError('the .shp file length does not match its header');
  const shapeType = shp.readInt32LE(32);
  const records = [];
  const errors = [];
  let p = 100;
  let n = 0;
  while (p + 8 <= shp.length) {
    n += 1;
    const contentLen = shp.readInt32BE(p + 4) * 2;
    const c = p + 8;
    if (contentLen < 4 || c + contentLen > shp.length) throw new ShapefileError(`record ${n} runs past the end of the file`);
    const type = shp.readInt32LE(c);
    if (type === 0) {
      errors.push({ line: n, reason: 'record has no geometry' });
    } else if (POINT_TYPES.has(type)) {
      if (contentLen < 20) throw new ShapefileError(`point record ${n} is too short`);
      records.push({ n, lon: shp.readDoubleLE(c + 4), lat: shp.readDoubleLE(c + 12) });
    } else {
      errors.push({ line: n, reason: `geometry type ${TYPE_NAMES[type] ?? type} is not converted; only points are` });
    }
    p = c + contentLen;
  }
  return { shapeType, records, errors, count: n };
}

/** Reads the attribute table (.dbf). Deleted records are skipped. Text is read as Latin-1, the usual encoding. */
export function readDbf(dbf) {
  if (!Buffer.isBuffer(dbf) || dbf.length < 33) throw new ShapefileError('the .dbf file is too short');
  const count = dbf.readUInt32LE(4);
  const headerLen = dbf.readUInt16LE(8);
  const recLen = dbf.readUInt16LE(10);
  const fields = [];
  let p = 32;
  while (p < headerLen - 1) {
    if (dbf[p] === 0x0d) break;
    const name = dbf.toString('latin1', p, p + 11).replace(/\0.*$/, '').trim();
    const len = dbf[p + 16];
    if (!name) throw new ShapefileError('the .dbf has a field without a name');
    fields.push({ name, len, offset: 0 });
    p += 32;
  }
  let off = 1;
  for (const f of fields) { f.offset = off; off += f.len; }
  if (off !== recLen) throw new ShapefileError('the .dbf record length does not match its fields');
  const seen = new Set();
  for (const f of fields) {
    if (seen.has(f.name)) throw new ShapefileError(`the .dbf field ${f.name} appears twice`);
    seen.add(f.name);
  }
  const rows = [];
  for (let i = 0; i < count; i++) {
    const r = headerLen + i * recLen;
    if (r + recLen > dbf.length) throw new ShapefileError('the .dbf ends before its records do');
    if (dbf[r] === 0x2a) { rows.push(null); continue; } // deleted record: kept as a placeholder to keep positions
    const row = {};
    for (const f of fields) row[f.name] = dbf.toString('latin1', r + f.offset, r + f.offset + f.len).replace(/\0/g, '').trim();
    rows.push(row);
  }
  return { fields: fields.map((f) => f.name), rows };
}

/**
 * Converts a shapefile, given as the .shp and optionally the .dbf, to a table of attributes plus lon and lat.
 * Returns { headers, rows, errors }. Rows are numbered to match their shapefile record.
 */
export function readShapefileTable({ shp, dbf = null }) {
  const geom = readShp(shp);
  const attrs = dbf ? readDbf(dbf) : null;
  if (attrs && attrs.rows.length !== geom.count) {
    throw new ShapefileError(`the .dbf has ${attrs.rows.length} records but the .shp has ${geom.count}`);
  }
  const headers = [...(attrs ? attrs.fields : []), 'lon', 'lat'];
  const rows = [];
  const errors = [...geom.errors];
  for (const rec of geom.records) {
    const attr = attrs ? attrs.rows[rec.n - 1] : {};
    if (attr === null) { errors.push({ line: rec.n, reason: 'record is marked deleted in the .dbf and was not converted' }); continue; }
    rows.push({ ...attr, lon: rec.lon, lat: rec.lat });
  }
  return { headers, rows, errors };
}

/** Pulls the shapefile parts out of a ZIP archive. Returns null when the archive holds no .shp. */
export function shapefileFromZip(buf) {
  const entries = readZipEntries(buf);
  const shpName = [...entries.keys()].find((k) => k.toLowerCase().endsWith('.shp'));
  if (!shpName) return null;
  const base = shpName.slice(0, -4).toLowerCase();
  const dbfName = [...entries.keys()].find((k) => k.toLowerCase() === base + '.dbf');
  return { shp: entries.get(shpName), dbf: dbfName ? entries.get(dbfName) : null };
}
