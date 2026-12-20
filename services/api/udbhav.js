import { assertAcyclic, graphEdges, DependencyCycleError } from './dependency-graph.js';
// UDBHAV: data intake and governance core (architecture sections 7.1, 7.2, 9 and FR-ING).
// Pure functions over the state object (store.data). No I/O here: routes and change requests call these.
// Every upload is quarantined or accepted row by row with reason codes. Nothing reaches a consumer until a
// version is published, and publication is a change request (see the dataset.publish action in index.js).
import * as core from '../../packages/core/index.js';
import * as schema from './schema.js';
import * as workflow from './workflow.js';
import { sha256 } from './auth.js';
import * as boundaries from './boundaries.js';

export const CLASSIFICATIONS = ['public', 'synthetic', 'historical', 'restricted', 'sensitive'];
export const PHASE0_CLASSES = ['public', 'synthetic', 'historical'];
export const SUBSYSTEMS = [
  'SAVDHAN', 'SANKHNAD', 'VARSHA-DRISHTI', 'BHUSKHALAN-NIGRANI', 'GAMYA', 'BHUMI-NETRA',
  'SHAHR-SAANS', 'JALVAYU-ANUMAN', 'SUCHAKANK', 'GRAM-SUCHNA', 'PRATIVEDAN',
];
export const QUARANTINE_CODES = ['MISSING_COLUMN', 'MISSING_REQUIRED', 'BAD_TYPE', 'UNKNOWN_UNIT', 'OUT_OF_SCOPE', 'DUPLICATE_KEY'];

export class UdbhavError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UdbhavError';
  }
}

const need = (data, datasetId) => {
  const ds = data.datasets[datasetId];
  if (!ds) throw new UdbhavError(`no dataset "${datasetId}"`);
  return ds;
};

export function matchesType(v, type) {
  switch (type) {
    case 'integer': return /^-?\d+$/.test(v);
    case 'number': return Number.isFinite(Number(v));
    case 'date': return /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));
    default: return true;
  }
}

/** Infers a column type from every non-empty value. Falls back to string. */
export function inferType(values) {
  const vals = values.filter((v) => v !== '');
  if (!vals.length) return 'string';
  for (const type of ['integer', 'number', 'date']) if (vals.every((v) => matchesType(v, type))) return type;
  return 'string';
}

export function detectSchema(csvText) {
  const { headers, rows } = core.parseCsv(csvText);
  const columns = {};
  for (const h of headers) columns[h] = inferType(rows.map((r) => r[h] ?? ''));
  return { headers, rowCount: rows.length, columns, hasUnitId: headers.includes('unit_id') };
}

/**
 * Row-by-row validation against a dataset spec. Returns accepted rows and quarantined rows with reason codes.
 * A file missing a column in the spec is rejected whole, because no row can be trusted against an unknown shape.
 */
export function validateUpload({ csvText, spec, unitIds, scopeIds = null, pointCheck = null }) {
  const { headers, rows } = core.parseCsv(csvText);
  const missing = Object.keys(spec.columns).filter((c) => !headers.includes(c));
  if (missing.length) {
    return { accepted: [], quarantine: [{ line: 1, reasons: [{ code: 'MISSING_COLUMN', detail: missing.join(', ') }] }] };
  }
  const accepted = [];
  const quarantine = [];
  const seen = new Set();
  for (const r of rows) {
    const reasons = [];
    for (const req of spec.required ?? []) {
      if (!r[req]) reasons.push({ code: 'MISSING_REQUIRED', detail: req });
    }
    for (const [col, type] of Object.entries(spec.columns)) {
      const v = r[col];
      if (v === '' || v === undefined) continue;
      if (!matchesType(v, type)) reasons.push({ code: 'BAD_TYPE', detail: `${col} expected ${type}` });
    }
    if (spec.checkRow) reasons.push(...spec.checkRow(r));
    if (pointCheck) {
      const pc = pointCheck(r);
      if (pc) reasons.push(pc);
    }
    if (spec.unit_column && scopeIds && !scopeIds.has(r[spec.unit_column])) {
      reasons.push({ code: 'OUT_OF_SCOPE', detail: String(r[spec.unit_column] ?? '') });
    } else if (spec.unit_column && unitIds && !unitIds.has(r[spec.unit_column])) {
      reasons.push({ code: 'UNKNOWN_UNIT', detail: String(r[spec.unit_column] ?? '') });
    }
    let key = null;
    if (spec.key_columns?.length) {
      key = spec.key_columns.map((k) => r[k]).join('|');
      if (seen.has(key)) reasons.push({ code: 'DUPLICATE_KEY', detail: key });
    }
    if (reasons.length) {
      quarantine.push({ line: r._line, reasons });
    } else {
      accepted.push(r);
      if (key !== null) seen.add(key);
    }
  }
  return { accepted, quarantine };
}

/** Registers a dataset. Phase 0 refuses any classification outside public, synthetic and historical. */
export function registerDataset(data, spec, actor, { phase = '0', at = new Date().toISOString() } = {}) {
  const id = String(spec.id ?? '');
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(id)) throw new UdbhavError('dataset id must be 2 to 63 lowercase letters, digits, hyphens or underscores');
  if (data.datasets[id]) throw new UdbhavError(`dataset "${id}" is already registered`);
  if (!CLASSIFICATIONS.includes(spec.classification)) throw new UdbhavError('classification must be public, synthetic, historical, restricted or sensitive');
  if (phase === '0' && !PHASE0_CLASSES.includes(spec.classification)) {
    throw new UdbhavError(`classification "${spec.classification}" is not permitted in Phase 0`);
  }
  if (typeof spec.licence !== 'string' || !spec.licence.trim()) throw new UdbhavError('licence is required');
  if (!spec.columns || typeof spec.columns !== 'object' || !Object.keys(spec.columns).length) {
    throw new UdbhavError('schema columns are required');
  }
  for (const c of Object.keys(spec.columns)) {
    if (!['integer', 'number', 'date', 'string'].includes(spec.columns[c])) throw new UdbhavError(`column "${c}" has an unknown type`);
  }
  if (spec.unit_column && !(spec.unit_column in spec.columns)) throw new UdbhavError('unit_column must be one of the schema columns');
  data.datasets[id] = {
    id,
    name: String(spec.name ?? id).slice(0, 200),
    owner: String(spec.owner ?? '').slice(0, 200),
    licence: spec.licence.trim().slice(0, 500),
    classification: spec.classification,
    columns: { ...spec.columns },
    required: [...(spec.required ?? [])],
    key_columns: [...(spec.key_columns ?? [])],
    unit_column: spec.unit_column ?? null,
    coverage: String(spec.coverage ?? '').slice(0, 300),
    freshnessSlaHours: Number.isFinite(spec.freshnessSlaHours) ? spec.freshnessSlaHours : null,
    schemaVersion: Number.isFinite(spec.schemaVersion) ? spec.schemaVersion : null,
    schemaDefinition: spec.schemaDefinition ? JSON.parse(JSON.stringify(spec.schemaDefinition)) : null,
    currentVersion: null,
    previousVersion: null,
    createdBy: actor,
    createdAt: at,
  };
  return data.datasets[id];
}

/** Stores an uploaded file as a pending version. Nothing is current until it is published. */
/** Facility rows must sit inside their unit's boundary in force today. Units without a boundary are not checked. */
function pointCheckFor(data, ds) {
  if (!ds.columns?.lon || !ds.columns?.lat || !ds.unit_column) return null;
  return (r) => {
    const b = boundaries.activeBoundary(data, r[ds.unit_column]);
    if (!b) return null;
    const lon = Number(r.lon), lat = Number(r.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return { code: 'MISSING_COORDINATES', detail: String(r[ds.unit_column] ?? '') };
    return boundaries.containsPoint(b.geometry, lon, lat) ? null : { code: 'OUTSIDE_UNIT_BOUNDARY', detail: String(r[ds.unit_column] ?? '') };
  };
}

export function createVersion(data, datasetId, csvText, { uploadedBy, filename, unitIds, scopeIds = null, scopeUnitId = null, idempotencyKey = null, jobId = null, at = new Date().toISOString() }) {
  const ds = need(data, datasetId);
  const spec = { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column, checkRow: ds.schemaDefinition ? schema.rowChecker(ds.schemaDefinition) : undefined };
  const { rows } = core.parseCsv(csvText);
  const { accepted, quarantine } = validateUpload({ csvText, spec, unitIds, scopeIds, pointCheck: pointCheckFor(data, ds) });
  const number = data.datasetVersions.filter((v) => v.datasetId === datasetId).length + 1;
  const version = {
    id: `${datasetId}-v${number}`,
    datasetId,
    number,
    filename: String(filename ?? 'upload.csv').slice(0, 200),
    contentHash: sha256(csvText),
    rowCount: rows.length,
    acceptedCount: accepted.length,
    quarantineCount: quarantine.length,
    quarantine: quarantine.slice(0, 500),
    status: 'pending',
    workflow: workflow.newWorkflow(at, uploadedBy),
    uploadedBy,
    createdAt: at,
    publishedAt: null,
    publishedBy: null,
    scopeUnitId,
    idempotencyKey,
    jobId,
    scopeUnitIds: unitIds ? [...unitIds].sort() : null,
    csv: data.blobs ? null : csvText,
    blobKey: data.blobs ? data.blobs.put(csvText).key : null,
  };
  workflow.checkUpload(version, { at, by: uploadedBy, quarantined: quarantine.length });
  data.datasetVersions.push(version);
  return version;
}

/** Reads a version's file content: inline when stored inline, otherwise from the blob store by its hash. */
export function csvOf(data, version) {
  if (version.csv != null) return version.csv;
  if (version.blobKey && data.blobs) {
    const buf = data.blobs.get(version.blobKey);
    if (!buf) throw new UdbhavError('version content is missing from the blob store');
    return buf.toString('utf8');
  }
  throw new UdbhavError('version has no content');
}

export function findVersion(data, versionId) {
  return data.datasetVersions.find((v) => v.id === versionId) ?? null;
}

export function activeVersion(data, datasetId) {
  const ds = data.datasets[datasetId];
  if (!ds || ds.currentVersion == null) return null;
  return data.datasetVersions.find((v) => v.datasetId === datasetId && v.number === ds.currentVersion) ?? null;
}

export function consumersOf(data, datasetId) {
  return data.dependencies.filter((d) => d.datasetId === datasetId).map((d) => ({ subsystem: d.subsystem, type: d.type }));
}

/**
 * Adds a dataset-to-subsystem dependency. `producers` maps a subsystem to the datasets it publishes; with them the
 * dependency graph is checked for cycles, and a dependency that would close one is refused before it is stored.
 */
export function addDependency(data, datasetId, subsystem, type = 'input', producers = {}) {
  need(data, datasetId);
  if (!SUBSYSTEMS.includes(subsystem)) throw new UdbhavError(`unknown subsystem "${subsystem}"`);
  if (data.dependencies.some((d) => d.datasetId === datasetId && d.subsystem === subsystem)) {
    throw new UdbhavError(`${subsystem} already depends on ${datasetId}`);
  }
  const dep = { datasetId, subsystem, type: String(type).slice(0, 50) };
  try {
    assertAcyclic(graphEdges([...(data.dependencies ?? []), dep], producers));
  } catch (err) {
    if (err instanceof DependencyCycleError) throw new UdbhavError(err.message);
    throw err;
  }
  data.dependencies.push(dep);
  return dep;
}

/**
 * Detect cycles in a dependency edge list.
 * Edges are { datasetId, subsystem }. Subsystems may later appear as producers of datasets;
 * for cycle detection we treat both sides as nodes in a directed graph (datasetId → subsystem).
 * Returns an array of cycle paths (each path is a list of node ids ending where it began).
 */
export function detectCycles(edges) {
  const adj = new Map();
  for (const e of edges ?? []) {
    if (!adj.has(e.datasetId)) adj.set(e.datasetId, []);
    adj.get(e.datasetId).push(e.subsystem);
    if (!adj.has(e.subsystem)) adj.set(e.subsystem, []);
  }
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const colour = new Map();
  for (const n of adj.keys()) colour.set(n, WHITE);
  const cycles = [];
  const stack = [];

  function dfs(node) {
    colour.set(node, GRAY);
    stack.push(node);
    for (const next of adj.get(node) ?? []) {
      const c = colour.get(next) ?? WHITE;
      if (c === GRAY) {
        const i = stack.indexOf(next);
        cycles.push([...stack.slice(i), next]);
      } else if (c === WHITE) {
        dfs(next);
      }
    }
    stack.pop();
    colour.set(node, BLACK);
  }

  for (const n of adj.keys()) {
    if ((colour.get(n) ?? WHITE) === WHITE) dfs(n);
  }
  return cycles;
}

/** Makes a pending version current, supersedes the previous current version, and emits one event for consumers. */
export function publishVersion(data, versionId, publishedBy, at = new Date().toISOString()) {
  const v = findVersion(data, versionId);
  if (!v) throw new UdbhavError('no such version');
  if (v.status !== 'pending') throw new UdbhavError(`version is ${v.status}; only pending versions can be published`);
  if (!v.acceptedCount) throw new UdbhavError('version has no accepted rows; nothing to publish');
  const ds = need(data, v.datasetId);
  // Refuse an illegal workflow move before anything changes; then supersede the current version through the workflow.
  const current = data.datasetVersions.filter((o) => o.datasetId === v.datasetId && o.status === 'published');
  workflow.publish(v, { at, by: publishedBy });
  for (const o of current) {
    workflow.move(o, 'superseded', { at, by: publishedBy });
    o.status = 'superseded';
  }
  ds.previousVersion = ds.currentVersion;
  ds.currentVersion = v.number;
  v.status = 'published';
  v.publishedBy = publishedBy;
  v.publishedAt = at;
  const event = { type: 'dataset.version.published', datasetId: v.datasetId, version: v.number, consumers: consumersOf(data, v.datasetId), at };
  data.events.push({ eventId: crypto.randomUUID(), ...event });
  return { version: v, event };
}

/** Rolls the current pointer back to an earlier published or superseded version. Itself recorded as an event. */
export function rollbackTo(data, datasetId, number, at = new Date().toISOString()) {
  const ds = need(data, datasetId);
  const target = data.datasetVersions.find((v) => v.datasetId === datasetId && v.number === number);
  if (!target) throw new UdbhavError(`no version ${number} for ${datasetId}`);
  if (target.status === 'pending') throw new UdbhavError('a pending version cannot be a rollback target');
  const current = data.datasetVersions.filter((o) => o.datasetId === datasetId && o.status === 'published' && o !== target);
  for (const o of current) {
    workflow.move(o, 'superseded', { at, by: 'rollback' });
    o.status = 'superseded';
  }
  if (target.status === 'superseded') workflow.move(target, 'published', { at, by: 'rollback' });
  target.status = 'published';
  ds.previousVersion = ds.currentVersion;
  ds.currentVersion = number;
  data.events.push({ eventId: crypto.randomUUID(), type: 'dataset.version.rolled_back', datasetId, version: number, at });
  return target;
}

export function snapshotDataset(data, datasetId) {
  const ds = need(data, datasetId);
  const statuses = {};
  for (const v of data.datasetVersions) {
    if (v.datasetId === datasetId) statuses[v.id] = { status: v.status, publishedAt: v.publishedAt, publishedBy: v.publishedBy };
  }
  return { currentVersion: ds.currentVersion, previousVersion: ds.previousVersion, statuses };
}

export function restoreDataset(data, datasetId, snap) {
  const ds = need(data, datasetId);
  ds.currentVersion = snap.currentVersion;
  ds.previousVersion = snap.previousVersion;
  for (const v of data.datasetVersions) {
    if (v.datasetId === datasetId && snap.statuses[v.id]) Object.assign(v, snap.statuses[v.id]);
  }
  data.events.push({ eventId: crypto.randomUUID(), type: 'dataset.version.reverted', datasetId, at: new Date().toISOString() });
}

/** Unit ids that the accepted rows of a version touch. Used to recalculate only affected outputs. */
export function affectedUnits(data, versionId) {
  const v = findVersion(data, versionId);
  if (!v) throw new UdbhavError('no such version');
  const ds = need(data, v.datasetId);
  if (!ds.unit_column) return [];
  const spec = { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column, checkRow: ds.schemaDefinition ? schema.rowChecker(ds.schemaDefinition) : undefined };
  const scope = v.scopeUnitIds ? new Set(v.scopeUnitIds) : null;
  const { accepted } = validateUpload({ csvText: csvOf(data, v), spec, unitIds: scope });
  return [...new Set(accepted.map((r) => r[ds.unit_column]))].sort();
}

/** Public view: never includes the raw file. */
export function publicDataset(ds) {
  const { ...rest } = ds;
  return rest;
}

export function publicVersion(v) {
  const { csv, ...rest } = v;
  return rest;
}
