// Build identity for the web apps. The fingerprint changes whenever any served file changes, so each installed
// app's service worker is replaced automatically and nobody has to reinstall. Pure and dependency-free.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/** 12-hex fingerprint of every file under `webDir`, names included. */
export function buildIdFor(webDir) {
  const h = crypto.createHash('sha256');
  for (const p of filesUnder(webDir)) {
    h.update(path.relative(webDir, p).split(path.sep).join('/'));
    h.update('\0');
    h.update(fs.readFileSync(p));
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

const SHARED_EXCLUDE = /(^|\/)(basemap|vendor)(\/|$)/;

/** URL paths a worker should keep ready offline for one app area: its own files plus the shared shell. */
export function shellFor(webDir, area) {
  const urls = new Set([`/${area}/`]);
  for (const p of filesUnder(path.join(webDir, area))) urls.add(`/${area}/` + path.relative(path.join(webDir, area), p).split(path.sep).join('/'));
  for (const p of filesUnder(path.join(webDir, 'shared'))) {
    const rel = path.relative(path.join(webDir, 'shared'), p).split(path.sep).join('/');
    if (!SHARED_EXCLUDE.test(rel)) urls.add('/shared/' + rel);
  }
  return [...urls].sort();
}

/** Fills a service-worker template: the build id names its cache, the shell list is what it keeps offline. */
export function renderServiceWorker(template, buildId, shell) {
  return template.replaceAll('__BUILD_ID__', buildId).replace('__SHELL__', JSON.stringify(shell));
}
