// Regression tests for the review fixes: client address behind proxies (H2), passkey-unavailable codes (M1),
// two approvers for EMERGENCY alerts (M2), sign-up refused without a mail transport (M3), no email in failed sign-in
// audit entries (L9), and the sign-in limiter keyed on the proxy-supplied address (H2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';

const PW_ADMIN = 'review-admin-password-1';
const PW_A = 'review-approver-one-1';
const PW_B = 'review-approver-two-1';

let mfaT = Date.now();
const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

async function start(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-review-'));
  const app = createApp({
    dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@review.local', adminPassword: PW_ADMIN,
    log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, clock: () => mfaT, ...extra,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (method, p, { cookie, body, headers = {} } = {}) => {
    const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad', ...headers };
    if (cookie) h.cookie = cookie;
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  };
  const close = () => { app.server.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { app, req, close };
}

async function login(req, email, password, mfaSecrets) {
  mfaT += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password, otp: mfaSecrets.get(email) ? codeAt(mfaSecrets.get(email), Math.floor(mfaT / 30000)) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    mfaSecrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, `sign-in for ${email} returned a session; got ${r.status}`);
  return r.setCookie.split(';')[0];
}

test('an EMERGENCY alert stays pending after one approval and is approved only by a second, different approver', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_MAIL_WEBHOOK_URL: undefined }, async () => {
    const { app, req, close } = await start();
    try {
      addUserOffline(app.store, { email: 'ap1@review.local', name: 'Approver one', role: 'alert_approver', password: PW_A, geoScope: '*' }, 'system:test-setup');
      addUserOffline(app.store, { email: 'ap2@review.local', name: 'Approver two', role: 'alert_approver', password: PW_B, geoScope: '*' }, 'system:test-setup');
      const secrets = new Map();
      const c1 = await login(req, 'ap1@review.local', PW_A, secrets);
      const c2 = await login(req, 'ap2@review.local', PW_B, secrets);
      app.store.data.alerts['alert-em'] = {
        id: 'alert-em', unitId: 'ward-x', unitName: 'Ward X', district: 'D1', level: 'EMERGENCY', at: new Date().toISOString(),
        stage_m: 0, mode: 'shadow', status: 'pending_approval', channelsPlanned: [], cap: '', capHi: '', decision: null,
        acknowledgements: [], createdAt: new Date().toISOString(),
      };
      const first = await req('POST', '/api/alerts/alert-em/approve', { cookie: c1, body: {} });
      assert.equal(first.status, 200);
      assert.equal(first.data.alert.status, 'pending_approval', 'one approval must not approve an EMERGENCY alert');
      const repeat = await req('POST', '/api/alerts/alert-em/approve', { cookie: c1, body: {} });
      assert.equal(repeat.status, 409, 'the same person cannot count twice');
      const second = await req('POST', '/api/alerts/alert-em/approve', { cookie: c2, body: {} });
      assert.equal(second.status, 200);
      assert.equal(second.data.alert.status, 'shadow_approved');
    } finally { close(); }
  });
});

test('a WARNING alert still needs only one approver', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_MAIL_WEBHOOK_URL: undefined }, async () => {
    const { app, req, close } = await start();
    try {
      addUserOffline(app.store, { email: 'ap1@review.local', name: 'Approver one', role: 'alert_approver', password: PW_A, geoScope: '*' }, 'system:test-setup');
      const c1 = await login(req, 'ap1@review.local', PW_A, new Map());
      app.store.data.alerts['alert-w'] = {
        id: 'alert-w', unitId: 'ward-y', unitName: 'Ward Y', district: 'D1', level: 'WARNING', at: new Date().toISOString(),
        stage_m: 0, mode: 'shadow', status: 'pending_approval', channelsPlanned: [], cap: '', capHi: '', decision: null,
        acknowledgements: [], createdAt: new Date().toISOString(),
      };
      const r = await req('POST', '/api/alerts/alert-w/approve', { cookie: c1, body: {} });
      assert.equal(r.data.alert.status, 'shadow_approved');
    } finally { close(); }
  });
});

test('passkey-unavailable refusals carry their own error codes, not internal_error', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_RP_ID: undefined, NIRAPAD_PUBLIC_ORIGIN: undefined }, async () => {
    const { req, close } = await start();
    try {
      const r = await req('POST', '/api/passkeys/login/options', { body: {} });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'passkeys_unavailable');
    } finally { close(); }
  });
});

test('citizen sign-up is refused, and creates no account, when no verification mail transport is configured', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_MAIL_WEBHOOK_URL: undefined, NIRAPAD_MAIL_FROM: undefined }, async () => {
    const { app, req, close } = await start({ mailer: undefined });
    try {
      const r = await req('POST', '/api/citizen/signup', { body: { email: 'citizen@review.local', name: 'Citizen', password: 'long-enough-password-1' } });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'signup_unavailable');
      assert.equal(app.store.data.users.some((u) => u.email === 'citizen@review.local'), false, 'no unverifiable account is created');
    } finally { close(); }
  });
});

test('a failed sign-in is audited without the email address', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off' }, async () => {
    const { app, req, close } = await start();
    try {
      const r = await req('POST', '/api/auth/login', { body: { email: 'someone.private@review.local', password: 'wrong-password-here' } });
      assert.equal(r.status, 401);
      const entry = app.store.data.audit.filter((e) => e.action === 'login.failed').at(-1);
      assert.ok(entry, 'the failed attempt is audited');
      assert.equal(JSON.stringify(entry).includes('someone.private'), false, 'the address itself is not stored');
      assert.match(JSON.stringify(entry), /emailRef/);
    } finally { close(); }
  });
});

test('behind a trusted proxy the sign-in address is the last X-Forwarded-For hop, which a client cannot forge', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_API_RATE_LIMIT: '2', NIRAPAD_TRUST_PROXY: '1', NIRAPAD_TRUST_CLOUDFLARE: undefined }, async () => {
    const { req, close } = await start();
    try {
      const hit = (xff) => req('GET', '/api/status', { headers: { 'X-Forwarded-For': xff } });
      // The proxy appends the real client (203.0.113.1). A client can vary what it prepends, but not the last hop.
      await hit('spoof-1, 203.0.113.1'); await hit('spoof-2, 203.0.113.1');
      assert.equal((await hit('spoof-3, 203.0.113.1')).status, 429, 'the same real client stays over budget whatever it prepends');
      assert.notEqual((await hit('198.51.100.9')).status, 429, 'a different real client is not affected');
    } finally { close(); }
  });
});

test('CF-Connecting-IP is ignored unless NIRAPAD_TRUST_CLOUDFLARE is set, so a direct client cannot forge it', async () => {
  await withEnv({ NIRAPAD_STEP_UP: 'off', NIRAPAD_API_RATE_LIMIT: '2', NIRAPAD_TRUST_PROXY: '1', NIRAPAD_TRUST_CLOUDFLARE: undefined }, async () => {
    const { req, close } = await start();
    try {
      const hit = (ip) => req('GET', '/api/status', { headers: { 'CF-Connecting-IP': ip } });
      await hit('203.0.113.1'); await hit('203.0.113.2');
      assert.equal((await hit('203.0.113.3')).status, 429, 'a forged header does not buy a fresh budget');
    } finally { close(); }
  });
});

// Least privilege (defect M6). Needs a PostgreSQL superuser connection in NIRAPAD_TEST_PG_URL, like the other database tests.
const PG_URL = process.env.NIRAPAD_TEST_PG_URL;
test('the owner provisions a runtime role that has no bypass and can open the store', { skip: !PG_URL && 'set NIRAPAD_TEST_PG_URL to a PostgreSQL superuser connection to run' }, async () => {
  const { PgClient, provisionRuntimeRole, migratePg } = await import('../services/api/store-pg.js');
  const { NeonStore } = await import('../services/api/store-neon.js');
  const role = 'nirapad_rt_review';
  const password = 'review-runtime-password-1';
  const owner = PgClient.connect(PG_URL, { max: 1 });
  try {
    await migratePg(owner);
    await provisionRuntimeRole(owner, { role, password });
    await provisionRuntimeRole(owner, { role, password }); // idempotent: a second boot re-keys the same role
    const u = new URL(PG_URL); u.username = role; u.password = password;
    const runtime = PgClient.connect(u.toString(), { max: 1 });
    try {
      const [me] = await runtime.query('SELECT current_user AS who, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user');
      assert.equal(me.who, role);
      assert.equal(me.rolbypassrls, false, 'the runtime role cannot bypass row-level security');
      assert.equal(me.rolsuper, false);
      const store = await NeonStore.open(runtime, { migrate: false });
      assert.ok(store.data, 'the runtime role loads the store without running migrations');
    } finally {
      await runtime.close();
    }
  } finally {
    await owner.close();
  }
});
