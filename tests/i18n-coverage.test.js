// Every translation key the web apps use must exist in Hindi, so no screen silently falls back to English.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hi = JSON.parse(fs.readFileSync(path.join(root, 'web/shared/i18n/hi.json'), 'utf8'));
const en = JSON.parse(fs.readFileSync(path.join(root, 'web/shared/i18n/en.json'), 'utf8'));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor') walk(p, out); }
    else if (/\.(js|html)$/.test(e.name)) out.push(p);
  }
  return out;
}

const used = new Set();
for (const f of walk(path.join(root, 'web'))) {
  const s = fs.readFileSync(f, 'utf8');
  for (const m of s.matchAll(/\bt\('([a-zA-Z0-9_.-]+)'/g)) used.add(m[1]);
  for (const m of s.matchAll(/data-i18n(?:-title|-placeholder|-aria-label)?="([^"]+)"/g)) used.add(m[1]);
}

test('every static translation key used by the web apps has a Hindi entry', () => {
  // Keys built at runtime (e.g. 'level.' + level, 'adm.ch.s.' + status) are checked below.
  const missing = [...used].filter((k) => !k.endsWith('.') && !(k in hi));
  assert.deepEqual(missing, []);
});

test('the runtime-built status and level keys all exist in Hindi', () => {
  for (const k of ['level.NORMAL', 'level.WATCH', 'level.WARNING', 'level.EMERGENCY', 'level.nodata',
    'adm.ch.s.draft', 'adm.ch.s.submitted', 'adm.ch.s.scheduled', 'adm.ch.s.applied', 'adm.ch.s.verified',
    'adm.ch.s.rejected', 'adm.ch.s.withdrawn', 'adm.ch.s.expired', 'adm.ch.s.failed', 'adm.ch.s.rolled_back']) {
    assert.ok(k in hi, `missing Hindi for ${k}`);
  }
});

test('English and Hindi have the same keys, and no value is empty', () => {
  assert.deepEqual(Object.keys(en).filter((k) => !(k in hi)), []);
  assert.deepEqual(Object.keys(hi).filter((k) => !String(hi[k]).trim()), []);
});

// English and Hindi must describe the same screens: the same keys, and every key used by the code or built from a known prefix.
test('the English and Hindi catalogues have exactly the same keys', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(hi).sort());
});

test('every catalogue key is used by the web apps, or is built at runtime from a known prefix', () => {
  const dynamicPrefixes = ['adm.ch.s.', 'cz.cat.', 'cz.status.', 'level.', 'social.', 'spec.'];
  // A key counts as used when it appears as a quoted string anywhere in the web source (t() calls, data-i18n, and tables of keys).
  const source = walk(path.join(root, 'web')).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const quoted = (k) => source.includes(`'${k}'`) || source.includes(`"${k}"`) || source.includes(`\`${k}\``);
  const unused = Object.keys(hi).filter((k) => !used.has(k) && !quoted(k) && !dynamicPrefixes.some((p) => k.startsWith(p)));
  assert.deepEqual(unused, [], 'remove the unused translation or wire it into the screen that should show it');
});
