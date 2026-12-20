import { initSecureStore, sealRecord, openRecord } from './secure-store.js';
// GRAM-MITRA field app (architecture 8.3): offline collection for authorised field staff.
// An entry is saved to this device first (IndexedDB outbox, or memory if storage is unavailable), then sent to
// /api/field/sync when the network is available. The server keeps each entry for data-steward review.
// Nothing here changes governed data. No inline scripts or styles (CSP). User text is written with textContent only.

const STR = {
  en: {
    shadow: 'Phase 0 · shadow mode · submissions are reviewed and are not applied to governed data.',
    signout: 'Sign out', h1: 'Field observations',
    sub: 'Save entries on this device, then sync when you have a connection.',
    newEntry: 'New entry', unit: 'Unit', kind: 'Type',
    evidence: 'Evidence / observation', correction: 'Proposed correction',
    observed: 'Observed at', note: 'Note', field: 'Field to correct', value: 'Corrected value',
    save: 'Save to outbox', outbox: 'Outbox', sync: 'Sync now', lastSync: 'Last sync',
    needUnit: 'Choose a unit.', needNote: 'Enter a note.', photo: 'Photo (optional)', photoTooBig: 'That photo is too large even after reducing it. Try a closer, smaller picture.', photoBad: 'That file is not a photo.',
    needCorrection: 'For a correction, enter the field and the corrected value.',
    saved: 'Saved on this device.', synced: 'Sync complete.', empty: 'Nothing waiting to sync.',
    waiting: 'Waiting to sync', queued: 'Received. Waiting for review.',
    conflict: 'Conflict: governed data changed after this was collected. Kept for review.',
    duplicate: 'Already received earlier.', rejected: 'Not accepted',
    online: 'Online', offline: 'Offline. Entries stay on this device until you sync.',
    signin: 'Your session has ended. Sign in again to sync.',
    syncFail: 'Could not sync. Entries are kept on this device.',
    noStorage: 'This browser cannot keep entries after you close the page. Sync before you leave.',
    count: (n) => `${n} waiting`,
  },
  hi: {
    shadow: 'चरण 0 · शैडो मोड · प्रस्तुतियों की समीक्षा होती है और वे प्रमाणित डेटा पर लागू नहीं होतीं।',
    signout: 'साइन आउट', h1: 'क्षेत्र अवलोकन',
    sub: 'प्रविष्टियाँ इसी डिवाइस पर सहेजें, फिर कनेक्शन होने पर सिंक करें।',
    newEntry: 'नई प्रविष्टि', unit: 'इकाई', kind: 'प्रकार',
    evidence: 'साक्ष्य / अवलोकन', correction: 'प्रस्तावित सुधार',
    observed: 'देखा गया समय', note: 'टिप्पणी', field: 'सुधारे जाने वाला क्षेत्र', value: 'सही मान',
    save: 'आउटबॉक्स में सहेजें', outbox: 'आउटबॉक्स', sync: 'अभी सिंक करें', lastSync: 'अंतिम सिंक',
    needUnit: 'इकाई चुनें।', needNote: 'टिप्पणी लिखें।', photo: 'फ़ोटो (वैकल्पिक)', photoTooBig: 'यह फ़ोटो छोटा करने के बाद भी बहुत बड़ी है। कोई छोटी तस्वीर लें।', photoBad: 'यह फ़ाइल फ़ोटो नहीं है।',
    needCorrection: 'सुधार के लिए क्षेत्र और सही मान लिखें।',
    saved: 'इस डिवाइस पर सहेजा गया।', synced: 'सिंक पूरा हुआ।', empty: 'सिंक के लिए कुछ प्रतीक्षा में नहीं है।',
    waiting: 'सिंक की प्रतीक्षा', queued: 'प्राप्त हुआ। समीक्षा की प्रतीक्षा।',
    conflict: 'विरोध: एकत्र करने के बाद प्रमाणित डेटा बदल गया। समीक्षा के लिए रखा गया।',
    duplicate: 'पहले ही प्राप्त हो चुका है।', rejected: 'स्वीकार नहीं हुआ',
    online: 'ऑनलाइन', offline: 'ऑफ़लाइन। सिंक करने तक प्रविष्टियाँ इसी डिवाइस पर रहेंगी।',
    signin: 'आपका सत्र समाप्त हो गया है। सिंक के लिए फिर से साइन इन करें।',
    syncFail: 'सिंक नहीं हो सका। प्रविष्टियाँ इसी डिवाइस पर सुरक्षित हैं।',
    noStorage: 'यह ब्राउज़र पेज बंद करने के बाद प्रविष्टियाँ नहीं रख सकता। जाने से पहले सिंक करें।',
    count: (n) => `${n} प्रतीक्षा में`,
  },
};

let lang = 'en';
try {
  const saved = localStorage.getItem('gm-lang');
  lang = saved === 'hi' || saved === 'en' ? saved : (navigator.language || '').startsWith('hi') ? 'hi' : 'en';
} catch {
  lang = (navigator.language || '').startsWith('hi') ? 'hi' : 'en';
}
const T = (k, ...args) => {
  const v = STR[lang][k] ?? STR.en[k] ?? k;
  return typeof v === 'function' ? v(...args) : v;
};

// ---------- local storage (IndexedDB, with a memory fallback) ----------
const DB_NAME = 'gram-mitra';
let dbPromise = null;
let storageOk = true;
const memOutbox = [];
let memDevice = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('indexedDB unavailable'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('outbox', { keyPath: 'clientId' });
        db.createObjectStore('units', { keyPath: 'unit_id' });
        db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function run(store, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      }),
  );
}
const getAllRows = (store) => run(store, 'readonly', (s) => s.getAll());
const getRow = (store, key) => run(store, 'readonly', (s) => s.get(key));
const putRow = (store, value) => run(store, 'readwrite', (s) => s.put(value));
const delRow = (store, key) => run(store, 'readwrite', (s) => s.delete(key));
initSecureStore({ getRow, putRow });

const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const newClientId = () => Date.now().toString(36) + randomHex(10);

async function deviceId() {
  try {
    const row = await getRow('meta', 'deviceId');
    if (row?.value) return row.value;
    const id = 'dev-' + randomHex(12);
    await putRow('meta', { key: 'deviceId', value: id });
    return id;
  } catch {
    storageOk = false;
    memDevice ??= 'dev-' + randomHex(12);
    return memDevice;
  }
}

// Outbox rows hold observations, so each one is sealed (secure-store.js). The clientId stays readable: it is an identifier, not content.
async function outboxAll() {
  try {
    const rows = await getAllRows('outbox');
    const items = [];
    for (const row of rows) {
      if (!row.sealed) {
        // A plaintext row from an earlier build: seal it in place, then use it.
        await putRow('outbox', { clientId: row.clientId, sealed: await sealRecord(row) });
        items.push(row);
        continue;
      }
      try {
        items.push(await openRecord(row.sealed));
      } catch {
        // Never discard a queued observation silently: the row stays on the device and the page reports the storage problem.
        storageOk = false;
      }
    }
    return items;
  } catch {
    storageOk = false;
    return [...memOutbox];
  }
}

async function outboxAdd(item) {
  try {
    await putRow('outbox', { clientId: item.clientId, sealed: await sealRecord(item) });
  } catch {
    // With no secure storage the observation is kept in memory only. Plaintext is never written to disk as a fallback.
    storageOk = false;
    memOutbox.push(item);
  }
}

async function outboxRemove(ids) {
  for (const id of ids) {
    try {
      await delRow('outbox', id);
    } catch {
      storageOk = false;
    }
    const i = memOutbox.findIndex((x) => x.clientId === id);
    if (i >= 0) memOutbox.splice(i, 1);
  }
}

// ---------- DOM helpers ----------
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};

function say(msg, tone = '') {
  const s = $('status');
  s.textContent = msg;
  s.className = 'status' + (tone ? ' ' + tone : '');
}

function applyStrings() {
  document.documentElement.lang = lang === 'hi' ? 'hi-IN' : 'en-IN';
  document.querySelectorAll('[data-t]').forEach((n) => {
    n.textContent = T(n.dataset.t);
  });
  $('lang').textContent = lang === 'hi' ? 'English' : 'हिन्दी';
}

// ---------- session and units ----------
let me = null;
let unitNames = new Map();
let lastResults = [];

async function loadMe() {
  try {
    const res = await fetch('/api/me', { credentials: 'same-origin' });
    if (res.status === 401) {
      location.href = '/login/?next=' + encodeURIComponent('/field/');
      return;
    }
    if (res.ok) {
      me = await res.json();
      $('who').textContent = `${me.user.name || me.user.email} · ${me.roleLabel} · ${me.user.geoScope === '*' ? 'All districts' : me.user.geoScope}`;
    }
  } catch {
    // Offline: keep working on the cached shell and the stored unit list.
  }
}

async function refreshUnits() {
  if (!navigator.onLine) return;
  try {
    const res = await fetch('/api/units', { credentials: 'same-origin' });
    if (!res.ok) return;
    const { units } = await res.json();
    const old = new Map((await getAllRows('units')).map((u) => [u.unit_id, u.version]));
    for (const u of units) {
      await putRow('units', { ...u, version: old.get(u.unit_id) ?? null });
    }
  } catch {
    // Keep whatever is stored.
  }
}

async function loadUnitList() {
  let units = [];
  try {
    units = await getAllRows('units');
  } catch {
    storageOk = false;
  }
  unitNames = new Map(units.map((u) => [u.unit_id, u.name || u.unit_id]));
  const sel = $('unit');
  const chosen = sel.value;
  sel.replaceChildren(el('option', T('unit') + '…'));
  sel.firstChild.value = '';
  for (const u of units.sort((a, b) => (a.name || a.unit_id).localeCompare(b.name || b.unit_id))) {
    const o = el('option', u.name || u.unit_id);
    o.value = u.unit_id;
    sel.appendChild(o);
  }
  if (chosen) sel.value = chosen;
}

async function refreshVersion(unitId) {
  if (!unitId || !navigator.onLine) return;
  try {
    const res = await fetch('/api/units/' + encodeURIComponent(unitId), { credentials: 'same-origin' });
    if (!res.ok) return;
    const { unit } = await res.json();
    const row = (await getRow('units', unitId)) || { unit_id: unitId };
    await putRow('units', { ...row, version: unit.updatedAt ?? null });
  } catch {
    // Offline or failed: the last stored version is used, and the server flags a conflict if it is stale.
  }
}

// ---------- outbox ----------
async function renderOutbox() {
  const items = await outboxAll();
  const list = $('outbox');
  list.replaceChildren();
  $('outcount').textContent = items.length ? T('count', items.length) : T('empty');
  for (const it of items.sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1))) {
    const li = el('li', unitNames.get(it.unitId) || it.unitId);
    li.appendChild(el('small', `${it.kind === 'correction' ? T('correction') : T('evidence')} · ${new Date(it.observedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} · ${T('waiting')}`));
    list.appendChild(li);
  }
  $('netstate').textContent = navigator.onLine ? T('online') : T('offline');
  if (!storageOk) say(T('noStorage'), 'warn');
}

function renderResults() {
  const list = $('results');
  list.replaceChildren();
  for (const r of lastResults) {
    const label =
      r.status === 'rejected' ? `${T('rejected')}: ${r.reason}` :
      r.status === 'conflict' ? T('conflict') :
      r.status === 'duplicate' ? T('duplicate') :
      T('queued');
    const li = el('li', label, r.status === 'rejected' ? 'bad' : '');
    li.appendChild(el('small', `${r.unitName} · ${r.kindLabel}`));
    list.appendChild(li);
  }
}

/** Reduces a photo to at most 1280 px on its long side, re-encoded as JPEG, so it fits the sync limit. */
async function shrinkPhoto(file) {
  if (!file.type.startsWith('image/')) return null;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
  if (!blob || blob.size > 1.5 * 1024 * 1024) return blob ? 'too-big' : null;
  const dataUrl = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
  return dataUrl;
}

async function onSave(e) {
  e.preventDefault();
  const unitId = $('unit').value;
  const kind = document.querySelector('input[name="kind"]:checked')?.value === 'correction' ? 'correction' : 'evidence';
  const note = $('note').value.trim();
  const field = $('cfield').value.trim();
  const value = $('cvalue').value.trim();
  if (!unitId) return say(T('needUnit'), 'bad');
  if (!note) return say(T('needNote'), 'bad');
  if (kind === 'correction' && (!field || !value)) return say(T('needCorrection'), 'bad');

  const obs = $('observed').value ? new Date($('observed').value) : new Date();
  if (Number.isNaN(obs.getTime())) return say(T('needNote'), 'bad');

  let baseVersion = null;
  try {
    baseVersion = (await getRow('units', unitId))?.version ?? null;
  } catch {
    storageOk = false;
  }
  const payload = { note: note.slice(0, 1000) };
  const file = $('photo').files?.[0];
  if (file) {
    const shrunk = await shrinkPhoto(file);
    if (!shrunk) return say(T('photoBad'), 'bad');
    if (shrunk === 'too-big') return say(T('photoTooBig'), 'bad');
    payload.photo = shrunk;
  }
  if (kind === 'correction') {
    payload.field = field.slice(0, 80);
    payload.value = value.slice(0, 200);
  }
  await outboxAdd({
    clientId: newClientId(),
    kind,
    unitId,
    observedAt: obs.toISOString(),
    baseVersion,
    payload,
    queuedAt: new Date().toISOString(),
  });
  $('note').value = '';
  $('cfield').value = '';
  $('cvalue').value = '';
  $('observed').value = '';
  say(T('saved'), 'ok');
  await renderOutbox();
  if (navigator.onLine) sync();
}

let syncing = false;
async function sync() {
  if (syncing) return;
  if (!navigator.onLine) {
    say(T('offline'), 'warn');
    return;
  }
  syncing = true;
  try {
    const dev = await deviceId();
    for (let round = 0; round < 10; round++) {
      const items = (await outboxAll()).sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1)).slice(0, 200);
      if (!items.length) break;
      const res = await fetch('/api/field/sync', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' },
        body: JSON.stringify({
          deviceId: dev,
          items: items.map(({ clientId, kind, unitId, observedAt, baseVersion, payload }) => ({ clientId, kind, unitId, observedAt, baseVersion, payload })),
        }),
      });
      if (res.status === 401) return say(T('signin'), 'bad');
      if (!res.ok) return say(T('syncFail'), 'bad');
      const { results } = await res.json();
      const byId = new Map(items.map((i) => [i.clientId, i]));
      lastResults = results.map((r) => {
        const src = byId.get(r.clientId);
        return {
          ...r,
          unitName: src ? unitNames.get(src.unitId) || src.unitId : '',
          kindLabel: src ? (src.kind === 'correction' ? T('correction') : T('evidence')) : '',
        };
      });
      await outboxRemove(results.map((r) => r.clientId).filter(Boolean));
      if (results.length < items.length) break;
    }
    say(T('synced'), 'ok');
  } catch {
    say(T('syncFail'), 'bad');
  } finally {
    syncing = false;
    renderResults();
    await renderOutbox();
  }
}

// ---------- wiring ----------
async function start() {
  applyStrings();
  $('netstate').textContent = navigator.onLine ? T('online') : T('offline');

  import('/shared/update.js').then((m) => m.keepCurrent('/field/sw.js')).catch(() => {});

  await loadMe();
  await loadUnitList();
  await refreshUnits();
  await loadUnitList();
  await renderOutbox();
  if (!storageOk) say(T('noStorage'), 'warn');
  if (navigator.onLine && (await outboxAll()).length) sync();
}

$('form').addEventListener('submit', onSave);
$('unit').addEventListener('change', (e) => refreshVersion(e.target.value));
$('sync').addEventListener('click', sync);
$('lang').addEventListener('click', () => {
  try {
    localStorage.setItem('gm-lang', lang === 'hi' ? 'en' : 'hi');
  } catch {
    // Not remembered on this device.
  }
  location.reload();
});
$('signout').addEventListener('click', async () => {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'nirapad' } });
  } catch {
    // Offline: the session cookie is cleared on the next online request.
  }
  location.href = '/login/';
});
document.querySelectorAll('input[name="kind"]').forEach((r) =>
  r.addEventListener('change', () => {
    $('correction').hidden = document.querySelector('input[name="kind"]:checked').value !== 'correction';
  }),
);
window.addEventListener('online', () => {
  $('netstate').textContent = T('online');
  sync();
});
window.addEventListener('offline', () => {
  $('netstate').textContent = T('offline');
});

start();
