// Processing manifests (Architecture v3.0 §9): every job records code, parameters and input versions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildManifest, codeCommit, platformVersion, _resetCache } from '../services/api/manifest.js';
import * as recalc from '../services/api/recalc.js';

test('buildManifest records platform version and code commit fields', () => {
  _resetCache();
  const data = { weights: { active: { version: 'w-1' } } };
  const version = { contentHash: 'abc', number: 3, datasetId: 'schools', schemaVersion: 2 };
  const m = buildManifest(data, version, { method: 'varsha-v1', parameters: { windowHours: 24 } });
  assert.equal(m.datasetVersionHash, 'abc');
  assert.equal(m.datasetVersion, 3);
  assert.equal(m.weightsVersion, 'w-1');
  assert.equal(m.method, 'varsha-v1');
  assert.equal(m.parameters.windowHours, 24);
  assert.equal(m.schemaVersions.schools, 2);
  assert.ok('codeCommit' in m);
  assert.ok('platformVersion' in m);
  assert.equal(m.platformVersion, platformVersion());
});

test('buildManifest tolerates a null version (forced / scheduled run)', () => {
  const m = buildManifest({ weights: {} }, null, { method: 'bhuskhalan-v1' });
  assert.equal(m.datasetVersionHash, null);
  assert.equal(m.datasetVersion, null);
  assert.equal(m.method, 'bhuskhalan-v1');
  assert.deepEqual(m.parameters, {});
});

test('runVarsha job carries a full processing manifest', () => {
  const data = {
    jobs: [],
    indicators: {},
    units: { u1: { id: 'u1', watch_m: 1, emergency_m: 2 } },
    readings: { u1: [{ rainfall_mm: 10, stage_m: 0.5, observed_at: '2026-12-18T11:30:00.000Z' }] },
    weights: { active: { version: 'w-test' } },
  };
  const job = recalc.runVarsha(data, ['u1'], '2026-12-18T12:00:00.000Z');
  // Manifest is written before the handler runs, so it is present whether the job completes or fails.
  assert.ok(job.manifest, 'manifest present');
  assert.ok(job.manifest.method, 'method recorded');
  assert.ok('codeCommit' in job.manifest);
  assert.ok('platformVersion' in job.manifest);
  assert.ok('parameters' in job.manifest);
  assert.ok('schemaVersions' in job.manifest);
  assert.ok(job.status === 'completed' || job.status === 'failed', 'job finished');
});
