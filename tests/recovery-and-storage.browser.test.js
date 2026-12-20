// Browser checks for two things that node tests cannot reach: the account recovery pages on the sign-in page (C2), and
// the sealed local records in a real browser's IndexedDB with WebCrypto (C7).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { sha256, newToken } from '../services/api/auth.js';

const CHROME = process.env.CHROME_PATH;
const skip = CHROME && fs.existsSync(CHROME) ? false : 'set CHROME_PATH to run the browser checks';
const ADMIN = 'rec-admin@rec.local';
const NEW_PW = 'browser-recovered-pass-1';
const servers = [];
after(() => { for (const s of servers) s.close(); });

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-recbrowser-'));
  const app = createApp({
    dataFile: path.join(dir, 'b.db'), adminEmail: 'owner@rec.local', adminPassword: 'owner-password-1234', log: () => {},
    evalIntervalSec: 0, outboxIntervalSec: 0, mailer: async () => true,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  servers.push(app.server);
  addUserOffline(app.store, { email: ADMIN, name: 'Recovering admin', role: 'admin', password: 'old-password-1234' }, 'system:test-setup');
  // The state an approved recovery leaves behind: no password, and a one-time completion link.
  const token = newToken();
  const u = app.store.data.users.find((x) => x.email === ADMIN);
  u.passwordHash = null;
  u.recovery = { change: 'cr-browser', hash: sha256(token), expires: new Date(Date.now() + 3600e3).toISOString(), usedAt: null };
  return { app, base: `http://127.0.0.1:${app.server.address().port}`, token };
}
const launch = () => puppeteer.launch({ headless: true, args: ['--no-sandbox'], executablePath: CHROME });

test('the recovery pages request a link, and a completion link sets a new password', { skip }, async () => {
  const { app, base, token } = await setup();
  const browser = await launch();
  const logs = [];
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
    page.on('response', (r) => { if (r.url().includes('/api/auth/recover')) logs.push('response ' + r.status() + ' ' + r.url()); });
    const waitText = async (text, step) => {
      try { await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 8000 }, text); }
      catch (e) {
        const body = await page.evaluate(() => document.body.innerText).catch(() => '?');
        throw new Error(`${step}: ${e.message}\nPAGE: ${body.slice(0, 500)}\nLOG: ${logs.join(' | ')}`);
      }
    };
    await page.goto(base + '/login/', { waitUntil: 'networkidle0' });
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Lost access/.test(b.textContent)).click());
    await page.waitForSelector('#recover-email', { visible: true, timeout: 8000 }).catch(async (e) => {
      throw new Error('email form: ' + e.message + ' PAGE: ' + (await page.evaluate(() => document.body.innerText)).slice(0, 300));
    });
    await page.type('#recover-email', ADMIN);
    await page.keyboard.press('Enter');
    await waitText('we have sent instructions', 'request');

    await page.goto(`${base}/login/?recover=${token}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#recover-password', { visible: true, timeout: 8000 }).catch(async (e) => {
      throw new Error('password form: ' + e.message + ' PAGE: ' + (await page.evaluate(() => document.body.innerText)).slice(0, 300));
    });
    await page.type('#recover-password', NEW_PW);
    await page.type('#recover-password2', NEW_PW);
    await page.keyboard.press('Enter');
    await waitText('Your password is set', 'completion');

    const u = app.store.data.users.find((x) => x.email === ADMIN);
    assert.ok(u.passwordHash, 'a new password is stored');
    assert.ok(u.recovery.usedAt, 'the completion link is recorded as used');
    assert.deepEqual(errors, [], 'no page errors');
  } finally {
    await browser.close();
  }
});

test('sealed local records use a non-extractable key in the browser, and the stored row holds no readable text', { skip }, async () => {
  const { base } = await setup();
  const browser = await launch();
  try {
    const page = await browser.newPage();
    // The served CSP allows scripts from the origin only; the Blob import is a test-harness load of the same source.
    await page.setBypassCSP(true);
    await page.goto(base + '/login/', { waitUntil: 'networkidle0' });
    const src = fs.readFileSync(path.resolve('web/field/secure-store.js'), 'utf8');
    const result = await page.evaluate(async (src) => {
      // The served field files are allowlisted, so the module is loaded from the same source through a Blob URL.
      const { initSecureStore, sealRecord, openRecord } = await import(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('secure-check', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('meta', { keyPath: 'key' }); r.result.createObjectStore('outbox', { keyPath: 'clientId' }); };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const run = (store, mode, fn) => new Promise((res, rej) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => res(req?.result);
        tx.onerror = () => rej(tx.error);
      });
      initSecureStore({ getRow: (s, k) => run(s, 'readonly', (o) => o.get(k)), putRow: (s, v) => run(s, 'readwrite', (o) => o.put(v)) });
      const note = 'culvert water 40 cm above the mark';
      const sealed = await sealRecord({ clientId: 'c1', note });
      await run('outbox', 'readwrite', (o) => o.put({ clientId: 'c1', sealed }));
      const raw = await run('outbox', 'readonly', (o) => o.get('c1'));
      const keyRow = await run('meta', 'readonly', (o) => o.get('cryptoKey'));
      let exportable = true;
      try { await crypto.subtle.exportKey('raw', keyRow.value); } catch { exportable = false; }
      return {
        leaksNote: JSON.stringify(raw).includes('culvert'),
        roundTrip: (await openRecord(raw.sealed)).note === note,
        keyStored: Boolean(keyRow?.value),
        exportable,
      };
    }, src);
    assert.equal(result.leaksNote, false, 'the raw IndexedDB row holds no readable observation text');
    assert.equal(result.roundTrip, true, 'the record opens with the stored key');
    assert.equal(result.keyStored, true, 'the key is stored in IndexedDB');
    assert.equal(result.exportable, false, 'the key cannot be exported from the page');
  } finally {
    await browser.close();
  }
});
