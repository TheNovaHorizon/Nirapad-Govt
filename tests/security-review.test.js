// Security review fixes: spreadsheet formula injection in every CSV export, and the post-sign-in redirect that must stay
// on this site. The redirect rule is read from the sign-in pages themselves, so the test checks the code that runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeCell, safeRow } from '../services/api/csv-safe.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('a cell that a spreadsheet would run as a formula is shown as text', () => {
  for (const v of ['=HYPERLINK("http://evil.example")', '+cmd|" /C calc"!A0', '-2+3', '@SUM(A1)', '\tcmd', '\rcmd']) {
    const out = safeCell(v);
    assert.ok(!/^[=+\-@\t\r]/.test(out), `${JSON.stringify(v)} must not start a cell with a formula character: ${JSON.stringify(out)}`);
  }
});

test('plain numbers, ordinary text and quoting are not altered beyond CSV rules', () => {
  assert.equal(safeCell(-5), '-5');
  assert.equal(safeCell(3.25), '3.25');
  assert.equal(safeCell('Ward 4'), 'Ward 4');
  assert.equal(safeCell('a,b'), '"a,b"');
  assert.equal(safeCell('say "hi"'), '"say ""hi"""');
  assert.equal(safeCell('line\nbreak'), '"line\nbreak"');
  assert.equal(safeCell(null), '');
  assert.equal(safeCell(undefined), '');
  assert.equal(safeRow(['=x', 2]), "'=x,2");
});

test('every export that writes CSV uses the shared cell rule', () => {
  for (const f of ['services/api/index.js', 'services/api/reports.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(src, /import \{ safeCell \} from '\.\/csv-safe\.js'/, `${f} imports the shared rule`);
  }
  const index = fs.readFileSync(path.join(root, 'services/api/index.js'), 'utf8');
  assert.match(index, /const csvCell = safeCell;/);
  assert.match(index, /const cell = safeCell;/, 'the field export uses the shared rule');
});

test('the sign-in redirect stays on this site, in both sign-in pages', () => {
  for (const f of ['web/login/login.js', 'web/login/passkey.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const m = /const safe = next && (\/.+\/[a-z]*)\.test\(next\) \? next : null;/.exec(src);
    assert.ok(m, `${f} validates the next address`);
    const ok = eval(m[1]); // the literal pattern from the page, nothing else
    for (const good of ['/citizen/', '/control-room/?unit=ward-4', '/field/']) assert.equal(ok.test(good), true, `${good} is allowed`);
    for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', ' /x', '/x\u0000y', '/x\ny', 'evil.example', '']) {
      assert.equal(ok.test(bad), false, `${JSON.stringify(bad)} is refused`);
    }
  }
});

import os from 'node:os';
import { hasReservedKey } from '../services/api/safe-input.js';
import { createApp } from '../services/api/index.js';

test('a reserved key name is found at any depth, and ordinary input is not', () => {
  assert.equal(hasReservedKey({ a: 1, b: [{ c: 'x' }] }), false);
  assert.equal(hasReservedKey(JSON.parse('{"__proto__":{"x":1}}')), true);
  assert.equal(hasReservedKey({ a: { b: [{ constructor: 1 }] } }), true);
  assert.equal(hasReservedKey({ prototype: 1 }), true);
});

test('a request whose body carries a reserved key is refused before any route runs', async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-sec-'));
  const app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@sec.local', adminPassword: 'security-review-password-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${app.server.address().port}/api/auth/login`;
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: '{"email":"x@y.z","password":"p","__proto__":{"polluted":true}}' });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /reserved field name/);
    assert.equal({}.polluted, undefined, 'the global object is unchanged');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
