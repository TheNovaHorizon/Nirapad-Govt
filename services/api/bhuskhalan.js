// BHUSKHALAN-NIGRANI: landslide susceptibility per unit (architecture 11.2). Pure function over store.data.
// Inputs: a terrain dataset (slope_deg and lithology_class per unit, from the 'terrain' dataset) and recent rainfall
// (72-hour accumulation from readings). Susceptibility is a classification of conditions, not a forecast.
// Thresholds are placeholders until approved: thresholdsApproved: false, validated: false.
import * as udbhav from './udbhav.js';

export const BHUSKHALAN_METHOD = 'bhuskhalan-slice4-v1';
export const SLOPE_LOW_DEG = 10;
export const SLOPE_HIGH_DEG = 35;
export const RAIN_REF_MM_72H = 250;
export const CLASS_CUTS = { HIGH: 70, MODERATE: 40 };
export const RAIN_STALE_HOURS = 3;
const WINDOW_MS = 72 * 3600e3;

const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x) => Math.max(0, Math.min(100, x));
const blank = (v) => v === undefined || v === null || v === '';

const insufficient = (missing) => ({
  status: 'insufficient_data',
  susceptibility: null,
  score: null,
  missing,
  method: BHUSKHALAN_METHOD,
  validated: false,
  thresholdsApproved: false,
  notAForecast: true,
});

export function classOf(score) {
  if (score >= CLASS_CUTS.HIGH) return 'HIGH';
  if (score >= CLASS_CUTS.MODERATE) return 'MODERATE';
  return 'LOW';
}

export function computeSusceptibility(data, unitId, at = new Date().toISOString()) {
  if (!data.units[unitId]) return insufficient(['unit']);
  const ds = data.datasets.terrain;
  const terrain = ds ? udbhav.activeVersion(data, 'terrain') : null;
  if (!terrain) return insufficient(['terrain dataset']);
  const { accepted } = udbhav.validateUpload({
    csvText: udbhav.csvOf(data, terrain),
    spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
    unitIds: null,
  });
  const row = accepted.find((r) => r[ds.unit_column] === unitId);
  if (!row || blank(row.slope_deg)) return insufficient(['slope for this unit in the terrain dataset']);

  const slope = Number(row.slope_deg);
  const parts = { slope: round(clamp(((slope - SLOPE_LOW_DEG) / (SLOPE_HIGH_DEG - SLOPE_LOW_DEG)) * 100)) };
  const missing = [];

  const rows = (data.readings ?? []).filter((r) => r.unit_id === unitId && !blank(r.observed_at));
  if (rows.length) {
    const latestMs = Math.max(...rows.map((r) => Date.parse(r.observed_at)));
    const rainStale = (Date.parse(at) - latestMs) / 3.6e6 > RAIN_STALE_HOURS;
    const rain = rows.filter((r) => Date.parse(r.observed_at) > latestMs - WINDOW_MS && !blank(r.rainfall_mm));
    if (rain.length && !rainStale) {
      const mm = rain.reduce((s, r) => s + Number(r.rainfall_mm), 0);
      parts.rainfall = round(clamp((mm / RAIN_REF_MM_72H) * 100));
    } else {
      missing.push('current rainfall (last 72 hours, fresh)');
    }
  } else {
    missing.push('current rainfall (last 72 hours, fresh)');
  }

  const score = round(Object.values(parts).reduce((a, b) => a + b, 0) / Object.values(parts).length);
  return {
    status: missing.length ? 'partial' : 'ok',
    susceptibility: classOf(score),
    score,
    parts,
    lithologyClass: row.lithology_class ?? null,
    missing,
    method: BHUSKHALAN_METHOD,
    validated: false,
    thresholdsApproved: false,
    notAForecast: true,
    terrainVersion: terrain.number,
  };
}
