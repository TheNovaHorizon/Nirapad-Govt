// Dashboards at every geographic level (G13): national roots, drill-down, coverage and boundaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUnit } from '../services/api/geography.js';
import { setBoundary } from '../services/api/boundaries.js';
import { nationalView, geographyView } from '../services/api/dashboards.js';

const SQUARE = { type: 'Polygon', coordinates: [[[77, 28], [78, 28], [78, 29], [77, 29], [77, 28]]] };
const AT = '2026-06-01';

function world() {
  const data = { units: {}, geography: { units: {}, crosswalks: [] } };
  const state = addUnit(data, { hierarchy: 'rural', level: 'state', name: 'State A', code: '09', codeSystem: 'LGD', validFrom: '2020-01-01' }, 'test').id;
  const district = addUnit(data, { hierarchy: 'rural', level: 'district', name: 'District X', code: '901', codeSystem: 'LGD', validFrom: '2020-01-01', parentId: state }, 'test').id;
  const block = addUnit(data, { hierarchy: 'rural', level: 'block', name: 'Block 1', code: '90101', codeSystem: 'LGD', validFrom: '2020-01-01', parentId: district }, 'test').id;
  const village = addUnit(data, { hierarchy: 'rural', level: 'village', name: 'Village V', code: '9010101', codeSystem: 'LGD', validFrom: '2020-01-01', parentId: block }, 'test').id;
  // A unit that ends before the date asked for: it must not appear.
  addUnit(data, { hierarchy: 'rural', level: 'state', name: 'Old State', code: '08', codeSystem: 'LGD', validFrom: '2000-01-01', validTo: '2010-01-01' }, 'test');
  setBoundary(data, district, { geometry: SQUARE, validFrom: '2020-01-01', source: 'test survey' }, 'test');
  return { data, state, district, block, village };
}

test('the national view lists only active root units, with coverage by level', () => {
  const { data } = world();
  const v = nationalView(data, AT);
  assert.equal(v.view, 'national');
  assert.deepEqual(v.units.map((u) => u.name), ['State A'], 'the ended state is not shown');
  assert.equal(v.coverage.byLevel.state, 1);
  assert.equal(v.coverage.byLevel.village, 1);
  assert.equal(v.coverage.withBoundary, 1, 'only the district has a boundary');
});

test('a geography view drills down to the children and shows the path to the root', () => {
  const { data, district, village } = world();
  const d = geographyView(data, district, AT);
  assert.equal(d.unit.name, 'District X');
  assert.equal(d.unit.hasBoundary, true);
  assert.deepEqual(d.path.map((p) => p.level), ['state']);
  assert.deepEqual(d.children.map((c) => c.name), ['Block 1']);
  assert.equal(d.coverage.units, 3, 'the district, its block and its village');
  assert.equal(d.coverage.withBoundary, 1);
  const vil = geographyView(data, village, AT);
  assert.deepEqual(vil.path.map((p) => p.level), ['state', 'district', 'block']);
  assert.equal(vil.operational, null, 'a unit with no operational profiles has no roll-up');
});

test('a unit is not shown on a date outside its validity, and a bad date is refused', () => {
  const { data, state } = world();
  assert.equal(geographyView(data, state, '2019-12-31'), null);
  assert.throws(() => nationalView(data, '01/06/2026'), /yyyy-mm-dd/);
});
