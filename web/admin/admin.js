// Administration console. Each section is shown only when the signed-in role holds the permission.
// The server enforces every permission again; this file only hides what would be refused.
// Strings go through t(key, English). English is the fallback when a key is missing.
import { $, $$, esc, api, t, toast, loadLang, applyI18n, levelBadge, indexBadge, fmtTime, fmtNum, signOut } from '/shared/api.js';
import { withPasskeyConfirmation } from '/shared/passkeys.js';

let me = null;
const has = (p) => me.permissions.includes('*') || me.permissions.includes(p);
const LANG_KEY = 'nirapad-lang';
let lang = (() => { try { return localStorage.getItem(LANG_KEY) || 'en'; } catch { return 'en'; } })();
// Replace {name} placeholders in a translated string.
const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v[k] ?? ''));

const SECTIONS = [
  { id: 'overview', key: 'adm.sec.overview', label: 'Overview', group: 'Operate', perm: 'read:public', render: viewOverview },
  { id: 'alerts', key: 'adm.sec.alerts', label: 'Alerts (shadow)', group: 'Operate', perm: 'alert:approve', alt: 'alert:acknowledge', render: viewAlerts },
  { id: 'units', key: 'adm.sec.units', label: 'Units and readings', group: 'Operate', perm: 'read:public', render: viewUnits },
  { id: 'dashboards', key: 'adm.sec.dashboards', label: 'Dashboards', group: 'Operate', perm: 'read:public', render: viewDashboards },
  { id: 'data', key: 'adm.sec.data', label: 'Data upload', group: 'Data', perm: 'data:upload', render: viewData },
  { id: 'quarantine', key: 'adm.sec.quarantine', label: 'Quarantine', group: 'Data', perm: 'data:quarantine', render: viewQuarantine },
  { id: 'evaluate', key: 'adm.sec.evaluate', label: 'Re-evaluate', group: 'Data', perm: 'evaluate:run', render: viewEvaluate },
  { id: 'changes', key: 'adm.sec.changes', label: 'Change requests', group: 'Govern', perm: 'read:public', render: viewChanges },
  { id: 'weights', key: 'adm.sec.weights', label: 'Index weights', group: 'Model', perm: 'read:public', render: viewWeights },
  { id: 'replay', key: 'adm.sec.replay', label: 'Replay', group: 'Model', perm: 'replay:run', render: viewReplay },
  { id: 'users', key: 'adm.sec.users', label: 'Users and roles', group: 'Govern', perm: 'users:manage', render: viewUsers },
  { id: 'audit', key: 'adm.sec.audit', label: 'Audit log', group: 'Govern', perm: 'audit:read', render: viewAudit },
  { id: 'datasets', key: 'adm.sec.datasets', label: 'Universal Data Management', group: 'Data', perm: 'read:public', render: viewDatasets },
  { id: 'schemas', key: 'adm.sec.schemas', label: 'Data schemas', group: 'Data', perm: 'read:public', render: viewSchemas },
  { id: 'reports', key: 'adm.sec.reports', label: 'Reports and exports', group: 'Data', perm: 'read:public', render: viewReports },
  { id: 'geography', key: 'adm.sec.geography', label: 'Geography', group: 'Data', perm: 'read:public', render: viewGeography },
  { id: 'facilities', key: 'adm.sec.facilities', label: 'Facilities', group: 'Data', perm: 'read:public', render: viewFacilities },
  { id: 'sources', key: 'adm.sec.sources', label: 'Data sources', group: 'Data', perm: 'read:public', render: viewSources },
  { id: 'corrections', key: 'adm.sec.corrections', label: 'Corrections', group: 'Data', perm: 'field:review', render: viewCorrections },
  { id: 'dispatch', key: 'adm.sec.dispatch', label: 'Channels and templates', group: 'Operate', perm: 'alert:acknowledge', alt: 'alert:approve', render: viewDispatch },
  { id: 'operations', key: 'adm.sec.operations', label: 'Operations', group: 'Operate', perm: 'read:public', render: viewOperations },
  { id: 'villages', key: 'adm.sec.villages', label: 'Villages and aggregates', group: 'Operate', perm: 'read:public', render: viewVillages },
  { id: 'monitored', key: 'adm.sec.monitored', label: 'Monitored areas', group: 'Operate', perm: 'read:public', render: viewMonitored },
  { id: 'controls', key: 'adm.sec.controls', label: 'Stops and holds', group: 'Operate', perm: 'alert:acknowledge', render: viewControls },
  { id: 'geoaccess', key: 'adm.sec.geoaccess', label: 'Boundaries and access', group: 'Data', perm: 'read:public', render: viewGeoAccess },
  { id: 'flood', key: 'adm.sec.flood', label: 'Flood model', group: 'Operate', perm: 'read:public', render: viewFlood },
  { id: 'entry', key: 'adm.sec.entry', label: 'Enter records', group: 'Data', perm: 'data:upload', render: viewEntry },
  { id: 'ops', key: 'adm.sec.ops', label: 'Jobs and indicators', group: 'Operate', perm: 'audit:read', render: viewOps },
  { id: 'search', key: 'adm.sec.search', label: 'Search', group: 'Govern', perm: 'read:public', render: viewSearch },
  { id: 'settings', key: 'adm.sec.settings', label: 'Settings and phase', group: 'Govern', perm: 'system:admin', render: viewSettings },
  { id: 'feedback', key: 'adm.sec.feedback', label: 'Feedback', group: 'Govern', perm: 'system:admin', render: viewFeedback },
  { id: 'system', key: 'adm.sec.system', label: 'System and export', group: 'Govern', perm: 'system:admin', render: viewSystem },
];
const GROUP_KEYS = { Operate: 'adm.g.operate', Data: 'adm.g.data', Model: 'adm.g.model', Govern: 'adm.g.govern' };

const allowed = () => SECTIONS.filter((s) => has(s.perm) || (s.alt && has(s.alt)));
const secLabel = (s) => t(s.key, s.label);

// ---------- Shell: navigation, section filter, drawer, announcements, idle sign-out ----------
const isNarrow = () => window.matchMedia('(max-width: 900px)').matches;

function buildNav() {
  const groups = {};
  for (const s of allowed()) (groups[s.group] ??= []).push(s);
  $('#nav').innerHTML = Object.entries(groups)
    .map(([g, items]) => `<div class="group">${esc(t(GROUP_KEYS[g], g))}</div>` +
      items.map((s) => `<a href="#/${s.id}" data-id="${s.id}" data-label="${esc(secLabel(s).toLowerCase())}">${esc(secLabel(s))}</a>`).join(''))
    .join('');
  applyFilter();
}

// Show only sections whose label matches the filter. A group heading stays only if one of its sections does.
function applyFilter() {
  const q = $('#navFilter').value.trim().toLowerCase();
  let header = null;
  let shown = 0;
  for (const el of [...$('#nav').children]) {
    if (el.classList.contains('group')) {
      if (header) header.hidden = shown === 0;
      header = el;
      shown = 0;
      continue;
    }
    const match = !q || el.dataset.label.includes(q);
    el.hidden = !match;
    if (match) shown += 1;
  }
  if (header) header.hidden = shown === 0;
}

function setDrawer(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#menu').setAttribute('aria-expanded', String(open));
}

function announce(message) {
  const el = $('#announce');
  el.textContent = '';
  setTimeout(() => { el.textContent = message; }, 50);
}

function wireShell() {
  $('#navFilter').addEventListener('input', applyFilter);
  $('#menu').addEventListener('click', () => {
    const open = !$('#sidebar').classList.contains('open');
    setDrawer(open);
    if (open) $('#navFilter').focus();
  });
  $('#nav').addEventListener('click', (e) => { if (e.target.closest('a') && isNarrow()) setDrawer(false); });
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') || document.activeElement?.isContentEditable;
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (isNarrow()) setDrawer(true);
      $('#navFilter').focus();
    }
    if (e.key === 'Escape' && $('#sidebar').classList.contains('open')) {
      setDrawer(false);
      $('#menu').focus();
    }
  });
}

// Idle sign-out: the server session lasts 8 hours; this closes an unattended console much sooner.
const IDLE_WARN_MS = 13 * 60 * 1000;
const IDLE_OUT_MS = 15 * 60 * 1000;
function startIdleWatch() {
  let lastActive = Date.now();
  const dialog = $('#idleDialog');
  const bump = () => { if (!dialog.open) lastActive = Date.now(); };
  ['pointerdown', 'keydown', 'input', 'scroll'].forEach((ev) => document.addEventListener(ev, bump, { passive: true }));
  $('#stay').addEventListener('click', () => { lastActive = Date.now(); dialog.close(); });
  $('#leave').addEventListener('click', () => signOut());
  setInterval(() => {
    const idle = Date.now() - lastActive;
    if (idle >= IDLE_OUT_MS) return signOut();
    if (idle >= IDLE_WARN_MS && !dialog.open) dialog.showModal();
  }, 10000);
}

// Scrollable tables must be reachable by keyboard (WCAG 2.1.1). Each table region that overflows becomes focusable and is named
// after the heading above it, so a keyboard user can scroll it and a screen reader announces what it is.
function markScrollRegions(root) {
  root.querySelectorAll('.table-wrap').forEach((w) => {
    if (w.scrollWidth <= w.clientWidth) return;
    if (!w.hasAttribute('tabindex')) w.setAttribute('tabindex', '0');
    const h = w.previousElementSibling?.matches?.('h2,h3') ? w.previousElementSibling : w.closest('section')?.querySelector('h2,h3');
    if (h && !w.hasAttribute('aria-label')) {
      w.setAttribute('role', 'region');
      w.setAttribute('aria-label', h.textContent.trim());
    }
  });
}

async function route() {
  const id = (location.hash.match(/^#\/(\w+)/) || [, 'overview'])[1];
  const main = $('#main');
  const sec = allowed().find((s) => s.id === id) || allowed()[0];
  if (!sec) {
    main.innerHTML = `<p class="msg">${esc(t('adm.noaccess', 'No sections are available for your role.'))}</p>`;
    return;
  }
  $$('#nav a').forEach((a) => {
    if (a.dataset.id === sec.id) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.title = `${secLabel(sec)} · NIRAPAD`;
  setDrawer(false);
  main.setAttribute('aria-busy', 'true');
  main.innerHTML = `<p class="muted">${esc(t('adm.loading', 'Loading…'))}</p>`;
  try {
    await sec.render(main);
    markScrollRegions(main);
    announce(fill(t('adm.announce', 'Showing {name}'), { name: secLabel(sec) }));
  } catch (e) {
    main.innerHTML = `<div class="msg err" role="alert"><p>${esc(e.message)}</p>` +
      `<button class="btn small" type="button" data-retry>${esc(t('adm.retry', 'Try again'))}</button></div>`;
    main.querySelector('[data-retry]').addEventListener('click', route);
  } finally {
    main.setAttribute('aria-busy', 'false');
    main.focus();
  }
}

function panelHead(title, desc, actions = '') {
  return `<div class="page-head"><div><h1>${esc(title)}</h1><p>${esc(desc)}</p></div><div class="row">${actions}</div></div>`;
}

// ---------- Overview ----------
async function viewOverview(el) {
  const soft = (p) => api(p).catch(() => null); // a section the role cannot read shows as not available
  const [st, sys, alerts, changes, quar, dead] = await Promise.all([
    api('/status'),
    has('system:admin') ? api('/system') : Promise.resolve(null),
    soft('/alerts'),
    soft('/changes'),
    soft('/data/quarantine'),
    soft('/outbox/dead'),
  ]);
  const count = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
  const attention = [
    { key: 'adm.att.alerts', label: 'Alerts awaiting approval', n: alerts ? alerts.alerts.filter((a) => a.status === 'pending_approval').length : null, to: '#/alerts' },
    { key: 'adm.att.changes', label: 'Open change requests', n: changes ? count(changes.open) : null, to: '#/changes' },
    { key: 'adm.att.quar', label: 'Uploads in quarantine', n: quar ? count(quar.open) : null, to: '#/quarantine' },
    { key: 'adm.att.stale', label: 'Stale reaches', n: st.staleUnits, to: '#/units' },
    { key: 'adm.att.dead', label: 'Dead-lettered events', n: dead ? count(Array.isArray(dead) ? dead : (dead.dead ?? dead.events ?? [])) : null, to: '#/operations' },
  ];
  const attentionTotal = attention.reduce((sum, i) => sum + (i.n || 0), 0);
  const attentionRows = attention.map((i) => {
    const name = esc(t(i.key, i.label));
    if (i.n == null) return `<li class="attn-row"><span>${name}</span><span class="muted small">${esc(t('adm.att.na', 'Not available for your role'))}</span></li>`;
    const badge = i.n > 0
      ? `<span class="badge bad"><span aria-hidden="true">▲</span>${esc(i.n)}</span>`
      : `<span class="badge ok"><span aria-hidden="true">✓</span>${esc(i.n)}</span>`;
    return `<li class="attn-row"><a href="${i.to}">${name}</a>${badge}</li>`;
  }).join('');
  const alertTotal = Object.values(st.alertCounts).reduce((a, b) => a + b, 0);
  el.innerHTML = panelHead(t('adm.ov.title', 'Overview'), t('adm.ov.desc', 'Current state of the Phase 0 deployment.')) +
    `<section class="card" aria-labelledby="attn-h">
      <h2 id="attn-h">${esc(t('adm.att.title', 'Needs attention'))}</h2>
      ${attentionTotal === 0 ? `<p class="ok-line"><span aria-hidden="true">✓</span> ${esc(t('adm.att.none', 'Nothing needs attention right now.'))}</p>` : ''}
      <ul class="attn">${attentionRows}</ul>
    </section>
    <section class="grid cards kpis mt4">
      ${kpi(t('adm.ov.phase', 'Phase'), st.phase)}
      ${kpi(t('adm.ov.shadow', 'Shadow mode'), st.shadowMode ? t('adm.ov.onlocked', 'On (locked)') : t('adm.ov.off', 'Off'))}
      ${kpi(t('adm.ov.stale', 'Stale reaches'), st.staleUnits)}
      ${kpi(t('adm.ov.alerts', 'Shadow alerts'), alertTotal)}
      ${kpi(t('adm.ov.weights', 'Weights'), st.weightsVersion)}
      ${kpi(t('adm.ov.lastEval', 'Last evaluated'), fmtTime(st.lastEvaluatedAt))}
    </section>
    <section class="card mt4"><h2>${esc(t('adm.ov.classes', 'Data classes held'))}</h2>
      <p class="small">${esc(t('adm.ov.allowed', 'Allowed in Phase 0:'))} ${st.allowedDataClasses.map((c) => `<span class="badge ok">${esc(c)}</span>`).join(' ')}</p>
      <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.col.class', 'Class'))}</th><th scope="col" class="num">${esc(t('adm.col.records', 'Records'))}</th></tr></thead><tbody>
      ${Object.entries(st.dataClassCounts).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v}</td></tr>`).join('') || `<tr><td colspan="2" class="muted">${esc(t('adm.ov.norecords', 'No records.'))}</td></tr>`}
      </tbody></table></div>
    </section>
    ${sys ? `<section class="card mt4"><h2>${esc(t('adm.ov.store', 'Store'))}</h2><dl class="kv">${Object.entries(sys.store).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl></section>` : ''}`;
}
const kpi = (k, v) => `<div class="card"><div class="muted small">${esc(k)}</div><div class="stat">${esc(v)}</div></div>`;

// ---------- Alerts ----------
async function viewAlerts(el) {
  const { alerts } = await api('/alerts');
  const pending = alerts.filter((a) => a.status === 'pending_approval');
  el.innerHTML = panelHead(t('adm.sec.alerts', 'Alerts (shadow)'), t('adm.al.desc', 'Approve or reject pending alerts. In Phase 0 approval is recorded only; nothing is dispatched.')) +
    `<section class="card"><h2>${esc(fill(t('adm.al.pending', 'Pending approval ({n})'), { n: pending.length }))}</h2>
     <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.col.time', 'Time'))}</th><th scope="col">${esc(t('adm.col.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.col.level', 'Level'))}</th><th scope="col">${esc(t('adm.col.actions', 'Actions'))}</th></tr></thead><tbody id="pend">
     ${pending.map((a) => `<tr><td>${fmtTime(a.at)}</td><td>${esc(a.unitName)}</td><td>${levelBadge(a.level)}</td><td class="row">
       ${has('alert:approve') ? `<button class="btn small primary" data-act="approve" data-id="${esc(a.id)}">${esc(t('adm.al.approve', 'Approve (shadow)'))}</button><button class="btn small danger" data-act="reject" data-id="${esc(a.id)}">${esc(t('adm.al.reject', 'Reject'))}</button>` : ''}
       </td></tr>`).join('') || `<tr><td colspan="4" class="muted">${esc(t('adm.al.none', 'Nothing awaiting approval.'))}</td></tr>`}
     </tbody></table></div></section>
     <section class="card mt4"><h2>${esc(t('adm.al.all', 'All shadow alerts'))}</h2>
     <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.col.time', 'Time'))}</th><th scope="col">${esc(t('adm.col.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.col.level', 'Level'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.al.channels', 'Channels planned'))}</th><th scope="col">${esc(t('adm.al.decision', 'Decision'))}</th></tr></thead><tbody>
     ${alerts.map((a) => `<tr><td>${fmtTime(a.at)}</td><td>${esc(a.unitName)}</td><td>${levelBadge(a.level)}</td><td class="small">${esc(a.status.replace(/_/g, ' '))}</td><td class="small">${esc(a.channelsPlanned.join(', '))}</td><td class="small">${a.decision ? esc(`${a.decision.decision} by ${a.decision.by}`) : '—'}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${esc(t('adm.al.noalerts', 'No alerts yet.'))}</td></tr>`}
     </tbody></table></div></section>`;
  el.querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        let body;
        if (b.dataset.act === 'reject') {
          const reason = prompt(t('adm.al.reasonPrompt', 'Reason for rejecting this alert (required by audit):'));
          if (!reason) return;
          body = { reason };
        }
        await api(`/alerts/${encodeURIComponent(b.dataset.id)}/${b.dataset.act}`, { method: 'POST', body: body ?? {} });
        toast(b.dataset.act === 'approve'
          ? t('adm.al.toastApproved', 'Alert approved (shadow).')
          : t('adm.al.toastRejected', 'Alert rejected (shadow).'));
        route();
      } catch (e) { toast(e.message, 'err'); }
    }),
  );
}

// ---------- Dashboards (every geographic level, national to village) ----------
async function viewDashboards(el) {
  const v = await api('/dashboards/national');
  const row = (u) => `<tr><td><a href="#/dashboards" data-geo="${esc(u.id)}">${esc(u.name)}</a></td><td>${esc(u.level)}</td><td>${u.childCount}</td><td>${esc(u.hasBoundary ? t('adm.db.yes', 'Yes') : t('adm.db.no', 'No'))}</td></tr>`;
  el.innerHTML = panelHead(t('adm.sec.dashboards', 'Dashboards'), t('adm.db.desc', 'Coverage at every geographic level, from national to village. Select a unit to see the level below it.')) +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.db.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.db.level', 'Level'))}</th><th scope="col">${esc(t('adm.db.children', 'Sub-units'))}</th><th scope="col">${esc(t('adm.db.boundary', 'Boundary'))}</th></tr></thead><tbody>${v.units.map(row).join('')}</tbody></table></div>` +
    `<p class="small muted">${v.coverage.units} ${esc(t('adm.db.units', 'units'))} · ${v.coverage.withBoundary} ${esc(t('adm.db.withBoundary', 'with a boundary'))} · ${v.coverage.withoutBoundary} ${esc(t('adm.db.withoutBoundary', 'without a boundary'))}</p></section>` +
    `<section class="card mt4" id="geo-detail"><p class="hint">${esc(t('adm.db.choose', 'Choose a unit above to see the level below it.'))}</p></section>`;
  el.querySelectorAll('[data-geo]').forEach((a) => a.addEventListener('click', async (e) => {
    e.preventDefault();
    const d = await api(`/dashboards/geography/${encodeURIComponent(a.dataset.geo)}`);
    const kids = d.children.length ? d.children.map(row).join('') : `<tr><td colspan="4" class="muted">${esc(t('adm.db.none', 'None'))}</td></tr>`;
    $('#geo-detail').innerHTML = `<h2>${esc(d.unit.name)}</h2><p class="small muted">${esc(d.path.map((p) => p.name).join(' › '))}</p>` +
      `<div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.db.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.db.level', 'Level'))}</th><th scope="col">${esc(t('adm.db.children', 'Sub-units'))}</th><th scope="col">${esc(t('adm.db.boundary', 'Boundary'))}</th></tr></thead><tbody>${kids}</tbody></table></div>` +
      `<p class="small muted">${d.coverage.units} ${esc(t('adm.db.units', 'units'))} · ${d.coverage.withBoundary} ${esc(t('adm.db.withBoundary', 'with a boundary'))} · ${d.coverage.withoutBoundary} ${esc(t('adm.db.withoutBoundary', 'without a boundary'))}</p>` +
      (d.operational ? `<p>${esc(t('adm.db.operational', 'Operational roll-up'))}: ${esc(d.operational.status)}</p>` : '');
  }));
}

// ---------- Units ----------
async function viewUnits(el) {
  const { units } = await api('/units');
  el.innerHTML = panelHead(t('adm.sec.units', 'Units and readings'), t('adm.un.desc', 'All units in scope, with stage, freshness and index status. Select a unit to inspect it.')) +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.col.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.un.district', 'District'))}</th><th scope="col">${esc(t('adm.un.kind', 'Kind'))}</th><th scope="col">${esc(t('adm.col.level', 'Level'))}</th><th scope="col" class="num">${esc(t('col.stage', 'Stage (m)'))}</th><th scope="col">${esc(t('col.index', 'Index'))}</th></tr></thead><tbody>
    ${units.map((u) => `<tr><td><a href="#/units" data-unit="${esc(u.unit_id)}">${esc(u.name)}</a><div class="hint mono">${esc(u.unit_id)}</div></td><td>${esc(u.district)}</td><td>${esc(u.kind)}</td><td>${levelBadge(u.level)}</td><td class="num">${fmtNum(u.stage_m)}</td><td>${indexBadge(u.index)} ${u.index.value == null ? '' : fmtNum(u.index.value, 1)}</td></tr>`).join('')}
    </tbody></table></div></section>
    <section class="card mt4" id="unit-detail"><p class="hint">${esc(t('adm.un.choose', 'Choose a unit above to open its series and component detail.'))}</p></section>`;
  el.querySelectorAll('[data-unit]').forEach((a) => a.addEventListener('click', async (e) => {
    e.preventDefault();
    const d = await api(`/units/${encodeURIComponent(a.dataset.unit)}`);
    $('#unit-detail').innerHTML = `<h2>${esc(d.unit.name)}</h2>
      <dl class="kv"><dt>${esc(t('adm.un.thr', 'Thresholds (m)'))}</dt><dd>${d.unit.thresholds ? Object.entries(d.unit.thresholds).map(([k, v]) => `${k} ${v}`).join(' · ') : esc(t('adm.un.notStage', 'Not a stage-monitored unit'))}</dd>
      <dt>${esc(t('adm.un.held', 'Readings held'))}</dt><dd>${d.series.length} ${esc(t('adm.un.shown', 'shown (latest)'))}</dd>
      <dt>${esc(t('adm.un.transitions', 'Transitions'))}</dt><dd>${d.transitions.length}</dd>
      <dt>${esc(t('col.index', 'Index'))}</dt><dd>${esc(d.index.status)} ${d.index.value ?? ''} · ${esc(t('adm.un.missing', 'missing:'))} ${esc(d.index.missing.join(', ') || t('adm.un.none', 'none'))}</dd></dl>
      <h3>${esc(t('adm.un.prov', 'Component provenance'))}</h3><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.un.comp', 'Component'))}</th><th scope="col" class="num">${esc(t('adm.un.value', 'Value'))}</th><th scope="col">${esc(t('adm.un.source', 'Source'))}</th><th scope="col">${esc(t('adm.un.ddate', 'Data date'))}</th><th scope="col">${esc(t('adm.col.class', 'Class'))}</th></tr></thead><tbody>
      ${d.index.components.map((c) => c.missing ? `<tr><td>${esc(c.component)}</td><td colspan="4" class="muted">${esc(t('adm.un.missingword', 'missing'))}</td></tr>` : `<tr><td>${esc(c.component)}</td><td class="num">${c.value}</td><td class="small">${esc(c.source)}</td><td>${esc(c.data_date)}</td><td>${esc(c.data_class)}</td></tr>`).join('')}
      </tbody></table></div>`;
  }));
}

// ---------- Data upload ----------
// The guide is built from the server's own format spec, so it always matches what is accepted.
// Column rules are translated under spec.<kind>.<column>; the English text from the server is the fallback.
const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvText = (kind, spec) => {
  const names = spec.columns.map((c) => c.name);
  const row = (o) => names.map((n) => csvCell(o[n])).join(',');
  return `${names.join(',')}\n${row(spec.example)}\n`;
};
const ruleText = (kind, c) => (c.name === 'data_class'
  ? t('spec.common.data_class', c.rule)
  : t(`spec.${kind}.${c.name}`, c.rule));
const guideBlock = (kind, spec) => `<details class="guide" id="guide-${esc(kind)}"${kind === 'units' ? ' open' : ''}>
  <summary>${esc(t(`spec.${kind}.title`, spec.title))}</summary>
  <p>${esc(t(`spec.${kind}.purpose`, spec.purpose))}</p>
  <div class="table-wrap"><table><thead><tr>
    <th scope="col">${esc(t('adm.dt.colname', 'Column'))}</th><th scope="col">${esc(t('adm.dt.req', 'Required'))}</th><th scope="col">${esc(t('adm.dt.type', 'Format'))}</th><th scope="col">${esc(t('adm.dt.rule', 'Rule'))}</th><th scope="col">${esc(t('adm.dt.example', 'Example'))}</th>
  </tr></thead><tbody>
  ${spec.columns.map((c) => `<tr><td class="mono">${esc(c.name)}</td><td>${c.required ? esc(t('adm.dt.yes', 'Yes')) : esc(t('adm.dt.optional', 'Optional'))}</td><td class="small">${esc(c.type)}</td><td class="small">${esc(ruleText(kind, c))}</td><td class="mono small">${esc(c.example)}</td></tr>`).join('')}
  </tbody></table></div>
  <p class="row"><button class="btn small" type="button" data-tpl="${esc(kind)}">${esc(t('adm.dt.download', 'Download template (CSV)'))}</button></p>
</details>`;

const CHECKLIST = [
  ['adm.dt.c1', 'The file is UTF-8 CSV with commas and a header row of column names.'],
  ['adm.dt.c2', 'Upload in this order: units, then readings and warnings, then components. Rows for a unit that does not exist yet are quarantined.'],
  ['adm.dt.c3', 'Every row carries data_class: public, synthetic or historical. Restricted data is refused and cannot be released.'],
  ['adm.dt.c4', 'Give a source for every value. Values without a source cannot be traced, so they are not shown as provenance-complete.'],
  ['adm.dt.c5', 'Run "Check file" first. It shows every problem and stores nothing.'],
  ['adm.dt.c6', 'Bad rows are never dropped silently. They are quarantined with a reason, and a data steward can discard them.'],
  ['adm.dt.c7', 'Maximum 5 MB per file. Split larger files.'],
  ['adm.dt.c8', 'Each upload keeps its SHA-256 in the history and in the audit log. Re-uploading the same time or unit replaces the earlier row.'],
];

async function viewData(el) {
  const [{ uploads }, spec] = await Promise.all([api('/data/uploads'), api('/data/spec')]);
  const kinds = spec.order;
  const kindOpts = kinds.map((k) => `<option value="${esc(k)}">${esc(t(`spec.${k}.title`, spec.kinds[k].title))}</option>`).join('');
  el.innerHTML = panelHead(t('adm.sec.data', 'Data upload'), t('adm.dt.desc', 'Upload CSV for units, readings, warnings or components. Invalid rows are quarantined with a reason; nothing is dropped silently. Only public, synthetic and historical data classes are accepted in Phase 0.')) +
    `<section class="grid two">
      <form class="card" id="up" novalidate>
        <h2>${esc(t('adm.dt.upload', 'Upload dataset'))}</h2>
        <div class="field"><label for="kind">${esc(t('adm.dt.dataset', 'Dataset'))}</label><select id="kind">${kindOpts}</select></div>
        <div class="field"><label for="fname">${esc(t('adm.dt.label', 'Label for this upload'))}</label><input id="fname" value="upload.csv" maxlength="120"></div>
        <div class="field"><label for="urs">${esc(t('adm.dt.reason', 'Reason for the upload (required; recorded on the change request)'))}</label><input id="urs" maxlength="1000"></div>
        <div class="field"><label for="csv">${esc(t('adm.dt.content', 'CSV content'))}</label><textarea id="csv" spellcheck="false" required></textarea></div>
        <div class="row">
          <button class="btn" type="button" id="check">${esc(t('adm.dt.check', 'Check file (nothing is stored)'))}</button>
          <button class="btn primary" type="submit">${esc(t('adm.dt.submit', 'Upload and evaluate'))}</button>
          <button class="btn" type="button" id="tpl">${esc(t('adm.dt.template', 'Insert template'))}</button>
          <button class="btn" type="button" id="file">${esc(t('adm.dt.choose', 'Choose file…'))}</button>
          <input type="file" id="pick" accept=".csv,text/csv" hidden>
        </div>
        <p id="upmsg" class="msg" role="status" hidden></p>
        <div id="check-out" aria-live="polite" hidden></div>
      </form>
      <section class="card" aria-labelledby="before-h">
        <h2 id="before-h">${esc(t('adm.dt.before', 'Before you upload'))}</h2>
        <ol class="check-list">${CHECKLIST.map(([k, fb]) => `<li>${esc(t(k, fb))}</li>`).join('')}</ol>
      </section>
    </section>
    <section class="card mt4" aria-labelledby="guide-h">
      <h2 id="guide-h">${esc(t('adm.dt.guide', 'Format guide'))}</h2>
      <p class="hint">${esc(t('adm.dt.guideNote', 'Generated from the rules the server enforces. Templates match these columns exactly. Column names stay in English.'))}</p>
      ${kinds.map((k) => guideBlock(k, spec.kinds[k])).join('')}
    </section>
    <section class="card mt4"><h2>${esc(t('adm.dt.history', 'Upload history'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.dt.when', 'When'))}</th><th scope="col">${esc(t('adm.dt.file', 'File'))}</th><th scope="col">${esc(t('adm.dt.kind', 'Kind'))}</th><th scope="col" class="num">${esc(t('adm.dt.rows', 'Rows'))}</th><th scope="col" class="num">${esc(t('adm.dt.accepted', 'Accepted'))}</th><th scope="col" class="num">${esc(t('adm.dt.replaced', 'Replaced'))}</th><th scope="col" class="num">${esc(t('adm.dt.quarantined', 'Quarantined'))}</th><th scope="col">${esc(t('adm.dt.by', 'By'))}</th><th scope="col">SHA-256</th></tr></thead><tbody>
    ${uploads.map((u) => `<tr><td>${fmtTime(u.at)}</td><td>${esc(u.filename)}</td><td>${esc(u.kind)}</td><td class="num">${u.rows}</td><td class="num">${u.accepted}</td><td class="num">${u.replaced}</td><td class="num">${u.quarantined}</td><td class="small">${esc(u.by)}</td><td class="mono">${esc(u.sha256.slice(0, 12))}…</td></tr>`).join('') || `<tr><td colspan="9" class="muted">${esc(t('adm.dt.none', 'No uploads yet.'))}</td></tr>`}
    </tbody></table></div></section>`;

  const kind = () => $('#kind', el).value;
  const download = (name, text) => {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  el.querySelectorAll('[data-tpl]').forEach((b) => b.addEventListener('click', () => {
    const k = b.dataset.tpl;
    download(`template-${k}.csv`, csvText(k, spec.kinds[k]));
  }));
  $('#tpl', el).addEventListener('click', () => { $('#csv', el).value = csvText(kind(), spec.kinds[kind()]); });
  $('#file', el).addEventListener('click', () => $('#pick', el).click());
  $('#pick', el).addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    $('#fname', el).value = f.name;
    $('#csv', el).value = await f.text();
  });

  // Dry run: same checks as the upload, nothing stored.
  $('#check', el).addEventListener('click', async () => {
    const msg = $('#upmsg', el);
    const out = $('#check-out', el);
    msg.hidden = false;
    msg.className = 'msg';
    msg.textContent = t('adm.dt.checking', 'Checking…');
    out.hidden = true;
    try {
      const r = await api('/data/validate', { method: 'POST', body: { kind: kind(), csv: $('#csv', el).value } });
      if (r.missingColumns.length) {
        msg.className = 'msg err';
        msg.textContent = fill(t('adm.dt.missing', 'Missing columns: {cols}. Nothing would be accepted.'), { cols: r.missingColumns.join(', ') });
        return;
      }
      msg.className = r.quarantined ? 'msg err' : 'msg ok';
      msg.textContent = fill(t('adm.dt.checkSummary', 'Check: {rows} rows. {accepted} would be accepted, {quarantined} would be quarantined. Nothing was stored.'),
        { rows: r.rows, accepted: r.accepted, quarantined: r.quarantined });
      if (r.problems.length) {
        out.hidden = false;
        out.innerHTML = `<div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.dt.line', 'Line'))}</th><th scope="col">${esc(t('adm.dt.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.dt.problem', 'Problem'))}</th></tr></thead><tbody>
          ${r.problems.map((p) => `<tr><td>${p.line}</td><td class="mono">${esc(p.unit_id)}</td><td class="small">${esc(p.errors.join('; '))}</td></tr>`).join('')}
          </tbody></table></div>${r.truncated ? `<p class="hint">${esc(t('adm.dt.truncated', 'Showing the first 100 problems.'))}</p>` : ''}`;
      }
    } catch (err) {
      msg.className = 'msg err';
      msg.textContent = err.message;
    }
  });

  $('#up', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('#upmsg', el);
    msg.hidden = false;
    msg.className = 'msg';
    msg.textContent = t('adm.dt.uploading', 'Uploading…');
    try {
      const r = await api('/data/upload', { method: 'POST', body: { kind: kind(), filename: $('#fname', el).value, csv: $('#csv', el).value, reason: $('#urs', el).value } });
      const c = r.change;
      msg.className = 'msg ok';
      msg.textContent = fill(t('adm.dt.submitted', 'Submitted as {id} ({risk} risk, status {status}). Nothing is stored until an approver applies it. See Change requests.'),
        { id: c.id, risk: c.risk, status: c.status });
      toast(t('adm.dt.queued', 'Upload submitted for approval.'));
    } catch (err) {
      msg.className = 'msg err';
      msg.textContent = err.message;
    }
  });
}

// ---------- Feedback (administrators) ----------
async function viewFeedback(el) {
  const { feedback } = await api('/feedback');
  const n = feedback.length;
  const avg = (k) => (n ? (feedback.reduce((s, f) => s + f[k], 0) / n).toFixed(1) : '—');
  el.innerHTML = panelHead(t('adm.sec.feedback', 'Feedback'), t('adm.fb.desc', 'Written feedback from users on the Phase 0 views. Read it before any pilot decision.')) +
    `<section class="grid cards kpis">
      ${kpi(t('adm.fb.count', 'Responses'), n)}
      ${kpi(t('adm.fb.avgClarity', 'Average clarity (1–5)'), avg('clarity'))}
      ${kpi(t('adm.fb.avgUse', 'Average usefulness (1–5)'), avg('usefulness'))}
      ${kpi(t('adm.fb.avgTrust', 'Average trust (1–5)'), avg('trust'))}
    </section>
    <section class="card mt4"><p><a class="btn small" href="/api/feedback/export.csv">${esc(t('adm.fb.export', 'Download feedback (CSV)'))}</a></p>
    <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.dt.when', 'When'))}</th><th scope="col">${esc(t('adm.dt.by', 'By'))}</th><th scope="col">${esc(t('adm.us.roleCol', 'Role'))}</th><th scope="col">${esc(t('adm.fb.area', 'Area'))}</th><th scope="col" class="num">${esc(t('fb.clarity', 'Clarity'))}</th><th scope="col" class="num">${esc(t('fb.usefulness', 'Usefulness'))}</th><th scope="col" class="num">${esc(t('fb.trust', 'Trust'))}</th><th scope="col">${esc(t('adm.fb.comment', 'Comment'))}</th></tr></thead><tbody>
    ${feedback.map((f) => `<tr><td class="small">${fmtTime(f.at)}</td><td class="small">${esc(f.by)}</td><td class="small">${esc(f.role)}</td><td class="small">${esc(f.area)}</td><td class="num">${f.clarity}</td><td class="num">${f.usefulness}</td><td class="num">${f.trust}</td><td class="small">${esc(f.comment)}</td></tr>`).join('') || `<tr><td colspan="8" class="muted">${esc(t('adm.fb.none', 'No feedback yet.'))}</td></tr>`}
    </tbody></table></div></section>`;
}

// ---------- Quarantine ----------
async function viewQuarantine(el) {
  const { items, open } = await api('/data/quarantine');
  el.innerHTML = panelHead(t('adm.sec.quarantine', 'Quarantine'), fill(t('adm.q.desc', '{n} open item(s). Guard rejections cannot be released.'), { n: open })) +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.dt.when', 'When'))}</th><th scope="col">${esc(t('adm.dt.kind', 'Kind'))}</th><th scope="col">${esc(t('adm.q.line', 'Line'))}</th><th scope="col">${esc(t('adm.q.reason', 'Reason'))}</th><th scope="col">${esc(t('adm.q.row', 'Row'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.col.action', 'Action'))}</th></tr></thead><tbody>
    ${items.map((q) => `<tr><td>${fmtTime(q.at)}</td><td>${esc(q.kind)}</td><td>${q.line}</td><td class="small">${esc(q.reason)}${q.guard ? ` <span class="badge bad">${esc(t('adm.q.guard', 'guard'))}</span>` : ''}</td><td class="mono">${esc(JSON.stringify(q.row).slice(0, 160))}</td><td>${q.resolved ? `<span class="badge ok">${esc(t('adm.q.discarded', 'Discarded'))}</span>` : `<span class="badge stale">${esc(t('adm.q.open', 'Open'))}</span>`}</td><td>${!q.resolved && !q.guard && has('data:quarantine') ? `<button class="btn small" data-id="${esc(q.id)}">${esc(t('adm.q.discard', 'Discard'))}</button>` : ''}${!q.resolved && !q.guard && !q.override && me?.user?.role === 'admin' ? `<button class="btn small" data-ov="${esc(q.id)}">${esc(t('adm.q.ov', 'Request override'))}</button>` : ''}${q.override ? `<span class="badge stale">${esc(t('adm.q.ovNote', 'Override recorded, not imported'))}</span>` : ''}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">${esc(t('adm.q.none', 'Nothing quarantined.'))}</td></tr>`}
    </tbody></table></div></section>`;
  el.querySelectorAll('[data-ov]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const reason = askReason(t('adm.q.ovPrompt', 'Why should this row be overridden? It will NOT be imported or published; the decision is recorded for two administrators to approve.'));
      await withPasskeyConfirmation('quarantine.override', () => api('/changes', { method: 'POST', body: { type: 'quarantine.override', reason, payload: { quarantineId: b.dataset.ov } } }));
      toast(t('adm.q.ovToast', 'Override request submitted. Two other administrators must approve it.'));
      route();
    } catch (e) { toast(e.message, 'err'); }
  }));
  el.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/data/quarantine/${b.dataset.id}/discard`, { method: 'POST' }); toast(t('adm.q.toast', 'Discarded.')); route(); }
    catch (e) { toast(e.message, 'err'); }
  }));
}

// ---------- Re-evaluate ----------
function viewEvaluate(el) {
  el.innerHTML = panelHead(t('adm.sec.evaluate', 'Re-evaluate'), t('adm.ev.desc', 'Recomputes every reach state and the shadow alert log from stored readings. Deterministic: running it twice gives the same result.')) +
    `<section class="card"><button class="btn primary" id="ev" type="button">${esc(t('adm.ev.run', 'Run evaluation now'))}</button><p id="evm" class="msg" role="status" hidden></p></section>`;
  $('#ev', el).addEventListener('click', async () => {
    const r = await api('/evaluate', { method: 'POST' });
    const m = $('#evm', el);
    m.hidden = false;
    m.className = 'msg ok';
    m.textContent = fill(t('adm.ev.result', 'Evaluated {reaches} reaches; {transitions} transitions; {alerts} shadow alerts on record.'),
      { reaches: r.reaches, transitions: r.transitions, alerts: r.alerts });
  });
}

// ---------- Weights ----------
// Weight changes are change requests (architecture 17.2). The page shows the active set and the requests.
async function viewWeights(el) {
  const [{ active, changes }] = await Promise.all([api('/weights')]);
  const rows = Object.entries(active.components).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="num">${v}</td></tr>`).join('');
  el.innerHTML = panelHead(t('adm.sec.weights', 'Index weights'), t('adm.w.desc', 'A change to the weights is a change request. It is high risk: two approvers from different roles, neither of them the requester, must approve it before it takes effect.')) +
    `<section class="grid two">
      <section class="card"><h2>${esc(fill(t('adm.w.active', 'Active: {version}'), { version: active.version }))}</h2><p class="small muted">${esc(t('adm.w.approvedBy', 'Approved by'))} ${esc(active.approvedBy)} · ${fmtTime(active.activatedAt)}</p>
        <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.un.comp', 'Component'))}</th><th scope="col" class="num">${esc(t('adm.w.weight', 'Weight'))}</th></tr></thead><tbody>${rows}</tbody></table></div></section>
      ${has('weights:propose') ? `<form class="card" id="wp" novalidate><h2>${esc(t('adm.w.propose', 'Request a weight change'))}</h2>
        <div class="field"><label for="wv">${esc(t('adm.w.vlabel', 'Version label'))}</label><input id="wv" value="v2" maxlength="20"></div>
        <div class="field"><label for="wj">${esc(t('adm.w.json', 'Weights (JSON, components must sum to 1)'))}</label><textarea id="wj">${esc(JSON.stringify(active.components, null, 2))}</textarea></div>
        <div class="field"><label for="wr">${esc(t('adm.w.rationale', 'Rationale (required)'))}</label><input id="wr" maxlength="1000"></div>
        <button class="btn primary" type="submit">${esc(t('adm.w.submit', 'Submit change request'))}</button><p id="wm" class="msg" hidden></p></form>` : `<section class="card"><p class="muted">${esc(t('adm.w.cannot', 'Your role cannot propose weights.'))}</p></section>`}
    </section>
    <section class="card mt4"><h2>${esc(t('adm.w.proposals', 'Weight change requests'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.w.version', 'Version'))}</th><th scope="col">${esc(t('adm.w.proposedBy', 'Requested by'))}</th><th scope="col">${esc(t('adm.w.rationaleCol', 'Rationale'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th></tr></thead><tbody>
    ${changes.map((c) => `<tr><td class="mono"><a href="#/changes">${esc(c.id)}</a></td><td>${esc(c.payload?.weights?.version ?? '')}</td><td class="small">${esc(c.requestedBy)}</td><td class="small">${esc(c.payload?.rationale ?? c.reason)}</td><td>${esc(c.status)}<div class="hint">${esc(c.approvals.length)} / ${esc(c.approvals.length ? c.approvals.map((a) => a.by).join(', ') : '0')}</div></td></tr>`).join('') || `<tr><td colspan="5" class="muted">${esc(t('adm.w.none', 'No requests.'))}</td></tr>`}
    </tbody></table></div></section>`;
  el.querySelector('#wp')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const m = $('#wm', el);
    m.hidden = false;
    try {
      const weights = JSON.parse($('#wj', el).value);
      weights.version = $('#wv', el).value;
      const rationale = $('#wr', el).value;
      const r = await api('/changes', { method: 'POST', body: { type: 'weights.change', payload: { weights, rationale }, reason: rationale } });
      toast(fill(t('adm.w.toastSubmitted', 'Request {id} submitted for approval.'), { id: r.change.id }));
      route();
    } catch (err) { m.className = 'msg err'; m.textContent = err.message; }
  });
}

// ---------- Replay ----------
async function viewReplay(el) {
  const [{ events }, { runs }, { units }] = await Promise.all([api('/replay/events'), api('/replay/runs'), api('/units')]);
  const reaches = units.filter((u) => u.kind === 'reach');
  el.innerHTML = panelHead(t('adm.sec.replay', 'Replay'), t('adm.rp.desc', 'Runs a stored event through the state machine and scores alerts against reference warnings. Current builds use SYNTHETIC events only.')) +
    `<section class="card"><h2>${esc(t('adm.rp.syntheticH', 'Synthetic demo events'))}</h2><div class="row"><select id="ev" aria-label="${esc(t('adm.rp.event', 'Replay event'))}">${events.map((e) => `<option>${esc(e)}</option>`).join('')}</select><button class="btn primary" id="rp" type="button">${esc(t('adm.rp.run', 'Run replay'))}</button></div></section>
    <section class="card mt4" aria-labelledby="rps-h"><h2 id="rps-h">${esc(t('adm.rp.storedH', 'Replay stored data'))}</h2>
      <p class="hint">${esc(t('adm.rp.storedDesc', 'Scores a reach’s uploaded readings against its uploaded official warnings. Upload both first (Data upload). Results are only as good as the warning record.'))}</p>
      <div class="row"><label for="rps-unit">${esc(t('adm.rp.pickReach', 'Reach'))}</label><select id="rps-unit">${reaches.map((u) => `<option value="${esc(u.unit_id)}">${esc(u.name)}</option>`).join('') || `<option value="">${esc(t('adm.rp.noReach', 'No reaches yet'))}</option>`}</select>
      <button class="btn primary" id="rps" type="button">${esc(t('adm.rp.storedRun', 'Run on stored data'))}</button></div>
      <p id="rps-msg" class="msg" role="status" hidden></p></section>
    <section class="card mt4"><h2>${esc(t('adm.rp.runs', 'Runs'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.rp.runcol', 'Run'))}</th><th scope="col">${esc(t('adm.rp.evcol', 'Event'))}</th><th scope="col">${esc(t('adm.dt.by', 'By'))}</th><th scope="col" class="num">POD</th><th scope="col" class="num">${esc(t('adm.rp.lead', 'Mean lead (min)'))}</th><th scope="col" class="num">FAR</th><th scope="col">${esc(t('adm.rp.note', 'Note'))}</th></tr></thead><tbody>
    ${runs.map((r) => `<tr><td class="mono">${esc(r.id)}</td><td>${esc(r.event)}</td><td class="small">${esc(r.by)}</td><td class="num">${r.metrics.POD ?? '—'}</td><td class="num">${r.metrics.meanLeadMinutes ?? '—'}</td><td class="num">${r.metrics.FAR ?? '—'}</td><td class="small">${esc(r.note)}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">${esc(t('adm.rp.none', 'No runs yet.'))}</td></tr>`}
    </tbody></table></div></section>`;
  $('#rp', el).addEventListener('click', async () => {
    try { await api('/replay', { method: 'POST', body: { event: $('#ev', el).value } }); toast(t('adm.rp.toast', 'Replay complete.')); route(); }
    catch (e) { toast(e.message, 'err'); }
  });
  $('#rps', el).addEventListener('click', async () => {
    const m = $('#rps-msg', el);
    m.hidden = false;
    m.className = 'msg';
    m.textContent = '…';
    try {
      const r = await api('/replay/stored', { method: 'POST', body: { unit_id: $('#rps-unit', el).value } });
      toast(t('adm.rp.toast', 'Replay complete.'));
      m.className = 'msg ok';
      m.textContent = fill(t('adm.rp.storedResult', 'Official warnings: {w}. Detected: {d}. POD {pod}, mean lead {lead} min, FAR {far}.'),
        { w: r.run.metrics.officialWarnings, d: r.run.metrics.detected, pod: r.run.metrics.POD ?? '—', lead: r.run.metrics.meanLeadMinutes ?? '—', far: r.run.metrics.FAR ?? '—' });
      route();
    } catch (e) { m.className = 'msg err'; m.textContent = e.message; }
  });
}

// ---------- Users ----------
// Account changes are change requests (architecture 17.2). Role, scope and status changes need two other administrators.
const askReason = (q) => {
  const r = (prompt(q) || '').trim();
  if (r.length < 10) throw new Error(t('adm.us.reasonShort', 'A reason of at least 10 characters is required.'));
  return r;
};
async function viewUsers(el) {
  const { users, roles } = await api('/users');
  el.innerHTML = panelHead(t('adm.sec.users', 'Users and roles'), t('adm.us.desc', 'Every change to an account is a change request. Two administrators other than the requester approve a new account, a role, a scope or a status change. Your own administrator role and the last active administrator are protected.')) +
    `<section class="grid two">
      <form class="card" id="nu" novalidate><h2>${esc(t('adm.us.add', 'Request a new user'))}</h2>
        <div class="field"><label for="ne">${esc(t('adm.us.email', 'Email'))}</label><input id="ne" type="email" required></div>
        <div class="field"><label for="nn">${esc(t('adm.us.name', 'Name'))}</label><input id="nn"></div>
        <div class="field"><label for="nr">${esc(t('adm.us.role', 'Role'))}</label><select id="nr">${roles.map((r) => `<option value="${esc(r.id)}">${esc(r.label)}</option>`).join('')}</select></div>
        <div class="field"><label for="ng">${esc(t('adm.us.scope', 'Geographic scope (* for all, or a district id)'))}</label><input id="ng" value="pilot-varanasi"></div>
        <div class="field"><label for="np">${esc(t('adm.us.pw', 'Initial password (min 12 characters)'))}</label><input id="np" type="password" autocomplete="new-password"></div>
        <button class="btn primary" type="submit">${esc(t('adm.us.create', 'Submit request'))}</button><p id="nm" class="msg" hidden></p></form>
      <section class="card"><h2>${esc(t('adm.us.roles', 'Roles'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.us.roleCol', 'Role'))}</th><th scope="col">${esc(t('adm.us.perms', 'Permissions'))}</th></tr></thead><tbody>
        ${roles.map((r) => `<tr><td>${esc(r.label)}</td><td class="mono">${esc(r.permissions.join(', '))}</td></tr>`).join('')}
      </tbody></table></div></section>
    </section>
    <section class="card mt4"><h2>${esc(fill(t('adm.us.accounts', 'Accounts ({n})'), { n: users.length }))}</h2><div class="table-wrap"><table class="table-stack"><thead><tr><th scope="col">${esc(t('adm.us.name', 'Name'))}</th><th scope="col">${esc(t('adm.us.email', 'Email'))}</th><th scope="col">${esc(t('adm.us.role', 'Role'))}</th><th scope="col">${esc(t('adm.us.scopeCol', 'Scope'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.us.last', 'Last sign-in'))}</th><th scope="col">${esc(t('adm.col.actions', 'Actions'))}</th></tr></thead><tbody>
      ${users.map((u) => `<tr><td data-label="${esc(t('adm.us.name', 'Name'))}">${esc(u.name)}</td><td class="small" data-label="${esc(t('adm.us.email', 'Email'))}">${esc(u.email)}</td>
        <td data-label="${esc(t('adm.us.roleCol', 'Role'))}"><select data-role="${esc(u.id)}" data-old="${esc(u.role)}" aria-label="${esc(t('adm.us.roleFor', 'Role for'))} ${esc(u.email)}">${roles.map((r) => `<option value="${esc(r.id)}"${r.id === u.role ? ' selected' : ''}>${esc(r.label)}</option>`).join('')}</select></td>
        <td class="small" data-label="${esc(t('adm.us.scopeCol', 'Scope'))}">${esc(u.geoScope)}</td>
        <td data-label="${esc(t('adm.us.statusCol', 'Status'))}">${u.active ? `<span class="badge ok">${esc(t('adm.us.active', 'Active'))}</span>` : `<span class="badge bad">${esc(t('adm.us.disabled', 'Disabled'))}</span>`}</td>
        <td class="small" data-label="${esc(t('adm.us.lastCol', 'Last sign-in'))}">${fmtTime(u.lastLoginAt)}</td>
        <td class="row actions" data-label="${esc(t('adm.us.actionsCol', 'Actions'))}"><button class="btn small" data-pw="${esc(u.id)}">${esc(t('adm.us.resetpw', 'Request password reset'))}</button>${u.id !== me?.user?.id ? `<button class="btn small" data-pk="${esc(u.id)}">${esc(t('adm.us.pkreset', 'Request passkey reset'))}</button>` : ''}<button class="btn small ${u.active ? 'danger' : ''}" data-tg="${esc(u.id)}" data-on="${u.active ? 0 : 1}">${u.active ? esc(t('adm.us.disable', 'Request disable')) : esc(t('adm.us.enable', 'Request enable'))}</button></td></tr>`).join('')}
    </tbody></table></div></section>`;
  $('#nu', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    const m = $('#nm', el);
    m.hidden = false;
    try {
      const reason = askReason(t('adm.us.reasonPrompt', 'Why is this account needed? (recorded on the request)'));
      const r = await api('/changes', { method: 'POST', body: { type: 'user.create', reason, payload: { email: $('#ne', el).value, name: $('#nn', el).value, role: $('#nr', el).value, geoScope: $('#ng', el).value, password: $('#np', el).value } } });
      toast(fill(t('adm.us.toastCreated', 'Request {id} submitted for approval.'), { id: r.change.id }));
      route();
    } catch (err) { m.className = 'msg err'; m.textContent = err.message; }
  });
  el.querySelectorAll('[data-pk]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const reason = askReason(t('adm.us.pkReasonPrompt', 'Why are this account\'s passkeys being reset? A second administrator must approve. (recorded on the request)'));
      const r = await api('/changes', { method: 'POST', body: { type: 'user.passkey_reset', reason, payload: { userId: b.dataset.pk } } });
      toast(fill(t('adm.us.toastPk', 'Request {id} submitted. A second administrator must approve it.'), { id: r.change.id }));
      route();
    } catch (err) { toast(err.message, 'err'); }
  }));
  el.querySelectorAll('[data-role]').forEach((s) => s.addEventListener('change', async () => {
    try {
      const reason = askReason(t('adm.us.reasonPrompt', 'Why is this change needed? (recorded on the request)'));
      const r = await api('/changes', { method: 'POST', body: { type: 'user.update', reason, payload: { target: s.dataset.role, changes: { role: s.value } } } });
      toast(fill(t('adm.us.toastRequested', 'Request {id} submitted for approval.'), { id: r.change.id }));
    } catch (e) { s.value = s.dataset.old; toast(e.message, 'err'); }
  }));
  el.querySelectorAll('[data-tg]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const reason = askReason(t('adm.us.reasonPrompt', 'Why is this change needed? (recorded on the request)'));
      const r = await api('/changes', { method: 'POST', body: { type: 'user.update', reason, payload: { target: b.dataset.tg, changes: { active: b.dataset.on === '1' } } } });
      toast(fill(t('adm.us.toastRequested', 'Request {id} submitted for approval.'), { id: r.change.id }));
      route();
    } catch (e) { toast(e.message, 'err'); }
  }));
  el.querySelectorAll('[data-pw]').forEach((b) => b.addEventListener('click', async () => {
    const pw = prompt(t('adm.us.pwPrompt', 'New password (min 12 characters). The user will be signed out once approved.'));
    if (!pw) return;
    try {
      const reason = askReason(t('adm.us.reasonPrompt', 'Why is this change needed? (recorded on the request)'));
      const r = await api('/changes', { method: 'POST', body: { type: 'user.password_reset', reason, payload: { target: b.dataset.pw, password: pw } } });
      toast(fill(t('adm.us.toastRequested', 'Request {id} submitted for approval.'), { id: r.change.id }));
    } catch (e) { toast(e.message, 'err'); }
  }));
}

// ---------- Change requests (NIYANTRAN change control) ----------
const CHANGE_STATUS = {
  draft: 'Draft', submitted: 'Awaiting approval', scheduled: 'Approved, scheduled', applied: 'Applied', verified: 'Applied and verified',
  rejected: 'Rejected', withdrawn: 'Withdrawn', expired: 'Expired', failed: 'Failed', rolled_back: 'Rolled back',
};
async function viewChanges(el) {
  const [{ changes, open }, { types, riskClasses, approvalWindowDays }] = await Promise.all([api('/changes'), api('/changes/types')]);
  const typeTitle = Object.fromEntries(types.map((x) => [x.type, x.title]));
  const canApprove = (c) => c.status === 'submitted' && me.email !== c.requestedBy && c.approverRoles.includes(me.role);
  const summaryLine = (sum) => (sum ? Object.entries(sum).filter(([k]) => k !== 'problems').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '');
  const approvedBy = (c) => c.approvals.map((a) => `${a.by} (${a.role})`).join(', ') || '—';
  el.innerHTML = panelHead(t('adm.sec.changes', 'Change requests'), fill(t('adm.ch.desc', 'Nothing changes until a change request is approved and applied. The requester cannot approve their own change. Approvals expire after {days} days.'), { days: approvalWindowDays }),
    has('system:admin') ? `<button class="btn" id="due">${esc(t('adm.ch.due', 'Apply due changes'))}</button>` : '') +
    `<section class="card"><p class="small muted">${esc(fill(t('adm.ch.open', 'Open requests: {n}'), { n: open }))}</p>
      <div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.ch.what', 'Change'))}</th><th scope="col">${esc(t('adm.ch.risk', 'Risk'))}</th><th scope="col">${esc(t('adm.ch.requester', 'Requested by'))}</th><th scope="col">${esc(t('adm.ch.reason', 'Reason'))}</th><th scope="col">${esc(t('adm.ch.approvals', 'Approvals'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.col.action', 'Action'))}</th></tr></thead><tbody>
      ${changes.map((c) => `<tr><td class="mono">${esc(c.id)}</td>
        <td>${esc(typeTitle[c.type] || c.title)}<div class="hint">${esc(summaryLine(c.summary))}</div></td>
        <td>${esc(c.risk)}</td><td class="small">${esc(c.requestedBy)}</td><td class="small">${esc(c.reason)}</td>
        <td class="small">${esc(approvedBy(c))}${c.rejection ? `<div class="hint">${esc(c.rejection.by)}: ${esc(c.rejection.reason)}</div>` : ''}${c.error ? `<div class="msg err">${esc(c.error)}</div>` : ''}</td>
        <td>${esc(t('adm.ch.s.' + c.status, CHANGE_STATUS[c.status] || c.status))}</td>
        <td class="row">${canApprove(c) ? `<button class="btn small primary" data-ok="${esc(c.id)}">${esc(t('adm.ch.approve', 'Approve'))}</button><button class="btn small danger" data-no="${esc(c.id)}">${esc(t('adm.ch.reject', 'Reject'))}</button>` : ''}${c.status === 'submitted' && me.email === c.requestedBy ? `<button class="btn small" data-wd="${esc(c.id)}">${esc(t('adm.ch.withdraw', 'Withdraw'))}</button>` : ''}${['applied', 'verified'].includes(c.status) && has(types.find((x) => x.type === c.type)?.perm || 'system:admin') ? `<button class="btn small" data-rb="${esc(c.id)}">${esc(t('adm.ch.rollback', 'Request rollback'))}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="8" class="muted">${esc(t('adm.ch.none', 'No change requests yet.'))}</td></tr>`}
      </tbody></table></div></section>
    <section class="card mt4"><h2>${esc(t('adm.ch.rules', 'Risk classes'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.ch.risk', 'Risk'))}</th><th scope="col">${esc(t('adm.ch.needs', 'Approvals needed'))}</th><th scope="col">${esc(t('adm.ch.distinct', 'Rule'))}</th></tr></thead><tbody>
      ${riskClasses.map((r) => `<tr><td>${esc(r.id)}</td><td>${esc(r.approvals)}</td><td class="small">${esc([r.distinctApprovers ? 'different people' : 'one approver besides the requester', r.authorityRef ? 'authority reference required' : ''].filter(Boolean).join('; '))}</td></tr>`).join('')}
      </tbody></table></div></section>`;
  const act = async (fn, msg) => {
    try { await fn(); toast(msg); route(); } catch (e) { toast(e.message, 'err'); }
  };
  el.querySelectorAll('[data-ok]').forEach((b) => b.addEventListener('click', () => act(() => withPasskeyConfirmation('change.approve', () => api(`/changes/${b.dataset.ok}/approve`, { method: 'POST', body: {} })), t('adm.ch.toastApproved', 'Approval recorded.'))));
  el.querySelectorAll('[data-no]').forEach((b) => b.addEventListener('click', () => {
    const reason = prompt(t('adm.ch.reasonPrompt', 'Reason for rejecting (recorded):')) || '';
    act(() => withPasskeyConfirmation('change.approve', () => api(`/changes/${b.dataset.no}/reject`, { method: 'POST', body: { reason } })), t('adm.ch.toastRejected', 'Rejected.'));
  }));
  el.querySelectorAll('[data-wd]').forEach((b) => b.addEventListener('click', () => act(() => api(`/changes/${b.dataset.wd}/withdraw`, { method: 'POST', body: {} }), t('adm.ch.toastWithdrawn', 'Withdrawn.'))));
  el.querySelectorAll('[data-rb]').forEach((b) => b.addEventListener('click', () => {
    const reason = prompt(t('adm.ch.rbPrompt', 'Reason for the rollback (recorded; the rollback is its own request):')) || '';
    act(() => api(`/changes/${b.dataset.rb}/rollback`, { method: 'POST', body: { reason } }), t('adm.ch.toastRollback', 'Rollback requested for approval.'));
  }));
  el.querySelector('#due')?.addEventListener('click', () => act(() => api('/changes/apply-due', { method: 'POST', body: {} }), t('adm.ch.toastDue', 'Due changes applied.')));
}

// ---------- Audit ----------
async function viewAudit(el) {
  const [{ entries, total }, v] = await Promise.all([api('/audit?limit=200'), api('/audit/verify')]);
  el.innerHTML = panelHead(t('adm.sec.audit', 'Audit log'), t('adm.au.desc', 'Append-only, hash-chained. Each entry’s hash covers the previous hash, so any edit breaks the chain.')) +
    `<section class="card"><p>${esc(t('adm.au.chain', 'Chain status:'))} ${v.ok ? `<span class="badge ok">${esc(t('adm.au.intact', 'Intact'))}</span>` : `<span class="badge bad">${esc(t('adm.au.broken', 'Broken at entry'))} ${v.brokenAt}: ${esc(v.reason)}</span>`} · ${total} ${esc(t('adm.au.entries', 'entries'))} · ${esc(t('adm.au.head', 'head'))} <span class="mono">${esc((v.head || '').slice(0, 16))}…</span></p></section>
    <section class="card mt4"><div class="table-wrap"><table><thead><tr><th scope="col" class="num">#</th><th scope="col">${esc(t('adm.dt.when', 'When'))}</th><th scope="col">${esc(t('adm.au.actor', 'Actor'))}</th><th scope="col">${esc(t('adm.au.action', 'Action'))}</th><th scope="col">${esc(t('adm.au.detail', 'Detail'))}</th></tr></thead><tbody>
    ${entries.map((e) => `<tr><td class="num">${e.id}</td><td class="small">${fmtTime(e.at)}</td><td class="small">${esc(e.actor)}</td><td class="mono">${esc(e.action)}</td><td class="mono">${esc(JSON.stringify(e.detail).slice(0, 200))}</td></tr>`).join('')}
    </tbody></table></div></section>`;
}

// ---------- System ----------
async function viewSystem(el) {
  const [sys, st] = await Promise.all([api('/system'), api('/status')]);
  el.innerHTML = panelHead(t('adm.sec.system', 'System and export'), t('adm.sy.desc', 'Flags, store health and full data export. Shadow mode and the data-class guard are locked in Phase 0.')) +
    `<section class="grid two">
      <section class="card"><h2>${esc(t('adm.sy.flags', 'Phase 0 flags'))}</h2><dl class="kv">
        <dt>${esc(t('adm.ov.phase', 'Phase'))}</dt><dd>${esc(sys.flags.phase)}</dd>
        <dt>${esc(t('adm.ov.shadow', 'Shadow mode'))}</dt><dd>${sys.flags.shadow_mode ? `<span class="badge ok">${esc(t('adm.ov.onlocked', 'On (locked)'))}</span>` : esc(t('adm.ov.off', 'Off'))}</dd>
        <dt>${esc(t('adm.sy.classes', 'Allowed data classes'))}</dt><dd>${sys.flags.dataClassesAllowed.map(esc).join(', ')} ${esc(t('adm.sy.locked', '(locked)'))}</dd>
        <dt>${esc(t('adm.ov.weights', 'Index weights'))}</dt><dd>${esc(st.weightsVersion)}</dd>
        <dt>${esc(t('adm.ov.lastEval', 'Last evaluated'))}</dt><dd>${fmtTime(sys.lastEvaluatedAt)}</dd></dl></section>
      <section class="card"><h2>${esc(t('adm.sy.export', 'Export'))}</h2><p class="small muted">${esc(t('adm.sy.exportDesc', 'Downloads everything in the Phase 0 store as JSON. Password hashes and session tokens are excluded. Exports are audited.'))}</p>
        <button class="btn primary" id="ex" type="button">${esc(t('adm.sy.download', 'Download export'))}</button></section>
    </section>
    <section class="card mt4"><h2>${esc(t('adm.sy.sources', 'Sources'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.sy.source', 'Source'))}</th><th scope="col">${esc(t('adm.col.class', 'Class'))}</th><th scope="col">Phase 0</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th></tr></thead><tbody>
    ${st.sources.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.class)}</td><td>${s.phase0Eligible ? esc(t('adm.sy.eligible', 'eligible')) : esc(t('adm.sy.notEligible', 'not eligible'))}</td><td class="small">${esc(s.status)}</td></tr>`).join('')}
    </tbody></table></div></section>`;
  $('#ex', el).addEventListener('click', async () => {
    const r = await fetch('/api/admin/export', { credentials: 'same-origin', headers: { 'X-Requested-With': 'nirapad' } });
    if (!r.ok) return toast(t('adm.sy.fail', 'Export failed'), 'err');
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `nirapad-phase0-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

// ---------- language ----------
// The button shows the language it switches to.
function syncLangButton() {
  const b = $('#lang');
  if (!b) return;
  b.textContent = lang === 'hi' ? 'English' : 'हिन्दी';
  b.setAttribute('lang', lang === 'hi' ? 'en' : 'hi');
}

$('#lang').addEventListener('click', async () => {
  lang = lang === 'hi' ? 'en' : 'hi';
  try { localStorage.setItem(LANG_KEY, lang); } catch { /* private mode: keep for this page only */ }
  await loadLang(lang);
  applyI18n();
  syncLangButton();
  buildNav();
  route();
});

// ---------- boot ----------
async function boot() {
  // Dictionary and session load in parallel so the console is not slower than before translation.
  const [, session] = await Promise.all([loadLang(lang), api('/me')]);
  me = session;
  syncLangButton();
  $('.sidebar').setAttribute('aria-label', t('adm.navlabel', 'Administration sections'));
  if (me.user.role === 'viewer' || me.user.role === 'field_officer') {
    location.href = '/control-room/';
    return;
  }
  $('#who').textContent = `${me.user.name} · ${me.roleLabel}`;
  buildNav();
  wireShell();
  startIdleWatch();
  window.addEventListener('hashchange', route);
  $('#signout').addEventListener('click', signOut);
  if (!location.hash) location.hash = '#/overview';
  route();
}
boot().catch((e) => {
  $('#main').innerHTML = `<p class="msg err" role="alert">${esc(e.message)}</p>`;
});

// ---------- Universal Data Management: registry, versions, publication through change requests ----------
const jsonBox = (v) => `<pre class="mono small pre-wrap">${esc(JSON.stringify(v, null, 2))}</pre>`;
const asList = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

async function viewDatasets(el) {
  const { datasets } = await api('/datasets');
  const rows = await Promise.all(datasets.map(async (d) => ({ d, versions: (await api(`/datasets/${encodeURIComponent(d.id)}/versions`)).versions })));
  const versionCell = (d, versions) => versions.slice().reverse().map((v) => {
    const actions = [];
    if (v.status === 'pending' && has('data:upload')) actions.push(`<button class="btn small primary" data-pub="${esc(v.id)}">${esc(t('adm.ds.publish', 'Publish'))}</button>`);
    if (v.status === 'superseded' && has('data:upload')) actions.push(`<button class="btn small" data-rb="${esc(d.id)}" data-n="${v.number}">${esc(t('adm.ds.rollback', 'Roll back to this'))}</button>`);
    const state = (v.workflow ?? []).at(-1)?.state ?? v.status;
    return `<div class="small">v${v.number} · ${esc(v.status)} · ${esc(t('adm.ds.state', 'state'))}: ${esc(state)} · ${v.acceptedCount}/${v.rowCount} ${esc(t('adm.ds.accepted', 'accepted'))} · ${v.quarantineCount} ${esc(t('adm.ds.quarantined', 'quarantined'))} ${actions.join(' ')}</div>`;
  }).join('') || `<span class="muted small">${esc(t('adm.ds.noVersions', 'No versions yet.'))}</span>`;
  const dsOptions = datasets.map((d) => `<option value="${esc(d.id)}">${esc(d.id)}</option>`).join('');
  // Quarantine review (PDF section 5): only quarantined versions can be decided, and the decision is a change request.
  const quarantined = rows.flatMap(({ d, versions }) => versions.filter((v) => (v.workflow ?? []).at(-1)?.state === 'quarantined').map((v) => ({ d, v })));
  const reviewForm = has('data:upload') && quarantined.length ? `
    <form id="qrForm" class="mt4">
      <h2>${esc(t('adm.ds.review', 'Review a quarantined upload'))}</h2>
      <p class="small muted">${esc(t('adm.ds.reviewNote', 'Accepting makes the version a labelled partial import: the quarantined rows stay on record. Rejecting ends the version. Either decision is a change request that a second person approves.'))}</p>
      <div class="row"><label>${esc(t('adm.ds.pickVersion', 'Version'))} <select id="qrVer">${quarantined.map(({ v }) => `<option value="${esc(v.id)}">${esc(v.id)} (${v.quarantineCount} ${esc(t('adm.ds.quarantined', 'quarantined'))})</option>`).join('')}</select></label>
      <label>${esc(t('adm.ds.decision', 'Decision'))} <select id="qrDec"><option value="accept_partial">${esc(t('adm.ds.accept', 'Accept as a labelled partial import'))}</option><option value="reject">${esc(t('adm.ds.reject', 'Reject the version'))}</option></select></label></div>
      <label>${esc(t('adm.geo.reasonRetire', 'Reason and evidence'))} <input id="qrReason" required></label>
      <button class="btn primary mt4" type="submit">${esc(t('adm.ds.submitReview', 'Submit review'))}</button>
    </form>` : '';
  const uploadForm = has('data:upload') ? `
    <form id="upForm" class="mt4">
      <h2>${esc(t('adm.ds.upload', 'Upload a new version'))}</h2>
      <p class="small muted">${esc(t('adm.ds.uploadNote', 'The file is checked row by row. Failed rows are quarantined with reasons. Nothing becomes current until it is published.'))}</p>
      <div class="row"><label>${esc(t('adm.ds.pickDs', 'Dataset'))} <select id="upDs">${dsOptions}</select></label>
      <label>${esc(t('adm.ds.file', 'File name'))} <input id="upName" maxlength="200"></label></div>
      <label>${esc(t('adm.ds.file', 'File'))} <input id="upFile" type="file" accept=".csv,.json,.jsonl,.ndjson,.geojson,.xlsx,.gpkg,text/csv,application/json,application/geo+json"></label>
      <label>${esc(t('adm.ds.csv', 'CSV content, if not using a file'))} <textarea id="upCsv" rows="6"></textarea></label>
      <button class="btn primary" type="submit">${esc(t('adm.ds.send', 'Upload'))}</button>
      <div id="upResult" class="mt4"></div>
    </form>
    <details class="mt4"><summary>${esc(t('adm.ds.register', 'Register a dataset'))}</summary>
    <form id="regForm" class="mt4">
      <div class="row"><label>ID <input id="regId" required pattern="[a-z0-9][a-z0-9-]{1,62}"></label><label>${esc(t('adm.ds.name', 'Name'))} <input id="regName" required></label><label>${esc(t('adm.ds.owner', 'Owner'))} <input id="regOwner"></label></div>
      <div class="row"><label>${esc(t('adm.ds.licence', 'Licence'))} <input id="regLic" required></label>
      <label>${esc(t('adm.ds.class', 'Classification'))} <select id="regClass"><option>public</option><option>synthetic</option><option>historical</option><option>restricted</option><option>sensitive</option></select></label>
      <label>${esc(t('adm.ds.unitCol', 'Unit column'))} <input id="regUnit"></label></div>
      <div class="row"><label>${esc(t('adm.ds.keys', 'Key columns, comma separated'))} <input id="regKeys"></label><label>${esc(t('adm.ds.req', 'Required columns, comma separated'))} <input id="regReq"></label><label>${esc(t('adm.ds.sla', 'Freshness SLA (hours)'))} <input id="regSla" type="number" min="1"></label></div>
      <label>${esc(t('adm.ds.cols', 'Columns and types (JSON)'))} <textarea id="regCols" rows="3">{"unit_id": "string", "value": "number"}</textarea></label>
      <button class="btn" type="submit">${esc(t('adm.ds.registerBtn', 'Register'))}</button>
    </form></details>` : '';
  el.innerHTML = panelHead(t('adm.sec.datasets', 'Universal Data Management'), t('adm.ds.desc', 'Every upload is checked row by row and bad rows are quarantined with reasons. Publishing and rollback are change requests, so a second person approves them.'), '') +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.ds.name', 'Name'))}</th><th scope="col">${esc(t('adm.ds.class', 'Classification'))}</th><th scope="col">${esc(t('adm.ds.licence', 'Licence'))}</th><th scope="col">${esc(t('adm.ds.current', 'Current'))}</th><th scope="col">${esc(t('adm.ds.versions', 'Versions'))}</th></tr></thead><tbody>
    ${rows.map(({ d, versions }) => `<tr><td class="mono">${esc(d.id)}</td><td>${esc(d.name)}</td><td>${esc(d.classification)}</td><td class="small">${esc(d.licence)}</td><td>${d.currentVersion ?? '—'}</td><td>${versionCell(d, versions)}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${esc(t('adm.ds.none', 'No datasets registered yet.'))}</td></tr>`}
    </tbody></table></div>${uploadForm}${reviewForm}</section>`;
  el.querySelectorAll('[data-pub]').forEach((b) => b.addEventListener('click', async () => {
    const reason = prompt(t('adm.ds.reasonPub', 'Why publish this version? (recorded)')) || '';
    try {
      const r = await api('/changes', { method: 'POST', body: { type: 'dataset.publish', payload: { versionId: b.dataset.pub }, reason } });
      toast(fill(t('adm.ds.crMade', 'Change request {id} created. It needs approval.'), { id: r.change.id }));
      route();
    } catch (e) { toast(e.message, 'err'); }
  }));
  el.querySelectorAll('[data-rb]').forEach((b) => b.addEventListener('click', async () => {
    const reason = prompt(t('adm.ds.reasonRb', 'Why roll back? (recorded)')) || '';
    try {
      const r = await api('/changes', { method: 'POST', body: { type: 'dataset.rollback', payload: { datasetId: b.dataset.rb, number: Number(b.dataset.n) }, reason } });
      toast(fill(t('adm.ds.crMade', 'Change request {id} created. It needs approval.'), { id: r.change.id }));
      route();
    } catch (e) { toast(e.message, 'err'); }
  }));
  let upFileText = null;
  let upFileB64 = null;
  el.querySelector('#upFile')?.addEventListener('change', async (ev) => {
    const f = ev.target.files?.[0];
    upFileText = null;
    upFileB64 = null;
    if (!f) return;
    $('#upName', el).value = f.name;
    if (/\.(xlsx|gpkg)$/i.test(f.name)) {
      // Excel and GeoPackage are binary: send them as base64 so they survive the JSON request.
      const bytes = new Uint8Array(await f.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      upFileB64 = btoa(bin);
    } else {
      upFileText = await f.text();
    }
  });
  el.querySelector('#qrForm')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const r = await api('/changes', { method: 'POST', body: { type: 'upload.review', reason: $('#qrReason', el).value.trim(), payload: { versionId: $('#qrVer', el).value, decision: $('#qrDec', el).value } } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.') + ' ' + (r.change?.id ?? ''));
    } catch (err) { toast(err.message); }
  });
  el.querySelector('#upForm')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const out = $('#upResult', el);
    const filename = $('#upName', el).value;
    const body = upFileB64 !== null ? { contentBase64: upFileB64, filename }
      : upFileText !== null ? { content: upFileText, filename } : { csv: $('#upCsv', el).value, filename };
    try {
      const r = await api(`/datasets/${encodeURIComponent($('#upDs', el).value)}/versions`, { method: 'POST', body });
      const v = r.version;
      const convErrs = r.inputErrors ?? [];
      out.innerHTML = `<p class="msg ok" role="status">${esc(fill(t('adm.ds.uploaded', 'Version {n}: {a} rows accepted, {q} quarantined. Publish it through a change request.'), { n: v.number, a: v.acceptedCount, q: v.quarantineCount }))} (${esc(r.format ?? 'csv')})</p>` +
        (convErrs.length ? `<details open><summary>${esc(t('adm.ds.convErrs', 'Records that could not be converted'))} (${convErrs.length})</summary><ul>${convErrs.slice(0, 50).map((x) => `<li class="small">${esc(`record ${x.line}: ${x.reason}`)}</li>`).join('')}</ul></details>` : '') +
        (v.quarantine.length ? `<details><summary>${esc(t('adm.ds.why', 'Why rows were quarantined'))}</summary><ul>${v.quarantine.slice(0, 50).map((q) => `<li class="small">line ${q.line}: ${q.reasons.map((x) => esc(`${x.code} ${x.detail}`)).join('; ')}</li>`).join('')}</ul></details>` : '');
    } catch (e) { out.innerHTML = `<p class="msg err" role="alert">${esc(e.message)}</p>`; }
  });
  el.querySelector('#regForm')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const v = (sel) => $(sel, el).value.trim();
      const columns = JSON.parse($('#regCols', el).value || '{}');
      await api('/datasets', { method: 'POST', body: {
        id: v('#regId'), name: v('#regName'), owner: v('#regOwner'), licence: v('#regLic'),
        classification: $('#regClass', el).value, columns, unit_column: v('#regUnit') || null,
        key_columns: asList(v('#regKeys')), required: asList(v('#regReq')),
        freshnessSlaHours: v('#regSla') ? Number(v('#regSla')) : null,
      } });
      toast(t('adm.ds.registered', 'Dataset registered.'));
      route();
    } catch (e) { toast(e.message, 'err'); }
  });
}

async function viewSources(el) {
  const { sources } = await api('/sources');
  el.innerHTML = panelHead(t('adm.sec.sources', 'Data sources'), t('adm.so.desc', 'Phase 0 connects public, synthetic and historical sources only. Restricted sources stay unconnected until their agreements exist.'), '') +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.so.name', 'Name'))}</th><th scope="col">${esc(t('adm.so.class', 'Class'))}</th><th scope="col">${esc(t('adm.so.eligible', 'Phase 0 eligible'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th></tr></thead><tbody>
    ${sources.map((s) => `<tr><td class="mono">${esc(s.id)}</td><td>${esc(s.name ?? '')}</td><td>${esc(s.class)}</td><td>${s.phase0Eligible ? esc(t('adm.so.yes', 'Yes')) : esc(t('adm.so.no', 'No'))}</td><td>${esc(s.status)}</td></tr>`).join('')}
    </tbody></table></div></section>`;
}

// ---------- Corrections: field submissions reviewed here, applied only through a change request ----------
async function viewCorrections(el) {
  const { submissions } = await api('/field/submissions');
  const canReview = (s) => has('field:review') && !['accepted', 'rejected'].includes(s.status);
  const canRaise = (s) => has('data:upload') && s.status === 'accepted' && s.kind === 'correction' && !s.appliedChangeId;
  el.innerHTML = panelHead(t('adm.sec.corrections', 'Corrections'), t('adm.co.desc', 'Field reports are reviewed here. An accepted correction is applied only through a change request, which a second person approves.'), '') +
    `<section class="card"><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.co.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.co.kind', 'Kind'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.co.content', 'Content'))}</th><th scope="col">${esc(t('adm.col.action', 'Action'))}</th></tr></thead><tbody>
    ${submissions.map((s) => `<tr><td class="mono">${esc(s.id)}</td><td class="mono">${esc(s.unitId ?? '—')}</td><td>${esc(s.kind ?? '')}</td><td>${esc(s.status)}${s.appliedChangeId ? `<div class="hint mono">${esc(s.appliedChangeId)}</div>` : ''}</td><td>${jsonBox(s.payload ?? {})}${s.photoKey ? `<a href="/api/field/submissions/${esc(s.id)}/photo" target="_blank" rel="noopener">${esc(t('adm.co.photo', 'Photo'))}</a>` : ''}</td>
      <td class="row">${canReview(s) ? `<button class="btn small primary" data-acc="${esc(s.id)}">${esc(t('adm.co.accept', 'Accept'))}</button><button class="btn small danger" data-rej="${esc(s.id)}">${esc(t('adm.co.reject', 'Reject'))}</button>` : ''}${canRaise(s) ? `<button class="btn small" data-raise="${esc(s.id)}">${esc(t('adm.co.raise', 'Raise change request'))}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="6" class="muted">${esc(t('adm.co.none', 'No field reports yet.'))}</td></tr>`}
    </tbody></table></div></section>`;
  const review = async (id, decision) => {
    const note = decision === 'reject' ? prompt(t('adm.co.notePrompt', 'Reason (recorded):')) || '' : '';
    try { await api(`/field/submissions/${encodeURIComponent(id)}/review`, { method: 'POST', body: { decision, note } }); toast(t('adm.co.done', 'Recorded.')); route(); }
    catch (e) { toast(e.message, 'err'); }
  };
  el.querySelectorAll('[data-acc]').forEach((b) => b.addEventListener('click', () => review(b.dataset.acc, 'accept')));
  el.querySelectorAll('[data-rej]').forEach((b) => b.addEventListener('click', () => review(b.dataset.rej, 'reject')));
  el.querySelectorAll('[data-raise]').forEach((b) => b.addEventListener('click', async () => {
    try { const r = await api(`/field/submissions/${encodeURIComponent(b.dataset.raise)}/change`, { method: 'POST', body: {} }); toast(fill(t('adm.ds.crMade', 'Change request {id} created. It needs approval.'), { id: r.change.id })); route(); }
    catch (e) { toast(e.message, 'err'); }
  }));
}

// ---------- Channels and templates: SANKHNAD in shadow mode ----------
async function viewDispatch(el) {
  const [{ templates }, { alerts }] = await Promise.all([api('/dispatch/templates'), api('/dispatch/alerts')]);
  const canApprove = has('alert:approve');
  const canAck = has('alert:acknowledge');
  el.innerHTML = panelHead(t('adm.sec.dispatch', 'Channels and templates'), t('adm.dp.desc', 'Shadow mode: every dispatch is recorded as simulated and nothing is sent. Alert text comes only from approved templates. WARNING needs one named confirmation; EMERGENCY needs two different people.'),
    has('system:scheduler') ? `<button class="btn" id="escBtn">${esc(t('adm.dp.escalate', 'Run escalations'))}</button>` : '') +
    `<section class="card"><h2>${esc(t('adm.dp.templates', 'Approved templates'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.dp.level', 'Level'))}</th><th scope="col">${esc(t('adm.dp.text', 'Text'))}</th><th scope="col">${esc(t('adm.dp.by', 'Approved by'))}</th><th scope="col">${esc(t('adm.dp.dlt', 'DLT ID'))}</th></tr></thead><tbody>
    ${templates.map((x) => `<tr><td class="mono">${esc(x.id)}</td><td>${esc(x.level)}</td><td>${esc(x.text)}</td><td class="small">${esc(x.approvedBy)} (${esc(x.approvedRole)})</td><td class="mono small">${esc(x.dltId ?? '—')}</td></tr>`).join('') || `<tr><td colspan="5" class="muted">${esc(t('adm.dp.noTpl', 'No templates. Alerts for a level are blocked until one is approved.'))}</td></tr>`}
    </tbody></table></div>
    ${canApprove ? `<form id="tplForm" class="mt4"><div class="row"><label>ID <input id="tId" required pattern="[a-z0-9-]{3,60}"></label><label>${esc(t('adm.dp.level', 'Level'))} <select id="tLv"><option>WATCH</option><option>WARNING</option><option>EMERGENCY</option></select></label><label>${esc(t('adm.dp.dlt', 'DLT ID'))} <input id="tDlt"></label></div><label>${esc(t('adm.dp.text', 'Text'))} <textarea id="tTx" rows="2" maxlength="480" required></textarea></label><button class="btn primary" type="submit">${esc(t('adm.dp.approveTpl', 'Approve template'))}</button></form>` : ''}</section>
    <section class="card mt4"><h2>${esc(t('adm.dp.alerts', 'Alerts'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.dp.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.dp.level', 'Level'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.dp.text', 'Text'))}</th><th scope="col">${esc(t('adm.dp.approvals', 'Confirmations'))}</th><th scope="col">${esc(t('adm.dp.receipts', 'Receipts'))}</th><th scope="col">${esc(t('adm.col.action', 'Action'))}</th></tr></thead><tbody>
    ${alerts.map((a) => `<tr><td class="mono">${esc(a.id)}</td><td class="mono">${esc(a.unitId)}</td><td>${esc(a.level)}</td><td>${esc(a.status)}</td><td class="small">${esc(a.text ?? '—')}</td><td class="small">${a.approvals.map((x) => esc(`${x.by} (${x.role})`)).join(', ') || '—'}</td><td class="small">${a.receipts.map((r) => esc(`${r.channel}: ${r.status}`)).join(', ') || '—'}</td>
      <td class="row">${canApprove && a.status === 'awaiting_confirmation' ? `<button class="btn small primary" data-cf="${esc(a.id)}">${esc(t('adm.dp.confirm', 'Confirm'))}</button>` : ''}${canApprove && a.status === 'ready' ? `<button class="btn small primary" data-ds="${esc(a.id)}">${esc(t('adm.dp.send', 'Record shadow dispatch'))}</button>` : ''}${canAck && a.status === 'shadow_dispatched' ? `<button class="btn small" data-ak="${esc(a.id)}">${esc(t('adm.dp.ack', 'Acknowledge'))}</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="8" class="muted">${esc(t('adm.dp.noAlerts', 'No alerts raised.'))}</td></tr>`}
    </tbody></table></div></section>`;
  const act = async (fn, msg) => { try { await fn(); toast(msg); route(); } catch (e) { toast(e.message, 'err'); } };
  el.querySelector('#tplForm')?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    act(() => api('/dispatch/templates', { method: 'POST', body: { id: $('#tId', el).value.trim(), level: $('#tLv', el).value, text: $('#tTx', el).value.trim(), dltId: $('#tDlt', el).value.trim() || null } }), t('adm.dp.tplDone', 'Template approved.'));
  });
  el.querySelectorAll('[data-cf]').forEach((b) => b.addEventListener('click', () => act(() => api(`/dispatch/alerts/${encodeURIComponent(b.dataset.cf)}/confirm`, { method: 'POST', body: {} }), t('adm.dp.confirmed', 'Confirmation recorded.'))));
  el.querySelectorAll('[data-ds]').forEach((b) => b.addEventListener('click', () => act(() => api(`/dispatch/alerts/${encodeURIComponent(b.dataset.ds)}/dispatch`, { method: 'POST', body: {} }), t('adm.dp.sentShadow', 'Recorded as simulated. Nothing was sent.'))));
  el.querySelectorAll('[data-ak]').forEach((b) => b.addEventListener('click', () => act(() => api(`/dispatch/alerts/${encodeURIComponent(b.dataset.ak)}/ack`, { method: 'POST', body: {} }), t('adm.dp.acked', 'Acknowledged.'))));
  el.querySelector('#escBtn')?.addEventListener('click', () => act(async () => { const r = await api('/dispatch/escalate', { method: 'POST', body: {} }); toast(fill(t('adm.dp.escDone', 'Escalated: {n}.'), { n: r.escalated.length })); }, t('adm.dp.escDone', 'Escalated.')));
}

// ---------- Operations: scheduled calculations and job history ----------
async function viewOperations(el) {
  const { jobs } = await api('/jobs');
  const runs = [['hazard', 'Flood hazard (VARSHA-DRISHTI)'], ['landslide', 'Landslide (BHUSKHALAN-NIGRANI)'], ['agriculture', 'Crop health (BHUMI-NETRA)'], ['urban', 'Urban and air (SHAHR-SAANS)']];
  el.innerHTML = panelHead(t('adm.sec.operations', 'Operations'), t('adm.op.desc', 'Calculations run on dataset publication and on these buttons. Every run is recorded as a job with its manifest.'), '') +
    (has('system:scheduler') ? `<section class="card"><h2>${esc(t('adm.op.run', 'Run calculations now'))}</h2><div class="row">${runs.map(([k, l]) => `<button class="btn" data-run="${k}">${esc(l)}</button>`).join('')}</div></section>` : '') +
    `<section class="card mt4"><h2>${esc(t('adm.op.jobs', 'Recent jobs'))}</h2><div class="table-wrap"><table><thead><tr><th scope="col">ID</th><th scope="col">${esc(t('adm.op.sub', 'Subsystem'))}</th><th scope="col">${esc(t('adm.op.ds', 'Dataset'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th><th scope="col">${esc(t('adm.op.units', 'Units'))}</th><th scope="col">${esc(t('adm.op.started', 'Started'))}</th><th scope="col">${esc(t('adm.op.error', 'Error'))}</th></tr></thead><tbody>
    ${jobs.map((j) => `<tr><td class="mono">${esc(j.id)}</td><td>${esc(j.subsystem)}</td><td>${esc(j.datasetId ?? '—')}</td><td>${esc(j.status)}</td><td>${j.unitsProcessed ?? 0}/${j.units?.length ?? 0}</td><td class="small">${esc(fmtTime(j.startedAt))}</td><td class="small">${esc(j.error ?? '')}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">${esc(t('adm.op.none', 'No jobs yet.'))}</td></tr>`}
    </tbody></table></div></section>`;
  el.querySelectorAll('[data-run]').forEach((b) => b.addEventListener('click', async () => {
    try { const r = await api(`/recalc/${b.dataset.run}`, { method: 'POST', body: {} }); toast(fill(t('adm.op.done', 'Run finished: {s}.'), { s: r.job.status })); route(); }
    catch (e) { toast(e.message, 'err'); }
  }));
}

// ---------- Villages and aggregates (GRAM-SUCHNA, JALVAYU-ANUMAN, SUCHAKANK components) ----------
async function viewVillages(el) {
  const { units } = await api('/units');
  el.innerHTML = panelHead(t('adm.sec.villages', 'Villages and aggregates'), t('adm.vi.desc', 'Village profiles, aggregates and indicators. Aggregates under five villages are suppressed so that no small group can be identified.'), '') +
    `<section class="card"><label>${esc(t('adm.vi.pick', 'Unit'))} <select id="vsel">${units.map((u) => `<option value="${esc(u.unit_id)}">${esc(u.unit_id)}</option>`).join('')}</select></label></section><div id="vout" class="mt4"></div>`;
  const show = async () => {
    const id = encodeURIComponent($('#vsel', el).value);
    const out = $('#vout', el);
    out.innerHTML = `<p class="muted">${esc(t('adm.loading', 'Loading…'))}</p>`;
    const safe = (p) => p.catch((e) => ({ error: e.message }));
    const [p, a, i] = await Promise.all([safe(api(`/villages/${id}`)), safe(api(`/units/${id}/aggregate`)), safe(api(`/units/${id}/indicators`))]);
    out.innerHTML = `<section class="card"><h2>${esc(t('adm.vi.profile', 'Village profile'))}</h2>${jsonBox(p)}</section><section class="card mt4"><h2>${esc(t('adm.vi.agg', 'Aggregate to parent unit'))}</h2>${jsonBox(a)}</section><section class="card mt4"><h2>${esc(t('adm.vi.ind', 'Indicators and composite index'))}</h2>${jsonBox(i)}</section>`;
  };
  el.querySelector('#vsel').addEventListener('change', show);
  if (units.length) show();
}

// ---------- Search across units, datasets, dispatch alerts and change requests ----------
async function viewSearch(el) {
  el.innerHTML = panelHead(t('adm.sec.search', 'Search'), t('adm.se.desc', 'Find a unit, dataset, alert or change request by name or identifier.'), '') +
    `<form id="sq" class="row mt4"><label>${esc(t('adm.se.q', 'Search'))} <input id="sqIn" type="search" required></label><button class="btn primary" type="submit">${esc(t('adm.se.go', 'Search'))}</button></form><div id="sqOut" class="mt4"></div>`;
  el.querySelector('#sq').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = $('#sqIn', el).value.trim().toLowerCase();
    const out = $('#sqOut', el);
    out.innerHTML = `<p class="muted">${esc(t('adm.loading', 'Loading…'))}</p>`;
    const [units, datasets, alerts, changes] = await Promise.all([
      api('/units').catch(() => ({ units: [] })), api('/datasets').catch(() => ({ datasets: [] })),
      api('/dispatch/alerts').catch(() => ({ alerts: [] })), api('/changes').catch(() => ({ changes: [] })),
    ]);
    const hit = (o) => JSON.stringify(o).toLowerCase().includes(q);
    const groups = [
      [t('adm.se.units', 'Units'), units.units.filter(hit).map((u) => u.unit_id)],
      [t('adm.se.datasets', 'Datasets'), datasets.datasets.filter(hit).map((d) => d.id)],
      [t('adm.se.alerts', 'Dispatch alerts'), alerts.alerts.filter(hit).map((a) => a.id)],
      [t('adm.se.changes', 'Change requests'), changes.changes.filter(hit).map((c) => c.id)],
    ];
    out.innerHTML = groups.map(([name, ids]) => `<section class="card mt4"><h2>${esc(name)} (${ids.length})</h2><ul>${ids.slice(0, 50).map((i) => `<li class="mono small">${esc(i)}</li>`).join('') || `<li class="muted small">${esc(t('adm.se.none', 'No matches.'))}</li>`}</ul></section>`).join('');
  });
}

// ---------- Settings: phase, environment and storage, as the server reports them ----------
async function viewSettings(el) {
  const [st, sys] = await Promise.all([api('/status'), api('/system')]);
  el.innerHTML = panelHead(t('adm.sec.settings', 'Settings and phase'), t('adm.st.desc', 'Phase, environment and storage as the server reports them. Changing any of this is a change request, not a direct edit.'), '') +
    `<section class="card"><h2>${esc(t('adm.st.status', 'Status'))}</h2>${jsonBox(st)}</section><section class="card mt4"><h2>${esc(t('adm.st.system', 'System'))}</h2>${jsonBox(sys)}</section>`;
}

// Geography (PDF section 3). Every write is a change request; this screen only proposes them.
async function viewGeography(el) {
  const { units, crosswalks, asOf } = await api('/geography');
  const byId = Object.fromEntries(units.map((u) => [u.id, u]));
  const levelName = (u) => u.level.replace(/_/g, ' ');
  const parentOptions = units.filter((u) => u.active).map((u) => `<option value="${esc(u.id)}">${esc(u.name)} (${esc(levelName(u))}, ${esc(u.code)})</option>`).join('');
  const unitOptions = units.filter((u) => u.active).map((u) => `<option value="${esc(u.id)}">${esc(u.name)} (${esc(u.code)})</option>`).join('');
  const rows = units.map((u) => `<tr>
      <td>${esc(u.hierarchy)}</td><td>${esc(levelName(u))}</td><td>${esc(u.name)}</td>
      <td class="mono">${esc(u.codeSystem)} ${esc(u.code)}</td>
      <td>${u.parentId && byId[u.parentId] ? esc(byId[u.parentId].name) : '<span class="muted">top level</span>'}</td>
      <td class="mono">${esc(u.validFrom)} to ${esc(u.validTo ?? 'open')}</td>
      <td>${u.active ? esc(t('adm.geo.active', 'active')) : esc(t('adm.geo.retired', 'retired'))}</td></tr>`).join('');
  const cw = crosswalks.map((c) => `<li class="small">${esc(byId[c.fromId]?.name ?? c.fromId)} to ${esc(byId[c.toId]?.name ?? c.toId)}: ${esc(c.kind)} from ${esc(c.effectiveFrom)}</li>`).join('');
  el.innerHTML = panelHead(t('adm.sec.geography', 'Geography'),
    t('adm.geo.desc', 'The administrative hierarchy. Units are never deleted: they are retired from a date, so history stays readable. Official codes are kept with their code system. Each change is a request that a second person approves.') + ` (${esc(asOf)})`) +
    `<section class="card"><div class="table-wrap"><table><thead><tr>
      <th scope="col">${esc(t('adm.geo.hier', 'Hierarchy'))}</th><th scope="col">${esc(t('adm.geo.level', 'Level'))}</th>
      <th scope="col">${esc(t('adm.geo.name', 'Name'))}</th><th scope="col">${esc(t('adm.geo.code', 'Official code'))}</th>
      <th scope="col">${esc(t('adm.geo.parent', 'Parent'))}</th><th scope="col">${esc(t('adm.geo.valid', 'Valid'))}</th>
      <th scope="col">${esc(t('adm.geo.status', 'Status'))}</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="muted">${esc(t('adm.geo.none', 'No units yet.'))}</td></tr>`}</tbody></table></div></section>
    ${cw ? `<section class="card mt4"><h2>${esc(t('adm.geo.cw', 'Crosswalks'))}</h2><ul>${cw}</ul></section>` : ''}
    ${has('data:upload') ? `<section class="grid two mt4">
      <form class="card" id="geoAdd" novalidate><h2>${esc(t('adm.geo.addTitle', 'Request a new unit'))}</h2>
        <div class="field"><label for="gh">${esc(t('adm.geo.hier', 'Hierarchy'))}</label><select id="gh"><option value="rural">rural</option><option value="urban">urban</option></select></div>
        <div class="field"><label for="gl">${esc(t('adm.geo.level', 'Level'))}</label><select id="gl">
          ${['state','division','district','subdistrict','block','gram_panchayat','village','urban_local_body','zone','ward','locality'].map((l) => `<option value="${l}">${l.replace(/_/g, ' ')}</option>`).join('')}</select></div>
        <div class="field"><label for="gn">${esc(t('adm.geo.name', 'Name'))}</label><input id="gn" required></div>
        <div class="field"><label for="gc">${esc(t('adm.geo.code', 'Official code'))}</label><input id="gc" required></div>
        <div class="field"><label for="gs">${esc(t('adm.geo.codeSystem', 'Code system (for example LGD)'))}</label><input id="gs" required></div>
        <div class="field"><label for="gp">${esc(t('adm.geo.parent', 'Parent'))}</label><select id="gp"><option value="">${esc(t('adm.geo.topLevel', 'none (top level)'))}</option>${parentOptions}</select></div>
        <div class="field"><label for="gf">${esc(t('adm.geo.validFrom', 'Valid from (YYYY-MM-DD)'))}</label><input id="gf" required placeholder="2001-01-01"></div>
        <div class="field"><label for="gr">${esc(t('adm.geo.reasonAdd', 'Reason and evidence'))}</label><input id="gr" required></div>
        <button class="btn primary" type="submit">${esc(t('adm.geo.submitAdd', 'Submit request'))}</button></form>
      <form class="card" id="geoRetire" novalidate><h2>${esc(t('adm.geo.retireTitle', 'Request a retirement'))}</h2>
        <div class="field"><label for="gu">${esc(t('adm.geo.unit', 'Unit'))}</label><select id="gu">${unitOptions}</select></div>
        <div class="field"><label for="gt">${esc(t('adm.geo.validTo', 'Ends on (YYYY-MM-DD)'))}</label><input id="gt" required placeholder="2026-06-30"></div>
        <div class="field"><label for="gq">${esc(t('adm.geo.reasonRetire', 'Reason and evidence'))}</label><input id="gq" required></div>
        <button class="btn primary" type="submit">${esc(t('adm.geo.submitRetire', 'Submit request'))}</button></form>
    </section>` : ''}`;
  const migrateCard = (!units.length && has('data:upload')) ? `<section class="card mt4"><h2>${esc(t('adm.geo.migrateTitle', 'Start the hierarchy from the monitored units'))}</h2>
      <p class="small muted">${esc(t('adm.geo.migrateNote', 'Creates a local state and district for each district name in the monitored units, and places each ward and village under them. River reaches are not administrative units and are left out. Codes are local until official tables are loaded. This is a change request: a data steward or administrator approves it.'))}</p>
      <form id="geoMigrate" novalidate class="row"><label>${esc(t('adm.geo.reasonMigrate', 'Reason and evidence'))} <input id="gmr" required></label>
      <button class="btn primary" type="submit">${esc(t('adm.geo.submitMigrate', 'Submit migration request'))}</button></form></section>` : '';
  el.insertAdjacentHTML('beforeend', migrateCard);
  $('#geoMigrate')?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitChange('geography.migrate', {}, $('#gmr').value.trim(), $('#geoMigrate'));
    loadGeoLater();
  });
  const submitChange = async (type, payload, reason, msgEl) => {
    try {
      const r = await api('/changes', { method: 'POST', body: { type, payload, reason } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.') + ' ' + (r.change?.id ?? ''));
    } catch (err) {
      toast(err.message);
    }
  };
  $('#geoAdd')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = (id) => $('#' + id).value.trim();
    submitChange('geography.unit.add', {
      hierarchy: v('gh'), level: v('gl'), name: v('gn'), code: v('gc'), codeSystem: v('gs'),
      parentId: v('gp') || null, validFrom: v('gf'),
    }, v('gr'), $('#geoAdd'));
    loadGeoLater();
  });
  $('#geoRetire')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = (id) => $('#' + id).value.trim();
    submitChange('geography.unit.retire', { id: v('gu'), validTo: v('gt') }, v('gq'), $('#geoRetire'));
    loadGeoLater();
  });
}
const loadGeoLater = () => setTimeout(() => window.dispatchEvent(new Event('hashchange')), 400);

// Data schemas (PDF section 7). A schema is data: new versions and dataset registrations are change requests.
const SCHEMA_EXAMPLE = JSON.stringify({
  id: 'school_registry', name: 'School registry', owner: 'Education data steward', licence: 'Internal test data',
  classification: 'synthetic', unitField: 'unit_id', keyFields: ['school_code'],
  fields: [
    { name: 'school_code', label: 'School code', type: 'text', required: true, pattern: '^SCH[0-9]{4}$' },
    { name: 'unit_id', label: 'Unit', type: 'geo_unit', required: true },
    { name: 'school_count', label: 'Schools', type: 'integer', min: 0, max: 100 },
    { name: 'management', label: 'Management', type: 'enum', values: ['government', 'private'], required: true },
  ],
}, null, 2);

async function viewSchemas(el) {
  const { schemas } = await api('/schemas');
  const rows = schemas.map((x) => `<tr><td class="mono">${esc(x.id)}</td><td>${esc(x.name)}</td><td>${x.latestVersion}</td><td>${x.versions}</td><td>${x.fields}</td>
    <td><button class="btn small" data-tpl="${esc(x.id)}">${esc(t('adm.sch.template', 'Template and form'))}</button></td></tr>`).join('');
  el.innerHTML = panelHead(t('adm.sec.schemas', 'Data schemas'),
    t('adm.sch.desc', 'One definition generates the upload template, the entry form and the row checks. Every new version and every dataset registration is a change request that a second person approves. Old versions are kept, so a dataset always knows which version it was built from.')) +
    `<section class="card"><div class="table-wrap"><table><thead><tr>
      <th scope="col">${esc(t('adm.sch.id', 'Schema'))}</th><th scope="col">${esc(t('adm.sch.name', 'Name'))}</th>
      <th scope="col">${esc(t('adm.sch.latest', 'Latest version'))}</th><th scope="col">${esc(t('adm.sch.count', 'Versions'))}</th>
      <th scope="col">${esc(t('adm.sch.fields', 'Fields'))}</th><th scope="col"></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="muted">${esc(t('adm.sch.none', 'No schemas yet.'))}</td></tr>`}</tbody></table></div>
      <pre id="schOut" class="mono small" hidden></pre></section>
    ${has('data:upload') ? `<section class="grid two mt4">
      <form class="card" id="schDef" novalidate><h2>${esc(t('adm.sch.defTitle', 'Propose a schema or a new version'))}</h2>
        <p class="small muted">${esc(t('adm.sch.defNote', 'Paste the definition as JSON. The server checks every field and refuses an invalid one before it is proposed.'))}</p>
        <div class="field"><label for="schJson">${esc(t('adm.sch.json', 'Definition (JSON)'))}</label><textarea id="schJson" rows="14" class="mono" required>${esc(SCHEMA_EXAMPLE)}</textarea></div>
        <div class="field"><label for="schReason">${esc(t('adm.sch.reason', 'Reason and evidence'))}</label><input id="schReason" required></div>
        <button class="btn primary" type="submit">${esc(t('adm.sch.submitDef', 'Submit definition'))}</button></form>
      <form class="card" id="schReg" novalidate><h2>${esc(t('adm.sch.regTitle', 'Register a dataset from a schema'))}</h2>
        <div class="field"><label for="schPick">${esc(t('adm.sch.pick', 'Schema'))}</label><select id="schPick">${schemas.map((x) => `<option value="${esc(x.id)}">${esc(x.id)} (v${x.latestVersion})</option>`).join('')}</select></div>
        <div class="field"><label for="schReason2">${esc(t('adm.sch.reason', 'Reason and evidence'))}</label><input id="schReason2" required></div>
        <button class="btn primary" type="submit">${esc(t('adm.sch.submitReg', 'Submit registration'))}</button></form>
      <section class="card mt4" id="schEntryCard"><h2>${esc(t('adm.sch.entryTitle', 'Enter one record'))}</h2>
        <p class="small muted">${esc(t('adm.sch.entryNote', 'The form is built from the schema: its fields, options and limits. The record is staged as a new upload version; nothing is published until the version is approved.'))}</p>
        <div class="field"><label for="schEntryPick">${esc(t('adm.sch.pick', 'Schema'))}</label><select id="schEntryPick">${schemas.map((x) => `<option value="${esc(x.id)}">${esc(x.id)}</option>`).join('')}</select></div>
        <form id="schEntry" novalidate><div id="schEntryFields"></div><button class="btn primary mt4" type="submit">${esc(t('adm.sch.stage', 'Stage this record'))}</button><p id="schEntryMsg" class="msg" hidden></p></form>
      </section>` : ''}`;
  const out = $('#schOut');
  $$('[data-tpl]').forEach((b) => b.addEventListener('click', async () => {
    const r = await api(`/schemas/${encodeURIComponent(b.dataset.tpl)}/template`);
    out.hidden = false;
    out.textContent = `${t('adm.sch.templateHead', 'Template for')} ${r.schema} v${r.version}:\n${r.csv}\n${t('adm.sch.formHead', 'Form fields')}:\n${r.form.map((f) => `- ${f.label} (${f.type}${f.required ? ', required' : ''}${f.options ? ': ' + f.options.join(' / ') : ''})`).join('\n')}`;
  }));
  $('#schDef')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    let definition;
    try { definition = JSON.parse($('#schJson').value); } catch { toast(t('adm.sch.badJson', 'The definition is not valid JSON.')); return; }
    try {
      const r = await api('/changes', { method: 'POST', body: { type: 'schema.define', payload: { definition }, reason: $('#schReason').value.trim() } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.') + ' ' + (r.change?.id ?? ''));
    } catch (err) { toast(err.message); }
  });
  const drawEntry = async () => {
    const id = $('#schEntryPick')?.value;
    const holder = $('#schEntryFields');
    if (!id || !holder) return;
    const { form } = await api(`/schemas/${encodeURIComponent(id)}/template`);
    holder.innerHTML = form.map((f) => {
      const req = f.required ? ' required' : '';
      const label = `${esc(f.label)}${f.required ? ' *' : ''}`;
      const help = f.help ? `<span class="small muted">${esc(f.help)}</span>` : '';
      let control;
      if (f.type === 'enum') control = `<select id="ef-${esc(f.name)}" data-field="${esc(f.name)}"${req}><option value=""></option>${f.options.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select>`;
      else if (f.type === 'boolean') control = `<select id="ef-${esc(f.name)}" data-field="${esc(f.name)}"${req}><option value=""></option><option value="yes">yes</option><option value="no">no</option></select>`;
      else if (f.type === 'integer' || f.type === 'decimal') control = `<input id="ef-${esc(f.name)}" data-field="${esc(f.name)}" type="number" step="${f.type === 'integer' ? '1' : 'any'}"${f.min != null ? ` min="${esc(f.min)}"` : ''}${f.max != null ? ` max="${esc(f.max)}"` : ''}${req}>`;
      else if (f.type === 'date') control = `<input id="ef-${esc(f.name)}" data-field="${esc(f.name)}" type="date"${req}>`;
      else control = `<input id="ef-${esc(f.name)}" data-field="${esc(f.name)}"${req}>`;
      return `<div class="field"><label for="ef-${esc(f.name)}">${label}</label> ${control} ${help}</div>`;
    }).join('');
    holder.dataset.schema = id;
    holder.dataset.fields = JSON.stringify(form.map((f) => f.name));
  };
  $('#schEntryPick')?.addEventListener('change', drawEntry);
  drawEntry();
  $('#schEntry')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const holder = $('#schEntryFields');
    const names = JSON.parse(holder.dataset.fields || '[]');
    const cells = names.map((n) => {
      const el = holder.querySelector(`[data-field="${CSS.escape(n)}"]`);
      const v = el ? String(el.value ?? '').trim() : '';
      return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
    });
    const csv = names.join(',') + '\n' + cells.join(',') + '\n';
    const msg = $('#schEntryMsg');
    try {
      const r = await api(`/datasets/${encodeURIComponent(holder.dataset.schema)}/versions`, { method: 'POST', body: { csv, filename: `entry-${holder.dataset.schema}.csv` } });
      msg.hidden = false;
      msg.className = r.version.acceptedCount ? 'msg ok' : 'msg err';
      msg.textContent = r.version.acceptedCount
        ? t('adm.sch.staged', 'Record staged as version {n}. Publish it through a change request.').replace('{n}', r.version.number)
        : t('adm.sch.rejected', 'The record did not pass the checks and was quarantined: ') + r.version.quarantine.flatMap((q) => q.reasons.map((x) => x.code + ' ' + x.detail)).join('; ');
    } catch (err) { msg.hidden = false; msg.className = 'msg err'; msg.textContent = err.message; }
  });
  $('#schReg')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/datasets/from-schema', { method: 'POST', body: { schemaId: $('#schPick').value, reason: $('#schReason2').value.trim() } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.') + ' ' + (r.change?.id ?? ''));
    } catch (err) { toast(err.message); }
  });
}

// Reports and exports (PDF section 10). Built from published data only; each export is audited with its hash.
async function viewReports(el) {
  const { units } = await api('/geography');
  const scopes = units.filter((u) => u.active && u.level !== 'ward' && u.level !== 'village').map((u) => `<option value="${esc(u.id)}">${esc(u.name)} (${esc(u.level.replace(/_/g, ' '))}, ${esc(u.code)})</option>`).join('');
  el.innerHTML = panelHead(t('adm.sec.reports', 'Reports and exports'),
    t('adm.rep.desc', 'A report is built only from published dataset versions. It names each source version and its hash, the methodology, the caveats and the classification. Phase 0 exports only public, synthetic and historical data. Every export is recorded in the audit log.')) +
    `<form id="repForm" class="card" novalidate>
      <div class="row"><label>${esc(t('adm.rep.format', 'Format'))} <select id="repFmt"><option value="pdf">PDF</option><option value="xlsx">Excel (XLSX)</option><option value="csv">CSV</option><option value="json">JSON</option></select></label>
      <label>${esc(t('adm.rep.scope', 'Scope'))} <select id="repScope"><option value="">${esc(t('adm.rep.all', 'All units'))}</option>${scopes}</select></label></div>
      <button class="btn primary mt4" type="submit">${esc(t('adm.rep.make', 'Make report'))}</button>
      <p id="repMsg" class="msg" role="status" hidden></p></form>`;
  el.querySelector('#repForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const msg = $('#repMsg', el);
    try {
      const r = await api('/reports', { method: 'POST', body: { format: $('#repFmt', el).value, scopeUnitId: $('#repScope', el).value || null } });
      const bin = Uint8Array.from(atob(r.contentBase64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bin], { type: r.mime }));
      const a = document.createElement('a');
      a.href = url; a.download = r.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      msg.hidden = false; msg.className = 'msg ok';
      msg.textContent = `${r.filename}: ${r.meta.sourceCount} source version(s), ${r.meta.unitCount} unit(s), ${r.meta.classification}. SHA-256 ${r.sha256.slice(0, 16)}…`;
    } catch (err) { msg.hidden = false; msg.className = 'msg err'; msg.textContent = err.message; }
  });
}

// Facilities: read-only view of the active facilities dataset, in scope. Changes go through Universal Data Management.
async function viewFacilities(el) {
  const { version, rows, rejectedCount } = await api('/facilities');
  const byType = {};
  for (const r of rows) {
    const k = r.facility_type ?? 'unknown';
    byType[k] = (byType[k] ?? 0) + 1;
  }
  const typeRows = Object.entries(byType).sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => `<tr><td>${esc(k)}</td><td class="num">${fmtNum(n)}</td></tr>`).join('');
  const rowHtml = rows.map((r) => `<tr>
      <td class="mono">${esc(r.unit_id ?? '')}</td><td>${esc(r.facility_type ?? '')}</td>
      <td class="num">${esc(r.capacity ?? '')}</td><td>${esc(r.verification_status ?? '')}</td></tr>`).join('');
  const versionLine = version
    ? `${esc(t('adm.fa.version', 'Active version'))} ${esc(version.number)} (${esc(version.status)})`
    : esc(t('adm.fa.none', 'No facilities dataset is published yet.'));
  el.innerHTML = panelHead(t('adm.sec.facilities', 'Facilities'),
    t('adm.fa.desc', 'Schools, health facilities and other registered assets in your scope, from the active published facilities dataset. Changes are made by uploading a new version in Universal Data Management, so every change is approved and versioned.')) +
    `<p class="small muted">${versionLine}${rejectedCount ? ` · ${esc(fill(t('adm.fa.rejected', '{n} rows not accepted'), { n: rejectedCount }))}` : ''}</p>` +
    (rows.length
      ? `<section class="grid two"><div class="card"><h2>${esc(t('adm.fa.byType', 'By type'))}</h2>
           <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.fa.type', 'Type'))}</th><th scope="col" class="num">${esc(t('adm.fa.count', 'Count'))}</th></tr></thead><tbody>${typeRows}</tbody></table></div></div>
         <div class="card"><h2>${esc(t('adm.fa.list', 'Facilities'))}</h2>
           <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.geo.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.fa.type', 'Type'))}</th><th scope="col" class="num">${esc(t('adm.fa.capacity', 'Capacity'))}</th><th scope="col">${esc(t('adm.fa.verify', 'Verification'))}</th></tr></thead><tbody>${rowHtml}</tbody></table></div></div></section>`
      : `<section class="card"><p class="muted">${esc(t('adm.fa.empty', 'No facilities in your scope.'))}</p></section>`);
}

// Monitored areas: river reaches with stage thresholds. Editing one is a high-risk change request that needs two approvers.
async function viewMonitored(el) {
  const { areas } = await api('/monitored-areas');
  const rows = areas.map((a) => `<tr>
      <td>${esc(a.name)}</td><td>${esc(a.district ?? '')}</td>
      <td class="num">${esc(a.thresholds.WATCH)}</td><td class="num">${esc(a.thresholds.WARNING)}</td><td class="num">${esc(a.thresholds.EMERGENCY)}</td>
      <td>${a.overridden ? esc(t('adm.ma.custom', 'set for this reach')) : esc(t('adm.ma.default', 'default'))}</td></tr>`).join('');
  const options = areas.map((a) => `<option value="${esc(a.unit_id)}">${esc(a.name)}</option>`).join('');
  const canEdit = has('data:upload') && areas.length > 0;
  el.innerHTML = panelHead(t('adm.sec.monitored', 'Monitored areas'),
    t('adm.ma.desc', 'River reaches with their stage thresholds in metres. Thresholds raise shadow alerts, so a change needs two approvers other than the requester.')) +
    `<section class="card"><div class="table-wrap"><table><thead><tr>
      <th scope="col">${esc(t('adm.ma.name', 'Reach'))}</th><th scope="col">${esc(t('adm.un.district', 'District'))}</th>
      <th scope="col" class="num">WATCH</th><th scope="col" class="num">WARNING</th><th scope="col" class="num">EMERGENCY</th>
      <th scope="col">${esc(t('adm.ma.source', 'Source'))}</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="6" class="muted">${esc(t('adm.ma.none', 'No monitored reaches in your scope.'))}</td></tr>`}</tbody></table></div></section>` +
    (canEdit ? `<section class="card mt4"><form id="maForm" novalidate>
      <h2>${esc(t('adm.ma.editTitle', 'Request a threshold change'))}</h2>
      <div class="field"><label for="maU">${esc(t('adm.geo.unit', 'Unit'))}</label><select id="maU">${options}</select></div>
      <div class="field"><label for="maW">WATCH (m)</label><input id="maW" inputmode="decimal" required></div>
      <div class="field"><label for="maN">WARNING (m)</label><input id="maN" inputmode="decimal" required></div>
      <div class="field"><label for="maE">EMERGENCY (m)</label><input id="maE" inputmode="decimal" required></div>
      <div class="field"><label for="maR">${esc(t('adm.geo.reasonAdd', 'Reason and evidence'))}</label><input id="maR" required></div>
      <button class="btn primary" type="submit">${esc(t('adm.ma.submit', 'Submit request'))}</button></form></section>` : '');
  $('#maForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (id) => Number($('#' + id).value.trim());
    const reason = $('#maR').value.trim();
    if (!reason) return toast(t('adm.ma.needReason', 'A reason and evidence are required.'));
    try {
      const r = await api('/changes', { method: 'POST', body: {
        type: 'unit.thresholds.set',
        payload: { unit_id: $('#maU').value, thresholds: { WATCH: num('maW'), WARNING: num('maN'), EMERGENCY: num('maE') } },
        reason,
      } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.') + ' ' + (r.change?.id ?? ''));
    } catch (err) {
      toast(err.message);
    }
  });
}

// Stops and holds: scoped kills and emergency holds (two approvers release), and break-glass (administrator, reviewed).
async function viewControls(el) {
  const { controls, overdueReviews } = await api('/dispatch/controls');
  const rows = controls.slice().reverse().map((c) => {
    const status = c.active ? t('adm.ct.active', 'active') : t('adm.ct.ended', 'ended');
    const expiry = c.expiresAt ? ' · ' + esc(c.expiresAt) : '';
    const release = c.active && c.kind !== 'break_glass' && has('alert:approve')
      ? `<button class="btn" data-release="${esc(c.id)}">${esc(t('adm.ct.release', 'Approve release'))}</button>` : '';
    const review = c.kind === 'break_glass' && !c.reviewedBy && has('system:admin')
      ? `<button class="btn" data-review="${esc(c.id)}">${esc(t('adm.ct.review', 'Review'))}</button>` : '';
    return `<tr><td class="mono">${esc(c.id)}</td><td>${esc(c.kind)}</td><td class="mono">${esc(c.scope)}</td>
      <td>${esc(c.reason)}</td><td>${esc(c.activatedBy)}</td><td>${esc(status)}${expiry}</td>
      <td>${esc(String(c.releasedBy?.length ?? 0))}/2 ${release} ${review}</td></tr>`;
  }).join('');
  const overdue = overdueReviews?.length
    ? `<p class="alert" role="alert">${esc(fill(t('adm.ct.overdue', '{n} break-glass invocations are past their review window.'), { n: overdueReviews.length }))}</p>` : '';
  el.innerHTML = panelHead(t('adm.sec.controls', 'Stops and holds'),
    t('adm.ct.desc', 'Stops block dispatch for a district or a unit. An emergency hold blocks only EMERGENCY alerts for one unit. Releasing a stop needs two alert approvers who did not activate it. Break-glass is an administrator stop that expires on its own and must be reviewed by a different administrator.')) +
    overdue +
    `<section class="card"><div class="table-wrap"><table><thead><tr>
      <th scope="col">ID</th><th scope="col">${esc(t('adm.ct.kind', 'Kind'))}</th><th scope="col">${esc(t('adm.ct.scope', 'Scope'))}</th>
      <th scope="col">${esc(t('adm.ct.reason', 'Reason'))}</th><th scope="col">${esc(t('adm.ct.by', 'Activated by'))}</th>
      <th scope="col">${esc(t('adm.ct.status', 'Status'))}</th><th scope="col">${esc(t('adm.ct.approvals', 'Approvals'))}</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="muted">${esc(t('adm.ct.none', 'No stops or holds.'))}</td></tr>`}</tbody></table></div></section>` +
    (has('alert:approve') ? `<section class="card mt4"><form id="ctlForm" novalidate>
      <h2>${esc(t('adm.ct.activate', 'Activate a stop or hold'))}</h2>
      <div class="field"><label for="ctlKind">${esc(t('adm.ct.kind', 'Kind'))}</label>
        <select id="ctlKind"><option value="kill">${esc(t('adm.ct.kill', 'Stop dispatch'))}</option><option value="emergency_hold">${esc(t('adm.ct.hold', 'Emergency hold (one unit)'))}</option></select></div>
      <div class="field"><label for="ctlScope">${esc(t('adm.ct.scope', 'Scope'))}</label><input id="ctlScope" placeholder="unit:&lt;id&gt; or district:&lt;name&gt;" required></div>
      <div class="field"><label for="ctlReason">${esc(t('adm.ct.reason', 'Reason'))}</label><input id="ctlReason" required></div>
      <button class="btn primary" type="submit">${esc(t('adm.ct.submit', 'Activate'))}</button></form></section>` : '') +
    (has('system:admin') ? `<section class="card mt4"><form id="bgForm" novalidate>
      <h2>${esc(t('adm.ct.breakGlass', 'Break-glass (administrator)'))}</h2>
      <div class="field"><label for="bgScope">${esc(t('adm.ct.scope', 'Scope'))}</label><input id="bgScope" placeholder="unit:&lt;id&gt; or district:&lt;name&gt;" required></div>
      <div class="field"><label for="bgMinutes">${esc(t('adm.ct.minutes', 'Minutes (1 to 60)'))}</label><input id="bgMinutes" inputmode="numeric" required></div>
      <div class="field"><label for="bgReason">${esc(t('adm.ct.reason', 'Reason'))}</label><input id="bgReason" required></div>
      <button class="btn primary" type="submit">${esc(t('adm.ct.invoke', 'Invoke break-glass'))}</button></form></section>` : '');

  el.querySelectorAll('[data-release]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/dispatch/controls/${encodeURIComponent(b.dataset.release)}/release`, { method: 'POST', body: {} }); toast(t('adm.ct.released', 'Approval recorded.')); viewControls(el); }
    catch (err) { toast(err.message); }
  }));
  el.querySelectorAll('[data-review]').forEach((b) => b.addEventListener('click', async () => {
    try { await api(`/dispatch/break-glass/${encodeURIComponent(b.dataset.review)}/review`, { method: 'POST', body: {} }); toast(t('adm.ct.reviewed', 'Review recorded.')); viewControls(el); }
    catch (err) { toast(err.message); }
  }));
  $('#ctlForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/dispatch/controls', { method: 'POST', body: { kind: $('#ctlKind').value, scope: $('#ctlScope').value.trim(), reason: $('#ctlReason').value.trim() } });
      toast(t('adm.ct.activated', 'Activated.')); viewControls(el);
    } catch (err) { toast(err.message); }
  });
  $('#bgForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/dispatch/break-glass', { method: 'POST', body: { scope: $('#bgScope').value.trim(), minutes: Number($('#bgMinutes').value), reason: $('#bgReason').value.trim() } });
      toast(t('adm.ct.invoked', 'Break-glass invoked.')); viewControls(el);
    } catch (err) { toast(err.message); }
  });
}

// Boundaries and access: per unit, boundary history, travel-time access, interpolated surface; uploads for boundaries and networks.
async function viewGeoAccess(el) {
  const { units } = await api('/units');
  const options = units.map((u) => `<option value="${esc(u.unit_id)}">${esc(u.name)}</option>`).join('');
  el.innerHTML = panelHead(t('adm.sec.geoaccess', 'Boundaries and access'),
    t('adm.ga.desc', 'Boundary versions, travel-time access and the air-quality surface for one unit. Boundaries and road networks are loaded from files and go through change requests.')) +
    `<section class="card"><div class="field"><label for="gaUnit">${esc(t('adm.geo.unit', 'Unit'))}</label><select id="gaUnit">${options}</select></div></section>
     <div id="gaBody"></div>` +
    (has('data:upload') ? `<section class="card mt4"><h2>${esc(t('adm.ga.boundaryTitle', 'Load a boundary version'))}</h2>
      <form id="gbForm" novalidate>
      <div class="field"><label for="gbFile">${esc(t('adm.ga.file', 'GeoJSON file (Polygon or MultiPolygon)'))}</label><input id="gbFile" type="file" accept=".json,.geojson,application/geo+json" required></div>
      <div class="field"><label for="gbFrom">${esc(t('adm.ga.validFrom', 'Valid from (YYYY-MM-DD)'))}</label><input id="gbFrom" required></div>
      <div class="field"><label for="gbSource">${esc(t('adm.ga.source', 'Source'))}</label><input id="gbSource" required></div>
      <div class="field"><label for="gbReason">${esc(t('adm.geo.reasonAdd', 'Reason and evidence'))}</label><input id="gbReason" required></div>
      <button class="btn primary" type="submit">${esc(t('adm.ga.submitBoundary', 'Submit boundary'))}</button></form></section>
      <section class="card mt4"><h2>${esc(t('adm.ga.networkTitle', 'Load a road network'))}</h2>
      <form id="rnForm" novalidate>
      <div class="field"><label for="rnFile">${esc(t('adm.ga.netFile', 'JSON file with nodes and edges'))}</label><input id="rnFile" type="file" accept=".json,application/json" required></div>
      <div class="field"><label for="rnSource">${esc(t('adm.ga.source', 'Source'))}</label><input id="rnSource" required></div>
      <div class="field"><label for="rnLicence">${esc(t('adm.ga.licence', 'Licence'))}</label><input id="rnLicence" required></div>
      <div class="field"><label for="rnAsOf">${esc(t('adm.ga.asOf', 'Data as of (YYYY-MM-DD)'))}</label><input id="rnAsOf"></div>
      <div class="field"><label for="rnReason">${esc(t('adm.geo.reasonAdd', 'Reason and evidence'))}</label><input id="rnReason" required></div>
      <button class="btn primary" type="submit">${esc(t('adm.ga.submitNetwork', 'Submit network'))}</button></form></section>` : '');

  const load = async () => {
    const id = $('#gaUnit').value;
    const body = $('#gaBody');
    body.innerHTML = `<p class="muted">${esc(t('common.loading', 'Loading…'))}</p>`;
    const [bnd, acc, srf] = await Promise.all([
      api(`/geography/units/${encodeURIComponent(id)}/boundary`),
      api(`/units/${encodeURIComponent(id)}/access`),
      api(`/units/${encodeURIComponent(id)}/surface`),
    ]);
    const hist = bnd.history.map((b) => `<tr><td class="num">${esc(b.version)}</td><td>${esc(b.validFrom)}</td><td>${esc(b.validTo ?? t('adm.ga.open', 'open'))}</td><td>${esc(b.source)}</td></tr>`).join('');
    const typeRows = Object.entries(acc.byType ?? {}).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) =>
      `<tr><td>${esc(k)}</td><td class="num">${esc(v.facilities)}</td><td class="num">${esc(v.reachable)}</td><td class="num">${esc(v.withinTarget)}</td><td class="num">${v.minutesToNearest == null ? '—' : esc(v.minutesToNearest)}</td></tr>`).join('');
    const cells = (srf.cells ?? []).filter((c) => c.value != null);
    const meanVal = cells.length ? cells.reduce((a, c) => a + c.value, 0) / cells.length : null;
    const meanUnc = cells.length ? cells.reduce((a, c) => a + c.uncertainty, 0) / cells.length : null;
    const accStatus = acc.status === 'insufficient_data' ? esc(fill(t('adm.ga.missing', 'Missing: {m}'), { m: (acc.missing ?? []).join(', ') })) : esc(acc.status);
    const srfStatus = srf.status === 'ok' ? esc(fill(t('adm.ga.cells', '{n} cells with a value'), { n: cells.length })) : esc(srf.status === 'insufficient_stations' ? t('adm.ga.fewStations', 'Too few stations for a surface') : fill(t('adm.ga.missing', 'Missing: {m}'), { m: (srf.missing ?? []).join(', ') }));
    body.innerHTML = `
      <section class="card"><h2>${esc(t('adm.ga.boundaries', 'Boundary versions'))}</h2>
        <div class="table-wrap"><table><thead><tr><th scope="col">Version</th><th scope="col">${esc(t('adm.ga.validFromCol', 'Valid from'))}</th><th scope="col">${esc(t('adm.ga.validTo', 'Valid to'))}</th><th scope="col">${esc(t('adm.ga.source', 'Source'))}</th></tr></thead>
        <tbody>${hist || `<tr><td colspan="4" class="muted">${esc(t('adm.ga.noBoundary', 'No boundary recorded.'))}</td></tr>`}</tbody></table></div></section>
      <section class="card mt4"><h2>${esc(t('adm.ga.access', 'Travel-time access'))}</h2>
        <p class="small muted">${accStatus}${acc.network ? ' · ' + esc(fill(t('adm.ga.netVersion', 'network v{v}, {s}'), { v: acc.network.version, s: acc.network.source })) : ''}</p>
        <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.fa.type', 'Type'))}</th><th scope="col" class="num">${esc(t('adm.ga.facilities', 'Facilities'))}</th><th scope="col" class="num">${esc(t('adm.ga.reachable', 'Reachable'))}</th><th scope="col" class="num">${esc(fill(t('adm.ga.within', 'Within {m} min'), { m: acc.targetMinutes ?? 30 }))}</th><th scope="col" class="num">${esc(t('adm.ga.nearest', 'Nearest (min)'))}</th></tr></thead>
        <tbody>${typeRows || `<tr><td colspan="5" class="muted">${esc(t('adm.ga.noAccess', 'No access figures for this unit.'))}</td></tr>`}</tbody></table></div>
        <p class="small muted">${esc(t('adm.ga.targetNote', 'Service-time targets are placeholders until approved.'))}</p></section>
      <section class="card mt4"><h2>${esc(t('adm.ga.surface', 'Air-quality surface (PM2.5, 24-hour mean)'))}</h2>
        <p class="small">${srfStatus}</p>
        ${meanVal != null ? `<p>${esc(t('adm.ga.meanValue', 'Mean value'))}: <strong>${esc(meanVal.toFixed(1))}</strong> µg/m³ · ${esc(t('adm.ga.meanUnc', 'mean uncertainty'))} ±${esc(meanUnc.toFixed(1))}</p>` : ''}</section>`;
  };
  $('#gaUnit').addEventListener('change', load);
  await load();

  $('#gbForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const file = $('#gbFile').files[0];
      if (!file) throw new Error(t('adm.ga.needFile', 'Choose a file.'));
      const gj = JSON.parse(await file.text());
      const geometry = gj.type === 'Feature' ? gj.geometry : gj.features ? gj.features[0].geometry : gj;
      await api('/changes', { method: 'POST', body: {
        type: 'geography.boundary.set',
        payload: { unit_id: $('#gaUnit').value, geometry, validFrom: $('#gbFrom').value.trim(), source: $('#gbSource').value.trim() },
        reason: $('#gbReason').value.trim(),
      } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.'));
    } catch (err) { toast(err.message); }
  });
  $('#rnForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const file = $('#rnFile').files[0];
      if (!file) throw new Error(t('adm.ga.needFile', 'Choose a file.'));
      const net = JSON.parse(await file.text());
      await api('/changes', { method: 'POST', body: {
        type: 'roadnetwork.set',
        payload: { nodes: net.nodes, edges: net.edges, source: $('#rnSource').value.trim(), licence: $('#rnLicence').value.trim(), asOf: $('#rnAsOf').value.trim() || null },
        reason: $('#rnReason').value.trim(),
      } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.'));
    } catch (err) { toast(err.message); }
  });
}

// Scope line shown on the new screens: the user's geographic scope from /api/me.
const scopeLine = (me) => {
  const s = me.user.geoScope === '*' ? t('adm.scope.national', 'All districts') : me.user.geoScope;
  return `<p class="small muted">${esc(fill(t('adm.scope.line', 'Your scope: {s}'), { s }))}</p>`;
};

// Flood model: train a candidate per unit, promote it through a change request, and view the forecast.
async function viewFlood(el) {
  const [{ units }, { candidates, models }, me] = await Promise.all([api('/units'), api('/flood-model'), api('/me')]);
  const rows = units.map((u) => {
    const c = candidates[u.unit_id];
    const m = models[u.unit_id];
    const status = m ? t('adm.fl.promoted', 'in use')
      : !c ? t('adm.fl.untrained', 'not trained')
      : c.status !== 'trained' ? esc(c.status)
      : c.promotable ? t('adm.fl.ready', 'ready to promote') : t('adm.fl.notBetter', 'does not beat the baselines');
    const bss = c?.metrics ? esc(c.metrics.brierSkillVsBestBaseline) : '—';
    const pod = c?.metrics ? esc(c.metrics.podAt05) : '—';
    const far = c?.metrics ? esc(c.metrics.farAt05) : '—';
    const pos = c?.metrics ? esc(c.metrics.positivesTest) : '—';
    const train = has('system:admin') ? `<button class="btn" data-train="${esc(u.unit_id)}">${esc(t('adm.fl.train', 'Train'))}</button>` : '';
    const promote = has('data:upload') && c?.promotable && !m ? `<button class="btn" data-promote="${esc(u.unit_id)}">${esc(t('adm.fl.promote', 'Request promotion'))}</button>` : '';
    return `<tr><td>${esc(u.name)}</td><td>${status}</td><td class="num">${bss}</td><td class="num">${pod}</td><td class="num">${far}</td><td class="num">${pos}</td><td>${train} ${promote}</td></tr>`;
  }).join('');
  const options = units.map((u) => `<option value="${esc(u.unit_id)}">${esc(u.name)}</option>`).join('');
  el.innerHTML = panelHead(t('adm.sec.flood', 'Flood model'),
    t('adm.fl.desc', 'A learned rainfall and stage model that estimates the chance of reaching the warning level within six hours. It is used only after it beats two simple baselines on readings it was not trained on, and its promotion is approved as a change.')) +
    scopeLine(me) +
    `<section class="card"><div class="table-wrap"><table><thead><tr>
      <th scope="col">${esc(t('adm.col.unit', 'Unit'))}</th><th scope="col">${esc(t('adm.col.status', 'Status'))}</th>
      <th scope="col" class="num">${esc(t('adm.fl.bss', 'Skill vs baseline'))}</th><th scope="col" class="num">${esc(t('adm.fl.pod', 'Detection rate'))}</th>
      <th scope="col" class="num">${esc(t('adm.fl.far', 'False alarm ratio'))}</th><th scope="col" class="num">${esc(t('adm.fl.pos', 'Warning events tested'))}</th>
      <th scope="col">${esc(t('adm.col.actions', 'Actions'))}</th></tr></thead><tbody>${rows}</tbody></table></div></section>
     <section class="card mt4"><h2>${esc(t('adm.fl.forecast', 'Forecast for a unit'))}</h2>
      <div class="field"><label for="fmUnit">${esc(t('adm.col.unit', 'Unit'))}</label><select id="fmUnit">${options}</select></div>
      <div id="fmOut"><p class="muted">${esc(t('common.loading', 'Loading…'))}</p></div></section>` +
    (has('data:upload') ? `<section class="card mt4"><div class="field"><label for="fmReason">${esc(t('adm.geo.reasonAdd', 'Reason and evidence'))}</label><input id="fmReason"></div></section>` : '');

  const showForecast = async () => {
    const f = await api(`/units/${encodeURIComponent($('#fmUnit').value)}/flood-forecast`);
    $('#fmOut').innerHTML = f.status === 'ok'
      ? `<p>${esc(t('adm.fl.prob', 'Probability of reaching the warning level within'))} ${esc(f.horizonHours)} h: <strong>${esc((f.probability * 100).toFixed(1))}%</strong></p><p class="small muted">${esc(t('adm.fl.latest', 'Latest reading'))}: ${esc(f.latestAt)}</p>`
      : `<p class="muted">${esc(f.reason ?? (f.missing ?? []).join(', '))}</p>`;
  };
  $('#fmUnit').addEventListener('change', showForecast);
  await showForecast();

  el.querySelectorAll('[data-train]').forEach((b) => b.addEventListener('click', async () => {
    try { await api('/flood-model/train', { method: 'POST', body: { unit_id: b.dataset.train } }); toast(t('adm.fl.trained', 'Training finished.')); viewFlood(el); }
    catch (err) { toast(err.message); }
  }));
  el.querySelectorAll('[data-promote]').forEach((b) => b.addEventListener('click', async () => {
    const reason = ($('#fmReason')?.value ?? '').trim();
    if (!reason) return toast(t('adm.ma.needReason', 'A reason and evidence are required.'));
    try {
      await api('/changes', { method: 'POST', body: { type: 'flood.model.promote', payload: { unit_id: b.dataset.promote }, reason } });
      toast(t('adm.geo.submitted', 'Request submitted for approval.'));
    } catch (err) { toast(err.message); }
  }));
}

// Enter records: a form generated from the schema's fields. Submits one row through the governed upload route.
async function viewEntry(el) {
  const [{ schemas }, { datasets }, me] = await Promise.all([api('/schemas'), api('/datasets'), api('/me')]);
  const sOpts = schemas.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  const dOpts = datasets.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
  el.innerHTML = panelHead(t('adm.sec.entry', 'Enter records'),
    t('adm.en.desc', 'Enter one record through a form generated from the schema. The record is checked and held like any upload, and it is published only after approval.')) +
    scopeLine(me) +
    `<section class="card"><div class="field"><label for="enSchema">${esc(t('adm.en.schema', 'Schema'))}</label><select id="enSchema">${sOpts}</select></div>
      <div class="field"><label for="enDataset">${esc(t('adm.en.dataset', 'Dataset to add to'))}</label><select id="enDataset">${dOpts}</select></div></section>
     <section class="card mt4"><form id="enForm" novalidate><div id="enFields"></div>
      <button class="btn primary" type="submit">${esc(t('adm.en.submit', 'Send for validation'))}</button></form><div id="enResult" class="mt4"></div></section>`;

  const fieldHtml = (f) => {
    const id = 'f_' + f.name;
    const req = f.required ? ' required' : '';
    const label = `<label for="${esc(id)}">${esc(f.label)}${f.required ? ' *' : ''}</label>`;
    const help = f.help ? `<p class="small muted">${esc(f.help)}</p>` : '';
    let control;
    if (f.type === 'enum') control = `<select id="${esc(id)}" data-name="${esc(f.name)}"${req}><option value=""></option>${(f.options ?? []).map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select>`;
    else if (f.type === 'boolean') control = `<select id="${esc(id)}" data-name="${esc(f.name)}"${req}><option value=""></option><option value="true">true</option><option value="false">false</option></select>`;
    else if (f.type === 'integer' || f.type === 'decimal') control = `<input id="${esc(id)}" data-name="${esc(f.name)}" type="number" step="${f.type === 'integer' ? '1' : 'any'}"${f.min != null ? ` min="${esc(f.min)}"` : ''}${f.max != null ? ` max="${esc(f.max)}"` : ''}${req}>`;
    else if (f.type === 'date') control = `<input id="${esc(id)}" data-name="${esc(f.name)}" type="date"${req}>`;
    else if (f.type === 'long text') control = `<textarea id="${esc(id)}" data-name="${esc(f.name)}" rows="3"${req}></textarea>`;
    else control = `<input id="${esc(id)}" data-name="${esc(f.name)}"${req}>`;
    return `<div class="field">${label}${control}${help}</div>`;
  };
  const csvCell = (v) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);

  const loadForm = async () => {
    const tpl = await api(`/schemas/${encodeURIComponent($('#enSchema').value)}/template`);
    el.dataset.fields = JSON.stringify(tpl.form);
    $('#enFields').innerHTML = tpl.form.map(fieldHtml).join('');
  };
  $('#enSchema').addEventListener('change', loadForm);
  await loadForm();

  $('#enForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fields = JSON.parse(el.dataset.fields || '[]');
    const values = fields.map((f) => document.getElementById('f_' + f.name)?.value ?? '');
    const missing = fields.filter((f, i) => f.required && values[i].trim() === '').map((f) => f.label);
    if (missing.length) return toast(fill(t('adm.en.missing', 'Required: {f}'), { f: missing.join(', ') }));
    const header = fields.map((f) => f.name).join(',');
    const row = values.map(csvCell).join(',');
    try {
      const r = await api(`/datasets/${encodeURIComponent($('#enDataset').value)}/versions`, { method: 'POST', body: { csv: header + '\n' + row + '\n', filename: 'manual-entry.csv' } });
      const v = r.version ?? r;
      $('#enResult').innerHTML = `<p>${esc(t('adm.en.sent', 'Sent. Version'))} ${esc(v.number ?? '')} · ${esc(t('adm.en.status', 'status'))}: ${esc(v.status ?? '')}</p>`;
      toast(t('adm.en.sentToast', 'Record sent for validation.'));
    } catch (err) { toast(err.message); }
  });
}

// Operations: live indicators from stored state. A stale feed, a failed chain check or a sign-in spike shows here.
async function viewOps(el) {
  const ind = await api('/ops/indicators');
  const yes = (b) => (b === true ? t('adm.ops.ok', 'OK') : b === false ? t('adm.ops.failed', 'FAILED') : t('adm.ops.unknown', 'not checked'));
  const pct = (x) => (x == null ? '—' : (x * 100).toFixed(1) + '%');
  const hrs = (x) => (x == null ? '—' : x.toFixed(1) + ' h');
  const fresh = ind.freshness.map((f) => `<tr><td>${esc(f.name)}</td><td class="num">${esc(f.slaHours)}</td><td class="num">${esc(hrs(f.ageHours))}</td><td>${f.stale ? '<strong>' + esc(t('adm.ops.stale', 'stale')) + '</strong>' : esc(t('adm.ops.fresh', 'fresh'))}</td></tr>`).join('');
  const kpi = (label, value) => `<div class="card"><p class="small muted">${esc(label)}</p><p><strong>${esc(value)}</strong></p></div>`;
  el.innerHTML = panelHead(t('adm.sec.ops', 'Operations'),
    t('adm.ops.desc', 'Indicators computed from stored state when you open this page. A stale feed or a failed check is shown here, not hidden.')) +
    `<section class="grid two">
      ${kpi(t('adm.ops.openChanges', 'Open change requests'), ind.changes.open)}
      ${kpi(t('adm.ops.oldest', 'Oldest open request'), hrs(ind.changes.oldestOpenHours))}
      ${kpi(t('adm.ops.uploads', 'Uploads in last {h} h').replace('{h}', ind.windowHours), ind.uploads.versionsInWindow)}
      ${kpi(t('adm.ops.quarantine', 'Quarantine rate'), pct(ind.uploads.quarantineRate))}
      ${kpi(t('adm.ops.stale', 'stale'), ind.staleDatasets)}
      ${kpi(t('adm.ops.evalAge', 'Last evaluation'), hrs(ind.evaluation.ageHours))}
      ${kpi(t('adm.ops.chain', 'Audit chain'), yes(ind.audit.chainOk))}
      ${kpi(t('adm.ops.fails', 'Failed sign-ins, 15 min'), ind.security.failedSignIns15m)}
      ${kpi(t('adm.ops.stops', 'Active stops'), ind.controls.activeStops)}
      ${kpi(t('adm.ops.sessions', 'Active sessions'), ind.security.activeSessions)}
    </section>
    <section class="card mt4"><h2>${esc(t('adm.ops.freshness', 'Dataset freshness'))}</h2>
      <div class="table-wrap"><table><thead><tr><th scope="col">${esc(t('adm.ops.dataset', 'Dataset'))}</th><th scope="col" class="num">SLA (h)</th><th scope="col" class="num">${esc(t('adm.ops.age', 'Age'))}</th><th scope="col">${esc(t('adm.ops.state', 'State'))}</th></tr></thead>
      <tbody>${fresh || `<tr><td colspan="4" class="muted">${esc(t('adm.ops.noFeeds', 'No datasets with a freshness SLA.'))}</td></tr>`}</tbody></table></div></section>`;
}
