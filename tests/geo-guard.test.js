// Central geographic authorization (audit finding 3): a district-scoped account cannot see or act on another district.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSeeDistrict, unitInScope, alertInScope, requireUnitScope } from '../services/api/geo-guard.js';

const data = { units: { 'ward-a1': { district: 'dist-a' }, 'ward-b1': { district: 'dist-b' } } };
const national = { email: 'n@x', role: 'domain_admin', geoScope: '*' };
const districtA = { email: 'a@x', role: 'domain_admin', geoScope: 'dist-a' };
const citizen = { email: 'c@x', role: 'citizen', geoScope: 'none' };
const httpErr = (s, m) => Object.assign(new Error(m), { status: s });

test('national scope sees every district; a district scope sees only its own', () => {
  assert.equal(canSeeDistrict(national, 'dist-b'), true);
  assert.equal(canSeeDistrict(districtA, 'dist-a'), true);
  assert.equal(canSeeDistrict(districtA, 'dist-b'), false);
});

test('a missing user, a missing district or a non-scope value is refused', () => {
  assert.equal(canSeeDistrict(undefined, 'dist-a'), false);
  assert.equal(canSeeDistrict(districtA, undefined), false);
  assert.equal(canSeeDistrict(citizen, 'dist-a'), false);
});

test('a unit is in scope only when it exists and its district is allowed', () => {
  assert.equal(unitInScope(data, districtA, 'ward-a1'), true);
  assert.equal(unitInScope(data, districtA, 'ward-b1'), false, 'another district');
  assert.equal(unitInScope(data, districtA, 'ghost'), false, 'unknown unit');
});

test('an alert is judged by its own district when it has one, otherwise by its unit', () => {
  assert.equal(alertInScope(data, districtA, { district: 'dist-a', unitId: 'ward-b1' }), true);
  assert.equal(alertInScope(data, districtA, { district: 'dist-b', unitId: 'ward-a1' }), false);
  assert.equal(alertInScope(data, districtA, { unitId: 'ward-b1' }), false);
  assert.equal(alertInScope(data, districtA, null), false);
});

test('out-of-scope units are reported as not found, not forbidden', () => {
  assert.throws(() => requireUnitScope(data, districtA, 'ward-b1', httpErr), (e) => e.status === 404);
  assert.doesNotThrow(() => requireUnitScope(data, national, 'ward-b1', httpErr));
});
