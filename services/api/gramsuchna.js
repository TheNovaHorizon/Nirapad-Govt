// GRAM-SUCHNA: village intelligence (architecture 8.2, FR-VIL-01 to 05). Pure over store.data.
// Source: the 'village_profiles' dataset (one row per village unit). Each profile reports the indicator values,
// completeness (share of indicator columns filled), verification share, and freshness against the dataset's SLA.
// Aggregates roll villages up to their parent unit. An aggregate is suppressed below MIN_AGGREGATE villages,
// so a small group cannot be identified from a published figure (architecture 8.2, privacy).
import * as udbhav from './udbhav.js';

export const SUCHNA_METHOD = 'gram-suchna-slice7-v1';
export const DATASET = 'village_profiles';
export const INDICATORS = ['population', 'literacy_pct', 'health_facilities', 'safe_water_pct', 'road_access', 'electrified_pct'];
export const MIN_AGGREGATE = 5;

const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const blank = (v) => v === undefined || v === null || v === '';

function rowsOf(data) {
  const ds = data.datasets[DATASET];
  const v = ds ? udbhav.activeVersion(data, DATASET) : null;
  if (!v) return { ds: null, v: null, rows: [] };
  const { accepted } = udbhav.validateUpload({
    csvText: udbhav.csvOf(data, v),
    spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
    unitIds: null,
  });
  return { ds, v, rows: accepted };
}

export function villageProfile(data, unitId, at = new Date().toISOString()) {
  const unit = data.units[unitId];
  if (!unit) return { status: 'insufficient_data', missing: ['unit'], method: SUCHNA_METHOD };
  const { ds, v, rows } = rowsOf(data);
  if (!v) return { status: 'insufficient_data', missing: ['village_profiles dataset'], method: SUCHNA_METHOD };
  const row = rows.find((r) => r[ds.unit_column] === unitId);
  if (!row) return { status: 'insufficient_data', missing: ['village row in the active version'], method: SUCHNA_METHOD };
  const values = {};
  for (const k of INDICATORS) values[k] = blank(row[k]) ? null : row[k];
  const filled = INDICATORS.filter((k) => values[k] != null).length;
  const verified = row.verification_status === 'verified';
  const ageDays = (Date.parse(at) - Date.parse(v.publishedAt)) / 86400e3;
  const sla = ds.freshnessSlaHours != null ? ds.freshnessSlaHours / 24 : null;
  const stale = sla != null && ageDays > sla;
  return {
    status: stale ? 'stale' : filled === INDICATORS.length ? 'ok' : 'partial',
    unitId,
    values,
    completeness: round(filled / INDICATORS.length, 2),
    missing: INDICATORS.filter((k) => values[k] == null),
    verification: { status: row.verification_status ?? 'unverified', verified, verifiedOn: row.verified_on ?? null },
    dataset: { version: v.number, publishedAt: v.publishedAt, ageDays: round(ageDays), freshnessSlaDays: sla, stale },
    method: SUCHNA_METHOD,
  };
}

/** Rolls the villages under a parent unit up to counts and population-weighted means. Suppressed below MIN_AGGREGATE. */
export function aggregateFor(data, parentId) {
  const parent = data.units[parentId];
  if (!parent) return { status: 'insufficient_data', missing: ['parent unit'], method: SUCHNA_METHOD };
  const { ds, rows } = rowsOf(data);
  if (!ds) return { status: 'insufficient_data', missing: ['village_profiles dataset'], method: SUCHNA_METHOD };
  const children = Object.values(data.units).filter((u) => u.parent_id === parentId).map((u) => u.unit_id);
  const members = rows.filter((r) => children.includes(r[ds.unit_column]));
  if (members.length < MIN_AGGREGATE) {
    return { status: 'suppressed', villages: members.length, minimum: MIN_AGGREGATE, reason: 'too few villages to publish without identifying any of them', method: SUCHNA_METHOD };
  }
  const pop = members.filter((r) => !blank(r.population)).map((r) => ({ p: Number(r.population), r }));
  const totalPop = pop.reduce((a, x) => a + x.p, 0);
  const weighted = (k) => {
    const ok = pop.filter((x) => !blank(x.r[k]));
    const w = ok.reduce((a, x) => a + x.p, 0);
    return w ? round(ok.reduce((a, x) => a + x.p * Number(x.r[k]), 0) / w) : null;
  };
  return {
    status: 'ok',
    parent: parentId,
    villages: members.length,
    population: totalPop,
    literacy_pct: weighted('literacy_pct'),
    safe_water_pct: weighted('safe_water_pct'),
    electrified_pct: weighted('electrified_pct'),
    verifiedShare: round(members.filter((r) => r.verification_status === 'verified').length / members.length, 2),
    method: SUCHNA_METHOD,
  };
}
