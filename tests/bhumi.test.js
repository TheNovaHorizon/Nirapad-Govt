// BHUMI-NETRA: NDVI and EVI anomaly, classes, insufficient and stale states, land-use change. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as udbhav from '../services/api/udbhav.js';
import { computeAgriculture, ndviClass, stabilityScore } from '../services/api/bhumi.js';

const LC_SPEC = {
  id: 'landcover', name: 'Land cover', owner: 'test', licence: 'Open test data', classification: 'synthetic',
  columns: { unit_id: 'string', land_class: 'string' }, required: ['unit_id', 'land_class'],
  key_columns: ['unit_id'], unit_column: 'unit_id',
};
const NOW = '2026-07-01T06:00:00Z';
const obs = (unit, t, value, metric = 'ndvi_mean') => ({ unit_id: unit, observed_at: t, metric, value });
const BASE = [
  obs('field-a', '2026-06-01T00:00:00Z', 0.6), obs('field-a', '2026-06-06T00:00:00Z', 0.62),
  obs('field-a', '2026-06-11T00:00:00Z', 0.58), obs('field-a', '2026-06-16T00:00:00Z', 0.6),
];
const EVI_BASE = [
  obs('field-a', '2026-06-01T00:00:00Z', 0.4, 'evi_mean'), obs('field-a', '2026-06-06T00:00:00Z', 0.41, 'evi_mean'),
  obs('field-a', '2026-06-11T00:00:00Z', 0.39, 'evi_mean'), obs('field-a', '2026-06-16T00:00:00Z', 0.4, 'evi_mean'),
];

function world(observations) {
  const data = {
    datasets: {}, datasetVersions: [], dependencies: [], events: [], jobs: [], indicators: {},
    units: { 'field-a': { unit_id: 'field-a' } },
    observations,
    weights: { active: { version: 'v1', components: {} } },
  };
  udbhav.registerDataset(data, LC_SPEC, 'admin');
  return data;
}
function publishLandcover(data, csv) {
  const v = udbhav.createVersion(data, 'landcover', csv, { uploadedBy: 's', unitIds: new Set(['field-a']) });
  udbhav.publishVersion(data, v.id, 'change:' + v.number);
}

test('NDVI classes follow the z-score cut-offs', () => {
  assert.equal(ndviClass(-3), 'STRESS_LOW');
  assert.equal(ndviClass(0.5), 'NORMAL');
  assert.equal(ndviClass(2.5), 'HIGH_VIGOUR');
});

test('a sharp NDVI drop with EVI present is flagged and the result is ok', () => {
  const data = world([...BASE, ...EVI_BASE, obs('field-a', '2026-06-28T00:00:00Z', 0.3), obs('field-a', '2026-06-28T00:00:00Z', 0.25, 'evi_mean')]);
  publishLandcover(data, 'unit_id,land_class\nfield-a,cropland\n');
  publishLandcover(data, 'unit_id,land_class\nfield-a,cropland\n');
  const r = computeAgriculture(data, 'field-a', NOW);
  assert.equal(r.ndvi.class, 'STRESS_LOW');
  assert.ok(r.evi);
  assert.equal(r.status, 'ok');
  assert.ok(stabilityScore(r) < 20);
});

test('without EVI observations the result is partial and says EVI is missing', () => {
  const data = world([...BASE, obs('field-a', '2026-06-28T00:00:00Z', 0.3)]);
  const r = computeAgriculture(data, 'field-a', NOW);
  assert.equal(r.status, 'partial');
  assert.equal(r.evi, null);
  assert.ok(r.missing.some((m) => m.includes('EVI')));
});

test('fewer than four NDVI observations is insufficient data', () => {
  const data = world([obs('field-a', '2026-06-01T00:00:00Z', 0.6), obs('field-a', '2026-06-06T00:00:00Z', 0.6)]);
  const r = computeAgriculture(data, 'field-a', NOW);
  assert.equal(r.status, 'insufficient_data');
  assert.equal(stabilityScore(r), null);
});

test('an old latest NDVI observation is stale and gives no stability score', () => {
  const old = [
    obs('field-a', '2026-04-01T00:00:00Z', 0.6), obs('field-a', '2026-04-06T00:00:00Z', 0.6),
    obs('field-a', '2026-04-11T00:00:00Z', 0.6), obs('field-a', '2026-04-16T00:00:00Z', 0.6),
  ];
  const r = computeAgriculture(world(old), 'field-a', NOW);
  assert.equal(r.status, 'stale');
  assert.equal(stabilityScore(r), null);
});

test('land-use change is detected between the previous and current landcover versions', () => {
  const data = world([...BASE, ...EVI_BASE, obs('field-a', '2026-06-28T00:00:00Z', 0.6), obs('field-a', '2026-06-28T00:00:00Z', 0.4, 'evi_mean')]);
  publishLandcover(data, 'unit_id,land_class\nfield-a,cropland\n');
  publishLandcover(data, 'unit_id,land_class\nfield-a,built_up\n');
  const r = computeAgriculture(data, 'field-a', NOW);
  assert.equal(r.landcover.changed, true);
  assert.equal(r.landcover.from, 'cropland');
  assert.equal(r.landcover.to, 'built_up');
  assert.equal(r.status, 'ok');
});
