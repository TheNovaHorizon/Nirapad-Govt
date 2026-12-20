// Citizen accounts and reports: verified sign-up, least privilege, and admin review that never changes the index.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { codeAt } from '../services/api/mfa.js';
import { validateRecommendation, applyReview, similarTotal, isPriority, PRIORITY_THRESHOLD } from '../services/api/recommendations.js';

test('report validation accepts a sound report and refuses the rest with a reason', () => {
  const ok = validateRecommendation({ category: 'drainage', text: 'Drain behind the school floods every monsoon.', placeText: ' Ward 4 ', lat: '25.3176', lon: '82.9739' });
  assert.equal(ok.placeText, 'Ward 4');
  assert.equal(ok.language, 'en');
  assert.throws(() => validateRecommendation({ category: 'bogus', text: 'hello there' }), /choose a category/);
  assert.throws(() => validateRecommendation({ category: 'other', text: 'hi' }), /at least 5/);
  assert.throws(() => validateRecommendation({ category: 'other', text: 'hello there', lat: '25' }), /both latitude and longitude/);
  assert.throws(() => validateRecommendation({ category: 'other', text: 'hello there', lat: '95', lon: '10' }), /latitude is out of range/);
});

test('ten reports about the same place and category are flagged as a priority, and nothing else is decided', () => {
  const now = Date.now();
  const make = (i, placeText) => ({ id: 'r' + i, category: 'embankment', placeText, submittedAt: new Date(now - i * 60e3).toISOString() });
  const all = Array.from({ length: 10 }, (_, i) => make(i, 'Ward 4'));
  assert.equal(similarTotal(all, all[0], now), 10);
  assert.equal(isPriority(similarTotal(all, all[0], now)), true);
  assert.equal(isPriority(similarTotal([make(0, 'Ward 4'), make(1, 'Ward 9')], make(0, 'Ward 4'), now)), false);
  assert.equal(PRIORITY_THRESHOLD, 10);
  // A stale report outside the 30-day window does not count.
  const stale = { ...make(99, 'Ward 4'), submittedAt: new Date(now - 40 * 86400e3).toISOString() };
  assert.equal(similarTotal([...all, stale], all[0], now), 10);
});

test('a review records who did what, keeps the original text, and needs a reason to reject', () => {
  const rec = { id: 'rec-1', text: 'original words here', originalText: 'original words here', status: 'new', history: [] };
  applyReview(rec, { action: 'modify', text: 'edited wording here' }, { actor: 'a@x.org', nowIso: '2026-12-19T00:00:00Z' });
  assert.equal(rec.status, 'modified');
  assert.equal(rec.text, 'edited wording here');
  assert.equal(rec.originalText, 'original words here');
  assert.equal(rec.history[0].by, 'a@x.org');
  assert.throws(() => applyReview(rec, { action: 'reject', note: '' }, { actor: 'a@x.org' }), /needs a reason/);
  assert.throws(() => applyReview(rec, { action: 'approve' }, { actor: 'a@x.org' }), /accept, modify or reject/);
});

test('citizens verify by email, sign in, report, and are kept to their own page; admins review and nothing touches the index', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-citizen-'));
  const sent = [];
  let mfaT = Date.now();
  const app = createApp({
    clock: () => mfaT, dataFile: path.join(dir, 'c.db'), adminEmail: 'admin@cit.local', adminPassword: 'citizen-admin-pass-1',
    log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, mailer: async (m) => { sent.push(m); return true; },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
  const post = (p, body, cookie) => fetch(base + p, { method: 'POST', headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (p, cookie) => fetch(base + p, { headers: cookie ? { Cookie: cookie } : {} });
  const citizenPass = 'citizen-pass-12345';
  let adminSecret = null;
  const adminLogin = async () => {
    mfaT += 31000;
    let r = await post('/api/auth/login', { email: 'admin@cit.local', password: 'citizen-admin-pass-1', otp: adminSecret ? codeAt(adminSecret, Math.floor(mfaT / 30000)) : undefined });
    if (r.status === 401) {
      const j = await r.json();
      if (j.mfaSecret) adminSecret = j.mfaSecret;
      if (adminSecret) r = await post('/api/auth/login', { email: 'admin@cit.local', password: 'citizen-admin-pass-1', otp: codeAt(adminSecret, Math.floor(mfaT / 30000)) });
    }
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie').split(';')[0];
  };
  try {
    // Sign-up answers the same way whether or not the email exists.
    const s1 = await post('/api/citizen/signup', { name: 'Asha', email: 'asha@example.org', password: citizenPass });
    const s2 = await post('/api/citizen/signup', { name: 'Asha', email: 'asha@example.org', password: citizenPass });
    assert.equal(s1.status, 200);
    assert.equal((await s1.json()).message, (await s2.json()).message);
    assert.equal(sent.length, 1, 'one verification email, for the first sign-up only');
    assert.equal((await post('/api/citizen/signup', { name: 'x', email: 'bad', password: citizenPass })).status, 400);

    // Unverified accounts cannot sign in.
    assert.equal((await post('/api/auth/login', { email: 'asha@example.org', password: citizenPass })).status, 401);
    // A wrong or made-up token is refused.
    assert.equal((await post('/api/citizen/verify', { token: 'x'.repeat(30) })).status, 400);

    const token = new URL(sent[0].text.match(/https?:\/\/\S+|\/citizen\/\S+/)[0], base).searchParams.get('verify');
    assert.equal((await post('/api/citizen/verify', { token })).status, 200);
    assert.equal((await post('/api/citizen/verify', { token })).status, 400, 'a link works once');

    const login = await post('/api/auth/login', { email: 'asha@example.org', password: citizenPass });
    assert.equal(login.status, 200);
    const cit = login.headers.get('set-cookie').split(';')[0];

    // Least privilege: a citizen can report, but cannot read the dashboard, the status, or the control room.
    assert.equal((await get('/api/status', cit)).status, 403);
    assert.equal((await get('/control-room/', cit)).status, 403);
    assert.equal((await get('/api/recommendations', cit)).status, 403, 'citizens cannot review');

    // Ten reports about the same place: all saved, all visible to reviewers, flagged as a priority.
    for (let i = 0; i < 10; i++) {
      const r = await post('/api/recommendations', { category: 'embankment', text: `Breach risk near the bund, report ${i}.`, placeText: 'Ward 4 embankment' }, cit);
      assert.equal(r.status, 201);
    }
    const mine = await (await get('/api/me/recommendations', cit)).json();
    assert.equal(mine.recommendations.length, 10);
    assert.ok(mine.recommendations.every((r) => r.status === 'new'));

    // Reviewer: sees the priority, accepts one, edits one, rejects one with a reason.
    const admin = await adminLogin();
    const list = await (await get('/api/recommendations', admin)).json();
    assert.equal(list.recommendations.length, 10);
    assert.equal(list.recommendations[0].priority, true);
    assert.equal(list.recommendations[0].similarCount, 10);
    assert.equal(list.recommendations[0].submittedBy, undefined, 'the submitter is not shown to reviewers');
    const [a, b, c] = list.recommendations;
    assert.equal((await post(`/api/recommendations/${a.id}/review`, { action: 'accept', note: 'Checked with the block office' }, admin)).status, 200);
    assert.equal((await post(`/api/recommendations/${b.id}/review`, { action: 'modify', text: 'Breach risk near the bund; inspect before monsoon.' }, admin)).status, 200);
    assert.equal((await post(`/api/recommendations/${c.id}/review`, { action: 'reject', note: '' }, admin)).status, 400, 'a rejection needs a reason');
    assert.equal((await post(`/api/recommendations/${c.id}/review`, { action: 'reject', note: 'Duplicate of an existing inspection' }, admin)).status, 200);

    const after = await (await get('/api/me/recommendations', cit)).json();
    const byId = Object.fromEntries(after.recommendations.map((r) => [r.id, r]));
    assert.equal(byId[a.id].status, 'accepted');
    assert.equal(byId[b.id].status, 'modified');
    assert.match(byId[b.id].text, /inspect before monsoon/);
    assert.equal(byId[c.id].status, 'rejected');
    assert.equal(byId[c.id].reviewNote, 'Duplicate of an existing inspection');
    assert.equal(after.recommendations.every((r) => r.submittedBy === undefined), true);

    // The index and the alerts are untouched by any of it.
    const st = await (await get('/api/status', admin)).json();
    assert.equal(JSON.stringify(st).includes('recommend'), false);
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
