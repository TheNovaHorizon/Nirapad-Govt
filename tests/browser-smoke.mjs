// Real-browser smoke test over the Chrome DevTools protocol.
// Checks that pages render, have no JavaScript exceptions, and show the shadow banner.
// Requires Chrome or Chromium. Set CHROME_PATH if it is not on the default path.
// Run: node tests/browser-smoke.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';

const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const PW = 'browser-smoke-pass-1';
process.env.NIRAPAD_PUBLIC_ORIGIN ||= 'http://localhost';
process.env.NIRAPAD_RP_ID ||= 'localhost';
process.env.NIRAPAD_PASSKEY_ATTESTATION = 'none';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-browser-'));
const app = createApp({ dataFile: path.join(dataDir, 'd.json'), adminPassword: PW, adminEmail: 'admin@smoke.local', log: () => {} });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.server.address().port}`;

const ADMIN_EMAIL = 'admin@smoke.local';
const ADMIN_PW = PW;
const loginOnce = (otp) => fetch(base + '/api/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
  body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PW, ...(otp ? { otp } : {}) }),
});
// First sign-in returns the TOTP secret to enrol (401 + mfaSecret); the second sign-in carries the current code.
let login = await loginOnce();
if (login.status === 401) {
  const enrol = await login.json();
  login = await loginOnce(codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)));
}
const cookie = login.headers.get('set-cookie').split(';')[0];
const [name, value] = [cookie.slice(0, cookie.indexOf('=')), cookie.slice(cookie.indexOf('=') + 1)];

const port = 9300 + Math.floor(Math.random() * 500);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-prof-'));
const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });

async function target() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page.webSocketDebuggerUrl;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Chrome did not start');
}

const ws = new WebSocket(await target());
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value || a.description).join(' '));
});
const send = (method, params = {}) => new Promise((resolve) => {
  const i = ++id;
  pending.set(i, resolve);
  ws.send(JSON.stringify({ id: i, method, params }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
}

const results = [];
const check = (label, ok, detail = '') => {
  results.push({ label, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ' · ' + detail : ''}`);
};

await send('Runtime.enable');
await send('Network.enable');
await send('Network.setCookie', { name, value, url: base, path: '/', httpOnly: true, sameSite: 'Strict' });

async function open(p, wait = 1500) {
  errors.length = 0;
  await send('Page.enable');
  await send('Page.navigate', { url: base + p });
  await sleep(wait);
  return { text: await evaluate('document.body.innerText'), url: await evaluate('location.pathname') };
}

// Control room
let r = await open('/control-room/');
check('control room loads for a signed-in user', r.url === '/control-room/', r.url);
check('control room shows the shadow banner', /shadow mode/i.test(r.text));
check('control room lists synthetic units', /Synthetic reach S-01/.test(r.text) && /Synthetic ward W4/.test(r.text));
check('control room shows insufficient-data index for W4', /Insufficient data/i.test(r.text));
check('no JavaScript errors on control room', errors.length === 0, errors.join(' | '));
const shot1 = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(dataDir, 'control-room.png'), Buffer.from(shot1.result.data, 'base64'));

// Open a unit detail and switch language
await evaluate("document.querySelector('[data-unit=\"reach-s01\"]').click()");
await sleep(800);
r = { text: await evaluate('document.body.innerText') };
check('unit detail opens with component breakdown', /Composite index breakdown/i.test(r.text));
check('unit detail offers a CSV download', /Download readings/.test(r.text));
await evaluate("document.getElementById('lang').click()");
await sleep(900);
r = { text: await evaluate('document.body.innerText') };
check('Hindi toggle translates the header', /नियंत्रण कक्ष|जिला अवलोकन/.test(r.text));
check('Hindi toggle translates level labels', /सामान्य|सतर्कता|चेतावनी/.test(r.text));
check('no JavaScript errors after language switch', errors.length === 0, errors.join(' | '));

// Admin. The language choice is saved per device, so set it explicitly for these checks.
await evaluate("localStorage.setItem('nirapad-lang','en')");
r = await open('/admin/', 1800);
check('admin dashboard loads for an administrator', r.url === '/admin/', r.url);
check('admin sidebar shows the administration sections', /Users and roles/.test(r.text) && /Audit log/.test(r.text) && /Data upload/.test(r.text));
check('no JavaScript errors on admin overview', errors.length === 0, errors.join(' | '));
await evaluate("document.getElementById('lang').click()");
await sleep(900);
r = { text: await evaluate('document.body.innerText') };
check('admin console switches to Hindi', /उपयोगकर्ता और भूमिकाएँ/.test(r.text) && /ऑडिट लॉग/.test(r.text));
check('no JavaScript errors after admin language switch', errors.length === 0, errors.join(' | '));
// Switch back with the button so the saved choice and the open page agree.
await evaluate("document.getElementById('lang').click()");
await sleep(900);
const shot2 = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(path.join(dataDir, 'admin.png'), Buffer.from(shot2.result.data, 'base64'));

for (const hash of ['#/data', '#/audit', '#/changes', '#/weights', '#/replay', '#/users', '#/system', '#/quarantine', '#/alerts', '#/geography', '#/schemas', '#/reports']) {
  await evaluate(`location.hash = '${hash}'`);
  await sleep(900);
  const t = await evaluate("document.getElementById('main').innerText");
  check(`admin section ${hash} renders`, t.length > 40 && !/internal error|Loading…/.test(t.slice(0, 40)), t.slice(0, 50).replace(/\n/g, ' '));
}
check('no JavaScript errors across admin sections', errors.length === 0, errors.join(' | '));

ws.close();
chrome.kill();
await app.close();
if (process.env.SHOT_DIR) { fs.mkdirSync(process.env.SHOT_DIR, { recursive: true }); for (const f of ['control-room.png', 'admin.png']) fs.copyFileSync(path.join(dataDir, f), path.join(process.env.SHOT_DIR, f)); }
fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(profile, { recursive: true, force: true });
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} browser checks passed`);
process.exit(failed ? 1 : 0);
