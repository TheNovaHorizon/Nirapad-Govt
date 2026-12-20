// Ingestion approvals verified against live accounts and the dataset registry (audit finding 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyApprovals, sourceConfigHash, SOURCE_APPROVER_ROLES } from '../services/api/ingestion.js';

const NOW = new Date('2026-12-20T10:00:00Z');
const users = [
  { email: 'steward@x.gov', role: 'data_steward', active: true },
  { email: 'geo@x.gov', role: 'geography_admin', active: true },
  { email: 'viewer@x.gov', role: 'viewer', active: true },
  { email: 'gone@x.gov', role: 'data_steward', active: false },
];
const datasets = { 'ward-readings': { id: 'ward-readings' } };
const base = {
  id: 'district-feed', title: 'District feed', licence: 'Open Government Licence', format: 'csv', datasetId: 'ward-readings',
  intervalMinutes: 60, maxBytes: 1000, url: 'https://data.example.gov.in/feed.csv', enabled: true,
};
function approved(over = {}) {
  const s = { ...base, ...over };
  const configHash = sourceConfigHash(s);
  return {
    ...s,
    approvals: [
      { by: 'steward@x.gov', at: '2026-12-01T00:00:00Z', role: 'data_steward', configHash },
      { by: 'geo@x.gov', at: '2026-12-02T00:00:00Z', role: 'geography_admin', configHash },
    ],
  };
}
const check = (s) => verifyApprovals(s, { users, datasets, now: NOW });

test('two current approvals from approver accounts for an existing dataset pass', () => {
  assert.deepEqual(check(approved()), []);
});

test('an approval from an unknown account, a deactivated account, or a non-approver role is refused', () => {
  const s = approved();
  s.approvals[0].by = 'nobody@x.gov';
  assert.ok(check(s).some((p) => p.includes('not an account')));
  const d = approved();
  d.approvals[0].by = 'gone@x.gov';
  assert.ok(check(d).some((p) => p.includes('deactivated')));
  const v = approved();
  v.approvals[1].by = 'viewer@x.gov';
  v.approvals[1].role = 'viewer';
  assert.ok(check(v).some((p) => p.includes('approver role')));
});

test('a role written on the approval must match the account role', () => {
  const s = approved();
  s.approvals[0].role = 'geography_admin';
  assert.ok(check(s).some((p) => p.includes('role their account does not hold')));
});

test('an approval given for a different configuration no longer applies', () => {
  const s = approved();
  s.url = 'https://other.example.gov.in/feed.csv';
  assert.ok(check(s).some((p) => p.includes('different configuration')));
});

test('the same account cannot approve twice, and two distinct approvers are required', () => {
  const s = approved();
  s.approvals[1].by = 'steward@x.gov';
  assert.ok(check(s).some((p) => p.includes('more than once')));
});

test('a dataset that is not in the registry is refused', () => {
  assert.ok(verifyApprovals(approved({ datasetId: 'not-registered' }), { users, datasets, now: NOW })
    .some((p) => p.includes('dataset registry')));
});

test('a future-dated or more than a year old approval is refused', () => {
  const future = approved();
  future.approvals[0].at = '2027-06-01T00:00:00Z';
  assert.ok(check(future).some((p) => p.includes('future')));
  const old = approved();
  old.approvals[0].at = '2024-01-01T00:00:00Z';
  assert.ok(check(old).some((p) => p.includes('365 days')));
});

test('the configuration hash changes when a covered field changes, and approvers are the designated roles', () => {
  assert.notEqual(sourceConfigHash(base), sourceConfigHash({ ...base, url: 'https://x.gov.in/y.csv' }));
  assert.deepEqual(SOURCE_APPROVER_ROLES, ['data_steward', 'geography_admin']);
});
