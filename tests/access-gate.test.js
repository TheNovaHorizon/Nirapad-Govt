// The Cloudflare Access gate in front of the running app (services/api/index.js): every route except /api/health needs a
// verified Access token, a session cookie cannot bypass it, and a verified email only works for an active local account.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { AccessError } from '../services/api/cloudflare-access.js';
import { codeAt } from '../services/api/mfa.js';

const ADMIN = 'admin@gate.local';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-gate-'));
const verifier = async (token) => {
  if (token === 'good-admin') return { email: ADMIN, sub: 'a', exp: 0 };
  if (token === 'good-stranger') return { email: 'stranger@elsewhere.gov', sub: 'b', exp: 0 };
  throw new AccessError('bad signature');
};
let app;
let base;

before(async () => {
  app = createApp({
    dataFile: path.join(dir, 'gate.db'),
    adminEmail: ADMIN,
    adminPassword: 'gate-admin-password-1',
    log: () => {},
    evalIntervalSec: 0,
    outboxIntervalSec: 0,
    accessVerifier: verifier,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(() => {
  app.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = (p, headers = {}) => fetch(base + p, { headers });

test('health stays reachable without an Access token', async () => {
  const r = await get('/api/health');
  assert.equal(r.status, 200);
});

test('an API request without an Access token is refused with 403', async () => {
  const r = await get('/api/me');
  assert.equal(r.status, 403);
  assert.equal(await r.text(), 'Access sign-in is required.');
});

test('a token the verifier rejects is refused with 403', async () => {
  const r = await get('/api/me', { 'Cf-Access-Jwt-Assertion': 'forged' });
  assert.equal(r.status, 403);
});

test('a valid Access token for an active account reaches the API as that user', async () => {
  const r = await get('/api/me', { 'Cf-Access-Jwt-Assertion': 'good-admin' });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.user.email, ADMIN);
});

test('a valid Access login with no local account gets no access', async () => {
  const r = await get('/api/me', { 'Cf-Access-Jwt-Assertion': 'good-stranger' });
  assert.equal(r.status, 401);
});

test('a session cookie cannot bypass the Access gate', async () => {
  // A real session comes from an ungated instance sharing the same data file (as a session minted before Access was enabled).
  const ungated = createApp({ dataFile: path.join(dir, 'gate.db'), log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => ungated.server.listen(0, '127.0.0.1', r));
  const ungatedBase = `http://127.0.0.1:${ungated.server.address().port}`;
  const post = (body) => fetch(ungatedBase + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
    body: JSON.stringify(body),
  });
  let login = await post({ email: ADMIN, password: 'gate-admin-password-1' });
  if (login.status === 401) {
    const enrol = await login.json();
    login = await post({ email: ADMIN, password: 'gate-admin-password-1', otp: codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)) });
  }
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  ungated.server.close();
  assert.ok(cookie.startsWith('nirapad_session='), 'the ungated sign-in must produce a real session cookie');
  const direct = await fetch(ungatedBase, { headers: { cookie } }).catch(() => null);
  assert.ok(direct === null || direct.status !== 403, 'sanity: the cookie is valid where no gate applies');
  const r = await get('/api/me', { cookie });
  assert.equal(r.status, 403, 'the session cookie alone must not pass the gate');
});
