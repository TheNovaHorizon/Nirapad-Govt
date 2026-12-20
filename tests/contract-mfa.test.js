// TOTP correctness (RFC 6238 vector), two-step sign-in with replay refusal, the generated OpenAPI document,
// request IDs on responses, and If-Match on unit change requests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { base32Encode, codeAt, verifyTotp } from '../services/api/mfa.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-contract-'));
let app, base;
let t = Date.now();
const clock = () => t;
const PW = 'admin-contract-password-9';

const req = async (method, p, { cookie, body, headers = {} } = {}) => {
  const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad', ...headers };
  if (cookie) h.Cookie = cookie;
  const r = await fetch(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie'), requestId: r.headers.get('x-request-id') };
};

let secret = null;
const signIn = async (email, password) => {
  t += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password, otp: secret ? codeAt(secret, Math.floor(t / 30000)) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    secret = r.data.mfaSecret;
    r = await req('POST', '/api/auth/login', { body: { email, password, otp: codeAt(secret, Math.floor(t / 30000)) } });
  }
  return r;
};

before(async () => {
  app = createApp({ clock, dataFile: path.join(dir, 'c.db'), adminPassword: PW, adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('TOTP matches the RFC 6238 test vector (SHA-1, secret "12345678901234567890", T=59)', () => {
  const s = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(codeAt(s, 1), '287082');
});

test('a code is accepted once: the same step is refused for replay', () => {
  const s = base32Encode(Buffer.from('12345678901234567890'));
  const nowMs = 59 * 1000;
  const first = verifyTotp(s, '287082', { nowMs, lastStep: null });
  assert.equal(first.ok, true);
  assert.equal(verifyTotp(s, '287082', { nowMs, lastStep: first.step }).ok, false);
});

test('a privileged account must sign in with a second factor; a wrong code is refused', async () => {
  const bare = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: PW } });
  assert.equal(bare.status, 401);
  assert.ok(bare.data.mfaSecret, 'setup returns the key once');
  const wrong = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: PW, otp: '000000' } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.setCookie, null);
});

test('signing in with the correct code creates a session; the code cannot be reused', async () => {
  const ok = await signIn('admin@test.local', PW);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.ok(ok.setCookie);
  const cookie = ok.setCookie.split(';')[0];
  t += 0; // same step again
  const reuse = await req('POST', '/api/auth/login', { body: { email: 'admin@test.local', password: PW, otp: codeAt(secret, Math.floor(t / 30000)) } });
  assert.equal(reuse.status, 401, 'a used code must not sign in twice');
  globalThis.__cookie = cookie;
});

test('the OpenAPI document is generated from the live routes with permissions', async () => {
  const r = await req('GET', '/api/openapi.json');
  assert.equal(r.status, 200);
  assert.equal(r.data.openapi, '3.0.3');
  const unit = r.data.paths['/api/units/{id}'];
  assert.ok(unit?.get, 'unit read is documented');
  assert.equal(unit.get['x-permission'], 'read:public');
  assert.ok(unit.get.parameters.some((p) => p.name === 'id' && p.in === 'path'));
});

test('every response carries a request id, and a supplied one is echoed back', async () => {
  const a = await req('GET', '/api/health');
  assert.ok(a.requestId && a.requestId.length > 0);
  const b = await req('GET', '/api/health', { headers: { 'X-Request-Id': 'trace-abc-123' } });
  assert.equal(b.requestId, 'trace-abc-123');
});

test('a unit change request with a stale If-Match is refused with 412; a current one is accepted', async () => {
  const cookie = globalThis.__cookie;
  const unitsRes = await req('GET', '/api/units', { cookie });
  assert.equal(unitsRes.status, 200);
  const u = unitsRes.data.units[0];
  if (!u) return;
  const unitRead = await fetch(base + `/api/units/${encodeURIComponent(u.unit_id)}`, { headers: { Cookie: cookie, 'X-Requested-With': 'nirapad' } });
  const etag = unitRead.headers.get('etag');
  assert.ok(etag, 'unit read returns an ETag');
  const body = { type: 'unit.thresholds.set', reason: 'contract test', payload: { unit_id: u.unit_id, thresholds: { WATCH: 1, WARNING: 2, EMERGENCY: 3 } } };
  const stale = await req('POST', '/api/changes', { cookie, body, headers: { 'If-Match': '"not-the-current-tag"' } });
  assert.equal(stale.status, 412, JSON.stringify(stale.data));
  const current = await req('POST', '/api/changes', { cookie, body, headers: { 'If-Match': etag } });
  assert.notEqual(current.status, 412, JSON.stringify(current.data));
});
