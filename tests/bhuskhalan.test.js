// BHUSKHALAN-NIGRANI landslide susceptibility: class cut-offs, partial states, insufficient data. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as udbhav from '../services/api/udbhav.js';
import { computeSusceptibility, classOf } from '../services/api/bhuskhalan.js';

const TERRAIN_SPEC = {
  id: 'terrain',
  name: 'Terrain',
  owner: 'test',
  licence: 'Open test data',
  classification: 'synthetic',
  columns: { unit_id: 'string', slope_deg: 'number', lithology_class: 'string' },
  required: ['unit_id', 'slope_deg'],
  key_columns: ['unit_id'],
  unit_column: 'unit_id',
};
const NOW = '2026-07-01T06:00:00Z';

function world(readings = []) {
  const data = {
    datasets: {}, datasetVersions: [], dependencies: [], events: [], jobs: [], indicators: {},
    units: { 'slope-a': { unit_id: 'slope-a' } },
    readings,
  };
  udbhav.registerDataset(data, TERRAIN_SPEC, 'admin');
  const v = udbhav.createVersion(data, 'terrain', 'unit_id,slope_deg,lithology_class\nslope-a,30,schist\n', { uploadedBy: 's', unitIds: new Set(['slope-a']) });
  udbhav.publishVersion(data, v.id, 'change:1');
  return data;
}

test('classes follow the cut-offs', () => {
  assert.equal(classOf(80), 'HIGH');
  assert.equal(classOf(50), 'MODERATE');
  assert.equal(classOf(10), 'LOW');
});

test('slope plus fresh 72-hour rainfall gives a class and is marked as not a forecast', () => {
  const data = world([
    { unit_id: 'slope-a', observed_at: '2026-07-01T05:00:00Z', rainfall_mm: 200 },
  ]);
  const r = computeSusceptibility(data, 'slope-a', NOW);
  // slope 30 deg: (30-10)/(35-10)=80; rain 200/250=80; mean 80 -> HIGH
  assert.equal(r.status, 'ok');
  assert.equal(r.score, 80);
  assert.equal(r.susceptibility, 'HIGH');
  assert.equal(r.notAForecast, true);
  assert.equal(r.validated, false);
});

test('stale rainfall leaves a partial result with slope only and names what is missing', () => {
  const data = world([
    { unit_id: 'slope-a', observed_at: '2026-06-29T00:00:00Z', rainfall_mm: 300 },
  ]);
  const r = computeSusceptibility(data, 'slope-a', NOW);
  assert.equal(r.status, 'partial');
  assert.equal(r.score, 80);
  assert.ok(r.missing.some((m) => m.includes('rainfall')));
});

test('no terrain dataset or no slope for the unit gives insufficient data', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: { 'slope-a': { unit_id: 'slope-a' } }, readings: [] };
  assert.equal(computeSusceptibility(data, 'slope-a', NOW).status, 'insufficient_data');
  assert.equal(computeSusceptibility(world(), 'ghost', NOW).status, 'insufficient_data');
});
