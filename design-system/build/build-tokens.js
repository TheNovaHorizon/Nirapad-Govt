// Compiles design-system/tokens/tokens.json into web/shared/tokens.css.
// Run: node design-system/build/build-tokens.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const tokens = JSON.parse(fs.readFileSync(path.join(root, 'design-system/tokens/tokens.json'), 'utf8'));

const vars = (obj, prefix) =>
  Object.entries(obj).map(([k, v]) => `  --${prefix}-${k}: ${v};`).join('\n');

const css = `/* GENERATED from design-system/tokens/tokens.json. Do not edit by hand. */
:root {
${vars(tokens.color.dark, 'c')}
${vars(tokens.font, 'font')}
${vars(tokens.size, 'size')}
${vars(tokens.space, 'space')}
${vars(tokens.radius, 'radius')}
${vars(tokens.elevation, 'elev')}
${vars(tokens.motion, 'motion')}
  color-scheme: dark;
}
:root[data-theme="light"] {
${vars(tokens.color.light, 'c')}
  color-scheme: light;
}
`;

const out = path.join(root, 'web/shared/tokens.css');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, css);
console.log('wrote', path.relative(root, out));
