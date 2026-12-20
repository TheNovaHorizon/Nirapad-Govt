// Internal tool: no crawler may index it, and every response says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';

test('robots.txt disallows all crawling and every response carries X-Robots-Tag noindex', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-robots-'));
  const app = createApp({ dataFile: path.join(dir, 'x.db'), adminEmail: 'admin@robots.local', adminPassword: 'robots-pass-12345', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const robots = await fetch(`${base}/robots.txt`);
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /^Disallow: \/$/m);
    for (const p of ['/login/', '/api/health', '/api/status']) {
      assert.match((await fetch(base + p)).headers.get('x-robots-tag') || '', /noindex/, p);
    }
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
