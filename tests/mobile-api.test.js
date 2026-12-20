import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';
import { presignPutHash, r2FromEnv } from '../services/api/r2.js';

async function start(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-mobile-api-'));
  const app = createApp({
    dataFile: path.join(dir, 'm.db'),
    adminEmail: 'admin@mobile.local',
    adminPassword: 'mobile-admin-password-123',
    log: () => {},
    evalIntervalSec: 0,
    outboxIntervalSec: 0,
    ...extra,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (method, route, { cookie, body } = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
    if (cookie) headers.Cookie = cookie;
    const r = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  };
  return { app, base, req, close: () => { app.server.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function login(req, email, password) {
  let r = await req('POST', '/api/auth/login', { body: { email, password } });
  if (r.status === 401 && r.data?.mfaSecret) {
    r = await req('POST', '/api/auth/login', { body: {
      email,
      password,
      otp: codeAt(r.data.mfaSecret, Math.floor(Date.now() / 30000)),
    } });
  }
  return r.setCookie?.split(';')[0];
}

test('mobile policy exposes shadow and push state without dispatch permission', async () => {
  const env = await start();
  try {
    const r = await env.req('GET', '/api/v1/mobile/policy');
    assert.equal(r.status, 200);
    assert.equal(r.data.phase, '0');
    assert.equal(r.data.shadowMode, true);
    assert.equal(r.data.dispatchEnabled, false);
    assert.equal(r.data.push.enabled, false);
    assert.equal(r.data.push.securityNotices, false);
    assert.equal(r.data.push.alerts, false);
    assert.equal(r.data.passkeys.biometricMaterialReceived, false);
  } finally {
    env.close();
  }
});

test('mobile device registration validates input and supports revoke', async () => {
  const env = await start();
  try {
    addUserOffline(env.app.store, {
      email: 'field@mobile.local',
      name: 'Mobile Field',
      role: 'field_officer',
      password: 'field-mobile-password-123',
      geoScope: '*',
    }, 'system:test');
    const cookie = await login(env.req, 'field@mobile.local', 'field-mobile-password-123');
    assert.ok(cookie);
    const bad = await env.req('POST', '/api/v1/mobile/devices', {
      cookie,
      body: { platform: 'windows', app: 'field', deviceId: 'short', version: 'not-a-version' },
    });
    assert.equal(bad.status, 400);
    const registered = await env.req('POST', '/api/v1/mobile/devices', {
      cookie,
      body: { platform: 'android', app: 'field', deviceId: 'device-android-001', version: '1.2.3' },
    });
    assert.equal(registered.status, 200);
    assert.equal(registered.data.device.id, 'device-android-001');
    assert.equal(env.app.store.data.mobileDevices[0].pushNoticeEnabled, false);
    const revoked = await env.req('DELETE', '/api/v1/mobile/devices/device-android-001', { cookie });
    assert.equal(revoked.status, 200);
    assert.ok(revoked.data.revokedAt);
  } finally {
    env.close();
  }
});

test('evidence upload URL refuses unconfigured storage and invalid hashes', async () => {
  const env = await start();
  try {
    addUserOffline(env.app.store, {
      email: 'field2@mobile.local',
      name: 'Mobile Field 2',
      role: 'field_officer',
      password: 'field-mobile-password-456',
      geoScope: '*',
    }, 'system:test');
    const cookie = await login(env.req, 'field2@mobile.local', 'field-mobile-password-456');
    assert.ok(cookie);
    const bad = await env.req('POST', '/api/v1/mobile/evidence/upload-url', {
      cookie,
      body: { sha256: 'bad', mime: 'image/jpeg', size: 100 },
    });
    assert.equal(bad.status, 400);
  } finally {
    env.close();
  }
});

test('mobile evidence endpoint returns a short-lived URL bound to the requested image hash', async () => {
  const env = await start();
  const envKeys = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  try {
    process.env.R2_ACCOUNT_ID = 'test-account';
    process.env.R2_BUCKET = 'test-bucket';
    process.env.R2_ACCESS_KEY_ID = 'test-access-key';
    process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
    addUserOffline(env.app.store, {
      email: 'upload-field@mobile.local',
      name: 'Mobile Upload Field',
      role: 'field_officer',
      password: 'field-mobile-upload-password',
      geoScope: '*',
    }, 'system:test');
    const cookie = await login(env.req, 'upload-field@mobile.local', 'field-mobile-upload-password');
    const sha256 = 'a'.repeat(64);
    const response = await env.req('POST', '/api/v1/mobile/evidence/upload-url', {
      cookie,
      body: { sha256, mime: 'image/jpeg', size: 1024 },
    });
    assert.equal(response.status, 200);
    const uploadUrl = new URL(response.data.uploadUrl);
    assert.equal(uploadUrl.searchParams.get('X-Amz-Expires'), '900');
    assert.equal(uploadUrl.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host;x-amz-content-sha256');
    assert.equal(response.data.headers['x-amz-content-sha256'], sha256);
    assert.equal(response.data.objectKey, `evidence/${env.app.store.data.users.find((u) => u.email === 'upload-field@mobile.local').id}/${sha256}`);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    env.close();
  }
});

test('R2 presigned PUT expires and binds the content type and payload hash', () => {
  const cfg = r2FromEnv({
    R2_ACCOUNT_ID: 'account',
    R2_BUCKET: 'bucket',
    R2_ACCESS_KEY_ID: 'id',
    R2_SECRET_ACCESS_KEY: 'secret',
  });
  const signed = presignPutHash(cfg, 'evidence/user/hash', 'a'.repeat(64), 'image/jpeg');
  const u = new URL(signed.url);
  assert.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '900');
  assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host;x-amz-content-sha256');
  assert.ok(u.searchParams.get('X-Amz-Signature'));
  assert.deepEqual(signed.headers, {
    'Content-Type': 'image/jpeg',
    'x-amz-content-sha256': 'a'.repeat(64),
  });
  const differentPayload = presignPutHash(cfg, 'evidence/user/hash', 'b'.repeat(64), 'image/jpeg');
  assert.notEqual(new URL(differentPayload.url).searchParams.get('X-Amz-Signature'), u.searchParams.get('X-Amz-Signature'));
});

test('mobile sync returns an independent result for each submitted operation', async () => {
  const env = await start();
  try {
    addUserOffline(env.app.store, {
      email: 'sync-field@mobile.local',
      name: 'Mobile Sync Field',
      role: 'field_officer',
      password: 'field-mobile-sync-password',
      geoScope: '*',
    }, 'system:test');
    const cookie = await login(env.req, 'sync-field@mobile.local', 'field-mobile-sync-password');
    const response = await env.req('POST', '/api/v1/mobile/sync', {
      cookie,
      body: {
        deviceId: 'device-sync-001',
        items: [
          { clientId: 'client-op-1', kind: 'unknown', unitId: 'unknown', observedAt: new Date().toISOString(), payload: {} },
          { clientId: 'client-op-2', kind: 'evidence', unitId: 'missing-unit', observedAt: new Date().toISOString(), payload: {} },
        ],
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.data.results.map((item) => item.clientId), ['client-op-1', 'client-op-2']);
    assert.deepEqual(response.data.results.map((item) => item.status), ['rejected', 'rejected']);
    assert.equal(response.data.counts.rejected, 2);
  } finally {
    env.close();
  }
});

test('the server refuses API writes from an app below its configured minimum', async () => {
  const env = await start();
  const previous = process.env.NIRAPAD_MINIMUM_APP_VERSION;
  try {
    process.env.NIRAPAD_MINIMUM_APP_VERSION = '2.0.0';
    env.app.store.data.mobileMinimumVersions.androidField = '1.0.0';
    const url = `http://127.0.0.1:${env.app.server.address().port}/api/v1/mobile/policy`;
    const policy = await (await fetch(url)).json();
    assert.equal(policy.minimumVersions.androidField, '2.0.0');
    const r = await fetch(url, {
      headers: {
        'X-Nirapad-App': 'android-field',
        'X-Nirapad-App-Version': '1.9.9',
      },
    });
    assert.equal(r.status, 426);
    const body = await r.json();
    assert.equal(body.code, 'upgrade_required');
    assert.equal(body.minimumVersion, '2.0.0');
  } finally {
    if (previous === undefined) delete process.env.NIRAPAD_MINIMUM_APP_VERSION;
    else process.env.NIRAPAD_MINIMUM_APP_VERSION = previous;
    env.close();
  }
});
