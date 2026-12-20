// UDBHAV core tests: schema detection, row quarantine with reason codes, registry rules, versioning,
// publish and rollback, dependency graph, and affected units. Pure functions, no server. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as u from '../services/api/udbhav.js';

const emptyData = () => ({ datasets: {}, datasetVersions: [], dependencies: [], events: [] });
const SPEC = {
  id: 'ward-readings',
  name: 'Ward readings',
  owner: 'test',
  licence: 'Open test data',
  classification: 'public',
  columns: { unit_id: 'string', observed_on: 'date', value: 'number' },
  required: ['unit_id', 'observed_on'],
  key_columns: ['unit_id', 'observed_on'],
  unit_column: 'unit_id',
};
const UNITS = new Set(['ward-a', 'ward-b']);
const GOOD = 'unit_id,observed_on,value\nward-a,2026-07-01,4.5\nward-b,2026-07-01,2\n';

test('schema detection infers integer, number, date and string columns', () => {
  const s = u.detectSchema('a,b,c,d\n1,1.5,2026-07-01,x\n2,2,2026-07-02,y\n');
  assert.deepEqual(s.columns, { a: 'integer', b: 'number', c: 'date', d: 'string' });
  assert.equal(s.rowCount, 2);
});

test('bad rows are quarantined with reason codes, good rows are accepted', () => {
  const csv = [
    'unit_id,observed_on,value',
    'ward-a,2026-07-01,4.5',
    ',2026-07-01,1',
    'ward-a,2026-07-01,abc',
    'ghost,2026-07-01,1',
    'ward-b,2026-07-01,2',
    'ward-b,2026-07-01,3',
  ].join('\n');
  const { accepted, quarantine } = u.validateUpload({ csvText: csv, spec: SPEC, unitIds: UNITS });
  assert.equal(accepted.length, 2);
  const codes = quarantine.flatMap((q) => q.reasons.map((r) => r.code));
  assert.ok(codes.includes('MISSING_REQUIRED'));
  assert.ok(codes.includes('BAD_TYPE'));
  assert.ok(codes.includes('UNKNOWN_UNIT'));
  assert.ok(codes.includes('DUPLICATE_KEY'));
});

test('a file missing a spec column is rejected whole with MISSING_COLUMN', () => {
  const { accepted, quarantine } = u.validateUpload({ csvText: 'unit_id,value\nward-a,1\n', spec: SPEC, unitIds: UNITS });
  assert.equal(accepted.length, 0);
  assert.equal(quarantine[0].reasons[0].code, 'MISSING_COLUMN');
});

test('registry refuses restricted data in Phase 0, duplicates, missing licence and bad types', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  assert.throws(() => u.registerDataset(d, SPEC, 'admin'), /already registered/);
  assert.throws(() => u.registerDataset(d, { ...SPEC, id: 'cwc-levels', classification: 'restricted' }, 'admin'), /not permitted in Phase 0/);
  assert.doesNotThrow(() => u.registerDataset(d, { ...SPEC, id: 'cwc-levels', classification: 'restricted' }, 'admin', { phase: '1' }));
  assert.throws(() => u.registerDataset(d, { ...SPEC, id: 'no-licence', licence: '' }, 'admin'), /licence/);
  assert.throws(() => u.registerDataset(d, { ...SPEC, id: 'bad-type', columns: { x: 'blob' } }, 'admin'), /unknown type/);
});

test('an upload stays pending until published, then becomes the current version', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  const v = u.createVersion(d, 'ward-readings', GOOD, { uploadedBy: 'steward@test', unitIds: UNITS, filename: 'a.csv' });
  assert.equal(v.status, 'pending');
  assert.equal(u.activeVersion(d, 'ward-readings'), null);
  const { version, event } = u.publishVersion(d, v.id, 'change:1');
  assert.equal(version.status, 'published');
  assert.equal(u.activeVersion(d, 'ward-readings').id, v.id);
  assert.equal(event.type, 'dataset.version.published');
  assert.throws(() => u.publishVersion(d, v.id, 'change:2'), /only pending/);
});

test('a second publish supersedes the first, and rollback restores the earlier version', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  const v1 = u.createVersion(d, 'ward-readings', GOOD, { unitIds: UNITS });
  u.publishVersion(d, v1.id, 'change:1');
  const v2 = u.createVersion(d, 'ward-readings', 'unit_id,observed_on,value\nward-b,2026-07-02,7\n', { unitIds: UNITS });
  u.publishVersion(d, v2.id, 'change:2');
  assert.equal(v1.status, 'superseded');
  assert.equal(u.activeVersion(d, 'ward-readings').number, 2);
  u.rollbackTo(d, 'ward-readings', 1);
  assert.equal(u.activeVersion(d, 'ward-readings').number, 1);
  assert.equal(v1.status, 'published');
  assert.equal(v2.status, 'superseded');
  assert.throws(() => u.rollbackTo(d, 'ward-readings', 9), /no version 9/);
});

test('publishing a version with no accepted rows is refused', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  const v = u.createVersion(d, 'ward-readings', 'unit_id,observed_on,value\nghost,2026-07-01,1\n', { unitIds: UNITS });
  assert.throws(() => u.publishVersion(d, v.id, 'change:1'), /no accepted rows/);
});

test('the dependency graph tells consumers which subsystems to refresh on publish', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  u.addDependency(d, 'ward-readings', 'GAMYA', 'input');
  u.addDependency(d, 'ward-readings', 'SUCHAKANK', 'input');
  assert.throws(() => u.addDependency(d, 'ward-readings', 'GAMYA'), /already depends/);
  assert.throws(() => u.addDependency(d, 'ward-readings', 'MADE-UP'), /unknown subsystem/);
  const v = u.createVersion(d, 'ward-readings', GOOD, { unitIds: UNITS });
  const { event } = u.publishVersion(d, v.id, 'change:1');
  assert.deepEqual(event.consumers.map((c) => c.subsystem).sort(), ['GAMYA', 'SUCHAKANK']);
});

test('affected units come from the accepted rows only', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  const v = u.createVersion(d, 'ward-readings', 'unit_id,observed_on,value\nward-b,2026-07-01,1\nghost,2026-07-01,1\n', { unitIds: UNITS });
  assert.deepEqual(u.affectedUnits(d, v.id), ['ward-b']);
});

test('snapshot and restore undo a publish exactly', () => {
  const d = emptyData();
  u.registerDataset(d, SPEC, 'admin');
  const v = u.createVersion(d, 'ward-readings', GOOD, { unitIds: UNITS });
  const snap = u.snapshotDataset(d, 'ward-readings');
  u.publishVersion(d, v.id, 'change:1');
  u.restoreDataset(d, 'ward-readings', snap);
  assert.equal(u.activeVersion(d, 'ward-readings'), null);
  assert.equal(v.status, 'pending');
  assert.equal(v.publishedAt, null);
});
