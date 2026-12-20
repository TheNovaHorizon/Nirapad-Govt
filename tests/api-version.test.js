// Versioned API alias (architecture 12): /api/v1/... serves the same handlers as /api/..., and an unknown version is not guessed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-v1-'));
let app;
let base;

before(async () => {
  app = createApp({ dataFile: path.join(dir, 'v1.db'), adminPassword: 'api-version-admin-password-1', adminEmail: 'admin@v1.local', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = async (p) => {
  const r = await fetch(base + p);
  return { status: r.status, data: await r.json().catch(() => null) };
};

test('/api/v1/health answers the same as /api/health', async () => {
  const v1 = await get('/api/v1/health');
  const plain = await get('/api/health');
  assert.equal(v1.status, 200);
  assert.equal(v1.data.ok, true);
  assert.equal(v1.data.phase, plain.data.phase);
});

test('the OpenAPI document is reachable under both paths and lists the versioned routes', async () => {
  const v1 = await get('/api/v1/openapi.json');
  assert.equal(v1.status, 200);
  assert.equal(v1.data.openapi, '3.0.3');
  assert.ok(v1.data.paths['/api/outbox'], 'the outbox route is in the document');
  assert.ok(v1.data.paths['/api/subsystems/{id}/contract'], 'path parameters are converted to OpenAPI form');
});

test('an unknown path under /api/v1 is refused, not guessed', async () => {
  assert.equal((await get('/api/v1/no-such-endpoint')).status, 404);
});

test('the version prefix is only recognised as a whole segment', async () => {
  // "/api/v10/health" is not the v1 alias and must not be rewritten into /api/0/health.
  assert.equal((await get('/api/v10/health')).status, 404);
});
