// Migration of monitored units into the hierarchy (slice G2.2). Pure planner, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../services/api/geography.js';

test('wards and villages go under a local state and district; reaches are left out with a reason', () => {
  const units = {
    'ward-w1': { unit_id: 'ward-w1', name: 'Ward W1', kind: 'ward', district: 'Pilot Varanasi' },
    'vil-1': { unit_id: 'vil-1', name: 'Village 1', kind: 'village', district: 'Pilot Varanasi' },
    'reach-s01': { unit_id: 'reach-s01', name: 'Reach S-01', kind: 'reach', district: 'Pilot Varanasi' },
  };
  const plan = geo.planUnitMigration(units);
  assert.deepEqual(plan.skipped.map((s) => s.unit_id), ['reach-s01']);
  assert.match(plan.skipped[0].reason, /not an administrative unit/);
  const d = {};
  const ids = geo.applyUnitMigration(d, plan.records, 'test');
  assert.ok(ids.includes('ward-w1') && ids.includes('vil-1'));
  assert.equal(d.geography.units['ward-w1'].parentId, 'district:urban:pilot-varanasi');
  assert.equal(d.geography.units['vil-1'].parentId, 'district:rural:pilot-varanasi');
  assert.equal(d.geography.units['ward-w1'].codeSystem, geo.LOCAL_CODE_SYSTEM.urban, 'codes are labelled local');
  assert.equal(geo.ancestorsOf(d, 'ward-w1').at(-1).level, 'state', 'every migrated unit reaches a state');
});

test('the planner is deterministic: the same units give the same records', () => {
  const units = { 'vil-1': { unit_id: 'vil-1', name: 'V', kind: 'village', district: 'A' }, 'vil-2': { unit_id: 'vil-2', name: 'W', kind: 'village', district: 'B' } };
  assert.deepEqual(geo.planUnitMigration(units).records, geo.planUnitMigration(units).records);
});

test('a partial failure reports which records were already added, so the caller can undo them', () => {
  const d = {};
  const bad = [
    { id: 'state:rural:local', hierarchy: 'rural', level: 'state', name: 'S', code: 'local-state', codeSystem: geo.LOCAL_CODE_SYSTEM.rural, validFrom: '2026-01-01' },
    { id: 'x', hierarchy: 'rural', level: 'village', name: 'X', code: 'x', codeSystem: geo.LOCAL_CODE_SYSTEM.rural, validFrom: '2026-01-01', parentId: 'missing' },
  ];
  try {
    geo.applyUnitMigration(d, bad, 'test');
    assert.fail('expected a refusal');
  } catch (err) {
    assert.deepEqual(err.addedBeforeFailure, ['state:rural:local']);
  }
});
