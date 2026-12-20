// Monitored-area thresholds (stage levels in metres) for river reaches. Editing them is a change request:
// thresholds drive alerts, so the change is high risk and needs two distinct approvers (see index.js).
export const THRESHOLD_KEYS = ['WATCH', 'WARNING', 'EMERGENCY'];
export const MAX_STAGE_M = 200;

export class MonitoredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MonitoredError';
  }
}

/** Returns a list of problems. An empty list means the thresholds are valid and ordered. */
export function validateThresholds(thresholds) {
  const problems = [];
  if (!thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    return ['thresholds must be an object with WATCH, WARNING and EMERGENCY'];
  }
  const extra = Object.keys(thresholds).filter((k) => !THRESHOLD_KEYS.includes(k));
  if (extra.length) problems.push(`unknown threshold level: ${extra.join(', ')}`);
  for (const k of THRESHOLD_KEYS) {
    const v = thresholds[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      problems.push(`${k} must be a number of metres`);
    } else if (v < 0 || v > MAX_STAGE_M) {
      problems.push(`${k} must be between 0 and ${MAX_STAGE_M} m`);
    }
  }
  if (!problems.length && !(thresholds.WATCH < thresholds.WARNING && thresholds.WARNING < thresholds.EMERGENCY)) {
    problems.push('levels must rise: WATCH below WARNING, WARNING below EMERGENCY');
  }
  return problems;
}

/** The monitored reaches in scope, with their effective thresholds and whether each one is overridden. */
export function monitoredAreas(data, defaults, inScope) {
  return Object.values(data.units)
    .filter((u) => u.kind === 'reach' && inScope(u))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((u) => ({
      unit_id: u.unit_id,
      name: u.name,
      district: u.district,
      thresholds: u.thresholds ?? defaults,
      overridden: !!u.thresholds,
      updatedAt: u.updatedAt ?? null,
    }));
}
