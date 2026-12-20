// Shared rate limits and bounded attempt memory (audit P2), and the normalised passkey origin rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sharedAllowed, sharedBump, sharedReset, pruneAttempts } from '../services/api/shared-limit.js';
import { isNormalizedOrigin } from '../services/api/passkeys.js';

function bucketDb() {
  const rows = new Map();
  return {
    rows,
    async query(text, params) {
      if (/^SELECT n, since/.test(text)) {
        const r = rows.get(params[0]);
        return r ? [{ n: r.n, since: r.since }] : [];
      }
      if (/^INSERT INTO nirapad_rate_limits/.test(text)) {
        const [k, windowSec] = params;
        const r = rows.get(k);
        const expired = !r || Date.now() - r.since.getTime() > windowSec * 1000;
        const next = expired ? { n: 1, since: new Date() } : { n: r.n + 1, since: r.since };
        rows.set(k, next);
        return [{ n: next.n }];
      }
      if (/^DELETE FROM nirapad_rate_limits WHERE k/.test(text)) { rows.delete(params[0]); return []; }
      return [];
    },
  };
}

test('a bucket blocks after its maximum is reached, across instances sharing the database', async () => {
  const db = bucketDb();
  for (let i = 0; i < 10; i++) {
    assert.equal(await sharedAllowed(db, 'login:1.2.3.4', { max: 10 }), true);
    await sharedBump(db, 'login:1.2.3.4');
  }
  assert.equal(await sharedAllowed(db, 'login:1.2.3.4', { max: 10 }), false, 'the eleventh attempt is refused');
  assert.equal(await sharedAllowed(db, 'login:9.9.9.9', { max: 10 }), true, 'other clients are not affected');
});

test('a successful sign-in clears the bucket', async () => {
  const db = bucketDb();
  for (let i = 0; i < 10; i++) await sharedBump(db, 'login:x');
  await sharedReset(db, 'login:x');
  assert.equal(await sharedAllowed(db, 'login:x', { max: 10 }), true);
});

test('an expired window no longer blocks', async () => {
  const db = bucketDb();
  db.rows.set('login:old', { n: 50, since: new Date(Date.now() - 16 * 60e3) });
  assert.equal(await sharedAllowed(db, 'login:old', { max: 10, windowSec: 900 }), true);
});

test('login attempt memory drops stale entries and is capped', () => {
  const m = new Map();
  m.set('stale', { n: 1, since: Date.now() - 20 * 60e3 });
  m.set('fresh', { n: 1, since: Date.now() });
  pruneAttempts(m);
  assert.equal(m.has('stale'), false);
  assert.equal(m.has('fresh'), true);
  for (let i = 0; i < 20; i++) m.set(`k${i}`, { n: 1, since: Date.now() });
  pruneAttempts(m, { cap: 5 });
  assert.equal(m.size, 5);
});

test('passkey origins must be exactly a normalised origin', () => {
  assert.equal(isNormalizedOrigin('https://nirapad.gov.example'), true);
  assert.equal(isNormalizedOrigin('http://localhost:3000'), true);
  for (const bad of ['https://nirapad.gov.example/', 'https://nirapad.gov.example/app', 'https://nirapad.gov.example?x=1',
    'https://nirapad.gov.example#frag', 'https://user:pw@nirapad.gov.example', 'http://nirapad.gov.example', 'nirapad.gov.example', '']) {
    assert.equal(isNormalizedOrigin(bad), false, `${bad} must be refused`);
  }
});
