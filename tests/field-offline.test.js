// GRAM-MITRA offline behaviour in a real browser (architecture 8.3, acceptance: "72-hour offline operation target").
// Runs when CHROME_PATH points at Chrome or Chromium; skipped otherwise. Covers: the shell loads offline from the
// service-worker cache; entries survive reloads while offline; an entry observed 73 hours earlier is accepted on sync;
// a failed sync keeps the outbox; a retried sync does not duplicate anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';

const CHROME = process.env.CHROME_PATH;
const ADMIN = 'admin@field.local';
const PW = 'field-offline-pass-1';
const HOUR = 3600e3;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for: ${label}`);
    await wait(150);
  }
}

test('field app works offline: shell from cache, entries kept across reloads, 73-hour-old observations sync once', { skip: !CHROME && 'set CHROME_PATH to run the browser checks' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-field-'));
  const app = createApp({ dataFile: path.join(dir, 'f.db'), adminEmail: ADMIN, adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    // Sign in through the local form (enrol TOTP on first sign-in, then sign in with a code).
    const post = (body) => fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: JSON.stringify(body) });
    let login = await post({ email: ADMIN, password: PW });
    if (login.status === 401) {
      const enrol = await login.json();
      login = await post({ email: ADMIN, password: PW, otp: codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)) });
    }
    const raw = (login.headers.get('set-cookie') || '').split(';')[0];
    const value = raw.slice(raw.indexOf('=') + 1);
    assert.ok(value, 'sign-in must produce a session');

    const page = await browser.newPage();
    await page.setCookie({ name: 'nirapad_session', value, url: base });
    await page.goto(base + '/field/', { waitUntil: 'networkidle0' });
    await until(() => page.evaluate(() => [...document.querySelectorAll('#unit option')].some((o) => o.value)), 'units to load online');
    const unitId = await page.evaluate(() => [...document.querySelectorAll('#unit option')].find((o) => o.value).value);

    // 1. The service worker caches the shell, so the app opens with no network.
    await until(() => page.evaluate(async () => { await navigator.serviceWorker.ready; return (await caches.keys()).some((k) => k.startsWith('gram-mitra-shell-')); }), 'shell cached');
    await page.setOfflineMode(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await until(() => page.evaluate(() => !!document.getElementById('form')), 'app shell rendered offline');
    await until(() => page.evaluate(() => [...document.querySelectorAll('#unit option')].some((o) => o.value)), 'cached unit list offline');

    const submit = async (p, { note, observed }) => {
      await p.evaluate((u, n, o) => {
        document.getElementById('unit').value = u;
        document.getElementById('unit').dispatchEvent(new Event('change'));
        document.getElementById('note').value = n;
        document.getElementById('cfield').value = 'water_level_m';
        document.getElementById('cvalue').value = '71.2';
        if (o) document.getElementById('observed').value = o;
        document.getElementById('form').requestSubmit();
      }, unitId, note, observed ?? '');
    };
    const outboxCount = (p) => p.evaluate(() => document.querySelectorAll('#outbox > *').length);

    // 2. Entries saved while offline stay in the device outbox, and survive a reload.
    await submit(page, { note: 'offline-A' });
    await until(async () => (await outboxCount(page)) === 1, 'entry A in the outbox');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await until(() => page.evaluate(() => !!document.getElementById('form')), 'app shell after reload');
    await until(async () => (await outboxCount(page)) === 1, 'entry A still in the outbox after reload');

    // 3. An observation made 73 hours ago (the field-day scenario) is saved now and accepted when synced.
    const old = new Date(Date.now() - 73 * HOUR);
    const local = new Date(old.getTime() - old.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
    await submit(page, { note: 'offline-B-73h-old', observed: local });
    await until(async () => (await outboxCount(page)) === 2, 'entry B in the outbox');

    // 4. Going online, the first sync reaches the server and is stored, but its response is lost (503 to the page).
    //    The page must keep every entry, and the retry must not duplicate them.
    const cookie = `nirapad_session=${value}`;
    await page.setRequestInterception(true);
    let lost = false;
    let forwardedStatus = null;
    page.on('request', async (req) => {
      if (!lost && req.url().endsWith('/api/field/sync') && req.method() === 'POST') {
        lost = true;
        const forwarded = await fetch(req.url(), {
          method: 'POST',
          headers: { cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
          body: req.postData(),
        });
        forwardedStatus = forwarded.status;
        req.respond({ status: 503, contentType: 'text/plain', body: 'connection dropped' });
      } else req.continue();
    });
    await page.setOfflineMode(false);
    await page.evaluate(() => document.getElementById('sync').click());
    await until(() => lost, 'the first sync to reach the server');
    await wait(500);
    assert.equal(forwardedStatus, 200, 'the server stored the batch even though the page never saw the reply');
    assert.equal(await outboxCount(page), 2, 'a lost response must keep both entries on the device');

    // 5. The retry resends the same entries. The server answers "duplicate" for both, and the outbox empties.
    await page.evaluate(() => document.getElementById('sync').click());
    await until(async () => (await outboxCount(page)) === 0, 'outbox empties after the retry', 20000);
    await page.setRequestInterception(false);

    // 6. The server holds exactly one submission per entry, with the observation dates kept.
    const { submissions } = await (await fetch(base + '/api/field/submissions', { headers: { cookie } })).json();
    const count = (needle) => submissions.filter((s) => JSON.stringify(s).includes(needle)).length;
    assert.equal(count('offline-A'), 1, 'entry A is stored once despite the retry');
    assert.equal(count('offline-B-73h-old'), 1, 'entry B is stored once despite the retry');
    const b = submissions.find((s) => JSON.stringify(s).includes('offline-B-73h-old'));
    assert.ok(Math.abs(Date.parse(b.observedAt) - old.getTime()) < 2 * 60e3, 'the 73-hour-old observation keeps its own time');
  } finally {
    await browser.close();
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
