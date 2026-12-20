// Input adapters (PDF section 5, slice G1.2). Pure functions; the output goes to the same validator as CSV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as inputs from '../services/api/inputs.js';
import * as udbhav from '../services/api/udbhav.js';

const SPEC = { id: 'units_readings', name: 'Readings', owner: 't', licence: 'test', classification: 'synthetic',
  columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id' };

test('a JSON array becomes CSV with the union of keys, quoting commas and nested values', () => {
  const r = inputs.toCsv('[{"unit_id":"ward-w1","value":3,"note":"a, b"},{"unit_id":"ward-w2","value":{"x":1}}]', 'r.json');
  assert.equal(r.format, 'json');
  assert.equal(r.accepted, 2);
  assert.deepEqual(r.errors, []);
  assert.match(r.csvText, /^unit_id,value,note\n/);
  assert.match(r.csvText, /"a, b"/);
});

test('JSON Lines: a bad line is reported with its line number and the good lines still convert', () => {
  const r = inputs.toCsv('{"unit_id":"a","value":1}\n{not json}\n{"unit_id":"b","value":2}\n', 'r.jsonl');
  assert.equal(r.format, 'jsonl');
  assert.equal(r.accepted, 2);
  assert.deepEqual(r.errors.map((e) => e.line), [2]);
});

test('GeoJSON points become lat and lon; other geometry is reported per feature, not silently dropped', () => {
  const fc = { type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { unit_id: 'a', value: 1 }, geometry: { type: 'Point', coordinates: [82.9, 25.3] } },
    { type: 'Feature', properties: { unit_id: 'b' }, geometry: { type: 'Polygon', coordinates: [] } },
    { type: 'Feature', properties: { unit_id: 'c' }, geometry: { type: 'Point', coordinates: [200, 10] } },
  ] };
  const r = inputs.toCsv(JSON.stringify(fc), 'boundary.geojson');
  assert.equal(r.format, 'geojson');
  assert.equal(r.accepted, 1);
  assert.match(r.csvText, /^unit_id,value,lon,lat\na,1,82.9,25.3/);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0].reason, /not accepted yet/);
  assert.match(r.errors[1].reason, /outside the valid range/);
});

test('a file whose extension contradicts its content is refused', () => {
  assert.throws(() => inputs.toCsv('[1,2]', 'data.csv'), /does not match its content/);
  assert.throws(() => inputs.toCsv('a,b\n1,2\n', 'data.json'), /does not match its content/);
});

test('the scan refuses binary content, archives, and oversized input', () => {
  assert.throws(() => inputs.scan('a\u0000b', 'x.csv'), /binary content/);
  assert.throws(() => inputs.scan('PK\u0003\u0004rest', 'x.xlsx'), /archives and Excel/);
  assert.throws(() => inputs.scan('x'.repeat(inputs.MAX_INPUT_BYTES + 1), 'x.csv'), /exceeds/);
});

test('a GeoJSON that is not a FeatureCollection is refused, not guessed at', () => {
  assert.throws(() => inputs.toCsv('{"type":"Feature","properties":{}}', 'x.geojson'), /FeatureCollection|does not match/);
});

test('converted output passes the same UDMC validator as hand-written CSV', () => {
  const r = inputs.toCsv('[{"unit_id":"ward-w1","value":3},{"unit_id":"ghost","value":"many"}]', 'r.json');
  const { accepted, quarantine } = udbhav.validateUpload({ csvText: r.csvText, spec: SPEC, unitIds: new Set(['ward-w1']) });
  assert.deepEqual(accepted.map((x) => x.unit_id), ['ward-w1']);
  const codes = quarantine.flatMap((q) => q.reasons.map((x) => x.code));
  assert.ok(codes.includes('UNKNOWN_UNIT') && codes.includes('BAD_TYPE'));
});
