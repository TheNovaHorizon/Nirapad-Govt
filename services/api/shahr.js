// SHAHR-SAANS: urban environment and air quality (architecture 11.2, FR-URB-01 to 02). Pure over store.data.
// Heat: ward land-surface temperature ('lst_c' observations, 30-day mean) minus the mean of units flagged is_rural.
// Waterlogging: 30-day mean Sentinel-1 flood extent fraction ('flood_extent_fraction' observations).
// Air quality: 24-hour mean PM2.5 from the 'air_quality' dataset. Station count is the uncertainty flag.
// Components feed SUCHAKANK: environmental_quality = 100 - air badness; urban_environment = 100 - mean(heat, waterlogging badness).
// Each input is excluded when stale (latest reading older than STALE_DAYS). Thresholds are placeholders:
// thresholdsApproved: false, validated: false.
import * as udbhav from './udbhav.js';

export const SHAHR_METHOD = 'shahr-slice6-v1';
export const WINDOW_DAYS = 30;
export const STALE_DAYS = 21;
export const HEAT_REF_C = 8;
export const WATERLOG_REF = 0.5;
export const PM25_REF = 60;
export const SINGLE_STATION_FLAG = 2;

const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x) => Math.max(0, Math.min(100, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const DAY = 86400e3;

const obsOf = (data, unitId, metric) =>
  (data.observations ?? [])
    .filter((o) => o.unit_id === unitId && o.metric === metric && o.observed_at)
    .sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));

function windowMean(list, at) {
  if (!list.length) return { value: null, reason: 'no observations' };
  const latest = list[list.length - 1];
  const latestMs = Date.parse(latest.observed_at);
  const ageDays = (Date.parse(at) - latestMs) / DAY;
  if (ageDays > STALE_DAYS) return { value: null, reason: `stale (latest ${round(ageDays)} days old)` };
  const inWin = list.filter((o) => Date.parse(o.observed_at) > latestMs - WINDOW_DAYS * DAY);
  return { value: mean(inWin.map((o) => o.value)), n: inWin.length, latestAt: latest.observed_at };
}

function heatFor(data, unitId, at) {
  const ward = windowMean(obsOf(data, unitId, 'lst_c'), at);
  if (ward.value == null) return { bad: null, reason: `heat: ${ward.reason}` };
  const rural = Object.values(data.units)
    .filter((u) => u.is_rural === true)
    .map((u) => windowMean(obsOf(data, u.unit_id, 'lst_c'), at))
    .filter((r) => r.value != null);
  if (!rural.length) return { bad: null, reason: 'heat: no fresh rural reference units' };
  const anomaly = ward.value - mean(rural.map((r) => r.value));
  return { bad: round(clamp((anomaly / HEAT_REF_C) * 100)), anomalyC: round(anomaly), ruralUnits: rural.length };
}

function waterloggingFor(data, unitId, at) {
  const wl = windowMean(obsOf(data, unitId, 'flood_extent_fraction'), at);
  if (wl.value == null) return { bad: null, reason: `waterlogging: ${wl.reason}` };
  return { bad: round(clamp((wl.value / WATERLOG_REF) * 100)), meanExtent: round(wl.value, 3), n: wl.n };
}

function airFor(data, unitId, at) {
  const ds = data.datasets.air_quality;
  const v = ds ? udbhav.activeVersion(data, 'air_quality') : null;
  if (!v) return { bad: null, reason: 'air quality: no air_quality dataset' };
  const { accepted } = udbhav.validateUpload({
    csvText: udbhav.csvOf(data, v),
    spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
    unitIds: null,
  });
  const rows = accepted.filter((r) => r[ds.unit_column] === unitId && r.observed_at && r.pm25 !== '');
  if (!rows.length) return { bad: null, reason: 'air quality: no station readings for this unit' };
  const latestMs = Math.max(...rows.map((r) => Date.parse(r.observed_at)));
  if ((Date.parse(at) - latestMs) / DAY > STALE_DAYS) return { bad: null, reason: 'air quality: stale' };
  const last24 = rows.filter((r) => Date.parse(r.observed_at) > latestMs - DAY);
  const pm25 = mean(last24.map((r) => Number(r.pm25)));
  const stations = new Set(rows.map((r) => r.station_id)).size;
  return {
    bad: round(clamp((pm25 / PM25_REF) * 100)),
    pm25_24h: round(pm25),
    stations,
    singleStation: stations < SINGLE_STATION_FLAG,
  };
}

export function computeUrban(data, unitId, at = new Date().toISOString()) {
  if (!data.units[unitId]) return { status: 'insufficient_data', missing: ['unit'], method: SHAHR_METHOD, validated: false, thresholdsApproved: false };
  const heat = heatFor(data, unitId, at);
  const waterlogging = waterloggingFor(data, unitId, at);
  const air = airFor(data, unitId, at);
  const urbanBads = [heat.bad, waterlogging.bad].filter((x) => x != null);
  const components = {};
  if (urbanBads.length) components.urban_environment = round(100 - mean(urbanBads));
  if (air.bad != null) components.environmental_quality = round(100 - air.bad);
  const parts = [heat, waterlogging, air];
  const have = parts.filter((p) => p.bad != null).length;
  const missing = parts.filter((p) => p.bad == null).map((p) => p.reason);
  return {
    status: have === 3 ? 'ok' : have ? 'partial' : 'insufficient_data',
    components,
    heat,
    waterlogging,
    airQuality: air,
    uncertainty: { stations: air.stations ?? 0, singleStation: air.singleStation ?? null },
    missing,
    method: SHAHR_METHOD,
    validated: false,
    thresholdsApproved: false,
  };
}
