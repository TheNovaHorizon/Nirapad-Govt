// GAMYA: service-gap indicator (architecture 11.2, FR-GAP-01 to 03). Pure function over store.data.
// Service access per unit = capacity per 1,000 population against a target, for each facility type the unit has.
// Targets are placeholders until an institution approves them: every result says targetsApproved: false.
import * as core from '../../packages/core/index.js';
import * as udbhav from './udbhav.js';

export const GAMYA_METHOD = 'gamya-slice2-v1';
export const TARGETS = {
  health: { per1000: 2, approved: false },
  school: { per1000: 10, approved: false },
};

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
const specOf = (ds) => ({ columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column });

/** Computes the service-access component for one unit from the active facilities dataset. */
export function computeGap(data, unitId) {
  const unit = data.units[unitId];
  if (!unit) return { status: 'insufficient_data', missing: ['unit'], method: GAMYA_METHOD };
  const ds = data.datasets.facilities;
  const v = ds ? udbhav.activeVersion(data, 'facilities') : null;
  const missing = [];
  if (!unit.population) missing.push('population');
  if (!v) missing.push('facilities dataset');
  if (missing.length) return { status: 'insufficient_data', missing, method: GAMYA_METHOD };

  const { accepted } = udbhav.validateUpload({ csvText: udbhav.csvOf(data, v), spec: specOf(ds), unitIds: null });
  const rows = accepted.filter((r) => r[ds.unit_column] === unitId);
  const byType = {};
  for (const r of rows) {
    const t = r.facility_type;
    byType[t] ??= { slots: 0, count: 0, verified: 0 };
    byType[t].slots += Number(r.capacity) || 0;
    byType[t].count += 1;
    if (r.verification_status === 'verified') byType[t].verified += 1;
  }
  const present = Object.keys(byType).filter((t) => TARGETS[t]);
  if (!present.length) return { status: 'insufficient_data', missing: ['facilities of a target type'], method: GAMYA_METHOD };

  const ratios = present.map((t) => {
    byType[t].per1000 = round((byType[t].slots / unit.population) * 1000);
    return Math.min(1, byType[t].per1000 / TARGETS[t].per1000);
  });
  const score = Math.round(100 * (ratios.reduce((a, b) => a + b, 0) / ratios.length));
  const verified = rows.filter((r) => r.verification_status === 'verified').length;
  return {
    status: 'ok',
    components: { service_access: score },
    byType,
    verifiedShare: rows.length ? round(verified / rows.length) : 0,
    datasetVersion: v.number,
    method: GAMYA_METHOD,
    targetsApproved: false,
  };
}

/** SUCHAKANK composite for one unit from whatever components the indicators hold (missing-data rule in core). */
export function computeIndexFor(data, unitId) {
  if (!data.weights.active) return { status: 'failed', error: 'no approved index weights' };
  const components = {};
  const gap = data.indicators[unitId]?.GAMYA;
  if (gap?.components) Object.assign(components, gap.components);
  const hazard = data.indicators[unitId]?.VARSHA_DRISHTI;
  if (hazard && (hazard.status === 'ok' || hazard.status === 'partial') && hazard.score != null) {
    components.hazard_exposure = hazard.score;
  }
  const climate = data.indicators[unitId]?.JALVAYU_ANUMAN;
  if (climate?.status === 'ok' && climate.score != null) components.climate_vulnerability = climate.score;
  const urban = data.indicators[unitId]?.SHAHR_SAANS?.components;
  if (urban?.urban_environment != null) components.urban_environment = urban.urban_environment;
  if (urban?.environmental_quality != null) components.environmental_quality = urban.environmental_quality;
  const agri = data.indicators[unitId]?.BHUMI_NETRA;
  if (agri && agri.status !== 'stale' && agri.ndvi) {
    components.agricultural_stability = Math.max(0, Math.min(100, Math.round((50 + 20 * agri.ndvi.z) * 10) / 10));
  }
  return core.computeIndex(components, data.weights.active);
}

/**
 * Accepted rows of the active facilities dataset, read through the same validation GAMYA uses. Read-only.
 * Returns the version it came from so every screen can show it. Rejected rows are counted, never shown as facilities.
 */
export function activeFacilities(data) {
  const ds = data.datasets.facilities;
  const v = ds ? udbhav.activeVersion(data, 'facilities') : null;
  if (!ds || !v) return { version: null, unitColumn: null, rows: [], rejectedCount: 0 };
  const { accepted, quarantine } = udbhav.validateUpload({ csvText: udbhav.csvOf(data, v), spec: specOf(ds), unitIds: null });
  return {
    version: { number: v.number, status: v.status, publishedAt: v.publishedAt ?? null, contentHash: v.contentHash ?? null },
    unitColumn: ds.unit_column,
    rows: accepted,
    rejectedCount: quarantine?.length ?? 0,
  };
}
