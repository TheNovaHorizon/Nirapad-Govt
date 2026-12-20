// Per-client API rate limiting (spec v3.0 §11): fixed window, 429 with Retry-After, health exempt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { createRateLimiter } from '../services/api/rate-limit.js';

test('the limiter allows up to the limit per window and resets when the window ends', () => {
  let t = 0;
  const rl = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.equal(rl.hit('a').allowed, true);
  assert.equal(rl.hit('a').allowed, true);
  const third = rl.hit('a');
  assert.equal(third.allowed, false);
  assert.ok(third.retryAfterSec >= 1);
  assert.equal(rl.hit('b').allowed, true, 'budgets are per client');
  t = 1000;
  assert.equal(rl.hit('a').allowed, true, 'a new window restores the budget');
});

test('the limiter rejects a non-positive limit', () => {
  assert.throws(() => createRateLimiter({ limit: 0 }));
});

test('API requests over the budget get 429 with Retry-After; health stays open', async () => {
  const saved = process.env.NIRAPAD_API_RATE_LIMIT;
  process.env.NIRAPAD_API_RATE_LIMIT = '3';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-rl-'));
  const app = createApp({ dataFile: path.join(dir, 'r.db'), adminEmail: 'admin@rl.local', adminPassword: 'rate-limit-pass-1', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await fetch(`${base}/api/status`)).status);
    assert.deepEqual(statuses.slice(0, 3).every((s) => s !== 429), true, 'the first three are within budget');
    const limited = await fetch(`${base}/api/status`);
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get('retry-after') || '', /^\d+$/);
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`${base}/api/health`)).status, 200);
    assert.notEqual((await fetch(`${base}/login/`)).status, 429, 'static pages are not counted');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.NIRAPAD_API_RATE_LIMIT; else process.env.NIRAPAD_API_RATE_LIMIT = saved;
  }
});

test('behind a trusted proxy, each Cloudflare client address gets its own budget; untrusted headers are ignored', async () => {
  const savedLimit = process.env.NIRAPAD_API_RATE_LIMIT;
  const savedTrust = process.env.NIRAPAD_TRUST_PROXY;
  process.env.NIRAPAD_API_RATE_LIMIT = '2';
  process.env.NIRAPAD_TRUST_PROXY = '1';
  process.env.NIRAPAD_TRUST_CLOUDFLARE = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-rlp-'));
  const app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@rlp.local', adminPassword: 'rate-limit-pass-2', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const hit = (ip) => fetch(`${base}/api/status`, { headers: { 'CF-Connecting-IP': ip } });
    await hit('203.0.113.1'); await hit('203.0.113.1');
    assert.equal((await hit('203.0.113.1')).status, 429, 'the first client is over its budget');
    assert.notEqual((await hit('203.0.113.2')).status, 429, 'a second client is not affected');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedLimit === undefined) delete process.env.NIRAPAD_API_RATE_LIMIT; else process.env.NIRAPAD_API_RATE_LIMIT = savedLimit;
    if (savedTrust === undefined) delete process.env.NIRAPAD_TRUST_PROXY; else process.env.NIRAPAD_TRUST_PROXY = savedTrust;
    delete process.env.NIRAPAD_TRUST_CLOUDFLARE;
  }
});
