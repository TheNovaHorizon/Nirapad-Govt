// Schema engine (PDF section 7, slice G1.1). One versioned definition generates the upload template,
// the entry-form description, the row validation rules and the storage spec used by UDMC.
// Pure functions. Schemas are data: they are created and changed only through change requests.
import { createHash } from 'node:crypto';

export const FIELD_TYPES = ['text', 'integer', 'decimal', 'boolean', 'enum', 'date', 'geo_unit'];
export const SCHEMA_CLASSIFICATIONS = ['public', 'synthetic', 'historical', 'restricted', 'sensitive'];
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,62}$/;

export class SchemaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SchemaError';
  }
}

/** Checks a definition. Returns a list of problems; an empty list means the definition is valid. */
export function checkDefinition(def) {
  const p = [];
  if (!def || typeof def !== 'object') return ['definition must be an object'];
  if (!ID_RE.test(String(def.id ?? ''))) p.push('id must be 2 to 63 lowercase letters, digits, hyphens or underscores');
  if (typeof def.name !== 'string' || !def.name.trim()) p.push('name is required');
  if (typeof def.owner !== 'string' || !def.owner.trim()) p.push('owner is required');
  if (typeof def.licence !== 'string' || !def.licence.trim()) p.push('licence is required');
  if (!SCHEMA_CLASSIFICATIONS.includes(def.classification)) p.push(`classification must be one of ${SCHEMA_CLASSIFICATIONS.join(', ')}`);
  if (!Array.isArray(def.fields) || !def.fields.length) return [...p, 'at least one field is required'];
  const names = new Set();
  for (const f of def.fields) {
    const where = `field "${f?.name ?? '?'}"`;
    if (!FIELD_RE.test(String(f?.name ?? ''))) { p.push(`${where}: name must be lowercase letters, digits or underscores, starting with a letter`); continue; }
    if (names.has(f.name)) p.push(`${where}: duplicate name`);
    names.add(f.name);
    if (!FIELD_TYPES.includes(f.type)) p.push(`${where}: type must be one of ${FIELD_TYPES.join(', ')}`);
    if (typeof f.label !== 'string' || !f.label.trim()) p.push(`${where}: label is required`);
    if (f.type === 'enum' && (!Array.isArray(f.values) || !f.values.length)) p.push(`${where}: an enum needs values`);
    if (f.type !== 'enum' && f.values) p.push(`${where}: values are only for enum fields`);
    if (f.min != null && f.max != null && Number(f.min) > Number(f.max)) p.push(`${where}: min is above max`);
    if (f.min != null || f.max != null) {
      if (!['integer', 'decimal'].includes(f.type)) p.push(`${where}: min and max apply to numbers only`);
    }
    if (f.pattern) {
      if (f.type !== 'text') p.push(`${where}: pattern applies to text fields only`);
      else { try { new RegExp(f.pattern); } catch { p.push(`${where}: pattern is not a valid regular expression`); } }
    }
  }
  for (const k of def.keyFields ?? []) if (!names.has(k)) p.push(`key field "${k}" is not a field`);
  if (def.unitField != null) {
    const u = def.fields.find((f) => f.name === def.unitField);
    if (!u) p.push(`unit field "${def.unitField}" is not a field`);
    else if (!['text', 'geo_unit'].includes(u.type)) p.push('the unit field must be text or geo_unit');
  }
  return p;
}

export function validateDefinition(def) {
  const problems = checkDefinition(def);
  if (problems.length) throw new SchemaError(problems.join('; '));
  return def;
}

// Storage types used by UDMC (udbhav): integer, number, date, string.
const STORAGE = { integer: 'integer', decimal: 'number', date: 'date', text: 'string', boolean: 'string', enum: 'string', geo_unit: 'string' };

/** The storage spec the existing UDMC path validates and registers. */
export function toStorageSpec(def) {
  validateDefinition(def);
  const columns = {};
  for (const f of def.fields) columns[f.name] = STORAGE[f.type];
  return {
    id: def.id, name: def.name, owner: def.owner, licence: def.licence, classification: def.classification,
    columns,
    required: def.fields.filter((f) => f.required).map((f) => f.name),
    key_columns: [...(def.keyFields ?? [])],
    unit_column: def.unitField ?? null,
    freshnessSlaHours: Number.isFinite(def.freshnessSlaHours) ? def.freshnessSlaHours : null,
    checkRow: rowChecker(def),
  };
}

/** Rules beyond storage types: ranges, patterns, enumerations and booleans. Returns reasons for one row. */
export function rowChecker(def) {
  return (row) => {
    const reasons = [];
    for (const f of def.fields) {
      const v = row[f.name];
      if (v === '' || v === undefined || v === null) continue;
      const s = String(v).trim();
      if (f.type === 'integer' || f.type === 'decimal') {
        const n = Number(s);
        if (f.min != null && n < Number(f.min)) reasons.push({ code: 'OUT_OF_RANGE', detail: `${f.name} is below ${f.min}` });
        if (f.max != null && n > Number(f.max)) reasons.push({ code: 'OUT_OF_RANGE', detail: `${f.name} is above ${f.max}` });
      }
      if (f.type === 'enum' && !f.values.includes(s)) reasons.push({ code: 'NOT_IN_ENUM', detail: `${f.name} must be one of ${f.values.join(', ')}` });
      if (f.type === 'boolean' && !['yes', 'no', 'true', 'false', '1', '0'].includes(s.toLowerCase())) reasons.push({ code: 'BAD_TYPE', detail: `${f.name} expected yes or no` });
      if (f.type === 'text' && f.pattern && !new RegExp(f.pattern).test(s)) reasons.push({ code: 'PATTERN_MISMATCH', detail: `${f.name} does not match its pattern` });
    }
    return reasons;
  };
}

/** The header line of a CSV template generated from the definition, in field order. */
export function templateCsv(def) {
  validateDefinition(def);
  return def.fields.map((f) => f.name).join(',') + '\n';
}

/** Describes the entry form: one control per field, with the type, options and limits the form must enforce. */
export function formFields(def) {
  validateDefinition(def);
  return def.fields.map((f) => ({
    name: f.name, label: f.label, type: f.type, required: !!f.required,
    options: f.type === 'enum' ? [...f.values] : undefined,
    min: f.min ?? undefined, max: f.max ?? undefined, help: f.help ?? '',
  }));
}

/** Schema versions: each change adds a version; old versions are kept so a dataset can keep its own reference. */
export function addVersion(registry, def, actor, at) {
  validateDefinition(def);
  const entry = registry[def.id] ?? (registry[def.id] = { id: def.id, versions: [] });
  const number = entry.versions.length + 1;
  const copy = JSON.parse(JSON.stringify(def));
  entry.versions.push({ number, definition: copy, createdBy: actor ?? null, createdAt: at ?? null, hash: createHash('sha256').update(JSON.stringify(copy)).digest('hex') });
  return entry.versions[entry.versions.length - 1];
}

export function latest(registry, id) {
  const entry = registry[id];
  return entry && entry.versions.length ? entry.versions[entry.versions.length - 1] : null;
}
