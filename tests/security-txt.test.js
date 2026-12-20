// The RFC 9116 disclosure file is served only when its contact and expiry are configured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sectxt-'));
  const app = createApp({ dataFile: path.join(dir, 's.db'), adminEmail: 'admin@sectxt.local', adminPassword: 'sectxt-pass-12345', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${app.server.address().port}`); }
  finally { app.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('security.txt is not published unless contact and expiry are configured', async () => {
  const saved = { c: process.env.NIRAPAD_SECURITY_CONTACT, e: process.env.NIRAPAD_SECURITY_EXPIRES };
  delete process.env.NIRAPAD_SECURITY_CONTACT; delete process.env.NIRAPAD_SECURITY_EXPIRES;
  try {
    await withApp(async (base) => {
      assert.equal((await fetch(`${base}/.well-known/security.txt`)).status, 404);
    });
  } finally {
    if (saved.c !== undefined) process.env.NIRAPAD_SECURITY_CONTACT = saved.c;
    if (saved.e !== undefined) process.env.NIRAPAD_SECURITY_EXPIRES = saved.e;
  }
});

test('security.txt serves Contact and Expires when configured, and a bad expiry is refused', async () => {
  const saved = { c: process.env.NIRAPAD_SECURITY_CONTACT, e: process.env.NIRAPAD_SECURITY_EXPIRES };
  process.env.NIRAPAD_SECURITY_CONTACT = 'mailto:security@example.org';
  process.env.NIRAPAD_SECURITY_EXPIRES = '2027-12-31T00:00:00Z';
  try {
    await withApp(async (base) => {
      const r = await fetch(`${base}/.well-known/security.txt`);
      assert.equal(r.status, 200);
      const text = await r.text();
      assert.match(text, /^Contact: mailto:security@example\.org$/m);
      assert.match(text, /^Expires: 2027-12-31T00:00:00\.000Z$/m);
    });
    process.env.NIRAPAD_SECURITY_EXPIRES = 'not-a-date';
    await withApp(async (base) => {
      assert.equal((await fetch(`${base}/.well-known/security.txt`)).status, 404);
    });
  } finally {
    if (saved.c === undefined) delete process.env.NIRAPAD_SECURITY_CONTACT; else process.env.NIRAPAD_SECURITY_CONTACT = saved.c;
    if (saved.e === undefined) delete process.env.NIRAPAD_SECURITY_EXPIRES; else process.env.NIRAPAD_SECURITY_EXPIRES = saved.e;
  }
});
