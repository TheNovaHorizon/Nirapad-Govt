// JALVAYU-ANUMAN: climate vulnerability from downscaled CMIP6 summaries (architecture 11.2, FR-CLI-01 to 02).
// Source: 'cmip6_downscaled' dataset, one row per unit, scenario and period, with the ensemble minimum, median and
// maximum of the projected change in hazard days. Every value is published as a range with its spread.
// Score: median projected change against a placeholder reference; higher change means higher vulnerability.
// Thresholds are placeholders: thresholdsApproved: false, validated: false.
import * as udbhav from './udbhav.js';

export const JALVAYU_METHOD = 'jalvayu-slice7-v1';
export const DATASET = 'cmip6_downscaled';
export const CHANGE_REF_DAYS = 30;
export const DEFAULT_SCENARIO = 'SSP2-4.5';
export const DEFAULT_PERIOD = '2041-2060';

const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x) => Math.max(0, Math.min(100, x));

export function climateFor(data, unitId, { scenario = DEFAULT_SCENARIO, period = DEFAULT_PERIOD } = {}) {
  if (!data.units[unitId]) return { status: 'insufficient_data', missing: ['unit'], method: JALVAYU_METHOD };
  const ds = data.datasets[DATASET];
  const v = ds ? udbhav.activeVersion(data, DATASET) : null;
  if (!v) return { status: 'insufficient_data', missing: ['cmip6_downscaled dataset'], method: JALVAYU_METHOD };
  const { accepted } = udbhav.validateUpload({
    csvText: udbhav.csvOf(data, v),
    spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
    unitIds: null,
  });
  const row = accepted.find((r) => r[ds.unit_column] === unitId && r.scenario === scenario && r.period === period);
  if (!row) return { status: 'insufficient_data', missing: [`projection for ${scenario} ${period}`], method: JALVAYU_METHOD };
  const min = Number(row.change_min);
  const med = Number(row.change_median);
  const max = Number(row.change_max);
  return {
    status: 'ok',
    scenario,
    period,
    projectedChangeDays: { min, median: med, max, spread: round(max - min) },
    score: round(clamp((med / CHANGE_REF_DAYS) * 100)),
    ensembleMembers: row.ensemble_members ? Number(row.ensemble_members) : null,
    datasetVersion: v.number,
    method: JALVAYU_METHOD,
    validated: false,
    thresholdsApproved: false,
  };
}
