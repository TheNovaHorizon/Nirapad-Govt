// SHAHR-SAANS: heat against rural reference, waterlogging, air quality with station uncertainty, partial and
// insufficient states, stale exclusion, and the composite components. Pure functions. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as udbhav from '../services/api/udbhav.js';
import { computeUrban } from '../services/api/shahr.js';

const AQ_SPEC = {
  id: 'air_quality', name: 'Air quality', owner: 'test', licence: 'Open test data', classification: 'synthetic',
  columns: { station_id: 'string', unit_id: 'string', observed_at: 'string', pm25: 'number' },
  required: ['station_id', 'unit_id', 'observed_at'], key_columns: ['station_id', 'observed_at'], unit_column: 'unit_id',
};
const NOW = '2026-07-01T06:00:00Z';
const o = (unit, t, value, metric) => ({ unit_id: unit, observed_at: t, metric, value });

function world(observations, units) {
  const data = {
    datasets: {}, datasetVersions: [], dependencies: [], events: [], jobs: [], indicators: {},
    units, observations,
    weights: { active: { version: 'v1', components: {} } },
  };
  udbhav.registerDataset(data, AQ_SPEC, 'admin');
  return data;
}

test('a ward hotter than its rural reference, flooding and polluted gives all three sub-scores', () => {
  const units = { ward: { unit_id: 'ward' }, rural: { unit_id: 'rural', is_rural: true } };
  const data = world([
    o('ward', '2026-06-25T00:00:00Z', 44, 'lst_c'), o('ward', '2026-06-30T00:00:00Z', 44, 'lst_c'),
    o('rural', '2026-06-25T00:00:00Z', 36, 'lst_c'), o('rural', '2026-06-30T00:00:00Z', 36, 'lst_c'),
    o('ward', '2026-06-20T00:00:00Z', 0.25, 'flood_extent_fraction'), o('ward', '2026-06-30T00:00:00Z', 0.25, 'flood_extent_fraction'),
  ], units);
  const v = udbhav.createVersion(data, 'air_quality',
    'station_id,unit_id,observed_at,pm25\ns1,ward,2026-06-30T05:00:00Z,30\ns2,ward,2026-06-30T05:00:00Z,30\n',
    { uploadedBy: 's', unitIds: new Set(['ward', 'rural']) });
  udbhav.publishVersion(data, v.id, 'change:1');
  const r = computeUrban(data, 'ward', NOW);
  // heat anomaly 8 C = bad 100; waterlogging 0.25 of 0.5 = bad 50; urban = 100 - mean(100, 50) = 100 - 75 = 25.
  assert.equal(r.heat.anomalyC, 8);
  assert.equal(r.components.urban_environment, 25);
  // air 30 of 60 = bad 50; environmental quality 50.
  assert.equal(r.components.environmental_quality, 50);
  assert.equal(r.status, 'ok');
  assert.equal(r.uncertainty.singleStation, false);
});

test('a single station is flagged as uncertainty, not hidden', () => {
  const data = world([], { ward: { unit_id: 'ward' } });
  const v = udbhav.createVersion(data, 'air_quality', 'station_id,unit_id,observed_at,pm25\ns1,ward,2026-06-30T05:00:00Z,30\n', { uploadedBy: 's', unitIds: new Set(['ward']) });
  udbhav.publishVersion(data, v.id, 'change:1');
  const r = computeUrban(data, 'ward', NOW);
  assert.equal(r.uncertainty.singleStation, true);
  assert.equal(r.status, 'partial');
  assert.ok(r.missing.some((m) => m.includes('heat')));
});

test('a stale flood series is excluded and named as missing', () => {
  const data = world([o('ward', '2026-05-01T00:00:00Z', 0.3, 'flood_extent_fraction')], { ward: { unit_id: 'ward' } });
  const r = computeUrban(data, 'ward', NOW);
  assert.equal(r.waterlogging.bad, null);
  assert.ok(r.missing.some((m) => m.includes('stale')));
  assert.equal(r.status, 'insufficient_data');
});
