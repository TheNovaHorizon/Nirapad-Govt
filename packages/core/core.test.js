import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as core from './index.js';

const cfg = {
  thresholds: { WATCH: 70, WARNING: 71, EMERGENCY: 72 },
  hysteresisM: 0.1,
  dwellUpMinutes: 60,
  dwellDownMinutes: 180,
};
const weights = {
  version: 'test',
  components: { service_access: 1 / 6, hazard_exposure: 1 / 6, environmental_quality: 1 / 6, agricultural_stability: 1 / 6, urban_environment: 1 / 6, climate_vulnerability: 1 / 6 },
};
const hourly = (vals, start = '2026-07-01T00:00:00Z') =>
  vals.map((v, i) => ({ observed_at: new Date(Date.parse(start) + i * 3600e3).toISOString(), stage_m: v }));

test('stage below watch stays NORMAL with no transitions', () => {
  const r = core.runSeries('r1', hourly([69, 69.5, 69.9]), cfg);
  assert.equal(r.transitions.length, 0);
  assert.equal(r.finalState.level, 'NORMAL');
});

test('escalation requires dwell time; a single spike does not alert', () => {
  const r = core.runSeries('r1', hourly([70.5, 69, 69, 69]), cfg);
  assert.equal(r.transitions.length, 0, 'one hour above threshold is below the 60 min dwell');
});

test('sustained rise escalates after dwell and records an idempotent transition id', () => {
  const r = core.runSeries('r1', hourly([70.5, 70.5, 70.5, 70.5]), cfg);
  assert.equal(r.transitions.length, 1);
  assert.equal(r.transitions[0].to, 'WATCH');
  assert.equal(r.transitions[0].id, 'r1:NORMAL>WATCH:2026-07-01T01:00:00.000Z');
});

test('hysteresis: dropping just below the threshold does not de-escalate', () => {
  // Enter WATCH, then fall to 69.95: below 70 but not below 70 - 0.1 = 69.9
  const vals = [70.5, 70.5, 70.5, 70.5, 69.95, 69.95, 69.95, 69.95, 69.95, 69.95, 69.95, 69.95];
  const r = core.runSeries('r1', hourly(vals), cfg);
  assert.equal(r.finalState.level, 'WATCH');
});

test('de-escalation needs the stage below threshold minus hysteresis for the full dwell', () => {
  const up = [70.5, 70.5, 70.5, 70.5];
  const down = Array(5).fill(69.0); // 5 hours, dwell down is 3 hours
  const r = core.runSeries('r1', hourly([...up, ...down]), cfg);
  assert.equal(r.finalState.level, 'NORMAL');
  assert.equal(r.transitions.at(-1).from, 'WATCH');
});

test('missing stage is stale and does not change state', () => {
  const r = core.runSeries('r1', hourly([70.5, 70.5, 70.5, null, 70.5]), cfg);
  assert.equal(r.staleSteps, 1);
  assert.equal(r.transitions.length, 1);
});

test('missing-data rule: fewer than four components -> insufficient data with list', () => {
  const idx = core.computeIndex({ service_access: 50, hazard_exposure: 40, environmental_quality: 60 }, weights);
  assert.equal(idx.status, 'insufficient_data');
  assert.equal(idx.value, null);
  assert.deepEqual(idx.missing, ['agricultural_stability', 'urban_environment', 'climate_vulnerability']);
});

test('four components publish as partial with renormalised weights and named gaps', () => {
  const idx = core.computeIndex(
    { service_access: 80, hazard_exposure: 20, environmental_quality: 60, agricultural_stability: 40 },
    weights,
  );
  assert.equal(idx.status, 'partial');
  assert.deepEqual(idx.missing, ['urban_environment', 'climate_vulnerability']);
  // hazard is inverted (80), others as given: (80+80+60+40)/4 = 65
  assert.equal(idx.value, 65);
});

test('complete index inverts hazard and climate vulnerability', () => {
  const idx = core.computeIndex(
    { service_access: 100, hazard_exposure: 100, environmental_quality: 100, agricultural_stability: 100, urban_environment: 100, climate_vulnerability: 100 },
    weights,
  );
  assert.equal(idx.status, 'complete');
  assert.equal(idx.value, 66.7); // (100+0+100+100+100+0)/6
});

test('weights must sum to one and cover all components', () => {
  assert.ok(core.validateWeights({ version: 'x', components: { ...weights.components, service_access: 0.5 } }).length > 0);
  assert.deepEqual(core.validateWeights(weights), []);
});

test('Phase 0 guard rejects restricted data classes', () => {
  assert.throws(() => core.assertPhase0Class('restricted'), core.GuardError);
  assert.doesNotThrow(() => core.assertPhase0Class('synthetic'));
  const v = core.validateReading({ unit_id: 'a', observed_at: '2026-07-01T00:00:00Z', stage_m: '70', data_class: 'restricted' }, new Set(['a']));
  assert.equal(v.ok, false);
  assert.match(v.errors[0], /Phase 0 guard/);
});

test('reading validation catches bad timestamps, unknown units and non-numeric stages', () => {
  const ids = new Set(['a']);
  assert.equal(core.validateReading({ unit_id: 'zz', observed_at: 'nope', stage_m: 'x', data_class: 'public' }, ids).errors.length, 3);
});

test('CSV parser handles quoted commas, escaped quotes and CRLF', () => {
  const { headers, rows } = core.parseCsv('a,b\r\n"x, y","say ""hi"""\r\n1,2\r\n');
  assert.deepEqual(headers, ['a', 'b']);
  assert.equal(rows[0].a, 'x, y');
  assert.equal(rows[0].b, 'say "hi"');
  assert.equal(rows[1].b, '2');
});

test('CAP draft is escaped, marked as Test and carries the shadow parameter', () => {
  const xml = core.buildCap({
    transition: { id: 'u:NORMAL>WARNING:t', to: 'WARNING', at: '2026-07-01T00:00:00Z', stage: 71.3 },
    unit: { name: 'Reach & "A"' },
    templates: { WARNING: { en: 'Warning at {unit}.' } },
  });
  assert.match(xml, /<status>Test<\/status>/);
  assert.match(xml, /Reach &amp; &quot;A&quot;/);
  assert.match(xml, /NIRAPAD_SHADOW<\/valueName><value>true/);
});

test('CAP refuses to build without an approved template', () => {
  assert.throws(() => core.buildCap({ transition: { id: 'x', to: 'WATCH', at: 't' }, unit: { name: 'a' }, templates: {} }));
});

test('replay metrics: detection, lead time and false alarms', () => {
  const warnings = [{ issued_at: '2026-07-02T00:00:00Z' }];
  const alerts = [{ at: '2026-07-01T12:00:00Z' }, { at: '2026-07-10T00:00:00Z' }];
  const m = core.replayMetrics(alerts, warnings);
  assert.equal(m.officialWarnings, 1);
  assert.equal(m.detected, 1);
  assert.equal(m.POD, 1);
  assert.equal(m.meanLeadMinutes, 720);
  assert.equal(m.falseAlarms, 1);
  assert.equal(m.FAR, 0.5);
});

test('every upload template passes its own validator', () => {
  // Each template's example refers to one of these units.
  const unitIds = new Set(['reach-x01', 'ward-w1']);
  for (const kind of core.UPLOAD_KINDS) {
    const csv = core.templateCsv(kind);
    const { headers, rows } = core.parseCsv(csv);
    assert.deepEqual(headers, core.FORMAT_SPEC[kind].columns.map((c) => c.name), kind);
    assert.equal(rows.length, 1, kind);
    const [res] = core.checkRows(kind, rows, unitIds);
    assert.equal(res.ok, true, `${kind} template: ${res.errors.join('; ')}`);
  }
});

test('templates quote values that contain commas', () => {
  const text = core.templateCsv('units');
  assert.ok(text.startsWith('unit_id,name,kind,district,watch_m,warning_m,emergency_m,population,lat,lon,data_class\n'));
  const quoted = core.templateCsv('components');
  assert.ok(quoted.includes('census-2021-example'));
});

test('checkRows refuses restricted classes for every kind, with the Phase 0 guard message', () => {
  const row = { _line: 2, unit_id: 'reach-x01', observed_at: '2026-07-01T00:00:00Z', stage_m: '70', data_class: 'restricted' };
  const [res] = core.checkRows('readings', [row], new Set(['reach-x01']));
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('Phase 0 guard')));
});

test('unit coordinates are optional, numeric and in range; a pair is required', () => {
  const base = { unit_id: 'ward-geo', name: 'Geo', kind: 'ward', district: 'd', data_class: 'public' };
  assert.equal(core.validateUnit({ ...base }).value.lat, null);
  assert.equal(core.validateUnit({ ...base, lat: '25.3', lon: '83.0' }).value.lon, 83);
  assert.ok(core.validateUnit({ ...base, lat: '91', lon: '0' }).errors.some((e) => e.includes('lat must be')));
  assert.ok(core.validateUnit({ ...base, lat: '25', lon: '' }).errors.some((e) => e.includes('given together')));
});

test('warnings need a valid time, a source and an allowed class', () => {
  const r = core.validateWarning({ unit_id: 'reach-x01', issued_at: 'soon', source: '', data_class: 'public' }, new Set(['reach-x01']));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('issued_at')));
  assert.ok(r.errors.some((e) => e.includes('source')));
  assert.equal(core.validateWarning({ unit_id: 'reach-x01', issued_at: '2026-07-10T12:00:00+05:30', source: 'b1', data_class: 'public' }, new Set(['reach-x01'])).value.issued_at, '2026-07-10T06:30:00.000Z');
});
