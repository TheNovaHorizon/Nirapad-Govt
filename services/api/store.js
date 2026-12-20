// Phase 0 persistence: SQLite through Node's built-in node:sqlite (no dependencies).
// Synchronous, transactional, WAL-journalled. Each top-level collection is stored as one JSON row;
// every save writes all changed collections in one transaction. The audit log is append-only:
// triggers refuse UPDATE and DELETE, so a stored entry cannot be edited even by a direct SQL client.
// Architecture section 15 targets Neon Postgres; moving to it means an async adapter (planned, see PHASE.md).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256 } from './auth.js';

export const EMPTY = () => ({
  schemas: {},
  geography: { units: {}, crosswalks: [] },
  version: 1,
  users: [],
  sessions: [],
  units: {},
  unitState: {},
  readings: [],
  components: [],
  quarantine: [],
  recommendations: [],
  uploads: [],
  transitions: [],
  alerts: {},
  weights: { active: null, proposals: [] },
  replayRuns: [],
  warnings: [],
  feedback: [],
  changes: [],
  audit: [],
  lastEvaluatedAt: null,
  fieldSubmissions: [],
  observations: [],
  datasets: {},
  datasetVersions: [],
  dependencies: [],
  events: [],
  outbox: [],
  indicators: {},
  jobs: [],
  dispatchAlerts: [],
  dispatchTemplates: [],
  workQueue: [],
  ingestionState: {},
  // Safety and operational state written at runtime. These MUST be declared here so they exist in every database
  // and are loaded on restart. Anything not declared is still persisted (see persistedKeys), but is not guaranteed a default.
  killSwitch: null,
  scopedControls: [],
  fieldSeen: {},
  floodCandidates: {},
  floodModels: {},
  roadNetwork: null,
  breakGlassNotices: [],
  integrityChecks: [],
  mobileDevices: [],
  mobileMinimumVersions: {
    androidField: '1.0.0',
    androidCitizen: '1.0.0',
    iosField: '1.0.0',
    iosCitizen: '1.0.0',
  },
});

/** Every top-level collection except the audit log, which has its own append-only table. Persisting by "every key
 *  present" (not by a fixed list) means no runtime-created property can be silently dropped on save. */
// Runtime handles that live on the data object but are never state: they are not serialisable (a blob store has
// methods and open files), so they are excluded from persistence by name as well as by being non-enumerable.
export const RUNTIME_KEYS = new Set(['blobs']);
export const persistedKeys = (data) => Object.keys(data).filter((k) => k !== 'audit' && !RUNTIME_KEYS.has(k));

/** Attaches a runtime handle to the data object without making it state (non-enumerable, so never serialised). */
export function setRuntime(data, key, value) {
  Object.defineProperty(data, key, { value, enumerable: false, writable: true, configurable: true });
}

// Numbered, append-only migrations. A migration is never edited once applied; add a new one instead.
export const MIGRATIONS = [
  {
    version: 1,
    name: 'state and append-only audit',
    sql: `
      CREATE TABLE nirapad_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE nirapad_audit (
        id INTEGER PRIMARY KEY,
        body TEXT NOT NULL,
        prev TEXT NOT NULL,
        hash TEXT NOT NULL
      );
      CREATE TRIGGER nirapad_audit_no_update BEFORE UPDATE ON nirapad_audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
      CREATE TRIGGER nirapad_audit_no_delete BEFORE DELETE ON nirapad_audit
        BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    `,
  },
];

export function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
  const done = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

const AUDIT_BODY = (e) => {
  const { prev, hash, ...body } = e;
  return body;
};

export class Store {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    migrate(this.db);
    const defaults = EMPTY();
    this.data = defaults;
    const rows = this.db.prepare('SELECT key, value FROM nirapad_state').all();
    for (const r of rows) this.data[r.key] = JSON.parse(r.value);
    this.data.audit = this.db.prepare('SELECT body, prev, hash FROM nirapad_audit ORDER BY id').all().map((r) => ({ ...JSON.parse(r.body), prev: r.prev, hash: r.hash }));
    // Collections added after a database was created start empty.
    for (const [k, v] of Object.entries(defaults)) if (!(k in this.data)) this.data[k] = v;
    this.persisted = {};
    for (const k of persistedKeys(this.data)) this.persisted[k] = JSON.stringify(this.data[k]);
    this.persistedAudit = this.data.audit.length;
  }

  /** Writes every changed collection and every new audit entry in one transaction. Throws on failure; nothing partial is kept. */
  save() {
    const upsert = this.db.prepare('INSERT INTO nirapad_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const insertAudit = this.db.prepare('INSERT INTO nirapad_audit (id, body, prev, hash) VALUES (?, ?, ?, ?)');
    const changed = [];
    for (const k of persistedKeys(this.data)) {
      const json = JSON.stringify(this.data[k]);
      if (json !== this.persisted[k]) changed.push([k, json]);
    }
    const newAudit = this.data.audit.slice(this.persistedAudit);
    if (!changed.length && !newAudit.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [k, json] of changed) upsert.run(k, json);
      for (const e of newAudit) insertAudit.run(e.id, JSON.stringify(AUDIT_BODY(e)), e.prev, e.hash);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const [k, json] of changed) this.persisted[k] = json;
    this.persistedAudit = this.data.audit.length;
  }

  /** Append a hash-chained audit entry. Each hash covers the previous hash and the entry body. */
  audit(actor, action, detail = {}) {
    const a = this.data.audit;
    const prev = a.length ? a[a.length - 1].hash : 'GENESIS';
    const body = { id: a.length + 1, at: new Date().toISOString(), actor, action, detail };
    a.push({ ...body, prev, hash: sha256(prev + JSON.stringify(body)) });
  }

  verifyAudit() {
    let prev = 'GENESIS';
    for (const e of this.data.audit) {
      const { prev: p, hash, ...body } = e;
      if (p !== prev) return { ok: false, brokenAt: e.id, reason: 'chain link mismatch' };
      if (sha256(prev + JSON.stringify(body)) !== hash) return { ok: false, brokenAt: e.id, reason: 'entry altered' };
      prev = hash;
    }
    return { ok: true, entries: this.data.audit.length, head: prev };
  }

  /** A small summary of the chain (entry count and head hash) to keep somewhere the application cannot write. */
  auditCheckpoint() {
    const v = this.verifyAudit();
    if (!v.ok) return { ok: false, ...v };
    return { ok: true, entries: v.entries, head: v.head, at: new Date().toISOString() };
  }

  /** Verify the chain and that it still contains an earlier checkpoint. A plain chain check misses truncation (a shorter
   *  chain is still a valid chain) and a full rewrite by someone who recomputes every hash; both change the checkpointed head. */
  verifyAgainstCheckpoint(cp) {
    const v = this.verifyAudit();
    if (!v.ok) return v;
    if (!cp || !Number.isInteger(cp.entries) || cp.entries < 0 || typeof cp.head !== 'string') return { ok: false, reason: 'checkpoint is malformed' };
    if (cp.entries > v.entries) return { ok: false, reason: 'truncated: the chain is shorter than the checkpoint', entries: v.entries, checkpointEntries: cp.entries };
    const atCheckpoint = cp.entries === 0 ? 'GENESIS' : this.data.audit[cp.entries - 1].hash;
    if (atCheckpoint !== cp.head) return { ok: false, reason: 'history before the checkpoint was rewritten', checkpointEntries: cp.entries };
    return { ok: true, entries: v.entries, head: v.head, checkpointEntries: cp.entries };
  }

  /** Consistent copy of the whole database, safe while the server is running. */
  backupTo(target) {
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    if (fs.existsSync(target)) fs.rmSync(target);
    this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  }

  close() {
    this.db.close();
  }
}
