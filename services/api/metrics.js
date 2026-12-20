// Request metrics in Prometheus text exposition format (architecture v3.0, section 14).
// Labels use the route pattern (e.g. /api/units/:id), never the raw path, so
// cardinality stays bounded and no identifiers leak into metrics.
// No dependencies. Counters live in memory and reset on restart.

const BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];

function esc(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export function createMetrics({ now = () => Date.now(), startedAt = Date.now() } = {}) {
  const requests = new Map(); // key "method|route|status" -> count
  const latency = new Map(); // key "method|route" -> { buckets: number[], sum, count }

  function record({ method, route, status, durationMs }) {
    const rk = `${method}|${route}|${status}`;
    requests.set(rk, (requests.get(rk) ?? 0) + 1);
    const lk = `${method}|${route}`;
    let h = latency.get(lk);
    if (!h) {
      h = { buckets: BUCKETS_MS.map(() => 0), sum: 0, count: 0 };
      latency.set(lk, h);
    }
    BUCKETS_MS.forEach((b, i) => {
      if (durationMs <= b) h.buckets[i] += 1;
    });
    h.sum += durationMs;
    h.count += 1;
  }

  function render({ gauges = {} } = {}) {
    const out = [];
    out.push('# HELP nirapad_http_requests_total HTTP requests by method, route and status.');
    out.push('# TYPE nirapad_http_requests_total counter');
    for (const [k, v] of [...requests.entries()].sort()) {
      const [method, route, status] = k.split('|');
      out.push(`nirapad_http_requests_total{method="${esc(method)}",route="${esc(route)}",status="${esc(status)}"} ${v}`);
    }
    out.push('# HELP nirapad_http_request_duration_ms Request latency in milliseconds.');
    out.push('# TYPE nirapad_http_request_duration_ms histogram');
    for (const [k, h] of [...latency.entries()].sort()) {
      const [method, route] = k.split('|');
      const labels = `method="${esc(method)}",route="${esc(route)}"`;
      BUCKETS_MS.forEach((b, i) => {
        out.push(`nirapad_http_request_duration_ms_bucket{${labels},le="${b}"} ${h.buckets[i]}`);
      });
      out.push(`nirapad_http_request_duration_ms_bucket{${labels},le="+Inf"} ${h.count}`);
      out.push(`nirapad_http_request_duration_ms_sum{${labels}} ${h.sum.toFixed(3)}`);
      out.push(`nirapad_http_request_duration_ms_count{${labels}} ${h.count}`);
    }
    out.push('# HELP nirapad_process_uptime_seconds Seconds since this process started.');
    out.push('# TYPE nirapad_process_uptime_seconds gauge');
    out.push(`nirapad_process_uptime_seconds ${((now() - startedAt) / 1000).toFixed(1)}`);
    for (const [name, spec] of Object.entries(gauges)) {
      out.push(`# HELP ${name} ${esc(spec.help)}`);
      out.push(`# TYPE ${name} gauge`);
      out.push(`${name} ${Number(spec.value) || 0}`);
    }
    return out.join('\n') + '\n';
  }

  return { record, render, _snapshot: () => ({ requests: Object.fromEntries(requests), latency: Object.fromEntries(latency) }) };
}
