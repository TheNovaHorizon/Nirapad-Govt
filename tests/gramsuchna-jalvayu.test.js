// GRAM-SUCHNA village profiles and aggregation privacy; JALVAYU-ANUMAN projection ranges. Pure functions. Not run here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as udbhav from '../services/api/udbhav.js';
import { villageProfile, aggregateFor, MIN_AGGREGATE } from '../services/api/gramsuchna.js';
import { climateFor } from '../services/api/jalvayu.js';

const VP_SPEC = {
  id: 'village_profiles', name: 'Village profiles', owner: 'test', licence: 'Open test data', classification: 'synthetic',
  columns: { unit_id: 'string', population: 'number', literacy_pct: 'number', health_facilities: 'number', safe_water_pct: 'number', road_access: 'string', electrified_pct: 'number', verification_status: 'string' },
  required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id', freshnessSlaHours: 24 * 90,
};
const CMIP_SPEC = {
  id: 'cmip6_downscaled', name: 'CMIP6', owner: 'test', licence: 'Open test data', classification: 'synthetic',
  columns: { unit_id: 'string', scenario: 'string', period: 'string', change_min: 'number', change_median: 'number', change_max: 'number', ensemble_members: 'integer' },
  required: ['unit_id', 'scenario', 'period', 'change_median'], key_columns: ['unit_id', 'scenario', 'period'], unit_column: 'unit_id',
};
const NOW = '2026-07-01T00:00:00Z';

function units(n) {
  const u = { 'block-x': { unit_id: 'block-x' } };
  for (let i = 1; i <= n; i++) u[`village-${i}`] = { unit_id: `village-${i}`, parent_id: 'block-x' };
  return u;
}
function publish(data, spec, csv, unitIds, at) {
  udbhav.registerDataset(data, spec, 'admin');
  const v = udbhav.createVersion(data, spec.id, csv, { uploadedBy: 's', unitIds, at });
  udbhav.publishVersion(data, v.id, 'change:1', at);
  return v;
}

test('a complete village profile is ok and reports completeness and verification', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: units(1) };
  publish(data, VP_SPEC,
    'unit_id,population,literacy_pct,health_facilities,safe_water_pct,road_access,electrified_pct,verification_status\nvillage-1,1200,70,2,90,yes,100,verified\n',
    new Set(['village-1']), '2026-06-30T00:00:00Z');
  const p = villageProfile(data, 'village-1', NOW);
  assert.equal(p.status, 'ok');
  assert.equal(p.completeness, 1);
  assert.equal(p.verification.verified, true);
  assert.equal(p.dataset.stale, false);
});

test('a village with a blank indicator is partial and names it', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: units(1) };
  publish(data, VP_SPEC, 'unit_id,population,literacy_pct,health_facilities,safe_water_pct,road_access,electrified_pct,verification_status\nvillage-1,1200,,2,90,yes,100,unverified\n', new Set(['village-1']), '2026-06-30T00:00:00Z');
  const p = villageProfile(data, 'village-1', NOW);
  assert.equal(p.status, 'partial');
  assert.deepEqual(p.missing, ['literacy_pct']);
});

test('aggregates below the minimum village count are suppressed, not published', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: units(3) };
  publish(data, VP_SPEC, 'unit_id,population,literacy_pct,health_facilities,safe_water_pct,road_access,electrified_pct,verification_status\nvillage-1,100,,,,,,unverified\nvillage-2,200,,,,,,unverified\nvillage-3,300,,,,,,unverified\n', new Set(['village-1', 'village-2', 'village-3']), '2026-06-30T00:00:00Z');
  const a = aggregateFor(data, 'block-x');
  assert.equal(a.status, 'suppressed');
  assert.equal(a.minimum, MIN_AGGREGATE);
});

test('aggregates above the minimum sum population and weight means by population', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: units(5) };
  const rows = ['unit_id,population,literacy_pct,health_facilities,safe_water_pct,road_access,electrified_pct,verification_status'];
  for (let i = 1; i <= 5; i++) rows.push(`village-${i},100,${60 + i},,,,,verified`);
  publish(data, VP_SPEC, rows.join('\n') + '\n', new Set(Array.from({ length: 5 }, (_, i) => `village-${i + 1}`)), '2026-06-30T00:00:00Z');
  const a = aggregateFor(data, 'block-x');
  assert.equal(a.status, 'ok');
  assert.equal(a.villages, 5);
  assert.equal(a.population, 500);
  assert.equal(a.literacy_pct, 63);
  assert.equal(a.verifiedShare, 1);
});

test('a village profile older than its freshness SLA is stale', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: units(1) };
  publish(data, VP_SPEC, 'unit_id,population,literacy_pct,health_facilities,safe_water_pct,road_access,electrified_pct,verification_status\nvillage-1,1,1,1,1,yes,1,unverified\n', new Set(['village-1']), '2025-01-01T00:00:00Z');
  assert.equal(villageProfile(data, 'village-1', NOW).status, 'stale');
});

test('JALVAYU-ANUMAN returns the projection range with its spread for one scenario and period', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [], units: { 'block-x': { unit_id: 'block-x' } } };
  publish(data, CMIP_SPEC, 'unit_id,scenario,period,change_min,change_median,change_max,ensemble_members\nblock-x,SSP2-4.5,2041-2060,6,15,30,8\n', new Set(['block-x']), '2026-06-30T00:00:00Z');
  const c = climateFor(data, 'block-x');
  assert.equal(c.status, 'ok');
  assert.deepEqual(c.projectedChangeDays, { min: 6, median: 15, max: 30, spread: 24 });
  assert.equal(c.score, 50);
  assert.equal(c.validated, false);
  assert.equal(climateFor(data, 'block-x', { scenario: 'SSP5-8.5' }).status, 'insufficient_data');
});
