// Accessibility checks that need no browser (D8, WCAG 2.2 AA): colour contrast from the real tokens in both themes,
// visible focus, touch-target sizes, page language, alternative text, labels and table headers. The browser scan
// (axe) still runs separately, with Chrome, and is listed in docs/DECISIONS.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const files = (dir, re, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor') files(p, re, out); }
    else if (re.test(e.name)) out.push(p);
  }
  return out;
};

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Parse the two themes: the first :root block is dark (the default), the data-theme="light" block is light.
const css = read('shared/tokens.css');
const blocks = [...css.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
const tokens = (body) => Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
const dark = tokens(blocks[0]);
const light = tokens(blocks.find((b) => /--c-bg:\s*#F4F7FB/i.test(b)));

const TEXT_PAIRS = [
  ['c-text', 'c-bg'], ['c-text', 'c-surface'], ['c-text', 'c-surface-2'],
  ['c-text-muted', 'c-bg'], ['c-text-muted', 'c-surface'], ['c-text-muted', 'c-surface-2'],
  ['c-accent', 'c-bg'], ['c-accent', 'c-surface'], ['c-danger', 'c-bg'], ['c-danger', 'c-surface'],
  ['c-ok', 'c-surface'], ['c-warn', 'c-surface'], ['c-info', 'c-surface'],
  ['c-level-normal', 'c-surface'], ['c-level-watch', 'c-surface'], ['c-level-warning', 'c-surface'], ['c-level-emergency', 'c-surface'],
  ['c-on-danger', 'c-danger'], ['c-on-accent', 'c-accent'],
];
const NON_TEXT_PAIRS = [['c-focus', 'c-bg'], ['c-focus', 'c-surface'], ['c-control', 'c-bg'], ['c-control', 'c-surface'], ['c-control', 'c-surface-2']];

for (const [name, t] of [['dark', dark], ['light', light]]) {
  test(`${name} theme: text meets 4.5:1 and controls, focus meet 3:1`, () => {
    for (const [a, b] of TEXT_PAIRS) {
      assert.ok(t[a] && t[b], `${name}: ${a} and ${b} are defined`);
      assert.ok(ratio(t[a], t[b]) >= 4.5, `${name}: ${a} on ${b} is ${ratio(t[a], t[b]).toFixed(2)}, need 4.5`);
    }
    for (const [a, b] of NON_TEXT_PAIRS) {
      assert.ok(ratio(t[a], t[b]) >= 3, `${name}: ${a} on ${b} is ${ratio(t[a], t[b]).toFixed(2)}, need 3`);
    }
  });
}

test('decorative borders are never the only edge of a control', () => {
  for (const f of ['shared/base.css', 'field/field.css']) {
    const sheet = read(f);
    for (const m of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = m[1];
      const body = m[2];
      const isControl = /(^|[\s,])(input|select|textarea|\.btn|\.navfilter)\b/.test(selector);
      if (isControl) assert.doesNotMatch(body, /border[^;]*var\(--c-border\)/, `${f}: control "${selector.trim()}" uses the decorative border`);
    }
  }
});

test('interactive controls are at least 44 CSS pixels; checkboxes and radio buttons have a 44 pixel label', () => {
  const base = read('shared/base.css');
  assert.match(base, /\.btn,\s*select,\s*input:not\(\[type="checkbox"\]\)[^{]*\{\s*min-height:\s*44px/);
  assert.match(base, /label\.inline \{ min-height: 44px/);
  assert.match(read('field/field.css'), /\.field input, \.field select, \.field textarea \{[^}]*min-height: 44px/);
});

test('focus is always visible, and motion is reduced for those who ask', () => {
  assert.match(read('shared/base.css'), /:focus-visible \{ outline: 3px solid var\(--c-focus\)/);
  assert.match(read('shared/base.css'), /prefers-reduced-motion: reduce/);
  for (const f of files(root, /\.(css|js|html)$/)) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /outline:\s*(none|0)\b(?![^;]*focus)/, `${path.relative(root, f)} removes the focus outline`);
  }
});

test('every page declares its language, and images have alternative text', () => {
  for (const f of files(root, /index\.html$/)) {
    assert.match(fs.readFileSync(f, 'utf8'), /<html[^>]* lang="[a-z]{2}(-[A-Z]{2})?"/, `${path.relative(root, f)} declares lang`);
  }
  for (const f of files(root, /\.(js|html)$/)) {
    const bad = fs.readFileSync(f, 'utf8').match(/<img(?![^>]*\balt=)[^>]*>/g);
    assert.equal(bad, null, `${path.relative(root, f)} has an image without alt text`);
  }
});

test('table headers name their scope, and every text field has a label', () => {
  for (const f of files(root, /\.(js|html)$/)) {
    const text = fs.readFileSync(f, 'utf8');
    assert.equal((text.match(/<th>/g) || []).length, 0, `${path.relative(root, f)} has a header without scope`);
    for (const m of text.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
      const attrs = m[2];
      // A hidden input is not in the accessibility tree; the button that opens it carries the name.
      if (/type="(hidden|checkbox|radio|submit|button)"/.test(attrs) || /\bhidden\b/.test(attrs) || /aria-label=|aria-labelledby=/.test(attrs)) continue;
      const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
      // Literal match: the id may be a template expression, so it is not treated as a pattern.
      const labelled = id ? text.includes(`for="${id}"`) : false;
      const wrapped = /<label\b/.test(text.slice(Math.max(0, text.lastIndexOf('<label', m.index)), m.index)) && !/<\/label>/.test(text.slice(text.lastIndexOf('<label', m.index), m.index));
      assert.ok(labelled || wrapped || /placeholder=|data-i18n-placeholder=/.test(attrs), `${path.relative(root, f)}: unlabelled ${m[1]} ${id ?? ''}`);
    }
  }
});
