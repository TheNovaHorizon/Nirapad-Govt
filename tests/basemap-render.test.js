// Real-browser check that the control room draws the land-outline base map under the strict CSP, with no page errors.
// Runs when CHROME_PATH is set; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';

const CHROME = process.env.CHROME_PATH;
const ADMIN = 'admin@render.local';
const PW = 'basemap-render-pass-1';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${label}`);
    await wait(200);
  }
}

test('the control room draws the land-outline base map with no page errors', { skip: !CHROME && 'set CHROME_PATH to run the browser checks' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-render-'));
  const app = createApp({ dataFile: path.join(dir, 'r.db'), adminEmail: ADMIN, adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const post = (body) => fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: JSON.stringify(body) });
    let login = await post({ email: ADMIN, password: PW });
    if (login.status === 401) {
      const enrol = await login.json();
      login = await post({ email: ADMIN, password: PW, otp: codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)) });
    }
    const raw = (login.headers.get('set-cookie') || '').split(';')[0];
    const value = raw.slice(raw.indexOf('=') + 1);

    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    // MapLibre fetches the outline inside a worker, which page-level listeners do not see, so the server records it.
    const landRequests = [];
    app.server.on('request', (req) => { if (req.url.endsWith('/land-110m.geojson')) landRequests.push(req.url); });
    await page.setCookie({ name: 'nirapad_session', value, url: base });
    await page.goto(base + '/control-room/', { waitUntil: 'networkidle0' });

    // The map mounts with a canvas inside #map; the land layer is fetched from this origin.
    await until(() => page.evaluate(() => !!document.querySelector('#map canvas')), 'map canvas');
    await until(() => landRequests.length > 0, 'land outline request');
    assert.ok(landRequests.length >= 1, 'the outline is requested from this origin');
    // Give the style time to compose, then check that no error was reported.
    await wait(1500);
    const blocked = errors.filter((e) => /Content Security Policy|Refused to|blocked/i.test(e));
    assert.deepEqual(blocked, [], 'the strict CSP must not block the base map');
    assert.deepEqual(errors, [], 'the control room reports no page errors');
  } finally {
    await browser.close();
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
