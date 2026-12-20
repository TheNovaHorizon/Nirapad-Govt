// GeoPackage reader (PDF section 5, slice G1.2). A GeoPackage is a SQLite file; node:sqlite (built into Node) reads it.
// Reads the first feature table. Point geometry becomes lon and lat; other geometry and anything unreadable is
// returned as an error with a reason, never dropped. Pure apart from the temporary file needed by SQLite.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const SQLITE_MAGIC = 'SQLite format 3\u0000';

export class GeoPackageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GeoPackageError';
  }
}

/** Decodes a GeoPackage geometry blob: a header with an optional envelope, then standard WKB. Returns { type, x, y }. */
export function decodeGeometry(blob) {
  const b = Buffer.from(blob);
  if (b.length < 8 || b.toString('ascii', 0, 2) !== 'GP') return { error: 'geometry is not a GeoPackage geometry' };
  const flags = b[3];
  if (flags & 0x20) return { error: 'empty geometry' };
  const envelope = [0, 32, 48, 48, 64][(flags >> 1) & 0x07];
  if (envelope === undefined) return { error: 'unknown envelope type' };
  const wkb = b.subarray(8 + envelope);
  const little = wkb[0] === 1;
  const type = little ? wkb.readUInt32LE(1) : wkb.readUInt32BE(1);
  if (type !== 1) return { error: `geometry type ${type} is not accepted yet; points only` };
  const x = little ? wkb.readDoubleLE(5) : wkb.readDoubleBE(5);
  const y = little ? wkb.readDoubleLE(13) : wkb.readDoubleBE(13);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { error: 'point coordinates are not numbers' };
  if (x < -180 || x > 180 || y < -90 || y > 90) return { error: 'point coordinates are outside the valid range' };
  return { type: 'Point', x, y };
}

/** Reads the first feature table of a GeoPackage file on disk. */
export function readFeatureTable(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const contents = db.prepare("SELECT table_name, identifier FROM gpkg_contents WHERE data_type = 'features' ORDER BY table_name").all();
    if (!contents.length) throw new GeoPackageError('the GeoPackage has no feature table');
    const table = contents[0].table_name;
    const geom = db.prepare('SELECT column_name FROM gpkg_geometry_columns WHERE table_name = ?').get(table);
    if (!geom) throw new GeoPackageError(`table ${table} has no geometry column`);
    const cols = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((c) => c.name);
    const attrs = cols.filter((c) => c !== geom.column_name);
    const records = db.prepare(`SELECT * FROM "${table.replace(/"/g, '""')}"`).all();
    const rows = [];
    const errors = [];
    records.forEach((r, i) => {
      const row = {};
      for (const a of attrs) row[a] = r[a] ?? '';
      const g = r[geom.column_name] == null ? { error: 'no geometry' } : decodeGeometry(r[geom.column_name]);
      if (g.error) { errors.push({ line: i + 1, reason: g.error }); return; }
      row.lon = g.x;
      row.lat = g.y;
      rows.push(row);
    });
    const others = contents.slice(1).map((c) => c.table_name);
    return { table, headers: [...attrs, 'lon', 'lat'], rows, errors, skippedTables: others };
  } finally {
    db.close();
  }
}

/** Reads a GeoPackage held in memory by writing it to a private temporary file for SQLite, then removing it. */
export function readFeatureTableFromBytes(buffer) {
  if (buffer.length < 16 || buffer.toString('latin1', 0, 16) !== SQLITE_MAGIC) throw new GeoPackageError('file is not a SQLite database');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-gpkg-'));
  const file = path.join(dir, `${crypto.randomUUID()}.gpkg`);
  try {
    fs.writeFileSync(file, buffer, { mode: 0o600 });
    return readFeatureTable(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
