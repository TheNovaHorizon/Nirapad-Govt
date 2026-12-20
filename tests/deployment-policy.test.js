// Deployment decisions 11 and 14 (see docs/DEPLOYMENT.md): administrators cannot upload data, and the server starts with two administrators.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../services/api/index.js';
import { can } from '../services/api/auth.js';

test('administrators are denied data upload; designated data stewards keep it; administration is unchanged', () => {
  assert.equal(can({ role: 'admin' }, 'data:upload'), false);
  assert.equal(can({ role: 'data_steward' }, 'data:upload'), true);
  assert.equal(can({ role: 'admin' }, 'users:manage'), true);
  assert.equal(can({ role: 'viewer' }, 'data:upload'), false);
});

test('the server starts with two active administrators when the second is configured', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-two-admins-'));
  const app = createApp({
    dataFile: path.join(dir, 'x.db'), adminEmail: 'first@deploy.local', adminPassword: 'first-admin-password-1',
    admin2Email: 'Second@Deploy.local', admin2Password: 'second-admin-password-1',
    log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0,
  });
  const admins = app.store.data.users.filter((u) => u.role === 'admin' && u.active).map((u) => u.email);
  assert.deepEqual(admins.sort(), ['first@deploy.local', 'second@deploy.local']);
});

test('a second administrator without a strong password is refused at start-up', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-two-admins-bad-'));
  assert.throws(() => createApp({
    dataFile: path.join(dir, 'y.db'), adminEmail: 'first@deploy.local', adminPassword: 'first-admin-password-1',
    admin2Email: 'second@deploy.local', admin2Password: 'short', log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0,
  }), /NIRAPAD_ADMIN2_PASSWORD/);
});
