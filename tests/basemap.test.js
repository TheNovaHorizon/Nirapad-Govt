// The base-map layer that ships with the build (web/shared/basemap): the config, the served file and its geometry.
// Browser rendering is checked separately by the browser tests; this test checks what the server delivers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';

const ADMIN = 'admin@basemap.local';
const PW = 'basemap-test-pass-1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'basemap.json'), 'utf8'));
let app;
let base;
let dir;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-basemap-'));
  app = createApp({ dataFile: path.join(dir, 'b.db'), adminEmail: ADMIN, adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => {
  app.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the config enables the land outline and records its licence, with no tile file claimed', () => {
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.geojson_url, '/shared/basemap/land-110m.geojson');
  assert.equal(cfg.pmtiles_url, null);
  assert.match(cfg.licence_note, /public domain/i);
  assert.match(cfg.attribution, /Natural Earth/);
});

test('the API serves the same config the control room reads, to a signed-in user', async () => {
  const post = (body) => fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: JSON.stringify(body) });
  let login = await post({ email: ADMIN, password: PW });
  if (login.status === 401) {
    const enrol = await login.json();
    login = await post({ email: ADMIN, password: PW, otp: codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)) });
  }
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('nirapad_session='));
  const anonymous = await fetch(base + '/api/basemap');
  assert.equal(anonymous.status, 401, 'the config is not served to anonymous visitors');
  const r = await fetch(base + '/api/basemap', { headers: { cookie } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.geojson_url, cfg.geojson_url);
  assert.equal(body.enabled, true);
});

test('the land outline is served from this origin and is a valid, closed-ring MultiPolygon', async () => {
  const r = await fetch(base + cfg.geojson_url);
  assert.equal(r.status, 200);
  const fc = await r.json();
  assert.equal(fc.type, 'FeatureCollection');
  assert.equal(fc.features.length, 1);
  const g = fc.features[0].geometry;
  assert.equal(g.type, 'MultiPolygon');
  let rings = 0;
  for (const poly of g.coordinates) {
    for (const ring of poly) {
      rings += 1;
      assert.ok(ring.length >= 4, 'a ring has at least four positions');
      const [first, last] = [ring[0], ring[ring.length - 1]];
      assert.deepEqual(first, last, 'every ring is closed');
      for (const [lon, lat] of ring) {
        assert.ok(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90, 'every position is a valid lon/lat');
      }
    }
  }
  assert.ok(rings > 100, 'the 1:110m land file has many rings');
});

test('the base-map files and their provenance note are in the build', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'web', 'shared', 'basemap', 'SOURCE.md')));
  assert.match(fs.readFileSync(path.join(ROOT, 'docs', 'security', 'known-risks.md'), 'utf8'), /Basemap licence/);
});
