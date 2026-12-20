import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateThresholds, monitoredAreas, MAX_STAGE_M } from '../services/api/monitored.js';

test('thresholds that rise WATCH < WARNING < EMERGENCY are accepted', () => {
  assert.deepEqual(validateThresholds({ WATCH: 70.5, WARNING: 71.2, EMERGENCY: 71.8 }), []);
});

test('thresholds that are not ordered are refused', () => {
  const p = validateThresholds({ WATCH: 71, WARNING: 70, EMERGENCY: 72 });
  assert.ok(p.some((x) => x.includes('levels must rise')));
});

test('equal levels are refused, because a level must be strictly higher', () => {
  assert.ok(validateThresholds({ WATCH: 70, WARNING: 70, EMERGENCY: 71 }).length > 0);
});

test('non-numeric, negative, too-high and NaN values are refused', () => {
  assert.ok(validateThresholds({ WATCH: '70', WARNING: 71, EMERGENCY: 72 }).some((x) => x.includes('WATCH must be a number')));
  assert.ok(validateThresholds({ WATCH: -1, WARNING: 71, EMERGENCY: 72 }).some((x) => x.includes('between 0 and')));
  assert.ok(validateThresholds({ WATCH: 1, WARNING: 2, EMERGENCY: MAX_STAGE_M + 1 }).some((x) => x.includes('EMERGENCY')));
  assert.ok(validateThresholds({ WATCH: NaN, WARNING: 2, EMERGENCY: 3 }).some((x) => x.includes('WATCH must be a number')));
});

test('unknown levels and non-object input are refused', () => {
  assert.ok(validateThresholds({ WATCH: 1, WARNING: 2, EMERGENCY: 3, MINOR: 0.5 }).some((x) => x.includes('unknown threshold level')));
  assert.ok(validateThresholds(null).length > 0);
  assert.ok(validateThresholds([1, 2, 3]).length > 0);
});

test('monitoredAreas lists only reaches in scope, with defaults and an overridden flag', () => {
  const defaults = { WATCH: 70.5, WARNING: 71.2, EMERGENCY: 71.8 };
  const data = {
    units: {
      r1: { unit_id: 'r1', kind: 'reach', name: 'Ganga A', district: 'varanasi' },
      r2: { unit_id: 'r2', kind: 'reach', name: 'Ganga B', district: 'varanasi', thresholds: { WATCH: 70, WARNING: 71, EMERGENCY: 72 }, updatedAt: 't' },
      r3: { unit_id: 'r3', kind: 'reach', name: 'Other', district: 'elsewhere' },
      v1: { unit_id: 'v1', kind: 'village', name: 'Not a reach', district: 'varanasi' },
    },
  };
  const areas = monitoredAreas(data, defaults, (u) => u.district === 'varanasi');
  assert.deepEqual(areas.map((a) => a.unit_id), ['r1', 'r2']);
  assert.equal(areas[0].overridden, false);
  assert.deepEqual(areas[0].thresholds, defaults);
  assert.equal(areas[1].overridden, true);
  assert.equal(areas[1].thresholds.EMERGENCY, 72);
});
