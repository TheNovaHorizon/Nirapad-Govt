// Unit tests for services/api/metrics.js (architecture v3.0 section 14).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from '../services/api/metrics.js';

test('counts requests by method, route and status, labelled with the route pattern', () => {
  const m = createMetrics({ now: () => 1000, startedAt: 0 });
  m.record({ method: 'GET', route: '/api/units/:id', status: 200, durationMs: 3 });
  m.record({ method: 'GET', route: '/api/units/:id', status: 200, durationMs: 4 });
  m.record({ method: 'GET', route: '/api/units/:id', status: 404, durationMs: 1 });
  const out = m.render();
  assert.match(out, /nirapad_http_requests_total\{method="GET",route="\/api\/units\/:id",status="200"\} 2/);
  assert.match(out, /nirapad_http_requests_total\{method="GET",route="\/api\/units\/:id",status="404"\} 1/);
});

test('histogram buckets are cumulative and +Inf equals count', () => {
  const m = createMetrics();
  m.record({ method: 'GET', route: '/api/health', status: 200, durationMs: 7 });
  m.record({ method: 'GET', route: '/api/health', status: 200, durationMs: 600 });
  const out = m.render();
  assert.match(out, /duration_ms_bucket\{method="GET",route="\/api\/health",le="5"\} 0/);
  assert.match(out, /duration_ms_bucket\{method="GET",route="\/api\/health",le="10"\} 1/);
  assert.match(out, /duration_ms_bucket\{method="GET",route="\/api\/health",le="1000"\} 2/);
  assert.match(out, /duration_ms_bucket\{method="GET",route="\/api\/health",le="\+Inf"\} 2/);
  assert.match(out, /duration_ms_count\{method="GET",route="\/api\/health"\} 2/);
});

test('label values are escaped so a crafted route cannot break the exposition format', () => {
  const m = createMetrics();
  m.record({ method: 'GET', route: 'a"b\\c\nd', status: 200, durationMs: 1 });
  const line = m.render().split('\n').find((l) => l.startsWith('nirapad_http_requests_total'));
  assert.equal(line, 'nirapad_http_requests_total{method="GET",route="a\\"b\\\\c\\nd",status="200"} 1');
});

test('uptime and extra gauges are rendered with HELP and TYPE lines', () => {
  const m = createMetrics({ now: () => 5500, startedAt: 0 });
  const out = m.render({ gauges: { nirapad_outbox_dead_events: { help: 'Dead events.', value: 3 } } });
  assert.match(out, /nirapad_process_uptime_seconds 5\.5/);
  assert.match(out, /# TYPE nirapad_outbox_dead_events gauge\nnirapad_outbox_dead_events 3/);
  assert.ok(out.endsWith('\n'));
});
