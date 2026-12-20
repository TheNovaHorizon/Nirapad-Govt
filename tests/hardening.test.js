// Hardening checks: security headers on API and page responses, secure-cookie default, slow-client timeouts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-hard-'));
let app;
let base;

before(async () => {
  process.env.NIRAPAD_ADMIN_PASSWORD = 'admin-test-password-1';
  app = createApp({ dataFile: path.join(dir, 'store.json'), evalIntervalSec: 0, adminPassword: 'admin-test-password-1' });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const port = app.server.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('API responses carry the baseline security headers', async () => {
  const r = await fetch(`${base}/api/health`);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(r.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(r.headers.get('permissions-policy') || '', /camera=\(\)/);
});

test('HSTS is not sent on plain HTTP development responses', async () => {
  const r = await fetch(`${base}/api/health`);
  assert.equal(r.headers.get('strict-transport-security'), null);
});

test('static pages carry the strict content security policy and frame denial', async () => {
  const r = await fetch(`${base}/login/`);
  assert.equal(r.status, 200);
  const csp = r.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
});

test('timeouts bound slow clients on the HTTP server', () => {
  assert.equal(app.server.headersTimeout, 15000);
  assert.equal(app.server.requestTimeout, 30000);
  assert.equal(app.server.maxHeadersCount, 100);
});

test('HTML pages are never stored by a cache; scripts and styles may revalidate', async () => {
  const html = await fetch(`${base}/login/`);
  assert.equal(html.headers.get('cache-control'), 'no-store');
  const css = await fetch(`${base}/shared/base.css`);
  assert.equal(css.headers.get('cache-control'), 'no-cache');
});
