// Universal geographical hierarchy (PDF section 3, slice G2.1). Pure functions, no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../services/api/geography.js';

function base() {
  const d = {};
  const state = geo.addUnit(d, { hierarchy: 'rural', level: 'state', name: 'Uttar Pradesh', code: '09', codeSystem: 'LGD', validFrom: '2001-01-01' });
  const district = geo.addUnit(d, { hierarchy: 'rural', level: 'district', name: 'Varanasi', code: '0', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: state.id });
  return { d, state, district };
}

test('a rural chain state to village is accepted and names are not identifiers', () => {
  const { d, district } = base();
  const block = geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'Pindra', code: '1', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: district.id });
  assert.equal(geo.resolveCode(d, 'LGD', '1', '2026-01-01').id, block.id);
  const twin = geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'Pindra', code: '2', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: district.id });
  assert.notEqual(twin.id, block.id, 'same name, different code, different unit');
});

test('a unit cannot sit under a level that does not come before it', () => {
  const { d, district } = base();
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'district', name: 'X', code: '9', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: district.id }), /cannot sit under/);
});

test('a child cannot start before its parent or outlive it', () => {
  const { d, district } = base();
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'A', code: '3', codeSystem: 'LGD', validFrom: '2000-01-01', parentId: district.id }), /before its parent/);
  geo.retireUnit(d, district.id, '2020-01-01');
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'B', code: '4', codeSystem: 'LGD', validFrom: '2010-01-01', parentId: district.id }), /end no later than its parent/);
});

test('the same official code cannot be live twice on overlapping dates', () => {
  const { d, state } = base();
  geo.addUnit(d, { hierarchy: 'rural', level: 'district', name: 'Mirzapur', code: '7', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: state.id });
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'district', name: 'Other', code: '7', codeSystem: 'LGD', validFrom: '2010-01-01', parentId: state.id }), /overlapping dates/);
});

test('retiring keeps history: the unit is still there and answers as-of queries correctly', () => {
  const { d, state, district } = base();
  geo.retireUnit(d, district.id, '2015-04-01');
  assert.equal(geo.unitsOn(d, '2014-12-31', 'rural').some((u) => u.id === district.id), true);
  assert.equal(geo.unitsOn(d, '2015-04-01', 'rural').some((u) => u.id === district.id), false);
  assert.equal(d.geography.units[district.id].validTo, '2015-04-01');
  assert.equal(state.validTo, null);
});

test('retiring a unit with a live child is refused until the child ends first', () => {
  const { d, district } = base();
  geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'A', code: '5', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: district.id });
  assert.throws(() => geo.retireUnit(d, district.id, '2016-01-01'), /must be retired first/);
});

test('an ambiguous or missing code is refused, never guessed', () => {
  const { d } = base();
  assert.throws(() => geo.resolveCode(d, 'LGD', 'NOPE', '2026-01-01'), /no unit/);
  assert.throws(() => geo.resolveCode(d, 'OTHER', '09', '2026-01-01'), /no unit/);
});

test('scope check: a village is inside its block and district, not the other way round', () => {
  const { d, state, district } = base();
  const block = geo.addUnit(d, { hierarchy: 'rural', level: 'subdistrict', name: 'Pindra', code: '1', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: district.id });
  const village = geo.addUnit(d, { hierarchy: 'rural', level: 'village', name: 'Rampur', code: '11', codeSystem: 'LGD', validFrom: '2001-01-01', parentId: block.id });
  assert.equal(geo.isWithinScope(d, village.id, district.id), true);
  assert.equal(geo.isWithinScope(d, village.id, state.id), true);
  assert.equal(geo.isWithinScope(d, district.id, village.id), false);
});

test('urban hierarchy uses its own levels: a ward sits under a ULB, not a village', () => {
  const d = {};
  const st = geo.addUnit(d, { hierarchy: 'urban', level: 'state', name: 'UP', code: '09', codeSystem: 'ULB', validFrom: '2001-01-01' });
  const dist = geo.addUnit(d, { hierarchy: 'urban', level: 'district', name: 'Varanasi', code: '0', codeSystem: 'ULB', validFrom: '2001-01-01', parentId: st.id });
  const ulb = geo.addUnit(d, { hierarchy: 'urban', level: 'urban_local_body', name: 'VMC', code: 'U1', codeSystem: 'ULB', validFrom: '2001-01-01', parentId: dist.id });
  geo.addUnit(d, { hierarchy: 'urban', level: 'ward', name: 'Ward 12', code: 'W12', codeSystem: 'ULB', validFrom: '2001-01-01', parentId: ulb.id });
  assert.throws(() => geo.addUnit(d, { hierarchy: 'urban', level: 'village', name: 'V', code: 'V', codeSystem: 'ULB', validFrom: '2001-01-01', parentId: ulb.id }), /not in the urban hierarchy/);
});

test('a crosswalk links units across a split without altering either unit', () => {
  const { d, district } = base();
  const newDist = geo.addUnit(d, { hierarchy: 'rural', level: 'district', name: 'Chandauli', code: '42', codeSystem: 'LGD', validFrom: '2011-01-01', parentId: district.parentId });
  const before = JSON.stringify(d.geography.units[district.id]);
  const entry = geo.addCrosswalk(d, { fromId: district.id, toId: newDist.id, kind: 'split', effectiveFrom: '2011-01-01' }, 'steward');
  assert.equal(entry.kind, 'split');
  assert.equal(JSON.stringify(d.geography.units[district.id]), before);
  assert.equal(geo.crosswalksFor(d, newDist.id).length, 1);
  assert.throws(() => geo.addCrosswalk(d, { fromId: district.id, toId: newDist.id, kind: 'guess', effectiveFrom: '2011-01-01' }), /kind must be/);
});

test('dates must be real ISO dates and validTo must follow validFrom', () => {
  const d = {};
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'state', name: 'S', code: '1', codeSystem: 'LGD', validFrom: '01/01/2001' }), /YYYY-MM-DD/);
  assert.throws(() => geo.addUnit(d, { hierarchy: 'rural', level: 'state', name: 'S', code: '1', codeSystem: 'LGD', validFrom: '2005-01-01', validTo: '2004-01-01' }), /after validFrom/);
});
