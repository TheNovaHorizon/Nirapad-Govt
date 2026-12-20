// BHUMI-NETRA: land and agriculture module (architecture 11.2, FR-AGR-01 to 03). Pure function over store.data.
// Outputs per unit:
//  1. Crop health from Sentinel-2 NDVI and EVI: latest mean compared with the unit's own earlier observations
//     (anomaly and z-score). EVI missing makes the result partial and says so.
//  2. Land-use change: the unit's land class in the current versus the previous published 'landcover' version.
// Thresholds are placeholders until approved: thresholdsApproved: false, validated: false.
import * as udbhav from './udbhav.js';

export const BHUMI_METHOD = 'bhumi-slice6-v2';
export const MIN_OBSERVATIONS = 4;
export const STALE_DAYS = 21;
export const Z_CUTS = { STRESS_LOW: -2, HIGH_VIGOUR: 2 };
const SD_FLOOR = 0.02;

const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x) => Math.max(0, Math.min(100, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs, m) => Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);

export function ndviClass(z) {
  if (z <= Z_CUTS.STRESS_LOW) return 'STRESS_LOW';
  if (z >= Z_CUTS.HIGH_VIGOUR) return 'HIGH_VIGOUR';
  return 'NORMAL';
}

function vegetationFor(data, unitId, metric, at) {
  const obs = (data.observations ?? [])
    .filter((o) => o.unit_id === unitId && o.metric === metric && o.observed_at)
    .sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));
  if (obs.length < MIN_OBSERVATIONS) return { insufficient: true, observations: obs.length };
  const latest = obs[obs.length - 1];
  const baseline = obs.slice(0, -1).map((o) => o.value);
  const m = mean(baseline);
  const s = Math.max(SD_FLOOR, sd(baseline, m));
  const z = (latest.value - m) / s;
  return {
    latest: latest.value,
    latestAt: latest.observed_at,
    baselineMean: round(m),
    anomaly: round(latest.value - m),
    z: round(z, 2),
    class: ndviClass(z),
    observations: obs.length,
    ageDays: round((Date.parse(at) - Date.parse(latest.observed_at)) / 86400e3, 1),
  };
}

function landClassAt(data, version, unitId) {
  const ds = data.datasets.landcover;
  const { accepted } = udbhav.validateUpload({
    csvText: udbhav.csvOf(data, version),
    spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
    unitIds: null,
  });
  const row = accepted.find((r) => r[ds.unit_column] === unitId);
  return row ? row.land_class : null;
}

export function computeAgriculture(data, unitId, at = new Date().toISOString()) {
  if (!data.units[unitId]) return { status: 'insufficient_data', missing: ['unit'], method: BHUMI_METHOD, validated: false, thresholdsApproved: false };
  const ndvi = vegetationFor(data, unitId, 'ndvi_mean', at);
  if (ndvi.insufficient) {
    return {
      status: 'insufficient_data',
      missing: [`at least ${MIN_OBSERVATIONS} Sentinel-2 NDVI observations (have ${ndvi.observations})`],
      method: BHUMI_METHOD,
      validated: false,
      thresholdsApproved: false,
    };
  }
  const evi = vegetationFor(data, unitId, 'evi_mean', at);
  const missing = [];
  if (evi.insufficient) missing.push(`at least ${MIN_OBSERVATIONS} Sentinel-2 EVI observations (have ${evi.observations})`);

  let landcover = null;
  const lc = data.datasets.landcover ? udbhav.activeVersion(data, 'landcover') : null;
  const prev = lc ? data.datasetVersions.find((v) => v.datasetId === 'landcover' && v.number === lc.number - 1 && v.status === 'superseded') : null;
  if (lc && prev) {
    const from = landClassAt(data, prev, unitId);
    const to = landClassAt(data, lc, unitId);
    if (from && to) landcover = { from, to, changed: from !== to, currentVersion: lc.number, previousVersion: prev.number };
    else missing.push('land class for this unit in both versions');
  } else {
    missing.push('two published landcover versions for change detection');
  }

  const stale = ndvi.ageDays > STALE_DAYS;
  return {
    status: stale ? 'stale' : missing.length ? 'partial' : 'ok',
    ndvi,
    evi: evi.insufficient ? null : evi,
    landcover,
    missing,
    method: BHUMI_METHOD,
    validated: false,
    thresholdsApproved: false,
  };
}

/** Agricultural stability for SUCHAKANK: 50 at normal, lower when vegetation is below its own baseline. NDVI only. */
export function stabilityScore(result) {
  if (!result?.ndvi || result.status === 'stale') return null;
  return round(clamp(50 + 20 * result.ndvi.z), 1);
}
