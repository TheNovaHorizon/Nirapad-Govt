import { addPasskey, passkeysSupported } from '/shared/passkeys.js';
import { $, esc, api, levelBadge, freshBadge, indexBadge, fmtTime, fmtNum, sparkline, signOut, LEVEL_META, loadLang, applyI18n, t } from '/shared/api.js';

const langPref = (() => { try { return localStorage.getItem('nirapad-lang') || 'en'; } catch { return 'en'; } })();
let lang = langPref;

// Theme: dark is the default; the choice is remembered per browser. Storage failures are ignored.
const savedTheme = (() => { try { return localStorage.getItem('nirapad-theme'); } catch { return null; } })();
if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.dataset.theme = savedTheme;
document.getElementById('theme')?.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('nirapad-theme', next); } catch { /* private window: the choice applies to this page only */ }
});

let units = [];
let selected = null;

async function load() {
  const [me, list, st, alerts] = await Promise.all([api('/me'), api('/units'), api('/status'), api('/alerts')]);
  $('#who').textContent = `${me.user.name} · ${me.roleLabel}`;
  $('#scope').textContent = me.user.geoScope === '*' ? 'All districts' : `District: ${me.user.geoScope}`;
  units = list.units;
  renderKpis(st, units);
  renderUnits();
  renderMapAny(units).catch(() => renderMap(units));
  renderLegend();
  renderProvenance();
  loadSessions();
  loadPasskeysCard();
  if (me.permissions.includes('recommend:review') || me.permissions.includes('*')) loadRecommendations();
  renderAlerts(alerts.alerts);
  renderSources(st.sources);
  if (selected) await showDetail(selected);
}

function renderKpis(st, list) {
  const counts = list.reduce((m, u) => ((m[u.level ?? 'n/a'] = (m[u.level ?? 'n/a'] || 0) + 1), m), {});
  const stale = list.filter((u) => u.freshness.stale).length;
  const insuff = list.filter((u) => u.index.status === 'insufficient_data').length;
  const cards = [
    [lang === 'hi' ? 'चेतावनी या उससे ऊपर के स्तर' : 'Reaches at WARNING or above', (counts.WARNING || 0) + (counts.EMERGENCY || 0)],
    [lang === 'hi' ? 'पुराने डेटा वाली इकाइयाँ' : 'Stale units', stale],
    [lang === 'hi' ? 'अपर्याप्त सूचकांक डेटा वाली इकाइयाँ' : 'Units with insufficient index data', insuff],
    [lang === 'hi' ? 'सूचकांक भार संस्करण' : 'Index weights version', st.weightsVersion],
  ];
  $('#kpis').innerHTML = cards
    .map(([k, v]) => `<div class="card"><div class="muted small">${esc(k)}</div><div class="stat">${esc(v)}</div></div>`)
    .join('');
}

function renderUnits() {
  $('#units').innerHTML = units
    .map((u) => {
      const stage = u.stage_m == null ? '—' : fmtNum(u.stage_m);
      const idx = u.index.status === 'insufficient_data'
        ? `${indexBadge(u.index)}<div class="hint">${esc(lang === 'hi' ? 'लापता घटक' : 'Missing')}: ${esc(u.index.missing.join(', '))}</div>`
        : `${indexBadge(u.index)} <strong>${fmtNum(u.index.value, 1)}</strong>`;
      return `<tr>
<td><button class="btn small ghost" data-unit="${esc(u.unit_id)}" type="button" aria-label="Open ${esc(u.name)}">${esc(u.name)}</button><div class="hint mono">${esc(u.unit_id)}</div></td>
<td>${levelBadge(u.level)}</td>
<td class="num">${stage}</td>
<td>${freshBadge(u.freshness)}</td>
<td>${idx}</td></tr>`;
    })
    .join('');
  bindUnitButtons();
}

function bindUnitButtons() {
  document.querySelectorAll('[data-unit]').forEach((b) =>
    b.addEventListener('click', () => {
      selected = b.dataset.unit;
      showDetail(selected);
    }),
  );
}

async function showDetail(id) {
  const d = await api(`/units/${encodeURIComponent(id)}`);
  const u = d.unit;
  const comps = d.index.components
    .map((c) => {
      if (c.missing) return `<tr><th scope="row">${esc(c.component)}</th><td colspan="3" class="muted">Missing: no data uploaded</td></tr>`;
      const pct = Math.max(0, Math.min(100, c.value));
      return `<tr><th scope="row">${esc(c.component)}${c.inverted ? ' <span class="hint">(inverted)</span>' : ''}</th>
<td class="num">${fmtNum(c.value, 0)}</td>
<td><div class="bar ${c.inverted ? 'inv' : ''}"><span data-w="${pct}"></span></div></td>
<td class="small">${esc(c.source)}<div class="hint">data ${esc(c.data_date)} · ${esc(c.data_class)}</div></td></tr>`;
    })
    .join('');
  const alerts = d.alerts.length
    ? d.alerts.map((a) => `<li>${fmtTime(a.at)} · ${levelBadge(a.level)} · <span class="small">${esc(a.status.replace(/_/g, ' '))}</span></li>`).join('')
    : '<li class="muted">No alerts for this unit.</li>';
  $('#detail').innerHTML = `
<h2 id="detail-h">${esc(u.name)}</h2>
<div class="row">${levelBadge(u.level)} ${freshBadge(u.freshness)} ${indexBadge(d.index)}</div>
<p class="small muted">${esc(d.index.message)} Weights ${esc(d.weightsVersion)}.</p>
<h3>Stage series</h3>
${sparkline(d.series, u.thresholds, `${u.name} stage series`)}
<p class="hint">Data date ${fmtTime(u.freshness.observedAt)} · processing date ${fmtTime(u.updatedAt || new Date().toISOString())}. Shadow mode.</p>
<h3>Composite index breakdown</h3>
<div class="table-wrap"><table><thead><tr><th scope="col">Component</th><th scope="col" class="num">Score</th><th scope="col">Bar</th><th scope="col">Source and date</th></tr></thead><tbody>${comps}</tbody></table></div>
<h3>Alerts</h3><ul class="stack list-plain">${alerts}</ul>
<p class="row"><a class="btn small" href="/api/units/${encodeURIComponent(u.unit_id)}/export.csv">Download readings (CSV)</a></p>
<p class="hint">Levels: ${Object.entries(LEVEL_META).map(([k, m]) => `${m.icon} ${esc(t("level." + k, k))}`).join(' · ')}</p>`;
  document.querySelectorAll('#detail [data-w]').forEach((el) => (el.style.width = el.dataset.w + '%'));
}

function renderAlerts(alerts) {
  $('#alerts').innerHTML = alerts.length
    ? alerts.map((a) => `<tr><td>${fmtTime(a.at)}</td><td>${esc(a.unitName)}</td><td>${levelBadge(a.level)}</td><td class="small">${esc(a.status.replace(/_/g, ' '))}</td></tr>`).join('')
    : '<tr><td colspan="4" class="muted">No shadow alerts.</td></tr>';
}

// Legend: each alert level is shown with its icon and label, so meaning never depends on colour alone.
function renderLegend() {
  $('#legend-items').innerHTML = Object.keys(LEVEL_META).map((lv) => `<li>${levelBadge(lv)}</li>`).join('');
}

// Citizen recommendations: administrators review each one. Accepting, editing or rejecting never changes a score, state or alert.
async function loadRecommendations() {
  const card = document.getElementById('recs-card');
  try {
    const { recommendations, priorityThreshold } = await api('/recommendations');
    card.hidden = false;
    $('#recs').innerHTML = recommendations.length
      ? recommendations.map((r) => `<tr>
<td class="small"><textarea rows="3" maxlength="1000" data-rec-text="${esc(r.id)}" aria-label="${esc(t('rv.edit', 'Edited text'))}">${esc(r.text)}</textarea><div class="hint small">${esc(r.placeText || '—')}${r.lat != null ? ` · ${esc(r.lat)}, ${esc(r.lon)}` : ''} · ${esc(fmtTime(r.submittedAt))}</div></td>
<td class="small">${esc(t('cz.cat.' + r.category, r.category))}</td>
<td class="small">${r.priority ? `<span class="badge">${esc(t('rv.priority', 'Priority'))}</span> ` : ''}${esc(r.similarCount)} / ${esc(priorityThreshold)}</td>
<td><span class="badge neutral">${esc(t('cz.status.' + r.status, r.status))}</span></td>
<td class="small"><input maxlength="300" data-rec-note="${esc(r.id)}" placeholder="${esc(t('rv.note', 'Note (required to reject)'))}" aria-label="${esc(t('rv.note', 'Note'))}">
<div class="row"><button class="btn small" type="button" data-rec-act="accept" data-id="${esc(r.id)}">${esc(t('rv.accept', 'Accept'))}</button><button class="btn small ghost" type="button" data-rec-act="modify" data-id="${esc(r.id)}">${esc(t('rv.modify', 'Save edit'))}</button><button class="btn small ghost" type="button" data-rec-act="reject" data-id="${esc(r.id)}">${esc(t('rv.reject', 'Reject'))}</button></div></td></tr>`).join('')
      : `<tr><td colspan="5" class="hint">${esc(t('rv.none', 'No recommendations yet.'))}</td></tr>`;
    document.querySelectorAll('[data-rec-act]').forEach((b) => b.addEventListener('click', () => reviewRecommendation(b.dataset.id, b.dataset.recAct)));
  } catch {
    card.hidden = true;
  }
}

async function reviewRecommendation(id, action) {
  const note = document.querySelector(`[data-rec-note="${CSS.escape(id)}"]`).value;
  const text = document.querySelector(`[data-rec-text="${CSS.escape(id)}"]`).value;
  try {
    await api(`/recommendations/${encodeURIComponent(id)}/review`, { method: 'POST', body: { action, note, text } });
    $('#recs-msg').textContent = t('rv.saved', 'Saved. No score, state or alert has changed.');
    loadRecommendations();
  } catch (err) {
    $('#recs-msg').textContent = err.message;
  }
}

// My passkeys: add, list and remove for the signed-in staff member's own account.
async function loadPasskeysCard() {
  if (!passkeysSupported()) return;
  const card = document.getElementById('pk-card');
  card.hidden = false;
  const draw = async () => {
    try {
      const { passkeys } = await api('/me/passkeys');
      $('#pk-list').innerHTML = passkeys.length
        ? passkeys.map((p) => `<li class="small">${esc(p.name)} · <span class="hint">${esc(fmtTime(p.createdAt))}</span> <button class="btn small ghost" data-pk-remove="${esc(p.id)}" type="button">${esc(t('pk.remove', 'Remove'))}</button> <button class="btn small ghost" data-pk-lost="${esc(p.id)}" type="button">${esc(t('pk.lost', 'Report lost'))}</button></li>`).join('')
        : `<li class="hint">${esc(t('pk.none', 'No passkeys yet.'))}</li>`;
      document.querySelectorAll('[data-pk-lost]').forEach((b) => b.addEventListener('click', async () => {
        try {
          await api(`/me/passkeys/${encodeURIComponent(b.dataset.pkLost)}/lost`, { method: 'POST' });
        } finally {
          location.href = '/login/'; // every session on the account has ended
        }
      }));
      document.querySelectorAll('[data-pk-remove]').forEach((b) => b.addEventListener('click', async () => {
        await api(`/me/passkeys/${encodeURIComponent(b.dataset.pkRemove)}/remove`, { method: 'POST' });
        draw();
      }));
    } catch {
      $('#pk-list').innerHTML = '';
    }
  };
  draw();
  $('#pk-add').addEventListener('click', async () => {
    try {
      await addPasskey('This device');
      $('#pk-msg').textContent = t('pk.added', 'Passkey added to this account.');
      draw();
    } catch (err) {
      $('#pk-msg').textContent = err.name === 'NotAllowedError' ? t('pk.cancel', 'Cancelled.') : (err.message || t('pk.fail', 'Passkey sign-in failed.'));
    }
  });
}

// My sessions: list the signed-in user's sessions, end one, or end all others.
async function loadSessions() {
  try {
    const { sessions } = await api('/me/sessions');
    $('#sessions').innerHTML = sessions.length
      ? sessions.map((s) => `<tr><td class="small">${esc(fmtTime(s.created))}</td><td class="small">${esc(fmtTime(s.expires))}</td><td>${s.current ? `<span class="badge ok">${esc(t('sess.current', 'This browser'))}</span>` : `<span class="badge neutral">${esc(t('sess.other', 'Other'))}</span>`}</td><td>${s.current ? '' : `<button class="btn small ghost" data-revoke="${esc(s.id)}" type="button">${esc(t('sess.revoke', 'End'))}</button>`}</td></tr>`).join('')
      : `<tr><td colspan="4" class="hint">${esc(t('sess.none', 'No sessions'))}</td></tr>`;
    document.querySelectorAll('[data-revoke]').forEach((b) =>
      b.addEventListener('click', async () => {
        await api(`/me/sessions/${b.dataset.revoke}/revoke`, { method: 'POST' });
        loadSessions();
      }),
    );
  } catch {
    $('#sessions').innerHTML = '';
  }
}

document.getElementById('signout-others')?.addEventListener('click', async () => {
  const r = await api('/me/sessions/revoke-others', { method: 'POST' });
  $('#sess-msg').textContent = `${t('sess.done', 'Other sessions ended:')} ${r.ended}`;
  loadSessions();
});

// Provenance: the base map's attribution and licence note, read from the same config the map uses.
async function renderProvenance() {
  try {
    const b = await api('/basemap');
    $('#map-prov').textContent = [b.attribution, b.licence_note].filter(Boolean).join(' · ');
  } catch {
    $('#map-prov').textContent = '';
  }
}

function renderSources(sources) {
  $('#sources').innerHTML = sources
    .map((s) => `<tr><td>${esc(s.name)}</td><td><span class="badge ${s.phase0Eligible ? 'ok' : 'neutral'}">${esc(s.class)}</span></td><td class="small">${esc(s.latency)}</td><td class="small">${esc(s.status)}</td></tr>`)
    .join('');
}

/**
 * Map of units that have stored coordinates. Markers carry the level icon and label, not colour alone.
 * Each marker is keyboard-operable (Tab, then Enter or Space) and opens the unit detail.
 * Positions are stored values scaled to fit. There is no base map in Phase 0.
 */
function renderMap(list) {
  const host = $('#map');
  const pts = list.filter((u) => u.lat != null && u.lon != null);
  if (!pts.length) {
    host.innerHTML = `<p class="hint">${esc(t('map.none', 'No units have coordinates yet. Add lat and lon columns when uploading units.'))}</p>`;
    return;
  }
  const W = 640;
  const H = 400;
  const P = 48;
  const la0 = Math.min(...pts.map((u) => u.lat));
  const la1 = Math.max(...pts.map((u) => u.lat));
  const lo0 = Math.min(...pts.map((u) => u.lon));
  const lo1 = Math.max(...pts.map((u) => u.lon));
  const dLat = la1 - la0 || 1;
  const dLon = lo1 - lo0 || 1;
  const sc = Math.min((W - 2 * P) / dLon, (H - 2 * P) / dLat);
  const x = (lo) => P + (lo - lo0) * sc + ((W - 2 * P) - dLon * sc) / 2;
  const y = (la) => H - P - (la - la0) * sc - ((H - 2 * P) - dLat * sc) / 2;
  const levelWord = (l) => (l ? t('level.' + l, l) : t('level.nodata', 'No stage data'));
  const marks = pts
    .map((u) => {
      const lv = u.level || 'none';
      const fill = u.level ? `var(--c-level-${u.level.toLowerCase()})` : 'var(--c-border)';
      const icon = u.level ? LEVEL_META[u.level].icon : '–';
      const label = `${u.name}: ${levelWord(u.level)}`;
      return `<g class="mk" role="button" tabindex="0" data-unit="${esc(u.unit_id)}" data-level="${esc(lv)}" aria-label="${esc(label)}">
<title>${esc(label)}</title>
<circle cx="${x(u.lon).toFixed(1)}" cy="${y(u.lat).toFixed(1)}" r="16" fill="${fill}" stroke="var(--c-text)" stroke-width="1.5"/>
<text class="mk-icon" x="${x(u.lon).toFixed(1)}" y="${(y(u.lat) + 5).toFixed(1)}" text-anchor="middle" aria-hidden="true">${esc(icon)}</text>
<text class="mk-label" x="${x(u.lon).toFixed(1)}" y="${(y(u.lat) + 32).toFixed(1)}" text-anchor="middle">${esc(u.name)}</text>
</g>`;
    })
    .join('');
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="group" aria-label="${esc(t('map.label', 'Map of units by level'))}, ${pts.length}">${marks}</svg>`;
  host.querySelectorAll('[data-unit]').forEach((g) => {
    const open = () => { selected = g.dataset.unit; showDetail(selected).catch(showErr); };
    g.addEventListener('click', open);
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  });
  const unitList = document.createElement('ul');
  unitList.className = 'unit-list';
  unitList.setAttribute('aria-label', t('map.list', 'Units on the map'));
  for (const u of pts) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = `${u.name}: ${levelWord(u.level)}`;
    btn.dataset.unit = u.unit_id;
    btn.addEventListener('click', () => {
      selected = u.unit_id;
      showDetail(selected).catch(showErr);
    });
    li.appendChild(btn);
    unitList.appendChild(li);
  }
  host.appendChild(unitList);
}

// Officer feedback on the Phase 0 views. Stored and audited.
$('#fb-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#fb-msg');
  msg.hidden = false;
  msg.className = 'msg';
  msg.textContent = '…';
  try {
    await api('/feedback', { method: 'POST', body: {
      clarity: Number($('#fb-clarity').value),
      usefulness: Number($('#fb-usefulness').value),
      trust: Number($('#fb-trust').value),
      area: $('#fb-area').value,
      comment: $('#fb-comment').value,
    } });
    msg.className = 'msg ok';
    msg.textContent = t('fb.thanks', 'Thank you. Your feedback has been recorded.');
    $('#fb-comment').value = '';
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = err.message;
  }
});

$('#refresh').addEventListener('click', () => load().catch(showErr));
$('#signout').addEventListener('click', signOut);
$('#lang').addEventListener('click', async () => {
  lang = lang === 'hi' ? 'en' : 'hi';
  try { localStorage.setItem('nirapad-lang', lang); } catch { /* private mode: keep for this page only */ }
  await loadLang(lang);
  load().catch(showErr);
});
function showErr(e) {
  const m = document.createElement('p');
  m.className = 'msg err';
  m.textContent = e.message;
  $('#main').prepend(m);
}
loadLang(lang).then(() => load()).catch(showErr);
setInterval(() => load().catch(() => {}), 60000);

/** Uses the optional base map when config/basemap.json enables it; otherwise the SVG plot (renderMap). */
async function renderMapAny(list) {
  const cfg = await api('/basemap').catch(() => ({ enabled: false }));
  const pts = list.filter((u) => u.lat != null && u.lon != null);
  if (!cfg.enabled || !pts.length) return renderMap(list);
  const { mountBaseMap } = await import('/shared/basemap.js');
  return mountBaseMap($('#map'), pts, {
    config: cfg,
    t,
    levelOf: (u) => u.level || null,
    levelWord: (l) => (l ? t('level.' + l, l) : t('level.nodata', 'No stage data')),
    onSelect: (id) => {
      selected = id;
      showDetail(id).catch(showErr);
    },
  });
}
