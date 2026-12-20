// VARSHA-DRISHTI: flood hazard score per unit (architecture 11.2). Pure function over store.data.
// Two inputs: rainfall accumulated over the 24 hours to the latest reading, and river stage measured against the
// unit's watch and emergency levels (units carry watch_m and emergency_m). Thresholds and the rainfall reference are
// placeholders until an institution approves them, so every result says thresholdsApproved: false and validated: false.
// A stale result (latest reading older than STALE_HOURS) is returned as stale and is never fed to SUCHAKANK.
export const VARSHA_METHOD = 'varsha-slice3-v1';
export const RAIN_REF_MM_24H = 100;
export const STALE_HOURS = 3;
const WINDOW_MS = 24 * 3600e3;

const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const clamp = (x) => Math.max(0, Math.min(100, x));
const blank = (v) => v === undefined || v === null || v === '';

export function levelOf(stage, unit) {
  if (unit.emergency_m != null && stage >= unit.emergency_m) return 'EMERGENCY';
  if (unit.warning_m != null && stage >= unit.warning_m) return 'WARNING';
  if (unit.watch_m != null && stage >= unit.watch_m) return 'WATCH';
  return 'NORMAL';
}

const insufficient = (missing) => ({
  status: 'insufficient_data',
  score: null,
  missing,
  method: VARSHA_METHOD,
  validated: false,
  thresholdsApproved: false,
});

export function computeHazard(data, unitId, at = new Date().toISOString()) {
  const unit = data.units[unitId];
  if (!unit) return insufficient(['unit']);
  const rows = (data.readings ?? [])
    .filter((r) => r.unit_id === unitId && !blank(r.observed_at))
    .sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));
  if (!rows.length) return insufficient(['readings']);

  const latest = rows[rows.length - 1];
  const latestMs = Date.parse(latest.observed_at);
  const ageHours = (Date.parse(at) - latestMs) / 3.6e6;
  const missing = [];
  const detail = {};

  const rainRows = rows.filter((r) => Date.parse(r.observed_at) > latestMs - WINDOW_MS && !blank(r.rainfall_mm));
  if (rainRows.length) {
    const accumulationMm = rainRows.reduce((s, r) => s + Number(r.rainfall_mm), 0);
    detail.rainfall = { accumulationMm: round(accumulationMm), score: round(clamp((accumulationMm / RAIN_REF_MM_24H) * 100)) };
  } else {
    missing.push('rainfall in the last 24 hours');
  }

  const stageRows = rows.filter((r) => !blank(r.stage_m));
  const haveLevels = unit.watch_m != null && unit.emergency_m != null && unit.emergency_m > unit.watch_m;
  if (stageRows.length && haveLevels) {
    const stageM = Number(stageRows[stageRows.length - 1].stage_m);
    detail.stage = {
      stageM,
      level: levelOf(stageM, unit),
      score: round(clamp(((stageM - unit.watch_m) / (unit.emergency_m - unit.watch_m)) * 100)),
    };
  } else {
    missing.push('river stage against the unit thresholds');
  }

  const parts = Object.values(detail).map((d) => d.score);
  if (!parts.length) return insufficient(missing);
  const score = round(parts.reduce((a, b) => a + b, 0) / parts.length);
  const stale = ageHours > STALE_HOURS;
  return {
    status: stale ? 'stale' : missing.length ? 'partial' : 'ok',
    score,
    detail,
    missing,
    latestAt: latest.observed_at,
    ageHours: round(ageHours),
    method: VARSHA_METHOD,
    validated: false,
    thresholdsApproved: false,
  };
}
