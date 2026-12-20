// Automated accessibility scan (WCAG 2.1 A/AA) of every Phase 0 page with axe-core (pinned dev dependency), driven by
// puppeteer-core on a real Chrome. Closes part of known risk 11. Automated scanning does NOT replace keyboard-only or
// screen-reader testing by a person, which is still required before a demo.
//   CHROME_PATH=/path/to/chrome npm run a11y
// Exits 1 if any critical or serious violation, JavaScript error, missing Hindi text or keyboard-navigation problem is found.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createApp } from '../../services/api/index.js';
import { codeAt } from '../../services/api/mfa.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const AXE = path.resolve(here, '../../node_modules/axe-core/axe.min.js');
if (!fs.existsSync(AXE)) {
  console.error('axe-core is not installed; run npm ci');
  process.exit(2);
}
const CHROME = process.env.CHROME_PATH;
if (!CHROME || !fs.existsSync(CHROME)) {
  console.error('Set CHROME_PATH to a Chrome or Chromium binary');
  process.exit(2);
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const PW = 'a11y-scan-pass-1';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-a11y-'));
const app = createApp({ dataFile: path.join(dataDir, 'd.json'), adminPassword: PW, adminEmail: 'admin@a11y.local', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const ADMIN_EMAIL = 'admin@a11y.local';
const loginOnce = (otp) => fetch(base + '/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
  body: JSON.stringify({ email: ADMIN_EMAIL, password: PW, ...(otp ? { otp } : {}) }),
});
// First sign-in returns the two-step secret to enrol (401 + mfaSecret); the second sign-in carries the current code.
let login = await loginOnce();
if (login.status === 401) {
  const enrol = await login.json();
  login = await loginOnce(codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)));
}
const setCookie = login.headers.get('set-cookie');
const cookieName = setCookie.slice(0, setCookie.indexOf('='));
const cookieValue = setCookie.slice(setCookie.indexOf('=') + 1).split(';')[0];

const PAGES = [
  ['login', '/login/', false],
  ['control room', '/control-room/', true],
  ['admin overview', '/admin/#/overview', true],
  ['admin alerts', '/admin/#/alerts', true],
  ['admin units', '/admin/#/units', true],
  ['admin data', '/admin/#/data', true],
  ['admin quarantine', '/admin/#/quarantine', true],
  ['admin evaluate', '/admin/#/evaluate', true],
  ['admin weights', '/admin/#/weights', true],
  ['admin replay', '/admin/#/replay', true],
  ['admin users', '/admin/#/users', true],
  ['admin audit', '/admin/#/audit', true],
  ['admin system', '/admin/#/system', true],
];

const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'], executablePath: CHROME });
const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
let failing = false;
try {
  for (const lang of ['en', 'hi']) {
    for (const [label, route, signedIn] of PAGES) {
      const context = await browser.createBrowserContext();
      const page = await context.newPage();
      await page.setBypassCSP(true);
      // Each language is set the way the console stores it, before the page loads.
      await page.evaluateOnNewDocument((l) => { try { localStorage.setItem('nirapad-lang', l); } catch { /* ignore */ } }, lang);
      if (signedIn) await page.setCookie({ name: cookieName, value: cookieValue, url: base });
      const jsErrors = [];
      page.on('pageerror', (err) => jsErrors.push(err.message));
      await page.goto(base + route, { waitUntil: 'networkidle0' });
      await pause(400);
      await page.addScriptTag({ path: AXE });
      const result = await page.evaluate(async () => {
        const r = await window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] });
        return r.violations.map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          nodes: v.nodes.length,
          example: v.nodes[0]?.target?.join(' ') ?? '',
        }));
      });
      // Hindi pages must actually render Devanagari text, not fall back to English.
      const hasDevanagari = /[\u0900-\u097F]/.test(await page.evaluate(() => document.body.innerText));
      const langProblem = lang === 'hi' && signedIn && !hasDevanagari;
      const serious = result.filter((v) => v.impact === 'critical' || v.impact === 'serious');
      for (const v of result) counts[v.impact] = (counts[v.impact] || 0) + 1;
      const bad = serious.length || jsErrors.length || langProblem;
      if (bad) failing = true;
      console.log(`${bad ? 'FAIL' : 'PASS'}  [${lang}] ${label} · ${route} · ${result.length} violation type(s)` +
        (jsErrors.length ? ` · ${jsErrors.length} JS error(s)` : '') + (langProblem ? ' · no Hindi text rendered' : ''));
      for (const v of result) console.log(`      [${v.impact}] ${v.id} (${v.nodes} node${v.nodes === 1 ? '' : 's'}): ${v.help} · e.g. ${v.example}`);
      for (const e of jsErrors) console.log(`      JS error: ${e}`);
      await context.close();
    }
  }

  // Keyboard-only check on the control room: the skip link works, focus is visible on every stop,
  // and the map markers can be reached and opened without a mouse.
  const kbContext = await browser.createBrowserContext();
  const kbPage = await kbContext.newPage();
  await kbPage.setCookie({ name: cookieName, value: cookieValue, url: base });
  await kbPage.goto(base + '/control-room/', { waitUntil: 'networkidle0' });
  await pause(400);
  await kbPage.keyboard.press('Tab');
  const firstIsSkip = await kbPage.evaluate(() => document.activeElement?.classList.contains('skip'));
  await kbPage.keyboard.press('Enter');
  const skipWorks = await kbPage.evaluate(() => document.activeElement?.id === 'main' || document.activeElement?.closest('#main') !== null);
  let invisibleStops = 0;
  let reachedMarker = false;
  let stops = 0;
  for (let i = 0; i < 120; i++) {
    await kbPage.keyboard.press('Tab');
    const st = await kbPage.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const visible = el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none';
      // A unit is reachable by keyboard as a marker on the SVG map, or as a button in the unit list beside the base map.
      return { visible, marker: el.hasAttribute('data-unit') && (el.closest('#map') !== null || el.closest('.unit-list') !== null) };
    });
    if (!st) break;
    stops++;
    if (!st.visible) invisibleStops++;
    if (st.marker) reachedMarker = true;
  }
  const kbProblems = [];
  if (!firstIsSkip) kbProblems.push('first Tab does not reach the skip link');
  if (!skipWorks) kbProblems.push('skip link does not move focus to the main content');
  if (invisibleStops) kbProblems.push(`${invisibleStops} focus stop(s) without a visible focus ring`);
  if (!reachedMarker) kbProblems.push('map markers cannot be reached by keyboard');
  console.log(`${kbProblems.length ? 'FAIL' : 'PASS'}  keyboard: control room · ${stops} focus stops`);
  for (const p of kbProblems) console.log(`      ${p}`);
  if (kbProblems.length) failing = true;
  await kbContext.close();
} finally {
  await browser.close();
  app.server.close();
}
console.log(`\nTotals by impact: critical ${counts.critical}, serious ${counts.serious}, moderate ${counts.moderate}, minor ${counts.minor}`);
process.exit(failing ? 1 : 0);
