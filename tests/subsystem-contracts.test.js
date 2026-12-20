// Subsystem contracts (architecture 8): completeness, honest status and validation claims.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listContracts, contractFor, CONTRACT_STATUSES, CONTRACT_SCHEMA_VERSION } from '../services/api/subsystem-contracts.js';
import { HANDLED_SUBSYSTEMS } from '../services/api/recalc.js';
import { VARSHA_METHOD } from '../services/api/varsha.js';
import { GAMYA_METHOD } from '../services/api/gamya.js';

const REQUIRED = [
  'id', 'status', 'owner', 'purpose', 'methodVersions', 'inputs', 'output', 'geography',
  'freshness', 'triggers', 'qualityGates', 'failureBehaviour', 'validation',
];

test('every subsystem the recalculation engine runs has a contract, and every contract is well-formed', () => {
  const contracts = listContracts();
  const ids = contracts.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'contract ids are unique');
  for (const sub of HANDLED_SUBSYSTEMS) {
    const c = contracts.find((x) => x.id === sub);
    assert.ok(c, `missing contract for ${sub}`);
    assert.equal(c.status, 'computing', `${sub} runs in the engine, so its status is computing`);
  }
  for (const c of contracts) {
    for (const key of REQUIRED) assert.ok(c[key] !== undefined && c[key] !== null, `${c.id} is missing ${key}`);
    assert.ok(CONTRACT_STATUSES.includes(c.status), `${c.id} has an unknown status`);
    assert.ok(Array.isArray(c.inputs) && c.inputs.length > 0, `${c.id} declares its inputs`);
    assert.ok(c.qualityGates.length > 0, `${c.id} states quality gates`);
    assert.equal(c.schemaVersion, CONTRACT_SCHEMA_VERSION);
  }
});

test('no contract claims validation or approval the repository does not hold', () => {
  for (const c of listContracts()) {
    assert.equal(c.validation.validated, false, `${c.id} must not claim validation`);
    assert.equal(c.validation.thresholdsApproved, false, `${c.id} must not claim approved thresholds`);
    assert.ok(typeof c.validation.method === 'string' && c.validation.method.length > 0, `${c.id} says how it would be validated`);
  }
});

test('a contract names the method version the module actually returns', () => {
  assert.ok(contractFor('VARSHA-DRISHTI').methodVersions.includes(VARSHA_METHOD));
  assert.ok(contractFor('GAMYA').methodVersions.includes(GAMYA_METHOD));
});

test('a subsystem with no contract is reported as absent, not invented', () => {
  assert.equal(contractFor('NOT-A-SUBSYSTEM'), null);
});

test('contracts contain no data values, only declarations', () => {
  const text = JSON.stringify(listContracts());
  assert.ok(!/"value":\s*\d/.test(text), 'no literal value fields');
  assert.ok(!/@/.test(text), 'no email addresses');
});
