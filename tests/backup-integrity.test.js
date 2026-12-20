import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../services/api/store.js';

test('backup preserves audit chain and state across restore path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-bak-'));
  const src = path.join(dir, 'src.db');
  const dst = path.join(dir, 'bak.db');
  try {
    const store = new Store(src);
    store.data.units['u-test'] = { id: 'u-test', name: 'Backup Test' };
    store.audit('tester@example.com', 'test.backup', { unit: 'u-test' });
    store.save();
    const before = store.verifyAudit();
    assert.equal(before.ok, true, 'audit ok before backup');
    store.backupTo(dst);
    store.close();

    assert.ok(fs.existsSync(dst), 'backup file exists');
    const restored = new Store(dst);
    assert.ok(restored.data.units['u-test'], 'unit survived backup');
    const after = restored.verifyAudit();
    assert.equal(after.ok, true, 'audit chain intact after backup');
    restored.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
