// App-link files: served only when configured and well formed, so the native apps can be verified for this site.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

const CERT = Array.from({ length: 32 }, (_, i) => (i % 2 ? 'AB' : 'CD')).join(':');
const ENV = { NIRAPAD_ANDROID_PACKAGE: 'in.nirapad.app', NIRAPAD_ANDROID_SHA256: CERT, NIRAPAD_IOS_APP_ID: 'ABCDE12345.in.nirapad.app' };

async function get(env, p) {
  const keys = [
    'NIRAPAD_ANDROID_PACKAGE',
    'NIRAPAD_ANDROID_FIELD_PACKAGE',
    'NIRAPAD_ANDROID_CITIZEN_PACKAGE',
    'NIRAPAD_ANDROID_SHA256',
    'NIRAPAD_IOS_APP_ID',
    'NIRAPAD_IOS_FIELD_APP_ID',
    'NIRAPAD_IOS_CITIZEN_APP_ID',
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) { delete process.env[k]; if (env[k]) process.env[k] = env[k]; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-links-'));
  const app = createApp({ dataFile: path.join(dir, 'l.db'), adminEmail: 'a@links.local', adminPassword: 'links-admin-pass-12345', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  try {
    return await fetch(`http://127.0.0.1:${app.server.address().port}${p}`);
  } finally {
    app.server.close();
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

test('the Android link file is missing unless package and certificate are configured', async () => {
  assert.equal((await get({}, '/.well-known/assetlinks.json')).status, 404);
  assert.equal((await get({ NIRAPAD_ANDROID_PACKAGE: 'bad package!' , NIRAPAD_ANDROID_SHA256: CERT }, '/.well-known/assetlinks.json')).status, 404);
  assert.equal((await get({ NIRAPAD_ANDROID_PACKAGE: 'in.nirapad.app', NIRAPAD_ANDROID_SHA256: 'not-a-fingerprint' }, '/.well-known/assetlinks.json')).status, 404);
});

test('the Android link file names the package and its certificate fingerprints', async () => {
  const r = await get(ENV, '/.well-known/assetlinks.json');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  const [entry] = await r.json();
  assert.deepEqual(entry.relation, ['delegate_permission/common.handle_all_urls']);
  assert.equal(entry.target.package_name, 'in.nirapad.app');
  assert.deepEqual(entry.target.sha256_cert_fingerprints, [CERT]);
});

test('the Android link file serves separate Field and Citizen package entries', async () => {
  const r = await get({
    NIRAPAD_ANDROID_FIELD_PACKAGE: 'in.nirapad.field',
    NIRAPAD_ANDROID_CITIZEN_PACKAGE: 'in.nirapad.citizen',
    NIRAPAD_ANDROID_SHA256: CERT,
  }, '/.well-known/assetlinks.json');
  assert.equal(r.status, 200);
  const entries = await r.json();
  assert.deepEqual(entries.map((e) => e.target.package_name), ['in.nirapad.field', 'in.nirapad.citizen']);
});

test('the iOS association file is missing unless the app id is well formed, and lists the app for passkeys', async () => {
  assert.equal((await get({ NIRAPAD_IOS_APP_ID: 'in.nirapad.app' }, '/.well-known/apple-app-site-association')).status, 404);
  const r = await get(ENV, '/.well-known/apple-app-site-association');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.webcredentials.apps, ['ABCDE12345.in.nirapad.app']);
  assert.deepEqual(body.applinks.details[0].paths, ['/citizen/*', '/field/*', '/control-room/*']);
});

test('the iOS association file can list separate Field and Citizen app IDs', async () => {
  const r = await get({
    NIRAPAD_IOS_FIELD_APP_ID: 'ABCDE12345.in.nirapad.field',
    NIRAPAD_IOS_CITIZEN_APP_ID: 'ABCDE12345.in.nirapad.citizen',
  }, '/.well-known/apple-app-site-association');
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual(body.webcredentials.apps, ['ABCDE12345.in.nirapad.field', 'ABCDE12345.in.nirapad.citizen']);
  assert.deepEqual(body.applinks.details[0].paths, ['/citizen/*', '/field/*', '/control-room/*']);
});
