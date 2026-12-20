// Load and soak test against a running or in-process NIRAPAD server (architecture 17, "Performance").
// Measures latency percentiles and error counts for read routes and field sync, and memory growth during a soak.
// Usage: node tools/scripts/load-test.js [--requests 2000] [--concurrency 40] [--soak-seconds 0] [--base http://127.0.0.1:8080]
// Without --base, it starts an in-process server on a temporary database so the run is self-contained.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../services/api/index.js';
import { codeAt } from '../../services/api/mfa.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : dflt;
};
const REQUESTS = Number(arg('requests', 2000));
const CONCURRENCY = Number(arg('concurrency', 40));
const SOAK_SECONDS = Number(arg('soak-seconds', 0));
const ADMIN = 'admin@load.local';
const PW = 'load-test-pass-1';

function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function main() {
  let base = arg('base', null);
  let app = null;
  let dir = null;
  if (!base) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-load-'));
    app = createApp({ dataFile: path.join(dir, 'l.db'), adminEmail: ADMIN, adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0 });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
  }
  const post = (body) => fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' }, body: JSON.stringify(body) });
  let login = await post({ email: ADMIN, password: PW });
  if (login.status === 401) {
    const enrol = await login.json();
    login = await post({ email: ADMIN, password: PW, otp: codeAt(enrol.mfaSecret, Math.floor(Date.now() / 30000)) });
  }
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie.startsWith('nirapad_session=')) throw new Error('could not sign in for the load test');

  const routes = ['/api/units', '/api/geography', '/api/alerts', '/api/facilities', '/api/schemas', '/api/me'];
  const latencies = [];
  let errors = 0;
  let serverErrors = 0;
  let next = 0;

  async function worker(total) {
    while (true) {
      const i = next++;
      if (i >= total) return;
      const url = routes[i % routes.length];
      const t0 = performance.now();
      try {
        const r = await fetch(base + url, { headers: { cookie } });
        await r.arrayBuffer();
        latencies.push(performance.now() - t0);
        if (r.status >= 500) serverErrors++;
        else if (r.status >= 400) errors++;
      } catch {
        errors++;
      }
    }
  }

  const memBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(REQUESTS)));
  const wall = (performance.now() - t0) / 1000;
  const sorted = latencies.slice().sort((a, b) => a - b);
  const report = {
    requests: REQUESTS,
    concurrency: CONCURRENCY,
    wallSeconds: Number(wall.toFixed(2)),
    requestsPerSecond: Number((REQUESTS / wall).toFixed(1)),
    p50ms: Number(percentile(sorted, 50).toFixed(1)),
    p95ms: Number(percentile(sorted, 95).toFixed(1)),
    p99ms: Number(percentile(sorted, 99).toFixed(1)),
    clientErrors: errors,
    serverErrors,
  };

  if (SOAK_SECONDS > 0) {
    const end = Date.now() + SOAK_SECONDS * 1000;
    let soakRequests = 0;
    let soakServerErrors = 0;
    const samples = [];
    let nextSample = Date.now();
    while (Date.now() < end) {
      const batch = Array.from({ length: CONCURRENCY }, (_, k) => fetch(base + routes[(soakRequests + k) % routes.length], { headers: { cookie } }).then(async (r) => { await r.arrayBuffer(); if (r.status >= 500) soakServerErrors++; }).catch(() => { soakServerErrors++; }));
      await Promise.all(batch);
      soakRequests += CONCURRENCY;
      if (Date.now() >= nextSample) {
        samples.push(process.memoryUsage().heapUsed);
        nextSample = Date.now() + 5000;
      }
    }
    report.soak = {
      seconds: SOAK_SECONDS,
      requests: soakRequests,
      serverErrors: soakServerErrors,
      heapStartMB: Number((memBefore / 1e6).toFixed(1)),
      heapEndMB: Number((samples.at(-1) / 1e6).toFixed(1)),
      heapSamplesMB: samples.map((b) => Number((b / 1e6).toFixed(1))),
    };
  }

  console.log(JSON.stringify(report, null, 2));
  if (app) app.server.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (serverErrors > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
