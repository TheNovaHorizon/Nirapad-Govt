// Input adapters for UDMC (PDF section 5, slice G1.2): JSON, JSONL and GeoJSON become the CSV the
// validator already checks. Every record that cannot be converted is reported with a reason; nothing is dropped silently.
// Pure functions. The scan step runs first and refuses anything that is not what its name says it is.
import * as core from '../../packages/core/index.js';
import { readFirstSheet, XlsxError } from './xlsx.js';
import { readFeatureTableFromBytes, GeoPackageError, SQLITE_MAGIC as SQLITE_MAGIC_BYTES } from './geopackage.js';
import { readShapefileTable, shapefileFromZip, ShapefileError } from './shapefile.js';
import { readGeoTiffMetadata, validateGeoTiff, GeoTiffError } from './geotiff.js';

export const FORMATS = ['csv', 'json', 'jsonl', 'geojson'];
export const MAX_INPUT_BYTES = core.UPLOAD_MAX_BYTES;

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InputError';
  }
}

/** Scan before parsing: size, binary content, and the file name's extension must agree with what the content is. */

/** Scan a binary upload (GeoTIFF / COG / GeoPackage). Returns format and metadata or throws InputError. */
export function scanBinary(buffer, filename = 'upload') {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new InputError('binary content must be a Buffer');
  }
  const buf = Buffer.from(buffer);
  if (buf.length > MAX_INPUT_BYTES) throw new InputError(`input exceeds ${MAX_INPUT_BYTES} bytes; split the file`);
  const name = String(filename).toLowerCase();
  // GeoPackage is SQLite
  if (buf.length >= 16 && buf.subarray(0, 15).toString('utf8') === 'SQLite format 3') {
    return { format: 'geopackage', bytes: buf.length };
  }
  // TIFF / GeoTIFF / COG
  const isTiff = (buf[0] === 0x49 && buf[1] === 0x49) || (buf[0] === 0x4d && buf[1] === 0x4d);
  if (isTiff) {
    const result = validateGeoTiff(buf, { maxBytes: MAX_INPUT_BYTES });
    if (!result.ok) throw new InputError(result.errors.join('; '));
    return {
      format: result.metadata.isCogCandidate ? 'cog' : 'geotiff',
      bytes: buf.length,
      metadata: result.metadata,
    };
  }
  if (name.endsWith('.tif') || name.endsWith('.tiff') || name.endsWith('.cog')) {
    throw new InputError('file extension suggests GeoTIFF but content is not a TIFF');
  }
  throw new InputError('unrecognised binary format; expected GeoTIFF, COG or GeoPackage');
}

/** Extract a provenance summary from a validated GeoTIFF/COG buffer for the dataset registry. */
export function geotiffProvenance(buffer, filename = 'upload') {
  const scanResult = scanBinary(buffer, filename);
  if (scanResult.format !== 'geotiff' && scanResult.format !== 'cog') {
    throw new InputError('not a GeoTIFF/COG');
  }
  const m = scanResult.metadata;
  return {
    format: scanResult.format,
    filename: String(filename).slice(0, 200),
    width: m.width,
    height: m.height,
    epsg: m.epsg,
    bounds: m.bounds,
    nodata: m.nodata,
    tiled: m.tiled,
    isCogCandidate: m.isCogCandidate,
    overviewCount: m.overviewCount,
    samplesPerPixel: m.samplesPerPixel,
    compression: m.compression,
  };
}

export function scan(text, filename = 'upload') {
  if (typeof text !== 'string') throw new InputError('content must be text');
  if (Buffer.byteLength(text, 'utf8') > MAX_INPUT_BYTES) throw new InputError(`input exceeds ${MAX_INPUT_BYTES} bytes; split the file`);
  if (text.includes('\u0000')) throw new InputError('binary content is refused; expected text');
  if (text.startsWith('PK')) throw new InputError('archives and Excel files are not accepted yet; export as CSV or JSON');
  const name = String(filename).toLowerCase();
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  return { ext, bytes: Buffer.byteLength(text, 'utf8') };
}

// Extensions each format may carry. An unknown extension is allowed; a known one must match the content.
const EXTENSIONS = { csv: ['csv', 'txt'], json: ['json'], jsonl: ['jsonl', 'ndjson'], geojson: ['geojson', 'json'] };

/** Decides the format from the content, then checks that a known file extension agrees with it. */
export function detectFormat(text, filename = 'upload') {
  const { ext } = scan(text, filename);
  const head = text.trimStart();
  let format;
  if (head.startsWith('[')) format = 'json';
  else if (head.startsWith('{') && /"type"\s*:\s*"FeatureCollection"/.test(head.slice(0, 400))) format = 'geojson';
  else if (head.startsWith('{')) format = 'jsonl';
  else format = 'csv';
  const known = Object.values(EXTENSIONS).flat();
  if (ext && known.includes(ext) && !EXTENSIONS[format].includes(ext)) {
    throw new InputError(`file extension .${ext} does not match its content (${format})`);
  }
  return format;
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Turns rows (plain objects) into CSV text with a header that is the union of their keys, in first-seen order. */
export function rowsToCsv(rows, extraHeaders = []) {
  const headers = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
  for (const h of extraHeaders) if (!headers.includes(h)) headers.push(h);
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(headers.map((h) => csvCell(r[h])).join(','));
  return lines.join('\n') + '\n';
}

function parseJsonRecords(text) {
  let data;
  try { data = JSON.parse(text); } catch (err) { throw new InputError(`JSON is not valid: ${err.message}`); }
  if (!Array.isArray(data)) throw new InputError('JSON must be an array of records');
  return data.map((r, i) => ({ line: i + 1, record: r }));
}

function parseJsonl(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    try { out.push({ line: i + 1, record: JSON.parse(line) }); } catch (err) { out.push({ line: i + 1, error: `not valid JSON: ${err.message}` }); }
  });
  return out;
}

function featureRow(feature, line) {
  if (!feature || feature.type !== 'Feature') return { line, error: 'not a GeoJSON Feature' };
  const props = feature.properties && typeof feature.properties === 'object' ? feature.properties : {};
  const row = { ...props };
  const g = feature.geometry;
  if (g) {
    if (g.type !== 'Point') return { line, error: `geometry ${g.type} is not accepted yet; points only` };
    const [lon, lat] = g.coordinates ?? [];
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return { line, error: 'point coordinates are not numbers' };
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return { line, error: 'point coordinates are outside the valid range' };
    row.lon = lon;
    row.lat = lat;
  }
  return { line, row };
}

/**
 * Converts any accepted format to CSV text.
 * Returns { csvText, format, accepted, errors }. Each error names the record and why it was not converted.
 */
export function toCsv(text, filename = 'upload') {
  const format = detectFormat(text, filename);
  if (format === 'csv') return { csvText: text, format, accepted: null, errors: [] };
  const errors = [];
  const rows = [];
  if (format === 'json' || format === 'jsonl') {
    const items = format === 'json' ? parseJsonRecords(text) : parseJsonl(text);
    for (const it of items) {
      if (it.error) { errors.push({ line: it.line, reason: it.error }); continue; }
      if (!it.record || typeof it.record !== 'object' || Array.isArray(it.record)) { errors.push({ line: it.line, reason: 'record is not an object' }); continue; }
      rows.push(it.record);
    }
    return { csvText: rowsToCsv(rows), format, accepted: rows.length, errors };
  }
  // geojson
  let fc;
  try { fc = JSON.parse(text); } catch (err) { throw new InputError(`GeoJSON is not valid JSON: ${err.message}`); }
  if (!fc || fc.type !== 'FeatureCollection' || !Array.isArray(fc.features)) throw new InputError('GeoJSON must be a FeatureCollection');
  fc.features.forEach((f, i) => {
    const r = featureRow(f, i + 1);
    if (r.error) { errors.push({ line: r.line, reason: r.error }); return; }
    rows.push(r.row);
  });
  const extra = rows.some((r) => 'lat' in r) ? ['lat', 'lon'] : [];
  return { csvText: rowsToCsv(rows, extra), format, accepted: rows.length, errors };
}

/** Binary inputs (Excel). The first sheet becomes CSV; duplicate or blank headers are refused because rows would be ambiguous. */
export function toCsvFromBytes(buffer, filename = 'upload') {
  if (!Buffer.isBuffer(buffer)) throw new InputError('content must be bytes');
  if (buffer.length > MAX_INPUT_BYTES) throw new InputError(`input exceeds ${MAX_INPUT_BYTES} bytes; split the file`);
  const ext = String(filename).toLowerCase().split('.').pop();
  if (buffer.length >= 16 && buffer.toString('latin1', 0, 16) === SQLITE_MAGIC_BYTES) {
    if (ext !== 'gpkg') throw new InputError(`file extension .${ext} does not match its content (gpkg)`);
    return geopackageToCsv(buffer);
  }
  // A bare .shp (file code 9994, big-endian) or a ZIP that holds one: the point geometry becomes lon and lat (defect G3).
  if (buffer.length >= 100 && buffer.readInt32BE(0) === 9994) {
    if (ext !== 'shp') throw new InputError(`file extension .${ext} does not match its content (shp)`);
    return shapefileToCsv(buffer, null);
  }
  const isZip = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (!isZip) throw new InputError('binary content is refused unless it is an Excel workbook, a GeoPackage or a shapefile');
  if (ext === 'zip') {
    let parts;
    try {
      parts = shapefileFromZip(buffer);
    } catch (err) {
      if (err instanceof ShapefileError) throw new InputError(err.message);
      throw err;
    }
    if (!parts) throw new InputError('the archive holds no shapefile (.shp)');
    return shapefileToCsv(parts.shp, parts.dbf);
  }
  if (ext !== 'xlsx') throw new InputError(`file extension .${ext} does not match its content (xlsx)`);
  let sheet;
  try {
    sheet = readFirstSheet(buffer);
  } catch (err) {
    if (err instanceof XlsxError) throw new InputError(err.message);
    throw err;
  }
  const seen = new Set();
  for (const h of sheet.headers) {
    if (!h) throw new InputError('a header cell in the first row is blank');
    if (seen.has(h)) throw new InputError(`header "${h}" appears twice in the first sheet`);
    seen.add(h);
  }
  const rows = sheet.rows.map((r) => Object.fromEntries(sheet.headers.map((h, i) => [h, r[i] ?? ''])));
  return { csvText: rowsToCsv(rows, sheet.headers), format: 'xlsx', accepted: rows.length, errors: [] };
}

/** Shapefile: point records become rows with lon and lat; other geometry and deleted records are reported per record. */
function shapefileToCsv(shp, dbf) {
  let table;
  try {
    table = readShapefileTable({ shp, dbf });
  } catch (err) {
    if (err instanceof ShapefileError) throw new InputError(err.message);
    throw err;
  }
  return { csvText: rowsToCsv(table.rows, table.headers), format: 'shapefile', accepted: table.rows.length, errors: table.errors };
}

/** GeoPackage: the first feature table becomes CSV with lon and lat. Non-point rows and skipped tables are reported. */
function geopackageToCsv(buffer) {
  let table;
  try {
    table = readFeatureTableFromBytes(buffer);
  } catch (err) {
    if (err instanceof GeoPackageError) throw new InputError(err.message);
    throw new InputError(`GeoPackage could not be read: ${err.message}`);
  }
  const errors = [...table.errors];
  for (const name of table.skippedTables) errors.push({ line: 0, reason: `table ${name} was not converted; only the first feature table is read` });
  return { csvText: rowsToCsv(table.rows, table.headers), format: 'gpkg', accepted: table.rows.length, errors };
}
