// Number + passkey sign-in: no SMS, fails closed without its keys, and gives the same answer for unknown numbers.
// A real authenticator ceremony is not run here (needs a device); see docs/BLUEPRINT-COVERAGE.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

const KEYS = { NIRAPAD_RP_ID: 'localhost', NIRAPAD_PUBLIC_ORIGIN: 'http://localhost:3000', NIRAPAD_PHONE_KEY: 'phone-test-key-0123456789abcdef0123456789' };

async function boot(env) {
  const saved = {};
  for (const k of ['NIRAPAD_RP_ID', 'NIRAPAD_PUBLIC_ORIGIN', 'NIRAPAD_PHONE_KEY']) saved[k] = process.env[k];
  for (const k of ['NIRAPAD_RP_ID', 'NIRAPAD_PUBLIC_ORIGIN', 'NIRAPAD_PHONE_KEY']) {
    if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-phone-'));
  const app = createApp({
    clock: () => Date.now(), dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@phone.local', adminPassword: 'phone-admin-pass-12345',
    log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, mailer: async () => true,
  });
  for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  return {
    app,
    post: (p, body) => fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body), redirect: 'manual' }),
  };
}

test('number sign-in is off unless its phone key and passkey origin are configured', async () => {
  const { app, post } = await boot({});
  try {
    assert.equal((await post('/api/passkeys/phone-login/options', { phone: '+919876543210' })).status, 503);
    assert.equal((await post('/api/me/phone', { phone: '+919876543210' })).status, 401, 'linking needs a signed-in citizen');
  } finally { app.server.close(); }
});

test('an unknown number gets the same shape of answer as a real one, and no sign-in happens', async () => {
  const { app, post } = await boot(KEYS);
  try {
    const a = await post('/api/passkeys/phone-login/options', { phone: '+919876543210' });
    assert.equal(a.status, 200);
    const ja = await a.json();
    assert.ok(ja.key && ja.options.challenge);
    assert.equal(ja.options.allowCredentials.length, 1, 'a made-up credential id is offered so the answer looks the same');
    assert.equal(ja.options.userVerification, 'required');

    const b = await post('/api/passkeys/phone-login/options', { phone: '+919876543211' });
    const jb = await b.json();
    assert.equal(jb.options.allowCredentials.length, 1);
    assert.notEqual(jb.options.allowCredentials[0].id, ja.options.allowCredentials[0].id);

    const bogus = await post('/api/passkeys/phone-login/verify', { key: ja.key, response: { id: 'AAAAAAAAAAAAAAAAAAAAAA', rawId: 'AAAAAAAAAAAAAAAAAAAAAA', type: 'public-key', response: {} } });
    assert.equal(bogus.status, 401);
    assert.equal((await post('/api/passkeys/phone-login/verify', { key: 'nope', response: {} })).status, 401);
  } finally { app.server.close(); }
});

test('a malformed number is refused before any lookup', async () => {
  const { app, post } = await boot(KEYS);
  try {
    assert.equal((await post('/api/passkeys/phone-login/options', { phone: '98765' })).status, 400);
    assert.equal((await post('/api/passkeys/phone-login/options', { phone: '<script>' })).status, 400);
  } finally { app.server.close(); }
});

test('a challenge cannot be reused for another login', async () => {
  const { app, post } = await boot(KEYS);
  try {
    const { key } = await (await post('/api/passkeys/phone-login/options', { phone: '+919876543210' })).json();
    const first = await post('/api/passkeys/phone-login/verify', { key, response: {} });
    const second = await post('/api/passkeys/phone-login/verify', { key, response: {} });
    assert.equal(first.status, 401);
    assert.equal(second.status, 401);
  } finally { app.server.close(); }
});
