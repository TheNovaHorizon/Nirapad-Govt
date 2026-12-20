// A signed-in user sees only their own sessions, can end the others, and can never end the current one from the list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';

test('a user lists their sessions, ends another, and cannot end the current one', async () => {
  let mfaT = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sess-'));
  const app = createApp({ clock: () => mfaT, dataFile: path.join(dir, 's.db'), adminEmail: 'admin@sess.local', adminPassword: 'sessions-pass-12345', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // The admin account signs in with a one-time code. Each login moves to a fresh TOTP window, as api.test.js does.
    let mfaSecret = null;
    const post = (body) => fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: JSON.stringify(body) });
    const login = async () => {
      mfaT += 31000;
      let r = await post({ email: 'admin@sess.local', password: 'sessions-pass-12345', otp: mfaSecret ? codeAt(mfaSecret, Math.floor(mfaT / 30000)) : undefined });
      if (r.status === 401) {
        const first = await r.json();
        if (first.mfaSecret) mfaSecret = first.mfaSecret;
        if (mfaSecret) r = await post({ email: 'admin@sess.local', password: 'sessions-pass-12345', otp: codeAt(mfaSecret, Math.floor(mfaT / 30000)) });
      }
      assert.equal(r.status, 200);
      return r.headers.get('set-cookie').split(';')[0];
    };
    const cookieA = await login();
    const cookieB = await login();
    const headers = (c) => ({ Cookie: c, 'X-Requested-With': 'nirapad' });
    const list = await (await fetch(`${base}/api/me/sessions`, { headers: headers(cookieA) })).json();
    assert.equal(list.sessions.length, 2);
    assert.equal(list.sessions.filter((s) => s.current).length, 1, 'exactly one session is marked current');
    assert.ok(!JSON.stringify(list).includes(cookieA.split('=')[1]), 'no token is ever returned');

    const other = list.sessions.find((s) => !s.current);
    const self = list.sessions.find((s) => s.current);
    const endSelf = await fetch(`${base}/api/me/sessions/${self.id}/revoke`, { method: 'POST', headers: headers(cookieA) });
    assert.equal(endSelf.status, 409, 'the current session is not ended from the list');
    const endOther = await fetch(`${base}/api/me/sessions/${other.id}/revoke`, { method: 'POST', headers: headers(cookieA) });
    assert.equal(endOther.status, 200);
    assert.equal((await fetch(`${base}/api/me`, { headers: headers(cookieB) })).status, 401, 'the ended session no longer works');
    assert.equal((await fetch(`${base}/api/me`, { headers: headers(cookieA) })).status, 200, 'the current session still works');

    const cookieC = await login();
    const all = await (await fetch(`${base}/api/me/sessions/revoke-others`, { method: 'POST', headers: headers(cookieC) })).json();
    assert.equal(all.ended, 1, 'the one remaining other session is ended');
    assert.equal((await fetch(`${base}/api/me`, { headers: headers(cookieA) })).status, 401);
    assert.equal((await fetch(`${base}/api/me`, { headers: headers(cookieC) })).status, 200);
    assert.equal((await fetch(`${base}/api/me/sessions/zzzz/revoke`, { method: 'POST', headers: headers(cookieC) })).status, 400, 'malformed ids are refused');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
