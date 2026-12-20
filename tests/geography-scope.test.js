// Upload scope checks (PDF section 3, slice G2.3). Pure: no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../services/api/geography.js';
import * as udbhav from '../services/api/udbhav.js';

const SPEC = {
  id: 'ward_readings', name: 'Ward readings', owner: 't', licence: 'test', classification: 'synthetic',
  columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id',
};

function hierarchy() {
  const d = {};
  geo.addUnit(d, { id: 's', hierarchy: 'urban', level: 'state', name: 'S', code: '09', codeSystem: 'C', validFrom: '2026-01-01' });
  geo.addUnit(d, { id: 'dist-a', hierarchy: 'urban', level: 'district', name: 'A', code: 'a', codeSystem: 'C', validFrom: '2026-01-01', parentId: 's' });
  geo.addUnit(d, { id: 'dist-b', hierarchy: 'urban', level: 'district', name: 'B', code: 'b', codeSystem: 'C', validFrom: '2026-01-01', parentId: 's' });
  geo.addUnit(d, { id: 'ward-a1', hierarchy: 'urban', level: 'ward', name: 'A1', code: 'a1', codeSystem: 'C', validFrom: '2026-01-01', parentId: 'dist-a' });
  geo.addUnit(d, { id: 'ward-b1', hierarchy: 'urban', level: 'ward', name: 'B1', code: 'b1', codeSystem: 'C', validFrom: '2026-01-01', parentId: 'dist-b' });
  return d;
}

test('a district scope contains its wards and not another district\'s wards', () => {
  const d = hierarchy();
  const inA = geo.unitsWithin(d, 'dist-a');
  assert.ok(inA.has('dist-a') && inA.has('ward-a1'));
  assert.ok(!inA.has('ward-b1') && !inA.has('dist-b'));
});

test('a row outside the declared scope is quarantined as OUT_OF_SCOPE, not UNKNOWN_UNIT', () => {
  const d = hierarchy();
  const scopeIds = geo.unitsWithin(d, 'dist-a');
  const known = new Set(['ward-a1', 'ward-b1']);
  const csv = 'unit_id,value\nward-a1,1\nward-b1,2\n';
  const { accepted, quarantine } = udbhav.validateUpload({ csvText: csv, spec: SPEC, unitIds: known, scopeIds });
  assert.deepEqual(accepted.map((r) => r.unit_id), ['ward-a1']);
  assert.equal(quarantine[0].reasons[0].code, 'OUT_OF_SCOPE');
  assert.equal(quarantine[0].reasons[0].detail, 'ward-b1');
});

test('without a scope, the old rule still applies: an unknown unit is UNKNOWN_UNIT', () => {
  const known = new Set(['ward-a1']);
  const { quarantine } = udbhav.validateUpload({ csvText: 'unit_id,value\nghost,1\n', spec: SPEC, unitIds: known, scopeIds: null });
  assert.equal(quarantine[0].reasons[0].code, 'UNKNOWN_UNIT');
});

test('a scope unit that does not exist is refused', () => {
  assert.throws(() => geo.unitsWithin(hierarchy(), 'no-such-unit'), /does not exist/);
});
