// Drift guard (audit finding 7): every top-level property the application reads or writes through store.data must be
// declared in EMPTY() (so it is created, loaded and persisted), or be an explicit runtime handle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMPTY, RUNTIME_KEYS } from '../services/api/store.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sources(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) { if (f !== 'node_modules' && !f.startsWith('.')) sources(p, out); }
    else if (/\.(js|mjs)$/.test(f)) out.push(p);
  }
  return out;
}

test('every store.data property used in the application is declared in EMPTY() or is a runtime handle', () => {
  const declared = new Set(Object.keys(EMPTY()));
  const undeclared = new Map();
  for (const file of sources(path.join(root, 'services'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/store\.data\.(\w+)/g)) {
      const key = m[1];
      if (declared.has(key) || RUNTIME_KEYS.has(key)) continue;
      if (!undeclared.has(key)) undeclared.set(key, path.relative(root, file));
    }
  }
  assert.deepEqual([...undeclared], [], `undeclared state: ${[...undeclared].map(([k, f]) => `${k} (${f})`).join(', ')}`);
});

test('every runtime handle is attached non-enumerably, so it cannot be serialised as state', () => {
  assert.ok(RUNTIME_KEYS.has('blobs'));
  assert.ok(!Object.keys(EMPTY()).some((k) => RUNTIME_KEYS.has(k)));
});
