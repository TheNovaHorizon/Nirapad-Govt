// Report exports over HTTP (PDF section 10): every format decodes, and each export is audited with its hash.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../services/api/index.js';
import { readFirstSheet } from '../services/api/xlsx.js';
import { codeAt } from '../services/api/mfa.js';
let mfaT = Date.now();
const mfaTime = () => mfaT;
const mfaSecrets = new Map();
const login = async (email, password) => {
  mfaT += 31000;
  let r = await req('POST', '/api/auth/login', { body: { email, password, otp: mfaSecrets.has(email) ? codeAt(mfaSecrets.get(email), Math.floor(mfaT / 30000)) : undefined } });
  if (r.status === 401 && r.data?.mfaSecret) {
    mfaSecrets.set(email, r.data.mfaSecret);
    r = await req('POST', '/api/auth/login', { body: { email, password, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
  }
  assert.ok(r.setCookie, 'sign-in returned a session cookie; got ' + r.status + ' ' + JSON.stringify(r.data));
  return r.setCookie.split(';')[0];
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-rep-'));
let app, base, admin;

const req = async (method, p, { cookie, body } = {}) => {
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
};

before(async () => {
  app = createApp({ clock: mfaTime,  dataFile: path.join(dir, 'r.db'), adminPassword: 'admin-test-password-1', adminEmail: 'admin@test.local', log: () => {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
  admin = await login('admin@test.local', 'admin-test-password-1');
});
after(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('each export format is returned, decodes, and matches its declared hash', async () => {
  for (const format of ['csv', 'json', 'pdf', 'xlsx']) {
    const r = await req('POST', '/api/reports', { cookie: admin, body: { format } });
    assert.equal(r.status, 200, `${format}: ${JSON.stringify(r.data)}`);
    const bytes = Buffer.from(r.data.contentBase64, 'base64');
    assert.equal(bytes.length, r.data.bytes);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), r.data.sha256, `${format} hash`);
    if (format === 'pdf') assert.ok(bytes.toString('latin1', 0, 5) === '%PDF-');
    if (format === 'xlsx') assert.equal(readFirstSheet(bytes).headers[0], 'Field');
  }
});

test('an unknown format is refused', async () => {
  const r = await req('POST', '/api/reports', { cookie: admin, body: { format: 'docx' } });
  assert.equal(r.status, 400);
});

test('every export is recorded in the audit log with its format and hash', async () => {
  const exp = await req('POST', '/api/reports', { cookie: admin, body: { format: 'csv' } });
  const audit = await req('GET', '/api/audit', { cookie: admin });
  const entries = (audit.data.entries ?? audit.data.audit ?? audit.data.events ?? []);
  const found = entries.find((e) => e.action === 'report.export' && e.detail?.sha256 === exp.data.sha256)
    || entries.find((e) => e.event === 'report.export' && e.detail?.sha256 === exp.data.sha256);
  assert.ok(found, `expected an audit entry for the export; audit had ${entries.length} entries`);
});
