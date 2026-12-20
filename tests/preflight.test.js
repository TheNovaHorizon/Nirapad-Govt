import test from 'node:test';
import assert from 'node:assert/strict';
import { checkProduction } from '../services/api/preflight.js';

const GOOD = {
  NIRAPAD_PUBLIC_ORIGIN: 'https://nirapad.gov.example',
  NIRAPAD_RP_ID: 'nirapad.gov.example',
  NIRAPAD_SECURE_COOKIE: '1',
  NIRAPAD_PASSKEY_ATTESTATION: 'none',
  NIRAPAD_STEP_UP: 'enforce',
  NIRAPAD_ADMIN_EMAIL: 'ops@nirapad.gov.example',
  NIRAPAD_ADMIN_PASSWORD: 'correct-horse-battery-staple',
  NIRAPAD_ADMIN2_EMAIL: 'second@nirapad.gov.example',
  NIRAPAD_ADMIN2_PASSWORD: 'second-horse-battery-staple',
  NIRAPAD_MIGRATION_DATABASE_URL: 'postgres://nirapad:owner-pass-1234@db:5432/nirapad',
  NIRAPAD_APP_DB_PASSWORD: 'runtime-role-password-1234',
  NIRAPAD_DATABASE_URL: 'postgres://nirapad_app_login:runtime-role-password-1234@db:5432/nirapad',
  NIRAPAD_METRICS_TOKEN: 'a'.repeat(64),
  NIRAPAD_SECURITY_CONTACT: 'mailto:security@nirapad.gov.example',
  NIRAPAD_SECURITY_EXPIRES: '2027-12-31T00:00:00Z',
  NIRAPAD_TRUST_PROXY: '1',
  R2_ACCOUNT_ID: 'acct123',
  R2_BUCKET: 'nirapad-backups',
  R2_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  R2_SECRET_ACCESS_KEY: 'secret-example-1234567890',
  NIRAPAD_MAIL_WEBHOOK_URL: 'https://mail.example.gov/hook',
};
const NOW = Date.parse('2026-12-19T00:00:00Z');

test('a complete, safe production configuration passes', () => {
  const r = checkProduction(GOOD, NOW);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.warnings, []);
});

test('each unsafe setting is refused on its own', () => {
  const cases = {
    NIRAPAD_PUBLIC_ORIGIN: 'http://nirapad.gov.example',
    NIRAPAD_SECURE_COOKIE: '0',
    NIRAPAD_RP_ID: 'other.example',
    NIRAPAD_PASSKEY_ATTESTATION: 'enforce',
    NIRAPAD_MIGRATION_DATABASE_URL: '',
    NIRAPAD_STEP_UP: 'off',
    NIRAPAD_ADMIN_PASSWORD: 'short',
    NIRAPAD_DATABASE_URL: '',
    NIRAPAD_METRICS_TOKEN: 'abc',
    NIRAPAD_SECURITY_CONTACT: 'security@nirapad.gov.example',
    NIRAPAD_SECURITY_EXPIRES: '2020-01-01',
    NIRAPAD_TRUST_PROXY: 'yes',
    R2_BUCKET: '',
  };
  for (const [key, value] of Object.entries(cases)) {
    const r = checkProduction({ ...GOOD, [key]: value }, NOW);
    assert.equal(r.ok, false, `${key}=${value} should be refused`);
    assert.ok(r.errors.some((e) => e.startsWith(key)), `${key} named in errors: ${r.errors.join('; ')}`);
  }
});

test('a default or common admin password is refused', () => {
  const r = checkProduction({ ...GOOD, NIRAPAD_ADMIN_PASSWORD: 'nirapad123' }, NOW);
  assert.equal(r.ok, false);
});

test('mobile-number sign-in being on produces a warning, not a silent pass', () => {
  const r = checkProduction({ ...GOOD, NIRAPAD_PHONE_KEY: 'k'.repeat(32) }, NOW);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.includes('NIRAPAD_PHONE_KEY')));
});

test('an empty environment fails with every required setting named', () => {
  const r = checkProduction({}, NOW);
  assert.equal(r.ok, false);
  for (const key of ['NIRAPAD_PUBLIC_ORIGIN', 'NIRAPAD_RP_ID', 'NIRAPAD_ADMIN_PASSWORD', 'NIRAPAD_DATABASE_URL', 'NIRAPAD_SECURITY_CONTACT']) {
    assert.ok(r.errors.some((e) => e.startsWith(key)), `${key} missing from errors`);
  }
});

test('the server must run as the runtime role when a separate owner connection exists', () => {
  const owner = checkProduction({ ...GOOD, NIRAPAD_DATABASE_URL: GOOD.NIRAPAD_MIGRATION_DATABASE_URL }, NOW);
  assert.equal(owner.ok, false, 'running as the owner is refused');
  assert.ok(owner.errors.some((e) => e.startsWith('NIRAPAD_DATABASE_URL')));
  const weak = checkProduction({ ...GOOD, NIRAPAD_APP_DB_PASSWORD: 'short' }, NOW);
  assert.equal(weak.ok, false, 'a short runtime role password is refused');
});

test('a single-URL deployment (owner and runtime are the same) is refused in production', () => {
  const { NIRAPAD_MIGRATION_DATABASE_URL, NIRAPAD_APP_DB_PASSWORD, ...single } = GOOD;
  void NIRAPAD_MIGRATION_DATABASE_URL; void NIRAPAD_APP_DB_PASSWORD;
  const r = checkProduction({ ...single, NIRAPAD_DATABASE_URL: 'postgres://nirapad:x@db:5432/nirapad' }, NOW);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('NIRAPAD_MIGRATION_DATABASE_URL')));
});

test('production refuses to start with one administrator, or with the same person twice', () => {
  const { NIRAPAD_ADMIN2_EMAIL, NIRAPAD_ADMIN2_PASSWORD, ...one } = GOOD;
  void NIRAPAD_ADMIN2_EMAIL; void NIRAPAD_ADMIN2_PASSWORD;
  const r = checkProduction(one, NOW);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith('NIRAPAD_ADMIN2_EMAIL')), 'a second administrator is required');
  const same = checkProduction({ ...GOOD, NIRAPAD_ADMIN2_EMAIL: GOOD.NIRAPAD_ADMIN_EMAIL }, NOW);
  assert.equal(same.ok, false);
  assert.ok(same.errors.some((e) => e.includes('different person')));
});

test('production refuses inline job mode, because long work must run in the worker', () => {
  const r = checkProduction({ ...GOOD, NIRAPAD_JOB_MODE: 'inline' }, NOW);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith('NIRAPAD_JOB_MODE')));
  assert.equal(checkProduction({ ...GOOD, NIRAPAD_JOB_MODE: 'worker' }, NOW).ok, true);
});

test('the public origin must be bare: a path, query, fragment or trailing slash is refused', () => {
  for (const origin of ['https://nirapad.gov.example/app', 'https://nirapad.gov.example/', 'https://nirapad.gov.example?x=1']) {
    const r = checkProduction({ ...GOOD, NIRAPAD_PUBLIC_ORIGIN: origin }, NOW);
    assert.equal(r.ok, false, `${origin} should be refused`);
  }
});

test('production refuses a deployment without R2 storage, because backups go there', () => {
  const { R2_BUCKET, ...noBucket } = GOOD;
  void R2_BUCKET;
  const r = checkProduction(noBucket, NOW);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('R2_BUCKET')));
});

test('recovery mail readiness is reported as a warning when it is not configured', () => {
  const { NIRAPAD_MAIL_WEBHOOK_URL, ...noMail } = GOOD;
  void NIRAPAD_MAIL_WEBHOOK_URL;
  const r = checkProduction(noMail, NOW);
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.ok(r.warnings.some((w) => w.includes('recovery mail')));
});
