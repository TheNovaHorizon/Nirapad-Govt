// Universal geographical hierarchy (PDF section 3, slice G2.1).
// Pure functions over data.geography = { units: { [uuid]: unit }, crosswalks: [] }.
// Rules: immutable internal id; official code kept with its code system; parent-child with validity dates;
// history is never overwritten (units are retired, not deleted); names never identify a unit.
import { randomUUID } from 'node:crypto';

export class GeoError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GeoError';
  }
}

// Ordered levels, outermost first. A child's parent must be a level earlier in the same hierarchy.
export const HIERARCHIES = {
  rural: ['state', 'division', 'district', 'subdistrict', 'block', 'gram_panchayat', 'village'],
  urban: ['state', 'district', 'urban_local_body', 'zone', 'ward', 'locality'],
};
export const CROSSWALK_KINDS = ['split', 'merge', 'rename', 'code_migration'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function ensure(data) {
  data.geography ??= { units: {}, crosswalks: [] };
  return data.geography;
}

function fail(message) {
  throw new GeoError(message);
}

function checkDate(label, value) {
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(value))) {
    fail(`${label} must be a YYYY-MM-DD date`);
  }
  return value;
}

// Dates are ISO YYYY-MM-DD, so string order is date order.
function activeOn(unit, date) {
  return unit.validFrom <= date && (unit.validTo === null || date < unit.validTo);
}

function levelIndex(hierarchy, level) {
  return HIERARCHIES[hierarchy].indexOf(level);
}

/** Adds an administrative unit. Rejects unknown levels, bad dates, missing official codes and unsafe parent links. */
export function addUnit(data, spec, actor) {
  const geo = ensure(data);
  const hierarchy = spec.hierarchy;
  if (!HIERARCHIES[hierarchy]) fail(`hierarchy must be one of ${Object.keys(HIERARCHIES).join(', ')}`);
  if (levelIndex(hierarchy, spec.level) < 0) fail(`level "${spec.level}" is not in the ${hierarchy} hierarchy`);
  if (typeof spec.name !== 'string' || !spec.name.trim()) fail('name is required');
  if (typeof spec.code !== 'string' || !spec.code.trim()) fail('official code is required');
  if (typeof spec.codeSystem !== 'string' || !spec.codeSystem.trim()) fail('code system is required');
  const validFrom = checkDate('validFrom', spec.validFrom);
  const validTo = spec.validTo == null ? null : checkDate('validTo', spec.validTo);
  if (validTo !== null && validTo <= validFrom) fail('validTo must be after validFrom');

  let parent = null;
  if (spec.parentId != null) {
    parent = geo.units[spec.parentId];
    if (!parent) fail('parent unit does not exist');
    if (parent.hierarchy !== hierarchy) fail('parent must belong to the same hierarchy');
    if (levelIndex(hierarchy, parent.level) >= levelIndex(hierarchy, spec.level)) {
      fail(`a ${spec.level} cannot sit under a ${parent.level}`);
    }
    if (validFrom < parent.validFrom) fail('child cannot start before its parent');
    if (parent.validTo !== null && (validTo === null || validTo > parent.validTo)) {
      fail('child must end no later than its parent');
    }
  }
  if (spec.level === HIERARCHIES[hierarchy][0] && spec.parentId != null) fail('a top-level unit has no parent');
  if (spec.level !== HIERARCHIES[hierarchy][0] && spec.parentId == null) fail(`a ${spec.level} needs a parent`);

  // The same official code in the same code system may not be live twice at once.
  for (const other of Object.values(geo.units)) {
    if (other.codeSystem !== spec.codeSystem || other.code !== spec.code) continue;
    const overlaps = other.validFrom < (validTo ?? '9999-12-31') && validFrom < (other.validTo ?? '9999-12-31');
    if (overlaps) fail(`code ${spec.code} in ${spec.codeSystem} is already in use for overlapping dates`);
  }

  const id = spec.id ?? randomUUID();
  if (geo.units[id]) fail('unit id already exists');
  const unit = {
    id, hierarchy, level: spec.level, name: spec.name.trim(), parentId: spec.parentId ?? null,
    code: spec.code.trim(), codeSystem: spec.codeSystem.trim(),
    validFrom, validTo, createdBy: actor ?? null,
  };
  geo.units[id] = unit;
  return unit;
}

/** Ends a unit's validity. The unit stays in the store so history can be read. */
export function retireUnit(data, id, validTo) {
  const geo = ensure(data);
  const unit = geo.units[id];
  if (!unit) fail('unit does not exist');
  checkDate('validTo', validTo);
  if (unit.validTo !== null) fail('unit is already retired');
  if (validTo <= unit.validFrom) fail('validTo must be after validFrom');
  for (const child of childrenOn(data, id, validTo)) {
    if (child.validTo === null || child.validTo > validTo) fail(`child ${child.code} must be retired first`);
  }
  unit.validTo = validTo;
  return unit;
}

export function unitsOn(data, date, hierarchy) {
  checkDate('date', date);
  return Object.values(ensure(data).units)
    .filter((u) => (hierarchy ? u.hierarchy === hierarchy : true) && activeOn(u, date))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export function childrenOn(data, id, date) {
  return Object.values(ensure(data).units)
    .filter((u) => u.parentId === id && activeOn(u, date))
    .sort((a, b) => a.code.localeCompare(b.code));
}

/** Resolves an official code to one unit valid on the date. Ambiguity and absence are both errors. */
export function resolveCode(data, codeSystem, code, date) {
  checkDate('date', date);
  const hits = Object.values(ensure(data).units)
    .filter((u) => u.codeSystem === codeSystem && u.code === code && activeOn(u, date));
  if (hits.length === 0) fail(`no unit with code ${code} in ${codeSystem} on ${date}`);
  if (hits.length > 1) fail(`code ${code} in ${codeSystem} is ambiguous on ${date}`);
  return hits[0];
}

/** Ancestors from the unit up to the top, nearest first. */
export function ancestorsOf(data, id) {
  const geo = ensure(data);
  const out = [];
  let cur = geo.units[id];
  while (cur && cur.parentId) {
    cur = geo.units[cur.parentId];
    if (cur) out.push(cur);
  }
  return out;
}

/** True when the unit is the scope unit or sits inside it. Used to refuse out-of-scope uploads and reads. */
export function isWithinScope(data, unitId, scopeId) {
  if (unitId === scopeId) return true;
  return ancestorsOf(data, unitId).some((a) => a.id === scopeId);
}

/** The scope unit and every unit below it in the hierarchy. An upload scoped to a district may only carry these. */
export function unitsWithin(data, scopeId) {
  const g = ensure(data);
  if (!g.units[scopeId]) fail('scope unit does not exist');
  const out = new Set([scopeId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const u of Object.values(g.units)) {
      if (u.parentId && out.has(u.parentId) && !out.has(u.id)) { out.add(u.id); grew = true; }
    }
  }
  return out;
}

/** Records how a unit relates to another across a boundary change. Does not alter either unit. */
export function addCrosswalk(data, { fromId, toId, kind, effectiveFrom }, actor) {
  const geo = ensure(data);
  if (!CROSSWALK_KINDS.includes(kind)) fail(`kind must be one of ${CROSSWALK_KINDS.join(', ')}`);
  if (!geo.units[fromId] || !geo.units[toId]) fail('both crosswalk units must exist');
  if (fromId === toId) fail('a crosswalk must link two different units');
  checkDate('effectiveFrom', effectiveFrom);
  const entry = { id: randomUUID(), fromId, toId, kind, effectiveFrom, createdBy: actor ?? null };
  geo.crosswalks.push(entry);
  return entry;
}

/** Crosswalk entries that touch a unit, so history can be followed across a split or merge. */
export function crosswalksFor(data, id) {
  return ensure(data).crosswalks.filter((c) => c.fromId === id || c.toId === id);
}

// ---- Migration of existing monitored units into the hierarchy (slice G2.2) ----
// Phase 0 units keep their unit_id as the geography id, so every module that reads data.units keeps working.
// Codes are local to this build (no official LGD or census codes are available here) and are labelled so.
export const LOCAL_CODE_SYSTEM = { rural: 'NIRAPAD-LOCAL-RURAL', urban: 'NIRAPAD-LOCAL-URBAN' };
export const MIGRATION_VALID_FROM = '2026-01-01';
const KIND_LEVEL = { village: ['rural', 'village'], block: ['rural', 'block'], ward: ['urban', 'ward'] };

export function slug(text) {
  return String(text ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Plans the migration without changing anything. Returns the records to add and the units left out, with reasons. */
export function planUnitMigration(units) {
  const records = [];
  const skipped = [];
  const districts = new Map();
  // A local state sits above each hierarchy's districts: a district cannot be top level.
  const ensureState = (hierarchy) => {
    const id = `state:${hierarchy}:local`;
    if (!districts.has(id)) {
      districts.set(id, {
        id, hierarchy, level: 'state', name: 'Local state (Phase 0 placeholder)',
        code: 'local-state', codeSystem: LOCAL_CODE_SYSTEM[hierarchy], parentId: null, validFrom: MIGRATION_VALID_FROM, validTo: null,
      });
    }
    return id;
  };
  const ensureDistrict = (hierarchy, districtName) => {
    const stateId = ensureState(hierarchy);
    const code = slug(districtName) || 'unassigned';
    const id = `district:${hierarchy}:${code}`;
    if (!districts.has(id)) {
      districts.set(id, {
        id, hierarchy, level: 'district', name: String(districtName || 'Unassigned').trim(),
        code, codeSystem: LOCAL_CODE_SYSTEM[hierarchy], parentId: stateId, validFrom: MIGRATION_VALID_FROM, validTo: null,
      });
    }
    return id;
  };
  for (const u of Object.values(units ?? {})) {
    const mapping = KIND_LEVEL[u.kind];
    if (!mapping) {
      skipped.push({ unit_id: u.unit_id, kind: u.kind ?? null, reason: u.kind === 'reach' ? 'river reach: a monitored stretch, not an administrative unit' : 'kind has no administrative level' });
      continue;
    }
    const [hierarchy, level] = mapping;
    const parentId = ensureDistrict(hierarchy, u.district);
    records.push({
      id: u.unit_id, hierarchy, level, name: String(u.name || u.unit_id).trim(),
      parentId, code: u.unit_id, codeSystem: LOCAL_CODE_SYSTEM[hierarchy], validFrom: MIGRATION_VALID_FROM, validTo: null,
    });
  }
  return { records: [...districts.values(), ...records], skipped };
}

/** Adds planned records in order (districts first). Stops at the first refusal, leaving earlier records in place for the caller to undo. */
export function applyUnitMigration(data, records, actor) {
  const added = [];
  for (const r of records) {
    try {
      addUnit(data, r, actor);
      added.push(r.id);
    } catch (err) {
      err.addedBeforeFailure = added;
      throw err;
    }
  }
  return added;
}
