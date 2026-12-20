// Versioned /v1 API surface (Architecture v3.0 §12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../services/api/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tmpDb() {
  return path.join(os.tmpdir(), `nirapad-v1-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
}

async function listen(app) {
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  return port;
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(body); } catch { /* keep raw */ }
        resolve({ status: res.statusCode, body, json, headers: res.headers });
      });
    }).on('error', reject);
  });
}

test('/v1/health is an alias of /api/health', async () => {
  const app = createApp({ dataFile: tmpDb(), evalIntervalSec: 0, outboxDrainIntervalSec: 0 });
  const port = await listen(app);
  try {
    const a = await get(port, '/api/health');
    const v = await get(port, '/v1/health');
    assert.equal(a.status, 200);
    assert.equal(v.status, 200);
    assert.equal(v.json.ok, true);
    assert.equal(v.json.phase, a.json.phase);
  } finally {
    await app.close();
  }
});

test('/api/v1/health is an alias of /api/health', async () => {
  const app = createApp({ dataFile: tmpDb(), evalIntervalSec: 0, outboxDrainIntervalSec: 0 });
  const port = await listen(app);
  try {
    const a = await get(port, '/api/health');
    const v = await get(port, '/api/v1/health');
    assert.equal(a.status, 200);
    assert.equal(v.status, 200);
    assert.equal(v.json.ok, true);
  } finally {
    await app.close();
  }
});

test('OpenAPI document advertises both /api and /v1 paths', async () => {
  const app = createApp({ dataFile: tmpDb(), evalIntervalSec: 0, outboxDrainIntervalSec: 0 });
  const port = await listen(app);
  try {
    const r = await get(port, '/api/openapi.json');
    assert.equal(r.status, 200);
    assert.equal(r.json.openapi, '3.0.3');
    assert.ok(r.json.paths['/api/health'], 'api health path');
    assert.ok(r.json.paths['/v1/health'], 'v1 health path');
    assert.ok(r.json.paths['/api/v1/health'], 'api/v1 health path');
    assert.match(r.json.info.description, /Prefer \/v1/);
  } finally {
    await app.close();
  }
});
