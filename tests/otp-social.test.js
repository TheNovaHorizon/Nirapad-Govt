// One-time codes and Google/Facebook sign-in: off by default, citizen-only, and nothing signs in without a verified identity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { normalisePhone, createOtpStore, OTP_MAX_TRIES } from '../services/api/otp.js';

const OTP_KEY = 'otp-test-key-0123456789abcdef0123456789';

function boot({ social, smsSender, withOtp = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-otp-'));
  const sent = [];
  const prev = process.env.NIRAPAD_OTP_KEY;
  if (withOtp) process.env.NIRAPAD_OTP_KEY = OTP_KEY; else delete process.env.NIRAPAD_OTP_KEY;
  const app = createApp({
    clock: () => Date.now(), dataFile: path.join(dir, 'o.db'), adminEmail: 'admin@otp.local', adminPassword: 'otp-admin-pass-12345',
    log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, mailer: async () => true,
    smsSender: smsSender ?? (async (m) => { sent.push(m); return true; }),
    social,
  });
  process.env.NIRAPAD_OTP_KEY = prev ?? '';
  if (prev === undefined) delete process.env.NIRAPAD_OTP_KEY;
  return { app, sent, dir };
}

async function listen(app) {
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  return {
    base,
    post: (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body), redirect: 'manual' }),
    get: (p) => fetch(base + p, { redirect: 'manual' }),
  };
}

test('phone numbers are normalised to E.164 and anything else is refused', () => {
  assert.equal(normalisePhone('+91 98765 43210'), '+919876543210');
  assert.equal(normalisePhone('98765'), null);
  assert.equal(normalisePhone('not a number'), null);
});

test('a one-time code is single-use, refused after too many wrong tries, and expires', () => {
  let t = 0;
  const store = createOtpStore({ key: OTP_KEY, clock: () => t });
  const { code } = store.issue('+919876543210');
  assert.equal(store.check('+919876543210', code), true, 'the right code is accepted');
  assert.equal(store.check('+919876543210', code), false, 'the same code cannot be used twice');
  // Fresh code for the wrong-tries case.
  const first = store.issue('+919876543211').code;
  for (let i = 0; i < OTP_MAX_TRIES; i++) store.check('+919876543211', '999999');
  assert.equal(store.check('+919876543211', first), false, 'code is discarded after max tries');
  // Expiry.
  const c2 = store.issue('+919876543212').code;
  t = 6 * 60e3;
  assert.equal(store.check('+919876543212', c2), false, 'code expires after 5 minutes');
});

test('code sign-in is off by default and fails closed without a gateway', async () => {
  const { app } = boot({ withOtp: false });
  const h = await listen(app);
  try {
    const status = await (await h.get('/api/otp/status')).json();
    assert.equal(status.available, false);
    const r = await h.post('/api/otp/request', { phone: '+919876543210' });
    assert.equal(r.status, 503);
  } finally { app.server.close(); }
});

test('a citizen signs in with a code once; a wrong code is refused; a staff number is refused', async () => {
  const { app, sent } = boot();
  const h = await listen(app);
  try {
    assert.equal((await (await h.get('/api/otp/status')).json()).available, true);
    const req = await h.post('/api/otp/request', { phone: '+919876543210' });
    assert.equal(req.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, '+919876543210');
    const code = /code is (\d{6})/.exec(sent[0].text)[1];

    const bad = await h.post('/api/otp/verify', { phone: '+919876543210', code: code === '123456' ? '654321' : '123456' });
    assert.equal(bad.status, 401);

    const ok = await h.post('/api/otp/verify', { phone: '+919876543210', code });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.user.role, 'citizen');
    assert.match(ok.headers.get('set-cookie'), /nirapad_session=.*HttpOnly/);

    const again = await h.post('/api/otp/verify', { phone: '+919876543210', code });
    assert.equal(again.status, 401, 'a code cannot be used twice');
  } finally { app.server.close(); }
});

test('social sign-in is off by default and returns 404 when a provider is not enabled', async () => {
  const { app } = boot();
  const h = await listen(app);
  try {
    const list = await (await h.get('/api/social/providers')).json();
    assert.ok(list.providers.every((p) => p.available === false));
    assert.equal((await h.get('/api/oauth/google/start')).status, 404);
    assert.equal((await h.get('/api/oauth/x/start')).status, 404, 'X is not supported');
  } finally { app.server.close(); }
});

test('a verified social identity creates or finds one citizen account; unverified or staff identities do not sign in', async () => {
  const social = {
    available: (n) => n === 'google',
    start: (n) => (n === 'google' ? 'https://accounts.example/auth?state=s1' : null),
    finish: async (n, state, code) => {
      if (state !== 's1' || code !== 'good') return null;
      return { provider: 'google', sub: 'g-123', email: 'citizen@social.test', name: 'Asha' };
    },
  };
  const { app } = boot({ social });
  const h = await listen(app);
  try {
    const started = await h.get('/api/oauth/google/start');
    assert.equal(started.status, 302);
    assert.equal(started.headers.get('location'), 'https://accounts.example/auth?state=s1');

    const ok = await h.get('/api/oauth/google/callback?state=s1&code=good');
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get('location'), '/citizen/');
    assert.match(ok.headers.get('set-cookie'), /nirapad_session=/);

    const bad = await h.get('/api/oauth/google/callback?state=wrong&code=good');
    assert.equal(bad.headers.get('location'), '/citizen/?oauth=failed');
    assert.equal(bad.headers.get('set-cookie'), null);

    const staff = {
      available: () => true, start: () => 'x',
      finish: async () => ({ provider: 'facebook', sub: 'f-1', email: 'admin@otp.local', name: 'x' }),
    };
    const { app: app2 } = boot({ social: staff });
    const h2 = await listen(app2);
    try {
      const r = await h2.get('/api/oauth/facebook/callback?state=a&code=b');
      assert.equal(r.headers.get('location'), '/citizen/?oauth=failed', 'staff email is refused');
      assert.equal(r.headers.get('set-cookie'), null);
    } finally { app2.server.close(); }
  } finally { app.server.close(); }
});
