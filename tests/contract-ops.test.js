// Stable error codes, paging with nextOffset and q, operations indicators, and Hindi coverage of admin strings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';
import { paginate, errorCode } from '../services/api/api-contract.js';
import { indicators } from '../services/api/ops.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-ops-'));
let app, base, cookie;
let t = Date.now();
const PW = 'admin-ops-password-7';
let secret = null;

const req = async (method, p, { cookie: c, body } = {}) => {
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (c) h.Cookie = c;
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

before(async () => {
  app = createApp({ clock: () => t, dataFile: path.join(dir, 'o.db'), adminPassword: PW, adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  t += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: PW } });
  secret = r.data.mfaSecret;
  t += 31000;
  r = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: PW, otp: codeAt(secret, Math.floor(t / 30000)) } });
  cookie = r.setCookie.split(';')[0];
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a refused request carries a stable code alongside its message', async () => {
  const r = await req('GET', '/api/units/does-not-exist', { cookie });
  assert.equal(r.status, 404);
  assert.equal(r.data.code, 'not_found');
  assert.equal(typeof r.data.error, 'string');
});

test('an anonymous call to a protected route is refused with the unauthenticated code', async () => {
  const r = await req('GET', '/api/audit');
  assert.equal(r.status, 401);
  assert.equal(r.data.code, 'unauthenticated');
});

test('status codes map to stable codes', () => {
  assert.equal(errorCode(409), 'conflict');
  assert.equal(errorCode(412), 'precondition_failed');
  assert.equal(errorCode(429), 'rate_limited');
  assert.equal(errorCode(503), 'internal_error');
});

test('paging returns a page, the total, and where the next page starts', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ n: i }));
  const url = new URL('http://x/?limit=3&offset=3');
  const p = paginate(url, items);
  assert.deepEqual(p.items.map((x) => x.n), [3, 4, 5]);
  assert.equal(p.total, 7);
  assert.equal(p.nextOffset, 6);
  assert.equal(paginate(new URL('http://x/?limit=3&offset=6'), items).nextOffset, null);
});

test('q filters before paging, so the total counts only matches', () => {
  const items = [{ name: 'Ganga A' }, { name: 'Ganga B' }, { name: 'Other' }];
  const p = paginate(new URL('http://x/?q=ganga&limit=1'), items);
  assert.equal(p.total, 2);
  assert.equal(p.items.length, 1);
  assert.equal(p.nextOffset, 1);
});

test('units list is paged and keeps its existing key', async () => {
  const r = await req('GET', '/api/units?limit=2', { cookie });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.units));
  assert.ok(r.data.units.length <= 2);
  assert.equal(typeof r.data.total, 'number');
});

test('operations indicators report stored state and the audit chain status', async () => {
  const r = await req('GET', '/api/ops/indicators', { cookie });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (const key of ['changes', 'uploads', 'freshness', 'evaluation', 'audit', 'security', 'units', 'controls']) {
    assert.ok(key in r.data, `missing ${key}`);
  }
  assert.equal(typeof r.data.changes.open, 'number');
  assert.equal(r.data.audit.chainOk, true);
});

test('indicators flag an expired, unreviewed feed as stale', () => {
  const data = {
    datasets: { f1: { id: 'f1', name: 'Feed', freshnessSlaHours: 24, currentVersion: 1 } },
    datasetVersions: [{ datasetId: 'f1', number: 1, publishedAt: '2026-01-01T00:00:00.000Z' }],
  };
  const out = indicators(data, { at: '2026-01-05T00:00:00.000Z' });
  assert.equal(out.freshness[0].stale, true);
  assert.equal(out.staleDatasets, 1);
});

test('every admin string used in the console has a Hindi translation', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'web/admin/admin.js'), 'utf8');
  const hi = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'web/shared/i18n/hi.json'), 'utf8'));
  const keys = [...new Set([...src.matchAll(/t\('(adm\.[^']+)'/g)].map((m) => m[1]).filter((k) => !k.endsWith('.')))];
  const missing = keys.filter((k) => !(k in hi));
  assert.deepEqual(missing, []);
  // Status labels are built at runtime from a prefix; each status must have its own key.
  const statuses = ['draft','submitted','scheduled','applied','verified','rejected','withdrawn','expired','failed','rolled_back'];
  assert.deepEqual(statuses.filter((s) => !(`adm.ch.s.${s}` in hi)), []);
});
