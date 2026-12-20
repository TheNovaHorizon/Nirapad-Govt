// Sensitive-action policy (audit findings 10 and 11): the table covers real routes, nothing is checked twice, and the
// step-up endpoint accepts every action the table names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RISK_ROUTES, ALL_RISK_ACTIONS, riskActionFor, PASSKEY_CHANGE_ACTIONS } from '../services/api/action-risk.js';

const index = fs.readFileSync(new URL('../services/api/index.js', import.meta.url), 'utf8');

test('every listed route is registered in the server with the same method and path', () => {
  for (const key of Object.keys(RISK_ROUTES)) {
    const [method, pattern] = key.split(' ');
    const registered = index.includes(`route('${method}', '${pattern}'`) || index.includes(`protectedRoute('${method}', '${pattern}'`);
    assert.ok(registered, `${key} is in the policy but not registered`);
  }
});

test('no policy route is also wrapped in protectedRoute (step-up is single use, so a double check always fails)', () => {
  for (const key of Object.keys(RISK_ROUTES)) {
    const [method, pattern] = key.split(' ');
    assert.equal(index.includes(`protectedRoute('${method}', '${pattern}'`), false, `${key} is checked twice`);
  }
});

test('the step-up endpoint accepts every action the policy and passkey changes use', () => {
  for (const action of ALL_RISK_ACTIONS) {
    assert.ok(index.includes('...ALL_RISK_ACTIONS'), 'STEP_UP_ACTIONS must include the policy actions');
    assert.ok(typeof action === 'string' && action.includes('.'));
  }
  for (const a of PASSKEY_CHANGE_ACTIONS) assert.ok(ALL_RISK_ACTIONS.includes(a));
});

test('the sensitive areas the audit named are all covered', () => {
  for (const key of ['POST /api/dispatch/alerts/:id/confirm', 'POST /api/dispatch/alerts/:id/dispatch', 'POST /api/dispatch/kill',
    'POST /api/dispatch/kill/release', 'POST /api/dispatch/controls', 'POST /api/dispatch/controls/:id/release',
    'POST /api/dispatch/break-glass', 'POST /api/dispatch/break-glass/:id/review', 'POST /api/datasets/:id/versions',
    'POST /api/datasets/from-schema', 'POST /api/datasets/:id/dependencies']) {
    assert.ok(RISK_ROUTES[key], `${key} is not covered`);
  }
  assert.equal(riskActionFor('GET', '/api/dispatch/kill'), null, 'reads are not step-up');
});

test('passkey changes are checked inside their handlers and the first enrolment has its own rule', () => {
  assert.match(index, /requirePasskeyChange\(req, u, 'passkey.register'\)/);
  assert.match(index, /requirePasskeyChange\(req, u, 'passkey.remove'\)/);
  assert.match(index, /sign in again to add your first passkey/);
});
