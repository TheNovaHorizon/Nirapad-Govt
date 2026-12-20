// Static checks on the administration console: structure, CSP-safe markup, accessible landmarks,
// unique navigation, and the shell behaviour the browser checks depend on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const html = read('web/admin/index.html');
const js = read('web/admin/admin.js');
const css = read('web/shared/base.css');

test('markup has the landmarks and controls assistive technology needs', () => {
  assert.match(html, /<header class="topbar"/);
  assert.match(html, /<nav id="nav"/);
  assert.match(html, /<main id="main"/);
  assert.match(html, /<label class="sr-only" for="navFilter"/);
  assert.match(html, /id="announce"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /<dialog id="idleDialog"[^>]*aria-labelledby="idleTitle"/);
  const menu = html.match(/<button[^>]*id="menu"[^>]*>/)?.[0] || '';
  assert.match(menu, /aria-expanded="false"/);
  assert.match(menu, /aria-controls="sidebar"/);
});

test('no inline style attributes anywhere in the admin console (the CSP blocks them)', () => {
  assert.doesNotMatch(html, /\sstyle="/);
  assert.doesNotMatch(js, /style=\\?"/);
});

test('every section has a unique id and a unique label, and a render function', () => {
  const block = js.slice(js.indexOf('const SECTIONS = ['), js.indexOf('];', js.indexOf('const SECTIONS = [')));
  const entries = [...block.matchAll(/id: '([^']+)', key: '[^']+', label: '([^']+)'/g)].map((m) => ({ id: m[1], label: m[2] }));
  assert.ok(entries.length >= 30, `expected the full section list, found ${entries.length}`);
  assert.equal(new Set(entries.map((e) => e.id)).size, entries.length, 'duplicate section id');
  assert.equal(new Set(entries.map((e) => e.label)).size, entries.length, 'duplicate section label');
  for (const e of entries) assert.match(block, new RegExp(`id: '${e.id}'[^\\n]*render: view`), `no render for ${e.id}`);
});

test('the attention queue and idle sign-out are wired', () => {
  assert.match(js, /function startIdleWatch\(\)/);
  assert.match(js, /IDLE_WARN_MS = 13 \* 60 \* 1000/);
  assert.match(js, /IDLE_OUT_MS = 15 \* 60 \* 1000/);
  assert.match(js, /attention = \[/);
  assert.match(js, /soft\('\/outbox\/dead'\)/);
});

test('route changes set the page title, announce the section and move focus to the content', () => {
  assert.match(js, /document\.title = `\$\{secLabel\(sec\)\} · NIRAPAD`/);
  assert.match(js, /announce\(fill\(t\('adm\.announce'/);
  assert.match(js, /main\.focus\(\)/);
});

test('the console is responsive: the navigation becomes a drawer on narrow screens', () => {
  const at = css.indexOf('@media (max-width: 900px)');
  assert.ok(at >= 0, 'narrow-screen rules exist');
  const block = css.slice(at, at + 800);
  assert.match(block, /\.sidebar \{[^}]*position: fixed/s);
  assert.match(css, /\.sidebar\.open\s*{/);
  assert.match(css, /prefers-reduced-motion: reduce/);
});

test('every failed section shows a retry control instead of a dead end', () => {
  assert.match(js, /data-retry/);
  assert.match(js, /addEventListener\('click', route\)/);
});
