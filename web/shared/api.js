// Shared client helpers for both dashboards. No inline scripts or inline styles (CSP).
export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const LEVEL_META = {
  NORMAL: { icon: '●' },
  WATCH: { icon: '▲' },
  WARNING: { icon: '■' },
  EMERGENCY: { icon: '✖' },
};

// Translation dictionary. Loaded once per page by loadLang(); English is the fallback.
export let DICT = {};
export const t = (k, fallback) => DICT[k] ?? fallback ?? k;

export async function loadLang(lang) {
  const code = lang === 'hi' ? 'hi' : 'en';
  try {
    DICT = await fetch(`/shared/i18n/${code}.json`, { credentials: 'same-origin' }).then((r) => r.json());
  } catch {
    DICT = {};
  }
  document.documentElement.lang = code === 'hi' ? 'hi-IN' : 'en-IN';
  applyI18n();
  return code;
}

export function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => {
    el.textContent = t(el.dataset.i18n, el.textContent);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
    el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder, el.getAttribute('placeholder') || ''));
  });
}

export function levelBadge(level) {
  if (!level) return `<span class="badge neutral">${esc(t('level.nodata'))}</span>`;
  const m = LEVEL_META[level] || { icon: '?' };
  return `<span class="badge" data-level="${esc(level)}"><span aria-hidden="true">${m.icon}</span>${esc(t('level.' + level, level))}</span>`;
}

export function freshBadge(f) {
  if (!f || !f.observedAt) return `<span class="badge stale">${esc(t('fresh.none'))}</span>`;
  return f.stale
    ? `<span class="badge stale"><span aria-hidden="true">⚠</span>${esc(t('fresh.stale'))} · ${f.ageMinutes} min</span>`
    : `<span class="badge ok"><span aria-hidden="true">✓</span>${esc(t('fresh.fresh'))} · ${f.ageMinutes} min</span>`;
}

export function indexBadge(idx) {
  if (idx.status === 'insufficient_data') return `<span class="badge bad"><span aria-hidden="true">✖</span>${esc(t('index.insufficient'))}</span>`;
  if (idx.status === 'partial') return `<span class="badge stale"><span class="half-dot" aria-hidden="true"></span>${esc(t('index.partial'))}</span>`;
  return `<span class="badge ok"><span aria-hidden="true">●</span>${esc(t('index.complete'))}</span>`;
}

export const fmtTime = (iso) =>
  iso ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '—';

export const fmtNum = (n, d = 2) => (n == null ? '—' : Number(n).toFixed(d));

/** Stage series with threshold lines. Accessible: role=img with a text title. */
export function sparkline(series, thresholds, label = 'Stage series') {
  const pts = series.filter((p) => p.stage_m != null);
  if (pts.length < 2) return '<p class="hint">Not enough stage readings to draw a series.</p>';
  const W = 640, H = 160, P = 8;
  const vals = pts.map((p) => p.stage_m);
  const thr = thresholds ? Object.values(thresholds) : [];
  const lo = Math.min(...vals, ...thr) - 0.2;
  const hi = Math.max(...vals, ...thr) + 0.2;
  const x = (i) => P + (i / (series.length - 1)) * (W - 2 * P);
  const y = (v) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const path = series
    .map((p, i) => (p.stage_m == null ? null : `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.stage_m).toFixed(1)}`))
    .filter(Boolean)
    .join(' ');
  const lines = thresholds
    ? Object.entries(thresholds)
        .map(([k, v]) => {
          const cls = { WATCH: 'var(--c-level-watch)', WARNING: 'var(--c-level-warning)', EMERGENCY: 'var(--c-level-emergency)' }[k];
          return `<line x1="${P}" x2="${W - P}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${cls}" stroke-dasharray="6 4" stroke-width="1.5"/>
<text x="${W - P}" y="${(y(v) - 4).toFixed(1)}" text-anchor="end" font-size="11" fill="${cls}">${k} ${v} m</text>`;
        })
        .join('')
    : '';
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}, ${pts.length} readings">
<title>${esc(label)}</title>
${lines}
<path d="${path}" fill="none" stroke="var(--c-accent)" stroke-width="2"/>
</svg>`;
}

/** Fetch wrapper. Sends the CSRF header; on 401 sends the user to sign in. */
export async function api(path, { method = 'GET', body, quiet = false } = {}) {
  const opts = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'nirapad' } };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch('/api' + path, opts);
  const data = await r.json().catch(() => ({}));
  // A long job (D7): the server accepted it (202). Follow it until it finishes, then return its result as if the
  // request had waited for it.
  if (r.status === 202 && data.job) {
    for (let i = 0; i < 600; i++) {
      await new Promise((res) => setTimeout(res, Math.min(4000, 300 + i * 200)));
      const st = await api(`/jobs/${encodeURIComponent(data.job.id)}`, { quiet: true });
      if (st.status === 'done') return st.result;
      if (st.status === 'dead') {
        const err = new Error(st.lastError || 'the job failed');
        err.status = 500;
        throw err;
      }
    }
    throw new Error('the job is taking longer than expected; check it later');
  }
  if (r.status === 401 && quiet) throw new Error('sign in required');
  if (r.status === 401 && !path.startsWith('/auth/')) {
    location.href = `/login/?next=${encodeURIComponent(location.pathname)}`;
    throw new Error('sign in required');
  }
  if (!r.ok) {
    const err = new Error(data.error || `request failed (${r.status})`);
    err.status = r.status;
    throw err;
  }
  return data;
}

export function toast(msg, kind = 'ok') {
  let host = document.getElementById('toasts');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toasts';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    host.className = 'stack';
    host.style.position = 'fixed';
    host.style.bottom = '16px';
    host.style.right = '16px';
    host.style.zIndex = '20';
    document.body.appendChild(host);
  }
  const t = document.createElement('div');
  t.className = `msg card ${kind === 'err' ? 'err' : 'ok'}`;
  t.textContent = msg;
  host.appendChild(t);
  setTimeout(() => t.remove(), 4500);
}

export async function signOut() {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.href = '/login/';
}
