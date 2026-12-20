// Dataset content in the blob store: versions store a hash, every reader goes through csvOf, and the modules still work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import * as udbhav from '../services/api/udbhav.js';
import { FsBlobStore } from '../services/api/blobstore.js';
import { computeGap } from '../services/api/gamya.js';

test('versions held in the blob store read back and feed the analytical modules', () => {
  const data = {
    datasets: {}, datasetVersions: [], dependencies: [], events: [], jobs: [], indicators: {},
    units: { 'ward-a': { unit_id: 'ward-a', population: 10000 } },
    weights: { active: { version: 'v1', components: {} } },
    blobs: new FsBlobStore(fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-blobwire-'))),
  };
  udbhav.registerDataset(data, {
    id: 'facilities', name: 'Facilities', owner: 'test', licence: 'Open test data', classification: 'synthetic',
    columns: { facility_id: 'string', unit_id: 'string', facility_type: 'string', capacity: 'number', verification_status: 'string' },
    required: ['facility_id', 'unit_id', 'facility_type'], key_columns: ['facility_id'], unit_column: 'unit_id',
  }, 'admin');
  const csv = 'facility_id,unit_id,facility_type,capacity,verification_status\nf1,ward-a,health,10,verified\n';
  const v = udbhav.createVersion(data, 'facilities', csv, { uploadedBy: 's', unitIds: new Set(['ward-a']) });
  assert.equal(v.csv, null, 'content is not kept inline');
  assert.match(v.blobKey, /^[0-9a-f]{64}$/);
  assert.equal(udbhav.csvOf(data, v), csv);
  udbhav.publishVersion(data, v.id, 'change:1');
  assert.equal(computeGap(data, 'ward-a').components.service_access, 50);
});
