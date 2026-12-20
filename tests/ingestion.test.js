// Scheduled ingestion (D7): off by default, refuses any source that is not approved by two people, refuses private
// addresses and non-https, queues one run per interval, and creates a version only when the content changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSources, validateSource, isPrivateAddress, fetchSource, IngestionError, dueSlots } from '../services/api/ingestion.js';
import * as ingestion from '../services/api/ingestion.js';
import { scheduleIngestion } from '../services/api/worker.js';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';

const approvedSource = (over = {}) => ({
  id: 'test-source', title: 'Test source', url: 'https://data.example.gov.in/rainfall.csv', licence: 'Open Government Licence (test)',
  format: 'csv', datasetId: 'test-readings', intervalMinutes: 60, maxBytes: 100000, enabled: true,
  approvals: [{ by: 'alice@nirapad.gov.example', at: '2026-12-01T00:00:00Z', role: 'data_reviewer' }, { by: 'bob@nirapad.gov.example', at: '2026-12-01T00:00:00Z', role: 'admin' }],
  ...over,
});

test('the shipped configuration has no source, so nothing is scheduled', () => {
  const file = path.resolve('config/ingestion-sources.json');
  const { sources, errors } = loadSources(file);
  assert.deepEqual(sources, []);
  assert.deepEqual(errors, []);
  const none = { query: async () => { throw new Error('no queue call expected'); } };
  return scheduleIngestion({ client: none, file, log: () => {} }).then((n) => assert.equal(n, 0));
});

test('a source is refused unless it is enabled, approved by two distinct people, licensed, https and public', () => {
  assert.deepEqual(validateSource(approvedSource()), [], 'a fully approved source is accepted');
  assert.ok(validateSource(approvedSource({ enabled: false })).some((p) => /enabled/.test(p)));
  assert.ok(validateSource(approvedSource({ approvals: [approvedSource().approvals[0]] })).some((p) => /two distinct/.test(p)));
  assert.ok(validateSource(approvedSource({ approvals: [approvedSource().approvals[0], { ...approvedSource().approvals[0] }] })).some((p) => /two distinct/.test(p)), 'the same person twice is not two people');
  assert.ok(validateSource(approvedSource({ licence: '' })).some((p) => /licence/.test(p)));
  assert.ok(validateSource(approvedSource({ url: 'http://data.example.gov.in/x.csv' })).some((p) => /https/.test(p)));
  assert.ok(validateSource(approvedSource({ url: 'https://10.0.0.5/x.csv' })).some((p) => /private/.test(p)));
  assert.ok(validateSource(approvedSource({ url: 'https://user:pw@data.example.gov.in/x.csv' })).some((p) => /credentials/.test(p)));
  assert.ok(validateSource(approvedSource({ intervalMinutes: 5 })).some((p) => /intervalMinutes/.test(p)));
  assert.ok(validateSource(approvedSource({ maxBytes: 10 * 1024 * 1024 })).some((p) => /maxBytes/.test(p)));
});

test('private, loopback and link-local addresses are recognised', () => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.10.10', '172.20.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, `${ip} is private`);
  }
  for (const ip of ['8.8.8.8', '203.0.113.7', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, `${ip} is public`);
});

test('a source that resolves to a private address is never fetched', async () => {
  const source = approvedSource({ url: 'https://data.example.gov.in/x.csv', maxBytes: 1000 });
  let fetched = false;
  const lookup = async () => [{ address: '10.0.0.7', family: 4 }];
  await assert.rejects(fetchSource(source, { fetchImpl: async () => { fetched = true; return new Response('a,b\n1,2\n'); }, lookup }), /private address/);
  assert.equal(fetched, false, 'the request is never sent');
});

test('an approved source is queued once per interval, however many times the scheduler runs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-ing-'));
  const file = path.join(dir, 'sources.json');
  fs.writeFileSync(file, JSON.stringify({ sources: [approvedSource()] }));
  const rows = new Map();
  const client = {
    async query(text, params) {
      if (/INSERT INTO nirapad_queue/.test(text)) {
        const key = params[3];
        if (rows.has(key)) return [];
        rows.set(key, { kind: params[0] });
        return [{ id: rows.size }];
      }
      if (/SELECT id FROM nirapad_queue/.test(text)) return [{ id: 1 }];
      return [];
    },
  };
  const now = Date.parse('2026-12-20T10:15:00Z');
  assert.equal(await scheduleIngestion({ client, file, nowMs: now, log: () => {} }), 1);
  assert.equal(await scheduleIngestion({ client, file, nowMs: now + 60000, log: () => {} }), 0, 'the same interval is not queued twice');
  assert.equal(await scheduleIngestion({ client, file, nowMs: now + 3600000, log: () => {} }), 1, 'the next interval is queued');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an unchanged source creates no new version, and a changed one creates one, with the licence recorded', async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-ing-run-'));
  let body = 'unit_id,value\nward-w1,4\n';
  const fetchImpl = async () => new Response(body, { status: 200, headers: { 'content-type': 'text/csv' } });
  const lookup = async () => [{ address: '203.0.113.9', family: 4 }];
  const app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@ing.local', adminPassword: 'ingestion-admin-password-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, jobMode: 'inline', fetchImpl, lookup });
  try {
    app.store.data.datasets['ing-test'] = { id: 'ing-test', name: 'Ingest test', columns: ['unit_id', 'value'], required: ['unit_id'], key_columns: [], unit_column: 'unit_id', licence: 'test', classification: 'public', owner: 'test' };
    // Approvals are checked against live accounts and the configuration they cover (audit finding 12).
    app.store.data.users.push(
      { id: 'u-st', email: 'steward@ing.local', role: 'data_steward', active: true, geoScope: '*' },
      { id: 'u-geo', email: 'geo@ing.local', role: 'geography_admin', active: true, geoScope: '*' },
    );
    const base = { sourceId: 'src-a', url: 'https://data.example.gov.in/x.csv', datasetId: 'ing-test', format: 'csv', maxBytes: 100000, licence: 'Open test licence', title: 'Test source', intervalMinutes: 60 };
    const configHash = ingestion.sourceConfigHash(base);
    const payload = { ...base, configHash, approvals: [
      { by: 'steward@ing.local', at: '2026-12-01T00:00:00Z', role: 'data_steward', configHash },
      { by: 'geo@ing.local', at: '2026-12-02T00:00:00Z', role: 'geography_admin', configHash },
    ] };
    const run = (id) => app.runners['ingest.source']({ id, payload });
    const first = await run('job-1');
    assert.equal(first.outcome, 'ingested');
    const second = await run('job-2');
    assert.equal(second.outcome, 'unchanged', 'the same content is recognised');
    assert.equal(app.store.data.datasetVersions.filter((v) => v.datasetId === 'ing-test').length, 1, 'no second version');
    body = 'unit_id,value\nward-w1,9\n';
    const third = await run('job-3');
    assert.equal(third.outcome, 'ingested');
    assert.equal(app.store.data.datasetVersions.filter((v) => v.datasetId === 'ing-test').length, 2);
    assert.ok(app.store.data.audit.some((e) => e.action === 'ingestion.ingested' && JSON.stringify(e).includes('Open test licence')), 'the licence is in the audit trail');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
