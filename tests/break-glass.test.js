// Break-glass account creation needs two different administrators, each with their own password (defect G10).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../services/api/store.js';
import { addUserOffline, addUserBreakGlass } from '../services/api/offline.js';

const PW_A = 'breakglass-admin-one-1';
const PW_B = 'breakglass-admin-two-1';
const NEW_PW = 'breakglass-new-account-1';
const DESIGNATED = ['a@bg.local', 'b@bg.local'];
const bg = (store, spec, approvers, extra = {}) => addUserBreakGlass(store, spec, approvers, { designated: DESIGNATED, ...extra });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-bg-'));
  const store = new Store(path.join(dir, 'p.db'));
  addUserOffline(store, { email: 'a@bg.local', name: 'A', role: 'admin', password: PW_A }, 'test');
  addUserOffline(store, { email: 'b@bg.local', name: 'B', role: 'admin', password: PW_B }, 'test');
  addUserOffline(store, { email: 'officer@bg.local', name: 'Officer', role: 'field_officer', password: PW_A }, 'test');
  const spec = { email: 'new@bg.local', name: 'New', role: 'admin', geoScope: '*', password: NEW_PW };
  const cleanup = () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { store, spec, cleanup };
}

test('break-glass creation succeeds only with two different administrators who enter their own passwords', () => {
  const { store, spec, cleanup } = fixture();
  try {
    const id = bg(store, spec, [{ email: 'a@bg.local', password: PW_A }, { email: 'b@bg.local', password: PW_B }]);
    assert.ok(store.data.users.some((u) => u.id === id && u.email === 'new@bg.local'));
    const entry = store.data.audit.filter((e) => e.action === 'user.break_glass.approved').at(-1);
    assert.ok(entry, 'the approval is audited');
    assert.deepEqual(entry.detail?.approvers ?? entry.approvers ?? entry.body?.approvers, ['a@bg.local', 'b@bg.local']);
  } finally { cleanup(); }
});

test('one approver is not enough, and the same administrator cannot approve twice', () => {
  const { store, spec, cleanup } = fixture();
  try {
    assert.throws(() => bg(store, spec, [{ email: 'a@bg.local', password: PW_A }, { email: 'a@bg.local', password: PW_A }]), /different administrators/);
    assert.throws(() => bg(store, spec, [{ email: 'a@bg.local', password: PW_A }]), /second approver|undefined/);
    assert.equal(store.data.users.some((u) => u.email === 'new@bg.local'), false, 'nothing is created when a check fails');
  } finally { cleanup(); }
});

test('a wrong password, or an approver who is not an administrator, is refused', () => {
  const { store, spec, cleanup } = fixture();
  try {
    assert.throws(() => bg(store, spec, [{ email: 'a@bg.local', password: 'not-the-password' }, { email: 'b@bg.local', password: PW_B }]), /password was not accepted/);
    assert.throws(() => bg(store, spec, [{ email: 'officer@bg.local', password: PW_A }, { email: 'b@bg.local', password: PW_B }]), /must be an active administrator/);
    assert.equal(store.data.users.some((u) => u.email === 'new@bg.local'), false);
  } finally { cleanup(); }
});

test('only designated security administrators can approve, and the others are told with a review date', () => {
  const { store, spec, cleanup } = fixture();
  try {
    addUserOffline(store, { email: 'c@bg.local', name: 'C', role: 'admin', password: PW_B }, 'test');
    // c is an administrator but not designated: refused even with the right password.
    assert.throws(() => bg(store, spec, [{ email: 'c@bg.local', password: PW_B }, { email: 'b@bg.local', password: PW_B }]), /not a designated security administrator/);
    // Nothing is designated: refused before anything is checked.
    assert.throws(() => addUserBreakGlass(store, spec, [{ email: 'a@bg.local', password: PW_A }, { email: 'b@bg.local', password: PW_B }]), /at least two designated/);
    const id = bg(store, spec, [{ email: 'a@bg.local', password: PW_A }, { email: 'b@bg.local', password: PW_B }], { at: '2026-06-01T10:00:00.000Z' });
    const notice = store.data.breakGlassNotices.at(-1);
    assert.equal(notice.account, id);
    assert.deepEqual(notice.notifyTo, ['c@bg.local', 'new@bg.local'], 'every other active administrator, including the new one, is told');
    assert.equal(notice.reviewBy, '2026-06-02T10:00:00.000Z', 'the review is due within 24 hours');
    assert.equal(notice.reviewed, false);
  } finally { cleanup(); }
});

