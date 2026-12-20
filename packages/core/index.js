// NIRAPAD core: pure logic with no I/O. This is the contract the server (and the
// later Cloudflare/Flink implementations) must agree on. Keep it side-effect free.

export const LEVELS = ['NORMAL', 'WATCH', 'WARNING', 'EMERGENCY'];
export const DATA_CLASSES = ['public', 'synthetic', 'historical']; // Phase 0 only
export const COMPONENTS = [
  'service_access',
  'hazard_exposure',
  'environmental_quality',
  'agricultural_stability',
  'urban_environment',
  'climate_vulnerability',
];
export const INVERTED = new Set(['hazard_exposure', 'climate_vulnerability']);
export const MIN_COMPONENTS = 4;

export class GuardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardError';
  }
}

const H = 3600e3;
const MIN = 60e3;
const rank = (l) => LEVELS.indexOf(l);
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

// ---------- Phase 0 data guard ----------
export function assertPhase0Class(cls) {
  if (!DATA_CLASSES.includes(cls)) {
    throw new GuardError(
      `data class "${cls}" is not permitted in Phase 0 (allowed: ${DATA_CLASSES.join(', ')})`,
    );
  }
}

// ---------- Fast-path state machine (architecture section 6) ----------
export function levelForStage(stage, thr) {
  if (stage == null || Number.isNaN(stage)) return null;
  if (stage >= thr.EMERGENCY) return 'EMERGENCY';
  if (stage >= thr.WARNING) return 'WARNING';
  if (stage >= thr.WATCH) return 'WATCH';
  return 'NORMAL';
}

/**
 * One evaluation step. Escalation needs the higher level to hold for dwellUpMinutes.
 * De-escalation needs the stage to fall below the current threshold minus hysteresis
 * and to hold for dwellDownMinutes. Missing stage leaves the state unchanged.
 */
export function evaluate({ unitId, prev, stage, at, cfg }) {
  const cur = prev?.level ?? 'NORMAL';
  const state = {
    level: cur,
    candidate: prev?.candidate ?? null,
    candidateSince: prev?.candidateSince ?? null,
  };
  if (stage == null || Number.isNaN(stage)) {
    return { next: state, transition: null, stale: true };
  }
  const raw = levelForStage(stage, cfg.thresholds);
  let target = cur;
  if (rank(raw) > rank(cur)) {
    target = raw;
  } else if (rank(raw) < rank(cur) && cur !== 'NORMAL') {
    if (stage < cfg.thresholds[cur] - cfg.hysteresisM) target = raw;
  }
  if (target === cur) {
    return { next: { level: cur, candidate: null, candidateSince: null }, transition: null, stale: false };
  }
  const up = rank(target) > rank(cur);
  const dwell = up ? cfg.dwellUpMinutes : cfg.dwellDownMinutes;
  if (state.candidate !== target) {
    state.candidate = target;
    state.candidateSince = at;
  }
  const held = (Date.parse(at) - Date.parse(state.candidateSince)) / MIN;
  if (held < dwell) return { next: state, transition: null, stale: false };
  const transition = {
    id: `${unitId}:${cur}>${target}:${at}`,
    unitId,
    from: cur,
    to: target,
    at,
    stage,
  };
  return { next: { level: target, candidate: null, candidateSince: null }, transition, stale: false };
}

/** Runs evaluate over a time-sorted series. Pure, so it also serves replay. */
export function runSeries(unitId, readings, cfg) {
  let state = { level: 'NORMAL', candidate: null, candidateSince: null };
  const transitions = [];
  let staleSteps = 0;
  for (const r of readings) {
    const res = evaluate({ unitId, prev: state, stage: r.stage_m, at: r.observed_at, cfg });
    state = res.next;
    if (res.stale) staleSteps++;
    if (res.transition) transitions.push(res.transition);
  }
  return { transitions, finalState: state, staleSteps };
}

// ---------- Composite index with the missing-data rule (section 8) ----------
export function computeIndex(components, weights) {
  const valid = {};
  for (const c of COMPONENTS) {
    const v = components[c];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) valid[c] = v;
  }
  const present = COMPONENTS.filter((c) => c in valid);
  const missing = COMPONENTS.filter((c) => !(c in valid));
  const coverage = round(present.length / COMPONENTS.length, 2);
  if (present.length < MIN_COMPONENTS) {
    return {
      status: 'insufficient_data',
      value: null,
      coverage,
      missing,
      weightsVersion: weights.version,
      message: `Only ${present.length} of 6 components have data; at least ${MIN_COMPONENTS} are required.`,
    };
  }
  let sum = 0;
  let wsum = 0;
  for (const c of present) {
    const v = INVERTED.has(c) ? 100 - valid[c] : valid[c];
    const w = weights.components[c];
    sum += w * v;
    wsum += w;
  }
  return {
    status: missing.length ? 'partial' : 'complete',
    value: round(sum / wsum, 1),
    coverage,
    missing,
    weightsVersion: weights.version,
    message: missing.length
      ? `Published with missing components (${missing.join(', ')}); weights renormalised over available components.`
      : 'All six components present.',
  };
}

export function validateWeights(w) {
  const errors = [];
  if (!w || typeof w !== 'object') return ['weights must be an object'];
  if (!w.version || typeof w.version !== 'string') errors.push('version is required');
  const c = w.components || {};
  for (const k of COMPONENTS) {
    if (typeof c[k] !== 'number' || c[k] < 0) errors.push(`component "${k}" must be a number >= 0`);
  }
  const extra = Object.keys(c).filter((k) => !COMPONENTS.includes(k));
  if (extra.length) errors.push(`unknown components: ${extra.join(', ')}`);
  const total = COMPONENTS.reduce((s, k) => s + (Number(c[k]) || 0), 0);
  if (!errors.length && Math.abs(total - 1) > 1e-6) errors.push(`weights must sum to 1 (got ${round(total, 4)})`);
  return errors;
}

// ---------- CSV ----------
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  if (!rows.length) return { headers: [], rows: [] };
  const headers = rows[0].map((h) => h.trim());
  const objs = rows.slice(1).map((r, idx) => {
    const o = { _line: idx + 2 };
    headers.forEach((h, j) => (o[h] = (r[j] ?? '').trim()));
    return o;
  });
  return { headers, rows: objs };
}

export const REQUIRED_COLUMNS = {
  units: ['unit_id', 'name', 'kind', 'district', 'data_class'],
  readings: ['unit_id', 'observed_at', 'stage_m', 'data_class'],
  components: ['unit_id', 'component', 'value', 'source', 'data_date', 'data_class'],
  warnings: ['unit_id', 'issued_at', 'source', 'data_class'],
};

export function missingColumns(kind, headers) {
  return REQUIRED_COLUMNS[kind].filter((c) => !headers.includes(c));
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;

export function validateUnit(row) {
  const e = [];
  if (!SLUG.test(row.unit_id || '')) e.push('unit_id must be a lowercase slug (a-z, 0-9, -)');
  if (!row.name) e.push('name missing');
  if (!['reach', 'ward', 'cell'].includes(row.kind)) e.push('kind must be reach, ward or cell');
  if (!row.district) e.push('district missing');
  let thresholds = null;
  if (row.kind === 'reach' && (row.watch_m || row.warning_m || row.emergency_m)) {
    const t = { WATCH: Number(row.watch_m), WARNING: Number(row.warning_m), EMERGENCY: Number(row.emergency_m) };
    if (!Object.values(t).every(Number.isFinite)) e.push('watch_m, warning_m, emergency_m must be numeric');
    else if (!(t.WATCH < t.WARNING && t.WARNING < t.EMERGENCY)) e.push('thresholds must satisfy watch < warning < emergency');
    else thresholds = t;
  }
  // Optional coordinates (decimal degrees). Both or neither. Used by the map view.
  const blank = (v) => v === undefined || v === '';
  if (blank(row.lat) !== blank(row.lon)) e.push('lat and lon must be given together');
  let lat = null;
  let lon = null;
  for (const [k, lim] of [['lat', 90], ['lon', 180]]) {
    if (blank(row[k])) continue;
    const n = Number(row[k]);
    if (!Number.isFinite(n) || Math.abs(n) > lim) e.push(`${k} must be a number between -${lim} and ${lim}`);
    else if (k === 'lat') lat = n;
    else lon = n;
  }
  return { ok: e.length === 0, errors: e, value: { ...row, thresholds, lat, lon } };
}

export function validateReading(row, unitIds) {
  const e = [];
  if (!row.unit_id) e.push('unit_id missing');
  else if (!unitIds.has(row.unit_id)) e.push('unknown unit_id');
  const t = Date.parse(row.observed_at);
  if (!row.observed_at || Number.isNaN(t)) e.push('observed_at is not a valid timestamp');
  let stage = null;
  if (row.stage_m !== '' && row.stage_m !== undefined) {
    stage = Number(row.stage_m);
    if (!Number.isFinite(stage)) e.push('stage_m is not numeric');
  }
  let rain = null;
  if (row.rainfall_mm) {
    rain = Number(row.rainfall_mm);
    if (!Number.isFinite(rain) || rain < 0) e.push('rainfall_mm invalid');
  }
  if (!DATA_CLASSES.includes(row.data_class)) {
    e.push(`Phase 0 guard: data_class must be one of ${DATA_CLASSES.join('/')}`);
  }
  return {
    ok: e.length === 0,
    errors: e,
    value: {
      unit_id: row.unit_id,
      observed_at: Number.isNaN(t) ? row.observed_at : new Date(t).toISOString(),
      stage_m: stage,
      rainfall_mm: rain,
      data_class: row.data_class,
      source: row.source || 'unspecified',
    },
  };
}

/** Official or reference warning issued for a reach. Used only for replay and metrics, never for alerts. */
export function validateWarning(row, unitIds) {
  const e = [];
  if (!unitIds.has(row.unit_id)) e.push('unknown unit_id');
  if (!row.issued_at || Number.isNaN(Date.parse(row.issued_at))) e.push('issued_at is not a valid timestamp');
  if (!row.source) e.push('source missing (name of the issuing agency or document)');
  if (!DATA_CLASSES.includes(row.data_class)) e.push('Phase 0 guard: data_class must be public, synthetic or historical');
  return {
    ok: e.length === 0,
    errors: e,
    value: {
      unit_id: row.unit_id,
      issued_at: Number.isNaN(Date.parse(row.issued_at)) ? row.issued_at : new Date(row.issued_at).toISOString(),
      source: row.source,
      data_class: row.data_class,
    },
  };
}

export function validateComponent(row, unitIds) {
  const e = [];
  if (!unitIds.has(row.unit_id)) e.push('unknown unit_id');
  if (!COMPONENTS.includes(row.component)) e.push(`component must be one of ${COMPONENTS.join(', ')}`);
  const v = Number(row.value);
  if (row.value === '' || !Number.isFinite(v) || v < 0 || v > 100) e.push('value must be a number from 0 to 100');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.data_date || '')) e.push('data_date must be YYYY-MM-DD');
  if (!row.source) e.push('source missing (provenance)');
  if (!DATA_CLASSES.includes(row.data_class)) e.push('Phase 0 guard: data_class must be public, synthetic or historical');
  return {
    ok: e.length === 0,
    errors: e,
    value: { unit_id: row.unit_id, component: row.component, value: v, source: row.source, data_date: row.data_date, data_class: row.data_class },
  };
}

// ---------- Upload format specification (single source for the admin guide, templates and checks) ----------
const DATA_CLASS_COL = {
  name: 'data_class',
  required: true,
  type: 'choice',
  rule: 'public, synthetic or historical in Phase 0. Restricted data is refused and cannot be released.',
  example: 'public',
};

export const FORMAT_SPEC = {
  units: {
    title: 'Units',
    purpose: 'Monitored places: river reaches (with stage thresholds), wards or cells (for the composite index). Upload units before readings or components that refer to them.',
    columns: [
      { name: 'unit_id', required: true, type: 'text', rule: 'lowercase slug: a-z, 0-9 and hyphens, 2 to 63 characters. Unique; re-uploading the same id updates the unit.', example: 'reach-x01' },
      { name: 'name', required: true, type: 'text', rule: 'display name shown on dashboards', example: 'Example reach' },
      { name: 'kind', required: true, type: 'choice', rule: 'reach, ward or cell', example: 'reach' },
      { name: 'district', required: true, type: 'text', rule: 'district id. Sets which district users can see this unit.', example: 'pilot-varanasi' },
      { name: 'watch_m', required: false, type: 'number (m)', rule: 'reaches only. Stage at which WATCH starts.', example: '70.5' },
      { name: 'warning_m', required: false, type: 'number (m)', rule: 'reaches only. Must be above watch_m.', example: '71.2' },
      { name: 'emergency_m', required: false, type: 'number (m)', rule: 'reaches only. Must be above warning_m. Reaches with thresholds need all three.', example: '71.8' },
      { name: 'population', required: false, type: 'integer', rule: 'optional. Population denominator for coverage and capacity.', example: '42000' },
      { name: 'lat', required: false, type: 'decimal degrees', rule: 'between -90 and 90. Give with lon. Shown on the map.', example: '25.3176' },
      { name: 'lon', required: false, type: 'decimal degrees', rule: 'between -180 and 180. Give with lat.', example: '82.9739' },
      { ...DATA_CLASS_COL },
    ],
    example: { unit_id: 'reach-x01', name: 'Example reach', kind: 'reach', district: 'pilot-varanasi', watch_m: '70.5', warning_m: '71.2', emergency_m: '71.8', population: '', lat: '', lon: '', data_class: 'public' },
  },
  readings: {
    title: 'Readings (stage and rainfall)',
    purpose: 'Time series for reaches. A row with the same unit and time replaces the earlier row. A blank stage_m is recorded as a gap and never filled in.',
    columns: [
      { name: 'unit_id', required: true, type: 'text', rule: 'must already exist as a unit', example: 'reach-x01' },
      { name: 'observed_at', required: true, type: 'timestamp', rule: 'ISO 8601 with a time zone, e.g. 2026-07-01T06:00:00+05:30 or ...Z. Stored in UTC.', example: '2026-07-01T06:00:00+05:30' },
      { name: 'stage_m', required: true, type: 'number (m)', rule: 'water level in metres. Leave blank for a gap (the column must still exist).', example: '69.42' },
      { name: 'rainfall_mm', required: false, type: 'number (mm)', rule: 'zero or more. Blank if not measured.', example: '0.4' },
      { name: 'source', required: false, type: 'text', rule: 'where the value came from (gauge id, agency, file). Recommended for provenance.', example: 'cwc-gauge-example' },
      { ...DATA_CLASS_COL },
    ],
    example: { unit_id: 'reach-x01', observed_at: '2026-07-01T06:00:00+05:30', stage_m: '69.42', rainfall_mm: '0.4', source: 'cwc-gauge-example', data_class: 'public' },
  },
  warnings: {
    title: 'Warnings (for replay)',
    purpose: 'Official or reference warnings for a reach, used to score shadow alerts in a replay. They never trigger alerts. Upload the source record, not a summary.',
    columns: [
      { name: 'unit_id', required: true, type: 'text', rule: 'must already exist as a reach', example: 'reach-x01' },
      { name: 'issued_at', required: true, type: 'timestamp', rule: 'ISO 8601 with a time zone, as printed on the warning', example: '2026-07-10T12:00:00+05:30' },
      { name: 'source', required: true, type: 'text', rule: 'required. Issuing agency and document, e.g. the warning bulletin number.', example: 'example-agency-bulletin-1' },
      { ...DATA_CLASS_COL },
    ],
    example: { unit_id: 'reach-x01', issued_at: '2026-07-10T12:00:00+05:30', source: 'example-agency-bulletin-1', data_class: 'public' },
  },
  components: {
    title: 'Index components',
    purpose: 'Values for the six composite-index components, per unit and date (0 to 100). A unit needs at least four components before it gets a published index.',
    columns: [
      { name: 'unit_id', required: true, type: 'text', rule: 'must already exist as a unit', example: 'ward-w1' },
      { name: 'component', required: true, type: 'choice', rule: 'service_access, hazard_exposure, environmental_quality, agricultural_stability, urban_environment or climate_vulnerability', example: 'service_access' },
      { name: 'value', required: true, type: 'number 0 to 100', rule: 'higher means more of the named quality. Hazard exposure and climate vulnerability are inverted automatically.', example: '62' },
      { name: 'source', required: true, type: 'text', rule: 'required. Name of the dataset or survey the value came from.', example: 'census-2021-example' },
      { name: 'data_date', required: true, type: 'date (YYYY-MM-DD)', rule: 'date the source data describes', example: '2026-07-01' },
      { ...DATA_CLASS_COL },
    ],
    example: { unit_id: 'ward-w1', component: 'service_access', value: '62', source: 'census-2021-example', data_date: '2026-07-01', data_class: 'public' },
  },
};

export const UPLOAD_KINDS = Object.keys(FORMAT_SPEC);
export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/** CSV template for a kind, built from the spec so it always matches what the server accepts. */
export function templateCsv(kind) {
  const spec = FORMAT_SPEC[kind];
  if (!spec) throw new Error(`no spec for ${kind}`);
  const names = spec.columns.map((c) => c.name);
  const line = (row) => names.map((n) => {
    const v = String(row[n] ?? '');
    return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(',');
  return `${names.join(',')}\n${line(spec.example)}\n`;
}

/**
 * Validates rows of one kind without storing anything. The upload path and the dry-run check both
 * call this, so a file that passes the check is the file that uploads.
 * unitIds: the set of unit ids that readings and components may refer to.
 */
export function checkRows(kind, rows, unitIds = new Set()) {
  return rows.map((row) => {
    if (kind === 'units') {
      if (!DATA_CLASSES.includes(row.data_class)) {
        return { line: row._line, ok: false, errors: [`Phase 0 guard: data_class "${row.data_class}" not permitted`], row };
      }
      const v = validateUnit(row);
      return { line: row._line, ok: v.ok, errors: v.errors, value: v.value, row };
    }
    if (kind === 'readings') {
      const v = validateReading(row, unitIds);
      return { line: row._line, ok: v.ok, errors: v.errors, value: v.value, row };
    }
    if (kind === 'components') {
      const v = validateComponent(row, unitIds);
      return { line: row._line, ok: v.ok, errors: v.errors, value: v.value, row };
    }
    if (kind === 'warnings') {
      const v = validateWarning(row, unitIds);
      return { line: row._line, ok: v.ok, errors: v.errors, value: v.value, row };
    }
    throw new Error(`unknown kind ${kind}`);
  });
}

// ---------- CAP 1.2 draft (shadow only) ----------
export const xmlEscape = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

const SEVERITY = { NORMAL: 'Minor', WATCH: 'Moderate', WARNING: 'Severe', EMERGENCY: 'Extreme' };

export function buildCap({ transition, unit, templates, lang = 'en', shadow = true, sender = 'NIRAPAD-PHASE0' }) {
  const tpl = templates?.[transition.to]?.[lang];
  if (!tpl) throw new Error(`no approved ${lang} template for ${transition.to}`);
  const text = tpl.split('{unit}').join(unit.name);
  const urgent = transition.to === 'WARNING' || transition.to === 'EMERGENCY';
  return `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>${xmlEscape(transition.id)}</identifier>
  <sender>${xmlEscape(sender)}</sender>
  <sent>${xmlEscape(transition.at)}</sent>
  <status>${shadow ? 'Test' : 'Actual'}</status>
  <msgType>Alert</msgType>
  <scope>Public</scope>
  <info>
    <language>${lang === 'hi' ? 'hi-IN' : 'en-IN'}</language>
    <category>Met</category>
    <event>${xmlEscape(transition.to)}</event>
    <urgency>${urgent ? 'Expected' : 'Future'}</urgency>
    <severity>${SEVERITY[transition.to]}</severity>
    <certainty>Possible</certainty>
    <headline>${xmlEscape(text)}</headline>
    <description>${xmlEscape(text)}</description>
    <area><areaDesc>${xmlEscape(unit.name)}</areaDesc></area>
    <parameter><valueName>NIRAPAD_SHADOW</valueName><value>${shadow ? 'true' : 'false'}</value></parameter>
  </info>
</alert>`;
}

// ---------- Replay metrics (section 7, validation policy) ----------
/**
 * alerts:   [{ at }]  WARNING or EMERGENCY transitions
 * warnings: [{ issued_at }]  reference official warnings
 * A warning is detected if an alert falls within [issued - hitBeforeH, issued + hitAfterH].
 * An alert is a false alarm if no warning is issued within faWindowH after it.
 */
export function replayMetrics(alerts, warnings, { hitBeforeH = 48, hitAfterH = 6, faWindowH = 24 } = {}) {
  const wts = warnings.map((w) => Date.parse(w.issued_at)).sort((a, b) => a - b);
  const al = alerts.map((a) => Date.parse(a.at)).sort((a, b) => a - b);
  let detected = 0;
  const leads = [];
  for (const w of wts) {
    const cand = al.filter((a) => a >= w - hitBeforeH * H && a <= w + hitAfterH * H);
    if (cand.length) {
      detected++;
      leads.push((w - Math.min(...cand)) / MIN);
    }
  }
  let falseAlarms = 0;
  for (const a of al) {
    if (!wts.some((w) => w >= a && w <= a + faWindowH * H)) falseAlarms++;
  }
  return {
    officialWarnings: wts.length,
    detected,
    POD: wts.length ? round(detected / wts.length, 2) : null,
    meanLeadMinutes: leads.length ? Math.round(leads.reduce((s, x) => s + x, 0) / leads.length) : null,
    alerts: al.length,
    falseAlarms,
    FAR: al.length ? round(falseAlarms / al.length, 2) : null,
  };
}
