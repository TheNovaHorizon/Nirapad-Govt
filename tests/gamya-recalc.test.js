// GAMYA, SUCHAKANK missing-data rule, and dependency-driven recalculation. Pure functions, no server. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as udbhav from '../services/api/udbhav.js';
import { computeGap } from '../services/api/gamya.js';
import { runForPublished, recomputeForActive } from '../services/api/recalc.js';

const FAC_SPEC = {
  id: 'facilities',
  name: 'Facilities',
  owner: 'test',
  licence: 'Open test data',
  classification: 'synthetic',
  columns: { facility_id: 'string', unit_id: 'string', facility_type: 'string', capacity: 'number', verification_status: 'string' },
  required: ['facility_id', 'unit_id', 'facility_type'],
  key_columns: ['facility_id'],
  unit_column: 'unit_id',
};

function world() {
  const data = {
    datasets: {},
    datasetVersions: [],
    dependencies: [],
    events: [],
    jobs: [],
    indicators: {},
    units: {
      'ward-a': { unit_id: 'ward-a', population: 10000 },
      'ward-nopop': { unit_id: 'ward-nopop', population: null },
    },
    weights: { active: { version: 'v1', components: { service_access: 0.2, hazard_exposure: 0.2, environmental_quality: 0.15, agricultural_stability: 0.15, urban_environment: 0.15, climate_vulnerability: 0.15 } } },
  };
  udbhav.registerDataset(data, FAC_SPEC, 'admin');
  udbhav.addDependency(data, 'facilities', 'GAMYA', 'input');
  return data;
}

const FAC_V1 = [
  'facility_id,unit_id,facility_type,capacity,verification_status',
  'f1,ward-a,health,10,verified',
  'f2,ward-a,health,0,unverified',
  'f3,ward-nopop,health,5,verified',
].join('\n');

test('service access is capacity per 1,000 against the target, capped at 100', () => {
  const data = world();
  const v = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  udbhav.publishVersion(data, v.id, 'change:1');
  const gap = computeGap(data, 'ward-a');
  assert.equal(gap.status, 'ok');
  // 10 slots over 10,000 people = 1.0 per 1,000; target 2.0; ratio 0.5; score 50.
  assert.equal(gap.components.service_access, 50);
  assert.equal(gap.byType.health.per1000, 1);
  assert.equal(gap.targetsApproved, false);
  assert.equal(gap.verifiedShare, 0.5);
});

test('a unit without population shows insufficient data and names the missing input', () => {
  const data = world();
  const v = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  udbhav.publishVersion(data, v.id, 'change:1');
  const gap = computeGap(data, 'ward-nopop');
  assert.equal(gap.status, 'insufficient_data');
  assert.deepEqual(gap.missing, ['population']);
});

test('SUCHAKANK shows insufficient data with one component (fewer than four)', () => {
  const data = world();
  const v = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  const { event } = udbhav.publishVersion(data, v.id, 'change:1');
  const jobs = runForPublished(data, event, '2026-07-01T00:00:00Z');
  assert.equal(jobs.find((j) => j.subsystem === 'GAMYA').status, 'completed');
  assert.equal(data.indicators['ward-a'].SUCHAKANK.status, 'insufficient_data');
  assert.deepEqual(data.indicators['ward-a'].SUCHAKANK.missing.sort(), ['agricultural_stability', 'climate_vulnerability', 'environmental_quality', 'hazard_exposure', 'urban_environment']);
});

test('re-running a completed publish does not repeat the job', () => {
  const data = world();
  const v = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  const { event } = udbhav.publishVersion(data, v.id, 'change:1');
  runForPublished(data, event, '2026-07-01T00:00:00Z');
  const again = runForPublished(data, event, '2026-07-01T00:01:00Z');
  assert.equal(again[0].skipped, true);
  assert.equal(data.jobs.filter((j) => j.subsystem === 'GAMYA').length, 1);
});

test('subsystems with no handler are recorded as not_implemented, never as completed', () => {
  const data = world();
  udbhav.addDependency(data, 'facilities', 'PRATIVEDAN', 'input');
  const v = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  const { event } = udbhav.publishVersion(data, v.id, 'change:1');
  const jobs = runForPublished(data, event, '2026-07-01T00:00:00Z');
  assert.equal(jobs.find((j) => j.subsystem === 'PRATIVEDAN').status, 'not_implemented');
});

test('rollback recomputes from the restored version and the index changes with it', () => {
  const data = world();
  const v1 = udbhav.createVersion(data, 'facilities', FAC_V1, { uploadedBy: 's', unitIds: new Set(['ward-a', 'ward-nopop']) });
  const { event: e1 } = udbhav.publishVersion(data, v1.id, 'change:1');
  runForPublished(data, e1, '2026-07-01T00:00:00Z');
  assert.equal(computeGap(data, 'ward-a').components.service_access, 50);
  const v2 = udbhav.createVersion(data, 'facilities', 'facility_id,unit_id,facility_type,capacity,verification_status\nf9,ward-a,health,20,verified\n', { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  const { event: e2 } = udbhav.publishVersion(data, v2.id, 'change:2');
  runForPublished(data, e2, '2026-07-02T00:00:00Z');
  assert.equal(data.indicators['ward-a'].GAMYA.components.service_access, 100);
  udbhav.rollbackTo(data, 'facilities', 1);
  const jobs = recomputeForActive(data, 'facilities', '2026-07-03T00:00:00Z');
  assert.equal(jobs.find((j) => j.subsystem === 'GAMYA').status, 'completed');
  assert.equal(data.indicators['ward-a'].GAMYA.components.service_access, 50);
});
