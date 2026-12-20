// Schema engine (PDF section 7, slice G1.1). Pure functions; the storage spec is checked by the real UDMC validator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as schema from '../services/api/schema.js';
import * as udbhav from '../services/api/udbhav.js';

const SCHOOLS = {
  id: 'school_registry', name: 'School registry', owner: 'Education data steward', licence: 'Internal test data',
  classification: 'synthetic', unitField: 'village_code', keyFields: ['school_code'], freshnessSlaHours: 24 * 365,
  fields: [
    { name: 'school_code', label: 'School code', type: 'text', required: true, pattern: '^SCH[0-9]{4}$' },
    { name: 'village_code', label: 'Village code', type: 'geo_unit', required: true },
    { name: 'school_count', label: 'Schools', type: 'integer', min: 0, max: 100 },
    { name: 'management', label: 'Management', type: 'enum', values: ['government', 'private', 'aided'], required: true },
    { name: 'has_toilet', label: 'Has toilet', type: 'boolean' },
    { name: 'reporting_on', label: 'Reporting date', type: 'date', required: true },
    { name: 'enrolment', label: 'Enrolment', type: 'decimal', min: 0 },
  ],
};

test('a good definition passes; a broken one lists every problem', () => {
  assert.deepEqual(schema.checkDefinition(SCHOOLS), []);
  const bad = { ...SCHOOLS, id: 'X', classification: 'secret', fields: [
    { name: 'Bad Name', label: 'x', type: 'text' },
    { name: 'm', label: 'm', type: 'enum' },
    { name: 'p', label: 'p', type: 'integer', pattern: 'x' },
    { name: 'r', label: 'r', type: 'text', pattern: '([' },
  ] };
  const problems = schema.checkDefinition(bad).join(' | ');
  assert.match(problems, /id must be/);
  assert.match(problems, /classification must be/);
  assert.match(problems, /name must be lowercase/);
  assert.match(problems, /an enum needs values/);
  assert.match(problems, /pattern applies to text/);
  assert.match(problems, /not a valid regular expression/);
});

test('the template header is the field names in order', () => {
  assert.equal(schema.templateCsv(SCHOOLS), 'school_code,village_code,school_count,management,has_toilet,reporting_on,enrolment\n');
});

test('the form description carries the options and limits the form must enforce', () => {
  const f = schema.formFields(SCHOOLS);
  assert.deepEqual(f.find((x) => x.name === 'management').options, ['government', 'private', 'aided']);
  assert.equal(f.find((x) => x.name === 'school_count').max, 100);
});

test('the storage spec is accepted by the real UDMC validator and enforces ranges, enums and patterns', () => {
  const spec = schema.toStorageSpec(SCHOOLS);
  const csv = [
    'school_code,village_code,school_count,management,has_toilet,reporting_on,enrolment',
    'SCH0001,v1,5,government,yes,2026-06-30,120',
    'SCH0002,v1,500,government,no,2026-06-30,10',
    'BAD,v1,5,nationalised,maybe,2026-06-30,-3',
    'SCH0004,v1,5,private,yes,2026-06-30,8',
  ].join('\n') + '\n';
  const { accepted, quarantine } = udbhav.validateUpload({ csvText: csv, spec, unitIds: new Set(['v1']) });
  assert.deepEqual(accepted.map((r) => r.school_code), ['SCH0001', 'SCH0004']);
  const codes = quarantine.flatMap((q) => q.reasons.map((r) => r.code));
  assert.ok(codes.includes('OUT_OF_RANGE'), 'school_count above max and enrolment below min');
  assert.ok(codes.includes('PATTERN_MISMATCH'), 'school code pattern');
  assert.ok(codes.includes('NOT_IN_ENUM'), 'management value');
  assert.ok(codes.includes('BAD_TYPE'), 'has_toilet is not yes or no');
});

test('versions are kept: a new definition adds a version and the old one is still there', () => {
  const reg = {};
  const v1 = schema.addVersion(reg, SCHOOLS, 'steward', '2026-01-01');
  const v2 = schema.addVersion(reg, { ...SCHOOLS, fields: [...SCHOOLS.fields, { name: 'shift', label: 'Shift', type: 'text' }] }, 'steward', '2026-02-01');
  assert.equal(v1.number, 1);
  assert.equal(v2.number, 2);
  assert.equal(reg.school_registry.versions[0].definition.fields.length, 7, 'version 1 is unchanged');
  assert.equal(schema.latest(reg, 'school_registry').number, 2);
  assert.notEqual(v1.hash, v2.hash);
});

test('an invalid definition is refused before it reaches the registry', () => {
  assert.throws(() => schema.addVersion({}, { ...SCHOOLS, fields: [] }, 'steward'), schema.SchemaError);
});
