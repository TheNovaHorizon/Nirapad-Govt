// Passkeys: fail-closed configuration, single-use purpose-bound challenges, and rejection of unverifiable responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { createPasskeyService } from '../services/api/passkeys.js';

const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('the passkey service refuses to run without a relying-party id and an https or localhost origin', () => {
  assert.equal(createPasskeyService({ rpID: undefined, origin: undefined }).configured, false);
  assert.equal(createPasskeyService({ rpID: 'gov.example', origin: 'http://gov.example' }).configured, false, 'plain http is refused off localhost');
  assert.equal(createPasskeyService({ rpID: 'gov.example', origin: 'https://gov.example' }).configured, true);
  assert.equal(createPasskeyService({ rpID: 'localhost', origin: 'http://localhost:3000' }).configured, true);
});

test('challenges are single use and purpose-bound; passkey routes fail closed and refuse forged responses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-pk-'));
  const sent = [];
  let mfaT = Date.now();
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  const base = (port) => `http://127.0.0.1:${port}`;
  const mk = () => createApp({ clock: () => mfaT, dataFile: path.join(dir, `p-${Math.random()}.db`), adminEmail: 'admin@pk.local', adminPassword: 'passkey-admin-pass-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, mailer: async (m) => { sent.push(m); } });

  // 1. Not configured: every passkey route answers 503 and does nothing.
  await withEnv({ NIRAPAD_RP_ID: '', NIRAPAD_PUBLIC_ORIGIN: '' }, async () => {
    const app = mk();
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    try {
      const r = await fetch(`${base(app.server.address().port)}/api/passkeys/login/options`, { method: 'POST', headers: H });
      assert.equal(r.status, 503);
    } finally { app.server.close(); }
  });

  // 2. Configured: challenges are issued, used once, and bad responses are refused.
  await withEnv({ NIRAPAD_RP_ID: 'localhost', NIRAPAD_PUBLIC_ORIGIN: 'http://localhost:3999' }, async () => {
    const app = mk();
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const b = base(app.server.address().port);
    try {
      const o = await (await fetch(`${b}/api/passkeys/login/options`, { method: 'POST', headers: H })).json();
      assert.equal(o.options.rpId, 'localhost');
      assert.equal(o.options.userVerification, 'required', 'user verification is required');
      assert.ok(o.options.challenge.length >= 22, 'challenge is long enough');
      assert.ok(o.key && o.key.length >= 30);

      const junk = { id: 'AAAAAAAAAAAAAAAAAAAAAA', rawId: 'AAAAAAAAAAAAAAAAAAAAAA', type: 'public-key', response: { authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }, clientExtensionResults: {} };
      const first = await fetch(`${b}/api/passkeys/login/verify`, { method: 'POST', headers: H, body: JSON.stringify({ key: o.key, response: junk }) });
      assert.equal(first.status, 401, 'a forged response is refused');
      const replay = await fetch(`${b}/api/passkeys/login/verify`, { method: 'POST', headers: H, body: JSON.stringify({ key: o.key, response: junk }) });
      assert.equal(replay.status, 401, 'the same challenge cannot be used twice');
      assert.equal((await fetch(`${b}/api/passkeys/login/verify`, { method: 'POST', headers: H, body: JSON.stringify({ key: 'nope', response: junk }) })).status, 401);

      // A registration challenge is not accepted as a sign-in challenge.
      const s = await fetch(`${b}/api/citizen/signup`, { method: 'POST', headers: H, body: JSON.stringify({ name: 'Ravi', email: 'ravi@pk.example', password: 'citizen-pass-12345' }) });
      assert.equal(s.status, 200);
      const token = new URL(sent[0].text.match(/\/citizen\/\S+/)[0], b).searchParams.get('verify');
      await fetch(`${b}/api/citizen/verify`, { method: 'POST', headers: H, body: JSON.stringify({ token }) });
      const login = await fetch(`${b}/api/auth/login`, { method: 'POST', headers: H, body: JSON.stringify({ email: 'ravi@pk.example', password: 'citizen-pass-12345' }) });
      const cookie = login.headers.get('set-cookie').split(';')[0];
      const reg = await (await fetch(`${b}/api/passkeys/register/options`, { method: 'POST', headers: { ...H, Cookie: cookie } })).json();
      assert.equal(reg.options.rp.id, 'localhost');
      assert.equal(reg.options.authenticatorSelection.userVerification, 'required');
      const crossed = await fetch(`${b}/api/passkeys/login/verify`, { method: 'POST', headers: H, body: JSON.stringify({ key: reg.key, response: junk }) });
      assert.equal(crossed.status, 401, 'a registration challenge cannot sign someone in');

      // Passkey routes need a signed-in user to manage passkeys, and reject malformed ids.
      assert.equal((await fetch(`${b}/api/me/passkeys`)).status, 401);
      const list = await (await fetch(`${b}/api/me/passkeys`, { headers: { Cookie: cookie } })).json();
      assert.deepEqual(list.passkeys, []);
      assert.equal((await fetch(`${b}/api/me/passkeys/short/remove`, { method: 'POST', headers: { ...H, Cookie: cookie } })).status, 400);
      assert.equal((await fetch(`${b}/api/me/passkeys/AAAAAAAAAAAAAAAA/remove`, { method: 'POST', headers: { ...H, Cookie: cookie } })).status, 404);
    } finally { app.server.close(); }
  });
  fs.rmSync(dir, { recursive: true, force: true });
});
