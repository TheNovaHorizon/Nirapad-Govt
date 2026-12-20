// Relational tables for the operational collections (audit finding 13), checked against the migration definition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PG_MIGRATIONS } from '../services/api/store-neon.js';

const m11 = PG_MIGRATIONS.find((m) => m.version === 11).statements.map((s) => s.text).join('\n');
const TABLES = ['nirapad_quarantine', 'nirapad_field_submissions', 'nirapad_dataset_versions', 'nirapad_outbox', 'nirapad_jobs',
  'nirapad_observations', 'nirapad_events', 'nirapad_readings', 'nirapad_warnings', 'nirapad_datasets', 'nirapad_units', 'nirapad_indicators'];

test('every operational collection the audit named has its own table with a key, a sequence and JSONB', () => {
  for (const t of TABLES) {
    assert.match(m11, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), `${t} missing`);
    assert.match(m11, new RegExp(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${t} TO nirapad_app`));
  }
  assert.match(m11, /key text PRIMARY KEY/);
  assert.match(m11, /seq bigserial NOT NULL/);
  assert.match(m11, /body jsonb NOT NULL/);
});

test('readings and warnings reference units, and dataset versions reference datasets, through deferred keys', () => {
  assert.match(m11, /nirapad_readings_unit_id_fk FOREIGN KEY \(unit_id\) REFERENCES nirapad_units \(key\) DEFERRABLE INITIALLY DEFERRED NOT VALID/);
  assert.match(m11, /nirapad_warnings_unit_id_fk FOREIGN KEY \(unit_id\) REFERENCES nirapad_units \(key\) DEFERRABLE INITIALLY DEFERRED NOT VALID/);
  assert.match(m11, /nirapad_dataset_versions_dataset_id_fk FOREIGN KEY \(dataset_id\) REFERENCES nirapad_datasets \(key\) DEFERRABLE INITIALLY DEFERRED NOT VALID/);
});

test('existing rows are copied from the generic table, which is left in place for rollback', () => {
  assert.match(m11, /SELECT key, body[\s\S]*FROM nirapad_records WHERE collection = 'readings'/);
  assert.doesNotMatch(m11, /DELETE FROM nirapad_records/);
});

test('the typed columns the application filters on are indexed', () => {
  assert.match(m11, /CREATE INDEX IF NOT EXISTS nirapad_readings_unit_id_idx ON nirapad_readings \(unit_id\)/);
  assert.match(m11, /CREATE INDEX IF NOT EXISTS nirapad_outbox_status_idx ON nirapad_outbox \(status\)/);
});
