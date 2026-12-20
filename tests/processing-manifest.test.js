// Processing manifests (architecture 9): every completed job records what produced it and a hash of what it wrote.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY } from '../services/api/store.js';
import * as recalc from '../services/api/recalc.js';

const AT = '2026-12-18T10:00:00.000Z';
const fresh = () => {
  const d = EMPTY();
  d.units = { U1: { id: 'U1' } };
  return d;
};

test('a completed landslide job records its method, parameters, output key and a hash of the output it wrote', () => {
  const d = fresh();
  const job = recalc.runLandslide(d, ['U1'], AT);
  assert.equal(job.status, 'completed');
  assert.deepEqual(job.manifest.methodVersions, ['bhuskhalan-slice4-v1']);
  assert.equal(job.manifest.outputKey, 'BHUSKHALAN_NIGRANI');
  assert.equal(job.manifest.parameters.units, 1);
  assert.match(job.manifest.parameters.unitsHash, /^[0-9a-f]{64}$/);
  assert.match(job.manifest.outputHash, /^[0-9a-f]{64}$/, 'a completed run hashes what it wrote');
  assert.equal(job.manifest.codeCommit, null, 'no commit is claimed when the deployment does not set one');
});

test('the output hash is reproducible: the same inputs and the same time give the same hash', () => {
  const a = recalc.runLandslide(fresh(), ['U1'], AT);
  const b = recalc.runLandslide(fresh(), ['U1'], AT);
  assert.equal(a.manifest.outputHash, b.manifest.outputHash);
});

test('a failed run records no output hash, so a failure cannot look like a result', () => {
  const d = fresh();
  const job = recalc.runVarsha(d, ['U1'], AT);
  assert.equal(job.status, 'failed', 'no approved weights, so the run fails');
  assert.equal(job.manifest.outputHash, null);
  assert.equal(job.manifest.outputKey, 'VARSHA_DRISHTI');
});

test('the code commit is taken from the deployment environment when it is set', () => {
  const prior = process.env.NIRAPAD_CODE_COMMIT;
  process.env.NIRAPAD_CODE_COMMIT = 'abc1234';
  try {
    const job = recalc.runLandslide(fresh(), ['U1'], AT);
    assert.equal(job.manifest.codeCommit, 'abc1234');
  } finally {
    if (prior === undefined) delete process.env.NIRAPAD_CODE_COMMIT;
    else process.env.NIRAPAD_CODE_COMMIT = prior;
  }
});

test('a published version\'s manifest carries its source hash and the dataset schema version', () => {
  const d = fresh();
  d.datasets.D1 = { id: 'D1', schemaVersion: 3 };
  d.datasetVersions = [{ id: 'v1', datasetId: 'D1', number: 1, contentHash: 'deadbeef', status: 'published' }];
  const event = { datasetId: 'D1', version: 1, consumers: [{ subsystem: 'BHUSKHALAN-NIGRANI' }] };
  const [job] = recalc.runForPublished(d, event, AT);
  assert.equal(job.manifest.datasetVersionHash, 'deadbeef');
  assert.equal(job.manifest.datasetVersion, 1);
  assert.equal(job.manifest.schemaVersion, 3);
});

test('a subsystem with no declared output key records a null output hash, not an invented key', () => {
  const d = fresh();
  d.datasets.D1 = { id: 'D1', schemaVersion: null };
  d.datasetVersions = [{ id: 'v1', datasetId: 'D1', number: 1, contentHash: 'cafe', status: 'published' }];
  const [job] = recalc.runForPublished(d, { datasetId: 'D1', version: 1, consumers: [{ subsystem: 'NOT-A-SUBSYSTEM' }] }, AT);
  assert.equal(job.status, 'not_implemented');
  assert.equal(job.manifest.outputKey, null);
  assert.equal(job.manifest.outputHash, null);
});
