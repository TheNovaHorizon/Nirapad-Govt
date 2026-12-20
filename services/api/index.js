// NIRAPAD Phase 0 server. Node built-ins only (no runtime dependencies).
// Serves the control room and the admin dashboard, plus the JSON API they use.
// Phase 0: shadow mode. Nothing is dispatched externally.
import { createRateLimiter } from "./rate-limit.js";
import * as geoGuard from './geo-guard.js';
import { validateRecommendation, applyReview, citizenView, adminView, PRIORITY_THRESHOLD } from "./recommendations.js";
import { buildIdFor, shellFor, renderServiceWorker } from "./app-version.js";
import { createPasskeyService } from "./passkeys.js";
import { createOtpStore, normalisePhone, keyedHash, smsSenderFromEnv, OTP_TTL_MS } from "./otp.js";
import { createSocialService, PROVIDERS as SOCIAL_PROVIDERS } from "./social.js";
import { mailerFromEnv } from './mail.js';
const PROVIDERS_LABEL = Object.fromEntries(Object.entries(SOCIAL_PROVIDERS).map(([id, p]) => [id, p.label]));
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createMetrics } from './metrics.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as core from '../../packages/core/index.js';
import { Store, setRuntime } from './store.js';
import { NeonHttpClient, NeonStore } from './store-neon.js';
import { openPgStore, PgClient, provisionRuntimeRole, migratePg } from './store-pg.js';
import * as dashboards from './dashboards.js';
import * as jobs from './jobs.js';
import { safeCell } from './csv-safe.js';
import { hasReservedKey } from './safe-input.js';
import * as queue from './queue.js';
import { assertLeaseFence } from './lease.js';
import { riskActionFor, ALL_RISK_ACTIONS } from './action-risk.js';
import * as sharedLimit from './shared-limit.js';
import { pruneAttempts } from './shared-limit.js';
import * as ingestion from './ingestion.js';
import { r2FromEnv, R2Remote, presignPutHash } from './r2.js';
import { checkProduction } from './preflight.js';
import {
  can,
  hashPassword,
  verifyPassword,
  newToken,
  sha256,
  publicUser,
  permissionsFor,
  ROLES,
  ROLE_LABELS,
} from './auth.js';
import * as outbox from './outbox.js';
import { listContracts, contractFor, subsystemProducers } from './subsystem-contracts.js';
import {
  createChangeEngine,
  publicChange,
  ChangeError,
  RISK_CLASSES,
  APPROVAL_WINDOW_MS,
} from './change.js';
import { eligibleForPurge, applyPurge, policySummary, PURGEABLE_CLASSES } from './retention.js';

import { applySyncBatch, reviewSubmission, SyncError } from './field-sync.js';
import { runConnector, CONNECTORS } from './connectors/index.js';
import * as udbhav from './udbhav.js';
import * as killswitch from './killswitch.js';
import * as boundaries from './boundaries.js';
import * as accessibility from './accessibility.js';
import * as surface from './surface.js';
import * as floodModel from './flood-model.js';
import * as mfa from './mfa.js';
import * as apiContract from './api-contract.js';
import * as ops from './ops.js';
import { monitoredAreas, validateThresholds, THRESHOLD_KEYS } from './monitored.js';
import { activeFacilities } from './gamya.js';
import * as geography from './geography.js';
import * as schema from './schema.js';
import * as inputs from './inputs.js';
import * as workflow from './workflow.js';
import * as reports from './reports.js';
import * as recalc from './recalc.js';
import * as sankhnad from './sankhnad.js';
import { FsBlobStore, DurableBlobStore } from './blobstore.js';
import { villageProfile, aggregateFor } from './gramsuchna.js';
import { createAccessVerifier, AccessError } from './cloudflare-access.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
const WEB = path.join(ROOT, 'web');
const CFG = path.join(ROOT, 'config');
const SYN = path.join(ROOT, 'data', 'synthetic');
const SESSION_MS = 8 * 3600e3;
const MIN = 60e3;
const FIELD_PUBLIC_FILES = new Set(['/field/sw.js', '/field/manifest.webmanifest', '/field/icon.svg']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const httpErr = (s, m) => new HttpError(s, m);
const unavailable = (m, code) => Object.assign(httpErr(503, m), { code });
const reply = (body, opts = {}) => ({ __reply: true, body, ...opts });
const rawReply = (body, headers) => ({ __reply: true, raw: true, body, headers });
const withDetails = (err, details) => Object.assign(err, { details });
const etagOf = (obj) => '"' + crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 24) + '"';
const PRIVILEGED_ROLES = ['admin', 'alert_approver', 'data_steward', 'model_steward', 'geography_admin', 'domain_admin'];
// A domain administrator may create or change only these roles, and only inside its own district.
const DOMAIN_ASSIGNABLE = ['viewer', 'field_officer'];
// Account recovery windows: the emailed confirmation link, and the one-time completion link after approval.
const RECOVERY_REQUEST_MS = 30 * 60e3;
const RECOVERY_COMPLETE_MS = 60 * 60e3;

export function loadConfig() {
  const read = (p) => JSON.parse(fs.readFileSync(path.join(CFG, p), 'utf8'));
  return {
    levels: read('alert-protocol/levels.json'),
    flags: read('feature-flags/phase0.json'),
    weights: read('index-weights/v1.json'),
    sources: read('sources.json').sources,
  };
}

export function createApp(opts = {}) {
  const cfg = loadConfig();
  const dataFile = opts.dataFile ?? process.env.NIRAPAD_DATA_FILE ?? path.join(ROOT, '.data', 'nirapad.db');
  const store = opts.store ?? new Store(dataFile);
  if (opts.blobStore) setRuntime(store.data, 'blobs', opts.blobStore);
  else if (opts.blobDir && !store.data.blobs) setRuntime(store.data, 'blobs', new FsBlobStore(opts.blobDir));
  const log = opts.log ?? ((m) => console.log(m));
  const loginAttempts = new Map();
  // Secure cookies by default in production; explicit NIRAPAD_SECURE_COOKIE=0|1 overrides.
  const secureFlag = process.env.NIRAPAD_SECURE_COOKIE ?? (process.env.NODE_ENV === 'production' ? '1' : '0');
  // Per-client API budget per minute (spec §11). 0 disables; the default is generous for the control room's polling.
  const apiPerMinute = Number(process.env.NIRAPAD_API_RATE_LIMIT ?? 300);
  const apiLimiter = apiPerMinute > 0 ? createRateLimiter({ limit: apiPerMinute, windowMs: 60_000 }) : null;
  // One-time codes need a 32+ character key (NIRAPAD_OTP_KEY) and an SMS gateway; without both they stay off.
  const otpKey = process.env.NIRAPAD_OTP_KEY || '';
  const otpStore = otpKey.length >= 32 ? createOtpStore({ key: otpKey, clock: () => Date.now() }) : null;
  const smsSend = opts.smsSender ?? smsSenderFromEnv(process.env, opts.fetchImpl ?? fetch);
  const otpAvailable = Boolean(otpStore && smsSend);
  const otpLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60e3 });
  // Google and Facebook sign-in stay off unless enabled by configuration.
  const social = opts.social ?? createSocialService({ env: process.env, fetchImpl: opts.fetchImpl ?? fetch, clock: () => Date.now() });
  // Passkeys fail closed: they stay off until the relying-party id and the public origin are configured.
  const passkeys = createPasskeyService({ rpID: process.env.NIRAPAD_RP_ID, origin: process.env.NIRAPAD_PUBLIC_ORIGIN, rpName: 'NIRAPAD' });
  const passkeyLoginLimiter = createRateLimiter({ limit: 20, windowMs: 15 * 60e3 });
  const needPasskeys = () => { if (!passkeys.configured) throw unavailable('passkeys are not configured on this server', 'passkeys_unavailable'); };
  // Fingerprint of the served web files: names the service-worker caches and is reported by /api/health.
  const BUILD_ID = buildIdFor(WEB);
  // Verification mail goes through opts.mailer. With no transport configured nothing is sent and nothing is logged about the address.
  const mailerFromConfig = opts.mailer ?? mailerFromEnv(process.env, { log });
  const mailerConfigured = Boolean(mailerFromConfig);
  const mailer = mailerFromConfig ?? (async () => { log('[nirapad] verification email not sent: no mail transport is configured'); return false; });
  const citizenSignupLimiter = createRateLimiter({ limit: 5, windowMs: 3600e3 });
  const recLimiter = createRateLimiter({ limit: 20, windowMs: 3600e3 });
  // Behind Cloudflare every request shares the proxy's address. Trust CF-Connecting-IP only when explicitly enabled
  // (NIRAPAD_TRUST_PROXY=1), because Cloudflare overwrites that header; a direct client could otherwise forge it.
  // Without NIRAPAD_TRUST_PROXY the socket address is used, so a direct client cannot choose its address.
  // With it, the address comes from the proxy's header: CF-Connecting-IP only when NIRAPAD_TRUST_CLOUDFLARE=1
  // (Cloudflare overwrites it), otherwise the last X-Forwarded-For hop, which Caddy and Render append themselves.
  const trustProxy = process.env.NIRAPAD_TRUST_PROXY === '1';
  const trustCloudflare = process.env.NIRAPAD_TRUST_CLOUDFLARE === '1';
  const clientKey = (req) => {
    if (trustProxy) {
      const cf = trustCloudflare ? req.headers['cf-connecting-ip'] : null;
      if (cf) return String(cf).trim();
      const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((h) => h.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1];
    }
    return req.socket?.remoteAddress ?? 'unknown';
  };
  const secureCookie = secureFlag === '1' ? '; Secure' : '';
  const accessVerifier =
    opts.accessVerifier ??
    (process.env.NIRAPAD_ACCESS_TEAM && process.env.NIRAPAD_ACCESS_AUD
      ? createAccessVerifier({ team: process.env.NIRAPAD_ACCESS_TEAM, aud: process.env.NIRAPAD_ACCESS_AUD })
      : null);

  // ---------- helpers ----------
  const now = () => new Date().toISOString();
  const unitCfg = (u) => ({
    thresholds: u.thresholds ?? cfg.levels.defaultThresholds,
    hysteresisM: cfg.levels.hysteresisM,
    dwellUpMinutes: cfg.levels.dwellUpMinutes,
    dwellDownMinutes: cfg.levels.dwellDownMinutes,
  });
  const inScope = (user, unit) => user.geoScope === '*' || user.geoScope === unit.district;
  const addUser = ({ email, name, role, geoScope, password }, actor) => {
    if (!ROLES[role]) throw httpErr(400, `unknown role "${role}"`);
    const em = String(email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw httpErr(400, 'valid email required');
    if (store.data.users.some((u) => u.email === em)) throw httpErr(409, 'email already registered');
    if (String(password || '').length < 12) throw httpErr(400, 'password must be at least 12 characters');
    const u = {
      id: 'u-' + crypto.randomBytes(6).toString('hex'),
      email: em,
      name: String(name || em).slice(0, 120),
      role,
      geoScope: geoScope || '*',
      active: true,
      passwordHash: hashPassword(password),
      createdAt: now(),
      lastLoginAt: null,
    };
    store.data.users.push(u);
    store.audit(actor, 'user.create', { email: em, role, geoScope: u.geoScope });
    return u;
  };

  function currentUser(req) {
    if (req.accessEmail) {
      const byAccess = store.data.users.find((x) => x.email === req.accessEmail && x.active);
      return byAccess ? publicUser(byAccess) : null;
    }
    const m = /(?:^|;\s*)nirapad_session=([^;]+)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const hash = sha256(m[1]);
    const s = store.data.sessions.find((x) => x.hash === hash && Date.parse(x.expires) > Date.now());
    if (!s) return null;
    const u = store.data.users.find((x) => x.id === s.userId && x.active);
    if (u) req.session = s;
    return u ? publicUser(u) : null;
  }

  function quarantineRow(upload, kind, row, reasons) {
    const { _line, ...clean } = row;
    store.data.quarantine.push({
      id: 'q-' + (store.data.quarantine.length + 1),
      uploadId: upload.id,
      kind,
      line: _line,
      reason: reasons.join('; '),
      guard: reasons.some((r) => r.includes('Phase 0 guard')),
      row: clean,
      at: now(),
      resolved: false,
    });
    upload.quarantined++;
  }

  /** Parses and stores a CSV dataset. Invalid rows are quarantined with reasons, never dropped. */
  function ingest(kind, text, actor, filename = 'upload.csv') {
    // Returns { upload, undo }. The undo record lets a later rollback restore exactly what this upload changed.
    if (!core.UPLOAD_KINDS.includes(kind)) throw httpErr(400, `kind must be ${core.UPLOAD_KINDS.join(', ')}`);
    if (typeof text !== 'string' || !text.trim()) throw httpErr(400, 'csv is empty');
    if (text.length > core.UPLOAD_MAX_BYTES) throw httpErr(413, 'csv exceeds 5 MB; split the file');
    const { headers, rows } = core.parseCsv(text);
    const miss = core.missingColumns(kind, headers);
    if (miss.length) throw httpErr(400, `missing columns: ${miss.join(', ')}`);
    const upload = {
      id: 'up-' + (store.data.uploads.length + 1),
      kind,
      filename: String(filename).slice(0, 120),
      sha256: sha256(text),
      at: now(),
      by: actor,
      rows: rows.length,
      accepted: 0,
      replaced: 0,
      quarantined: 0,
    };

    // Readings, components and warnings may refer only to units that already exist.
    const results = core.checkRows(kind, rows, new Set(Object.keys(store.data.units)));
    const readIdx = new Map(store.data.readings.map((x, i) => [x.unit_id + '|' + x.observed_at, i]));
    const undo = [];
    for (const r of results) {
      if (!r.ok) quarantineRow(upload, kind, r.row, r.errors);
      else if (kind === 'units') {
        const { _line, ...value } = r.value;
        undo.push({ coll: 'units', key: value.unit_id, before: store.data.units[value.unit_id] ?? null });
        store.data.units[value.unit_id] = { ...value, uploadId: upload.id, updatedAt: now() };
        upload.accepted++;
      } else if (kind === 'readings') {
        const key = r.value.unit_id + '|' + r.value.observed_at;
        const rec = { ...r.value, uploadId: upload.id };
        const match = { unit_id: rec.unit_id, observed_at: rec.observed_at };
        if (readIdx.has(key)) {
          undo.push({ coll: 'readings', op: 'replace', match, before: store.data.readings[readIdx.get(key)] });
          store.data.readings[readIdx.get(key)] = rec;
          upload.replaced++;
        } else {
          undo.push({ coll: 'readings', op: 'push', match });
          readIdx.set(key, store.data.readings.push(rec) - 1);
          upload.accepted++;
        }
      } else if (kind === 'warnings') {
        const rec = { ...r.value, uploadId: upload.id };
        const i = store.data.warnings.findIndex((w) => w.unit_id === rec.unit_id && w.issued_at === rec.issued_at);
        const match = { unit_id: rec.unit_id, issued_at: rec.issued_at };
        if (i >= 0) {
          undo.push({ coll: 'warnings', op: 'replace', match, before: store.data.warnings[i] });
          store.data.warnings[i] = rec;
          upload.replaced++;
        } else {
          undo.push({ coll: 'warnings', op: 'push', match });
          store.data.warnings.push(rec);
          upload.accepted++;
        }
      } else if (kind === 'components') {
        const rec = { ...r.value, uploadId: upload.id, uploadedAt: now() };
        const i = store.data.components.findIndex(
          (c) => c.unit_id === rec.unit_id && c.component === rec.component && c.data_date === rec.data_date,
        );
        const match = { unit_id: rec.unit_id, component: rec.component, data_date: rec.data_date };
        if (i >= 0) {
          undo.push({ coll: 'components', op: 'replace', match, before: store.data.components[i] });
          store.data.components[i] = rec;
          upload.replaced++;
        } else {
          undo.push({ coll: 'components', op: 'push', match });
          store.data.components.push(rec);
          upload.accepted++;
        }
      }
    }

    store.data.uploads.push(upload);
    store.audit(actor, 'data.upload', { id: upload.id, kind, filename: upload.filename, sha256: upload.sha256, accepted: upload.accepted, quarantined: upload.quarantined });
    return { upload, undo };
  }

  /** Reverses one upload using its undo record. Only valid for the most recent upload in its kind (enforced by the change engine). */
  function revertIngest(uploadId, undo) {
    const matches = (x, m) => Object.entries(m).every(([k, v]) => x[k] === v);
    for (const op of undo.slice().reverse()) {
      if (op.coll === 'units') {
        if (op.before) store.data.units[op.key] = op.before;
        else delete store.data.units[op.key];
        continue;
      }
      const arr = store.data[op.coll];
      const i = arr.findIndex((x) => x.uploadId === uploadId && matches(x, op.match));
      if (op.op === 'push') {
        if (i >= 0) arr.splice(i, 1);
      } else if (i >= 0) {
        arr[i] = op.before;
      }
    }
    store.data.quarantine = store.data.quarantine.filter((q) => q.uploadId !== uploadId);
    const up = store.data.uploads.find((u) => u.id === uploadId);
    if (up) up.rolledBack = true;
  }

  /** Recomputes every reach's state and the shadow alert log from stored readings. Deterministic. */
  function evaluateAll(actor, { audit = true } = {}) {
    const stamp = now();
    const byUnit = new Map();
    for (const r of store.data.readings) {
      if (!byUnit.has(r.unit_id)) byUnit.set(r.unit_id, []);
      byUnit.get(r.unit_id).push(r);
    }
    const transitions = [];
    const states = {};
    for (const u of Object.values(store.data.units)) {
      if (u.kind !== 'reach') continue;
      const series = (byUnit.get(u.unit_id) ?? []).slice().sort((a, b) => (a.observed_at < b.observed_at ? -1 : a.observed_at > b.observed_at ? 1 : 0));
      const res = core.runSeries(u.unit_id, series, unitCfg(u));
      transitions.push(...res.transitions);
      const withStage = series.filter((r) => r.stage_m != null);
      const last = withStage.at(-1);
      states[u.unit_id] = {
        level: res.finalState.level,
        stage_m: last?.stage_m ?? null,
        observedAt: series.at(-1)?.observed_at ?? null,
        thresholds: unitCfg(u).thresholds,
        staleSteps: res.staleSteps,
        evaluatedAt: stamp,
      };
    }
    store.data.transitions = transitions;
    store.data.unitState = states;
    for (const t of transitions) {
      if (t.to === 'NORMAL' || store.data.alerts[t.id]) continue;
      const unit = store.data.units[t.unitId];
      const needsApproval = !!cfg.levels.approvals[t.to];
      store.data.alerts[t.id] = {
        id: t.id,
        unitId: t.unitId,
        unitName: unit.name,
        district: unit.district,
        level: t.to,
        at: t.at,
        stage_m: t.stage,
        mode: 'shadow',
        status: needsApproval ? 'pending_approval' : 'shadow_logged',
        channelsPlanned: cfg.levels.channels[t.to] ?? [],
        cap: core.buildCap({ transition: t, unit, templates: cfg.levels.templates, lang: 'en', shadow: true }),
        capHi: core.buildCap({ transition: t, unit, templates: cfg.levels.templates, lang: 'hi', shadow: true }),
        decision: null,
        acknowledgements: [],
        createdAt: stamp,
      };
    }
    store.data.lastEvaluatedAt = stamp;
    if (audit) store.audit(actor, 'evaluate', { reaches: Object.keys(states).length, transitions: transitions.length });
    return { reaches: Object.keys(states).length, transitions: transitions.length, alerts: Object.keys(store.data.alerts).length };
  }

  function freshness(unitId) {
    const st = store.data.unitState[unitId];
    if (!st?.observedAt) return { stale: true, ageMinutes: null, observedAt: null };
    const age = Math.round((Date.now() - Date.parse(st.observedAt)) / MIN);
    return { stale: age > cfg.levels.freshnessMinutes, ageMinutes: age, observedAt: st.observedAt };
  }

  function indexFor(unitId) {
    const best = {};
    for (const c of store.data.components) {
      if (c.unit_id !== unitId) continue;
      const cur = best[c.component];
      if (!cur || c.data_date >= cur.data_date) best[c.component] = c;
    }
    const values = {};
    for (const [k, v] of Object.entries(best)) values[k] = v.value;
    const result = core.computeIndex(values, store.data.weights.active);
    return {
      ...result,
      components: core.COMPONENTS.map((k) => {
        const c = best[k];
        return c
          ? { component: k, value: c.value, inverted: core.INVERTED.has(k), source: c.source, data_date: c.data_date, data_class: c.data_class, upload_id: c.uploadId }
          : { component: k, value: null, missing: true };
      }),
    };
  }

  function unitSummary(u) {
    const st = store.data.unitState[u.unit_id];
    return {
      unit_id: u.unit_id,
      name: u.name,
      kind: u.kind,
      district: u.district,
      thresholds: u.thresholds ?? (u.kind === 'reach' ? cfg.levels.defaultThresholds : null),
      lat: u.lat ?? null,
      lon: u.lon ?? null,
      level: st?.level ?? (u.kind === 'reach' ? 'NORMAL' : null),
      stage_m: st?.stage_m ?? null,
      freshness: freshness(u.unit_id),
      index: (({ status, value, coverage, missing }) => ({ status, value, coverage, missing }))(indexFor(u.unit_id)),
    };
  }

  function bootstrap() {
    if (!store.data.weights.active) {
      store.data.weights.active = { ...cfg.weights, activatedAt: now(), approvedBy: 'system:seed' };
    }
    if (!store.data.users.length) {
      const email = opts.adminEmail ?? process.env.NIRAPAD_ADMIN_EMAIL ?? 'admin@nirapad.local';
      const generated = !(opts.adminPassword ?? process.env.NIRAPAD_ADMIN_PASSWORD);
      const pw = opts.adminPassword ?? process.env.NIRAPAD_ADMIN_PASSWORD ?? crypto.randomBytes(12).toString('base64url');
      addUser({ email, name: 'Initial administrator', role: 'admin', geoScope: '*', password: pw }, 'system:bootstrap');
      if (process.env.NODE_ENV === 'production') store.data.users.find((u) => u.email === email).mustRotatePassword = true;
      if (generated) log(`[nirapad] initial admin ${email}; password (shown once): ${pw}`);
    }
    // Second initial administrator (decision 11). Created only from configuration, never by a user action, because a
    // two-approver rule cannot be met by one person.
    // Idempotent: a restart finds the account and leaves it alone, so credentials are never overwritten. A conflicting account
    // (same email, but not an active administrator) stops start-up rather than being silently reused.
    const admin2 = String(opts.admin2Email ?? process.env.NIRAPAD_ADMIN2_EMAIL ?? '').trim().toLowerCase();
    if (admin2) {
      const existing = store.data.users.find((u) => u.email === admin2);
      if (existing) {
        if (existing.role !== 'admin' || !existing.active) {
          throw new Error('NIRAPAD_ADMIN2_EMAIL belongs to an existing account that is not an active administrator; resolve it manually');
        }
      } else {
        const pw2 = opts.admin2Password ?? process.env.NIRAPAD_ADMIN2_PASSWORD ?? '';
        if (pw2.length < 12) throw new Error('NIRAPAD_ADMIN2_PASSWORD (at least 12 characters) is required with NIRAPAD_ADMIN2_EMAIL');
        addUser({ email: admin2, name: 'Second initial administrator', role: 'admin', geoScope: '*', password: pw2 }, 'system:bootstrap');
        // Production bootstrap credentials are one-time: the holder must change them before anything else (decision 9).
        if (process.env.NODE_ENV === 'production') store.data.users.find((u) => u.email === admin2).mustRotatePassword = true;
      }
    }
    if (store.data.users.filter((u) => u.role === 'admin' && u.active).length < 2) {
      log('[nirapad] fewer than two active administrators: set NIRAPAD_ADMIN2_EMAIL and NIRAPAD_ADMIN2_PASSWORD so that two-person approval can work');
    }
    // Demonstration data is loaded only outside production, or in production when explicitly requested (defect H3).
    const seedDemo = opts.seedDemo ?? (process.env.NODE_ENV !== 'production' || process.env.NIRAPAD_SEED_DEMO === '1');
    if (!Object.keys(store.data.units).length && seedDemo) {
      for (const [kind, file] of [['units', 'units.csv'], ['components', 'components.csv'], ['readings', 'readings.csv']]) {
        ingest(kind, fs.readFileSync(path.join(SYN, file), 'utf8'), 'system:demo-seed', `synthetic/${file}`);
      }
      evaluateAll('system:demo-seed');
      log('[nirapad] loaded SYNTHETIC demo dataset (not real monitoring data)');
    }
    store.save();
  }
  bootstrap();

  // ---------- replay ----------
  function runReplay(event, actor) {
    if (!/^[a-z0-9-]{3,60}$/.test(event || '')) throw httpErr(400, 'invalid event name');
    const dir = path.join(SYN, 'replay', event);
    if (!fs.existsSync(dir)) throw httpErr(404, 'replay event not found');
    const readingsCsv = core.parseCsv(fs.readFileSync(path.join(dir, 'readings.csv'), 'utf8'));
    const warningsCsv = core.parseCsv(fs.readFileSync(path.join(dir, 'reference_warnings.csv'), 'utf8'));
    for (const r of [...readingsCsv.rows, ...warningsCsv.rows]) {
      if (r.data_class !== undefined) core.assertPhase0Class(r.data_class);
    }
    const series = readingsCsv.rows
      .map((r) => ({ observed_at: new Date(r.observed_at).toISOString(), stage_m: r.stage_m === '' ? null : Number(r.stage_m) }))
      .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1));
    const res = core.runSeries('replay-' + event, series, unitCfg({ thresholds: null }));
    const alerts = res.transitions.filter((t) => t.to === 'WARNING' || t.to === 'EMERGENCY').map((t) => ({ at: t.at }));
    const warnings = warningsCsv.rows.map((r) => ({ issued_at: new Date(r.issued_at).toISOString() }));
    const run = {
      id: 'rp-' + (store.data.replayRuns.length + 1),
      event,
      at: now(),
      by: actor,
      dataClass: 'synthetic',
      note: 'Compared against SYNTHETIC reference warnings. Real Phase 0 replay needs official records.',
      transitions: res.transitions.length,
      metrics: core.replayMetrics(alerts, warnings),
    };
    store.data.replayRuns.push(run);
    store.audit(actor, 'replay.run', { event, metrics: run.metrics });
    return run;
  }

  // ---------- change control (NIYANTRAN, architecture 17.2) ----------
  // Every configuration and data write below becomes a change request. Direct writes that remain are
  // operational and audited: alert decisions, acknowledgements, evaluation, replays, quarantine release, feedback.
  // Every write goes through here. A request is saved even when the step that follows fails,
  // so an approval that expired or a rejected apply is still on record.
  // Keeps a dataset version's workflow state in step with its publish change request (PDF section 5).
  // The change's own status decides the move; a move the workflow refuses is an error, not a silent skip.
  const syncVersionWorkflow = (change) => {
    if (!change || change.type !== 'dataset.publish' || !change.payload?.versionId) return;
    const v = udbhav.findVersion(store.data, change.payload.versionId);
    if (!v) return;
    const at = new Date().toISOString();
    const by = change.requestedBy ?? null;
    const now = workflow.currentState(v);
    const target = {
      submitted: ['ready_for_review', 'quarantined'],
      approved: ['submitted'],
      rejected: ['submitted'],
      withdrawn: ['ready_for_review', 'quarantined', 'submitted'],
    }[change.status];
    if (!target || !target.includes(now)) return;
    workflow.move(v, change.status, { at, by, reason: `change ${change.id} ${change.status}` });
  };

  const changeRoute = (fn) => (args) => {
    try {
      const out = fn(args);
      if (out && out.change) syncVersionWorkflow(out.change);
      return out;
    } finally {
      store.save();
    }
  };

  const normEmail = (e) => String(e || '').trim().toLowerCase();
  const userById = (id) => store.data.users.find((x) => x.id === id);
  const activeAdmins = () => store.data.users.filter((x) => x.role === 'admin' && x.active).length;

  // Field correction fields a steward may apply to governed unit data (architecture 8.3, 17.1). Nothing else.
  const FIELD_CORRECTABLE = ['name', 'population', 'lat', 'lon'];
  const CONNECTOR_IDS = Object.keys(CONNECTORS);
  const unitIdSet = () => new Set(Object.keys(store.data.units));
  const findSubmission = (id) => (store.data.fieldSubmissions ?? []).find((s) => s.id === id);
  const correctionFields = (sub) => {
    const src = sub?.payload ?? {};
    const out = {};
    for (const k of FIELD_CORRECTABLE) {
      if (src[k] === undefined || src[k] === '') continue;
      out[k] = k === 'name' ? String(src[k]) : Number(src[k]);
    }
    return out;
  };

  const actions = {
    'dataset.rollback': {
      title: 'Roll a dataset back to an earlier version',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium: changes which governed version consumers see',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: false,
      scope: (p) => ['dataset:' + p.datasetId],
      validate: (p) => {
        if (!store.data.datasets[p.datasetId]) return ['no such dataset'];
        const target = store.data.datasetVersions.find((v) => v.datasetId === p.datasetId && v.number === Number(p.number));
        if (!target) return [`no version ${p.number} for ${p.datasetId}`];
        if (target.status === 'pending') return ['a pending version cannot be a rollback target'];
        return [];
      },
      preview: (p) => ({ datasetId: p.datasetId, toVersion: Number(p.number), currentVersion: store.data.datasets[p.datasetId]?.currentVersion ?? null }),
      prepare: (p) => ({ datasetId: p.datasetId, number: Number(p.number) }),
      redact: (p) => p,
      apply: (cr) => {
        const before = udbhav.snapshotDataset(store.data, cr.payload.datasetId);
        udbhav.rollbackTo(store.data, cr.payload.datasetId, cr.payload.number, new Date().toISOString());
        recalc.recomputeForActive(store.data, cr.payload.datasetId);
        return { before };
      },
      revert: (cr) => {
        udbhav.restoreDataset(store.data, cr.payload.datasetId, cr.undo.before);
        recalc.recomputeForActive(store.data, cr.payload.datasetId);
      },
      verify: (cr) => {
        const ok = udbhav.activeVersion(store.data, cr.payload.datasetId)?.number === cr.payload.number;
        return { ok, detail: ok ? 'target version is current' : 'target version is not current' };
      },
    },

    'dataset.register': {
      title: 'Register a dataset from a schema version',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium: creates a dataset whose uploads will be checked against this schema version',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: false,
      scope: (p) => ['schema:' + (p?.schemaId ?? 'unknown')],
      validate: (p) => {
        const latest = schema.latest(store.data.schemas ?? {}, p.schemaId);
        if (!latest) return ['schema not found'];
        try {
          const spec = schema.toStorageSpec(latest.definition);
          if (store.data.datasets[spec.id]) return [`dataset "${spec.id}" is already registered`];
          return [];
        } catch (err) {
          return [err.message];
        }
      },
      preview: (p) => {
        const latest = schema.latest(store.data.schemas ?? {}, p.schemaId);
        return latest ? { datasetId: latest.definition.id, schemaVersion: latest.number, fields: latest.definition.fields.map((f) => f.name) } : {};
      },
      prepare: (p) => {
        const latest = schema.latest(store.data.schemas ?? {}, p.schemaId);
        return { schemaId: p.schemaId, schemaVersion: latest?.number ?? null, definition: latest ? JSON.parse(JSON.stringify(latest.definition)) : null };
      },
      redact: (p) => p,
      apply: (cr) => {
        const spec = schema.toStorageSpec(cr.payload.definition);
        const { checkRow, ...registrable } = spec;
        const ds = udbhav.registerDataset(store.data, { ...registrable, schemaVersion: cr.payload.schemaVersion, schemaDefinition: cr.payload.definition }, cr.requestedBy ?? null);
        cr.undo = { datasetId: ds.id };
        return { datasetId: ds.id, schemaVersion: cr.payload.schemaVersion };
      },
      revert: (cr) => {
        if (cr.undo?.datasetId && store.data.datasets[cr.undo.datasetId]) {
          if (store.data.datasetVersions.some((v) => v.datasetId === cr.undo.datasetId)) throw new Error('dataset already has uploads; it cannot be unregistered');
          delete store.data.datasets[cr.undo.datasetId];
        }
      },
      verify: (cr) => {
        const ok = !!store.data.datasets[cr.undo?.datasetId];
        return { ok, detail: ok ? 'dataset is registered' : 'dataset is missing' };
      },
    },

    'schema.define': {
      title: 'Define or change a data schema',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium: a new schema version changes how uploads of this dataset are checked; existing versions keep their own schema',
      approverRoles: ['schema_steward'],
      roleDiversity: false,
      scope: (p) => ['schema:' + (p?.definition?.id ?? 'unknown')],
      validate: (p) => {
        try {
          schema.validateDefinition(p.definition);
          return [];
        } catch (err) {
          return [err.message];
        }
      },
      preview: (p) => ({ id: p.definition?.id, name: p.definition?.name, fields: (p.definition?.fields ?? []).map((f) => f.name), previousVersion: schema.latest(store.data.schemas, p.definition?.id)?.number ?? null }),
      prepare: (p) => ({ definition: JSON.parse(JSON.stringify(p.definition)) }),
      redact: (p) => p,
      apply: (cr) => {
        const v = schema.addVersion(store.data.schemas, cr.payload.definition, cr.requestedBy ?? null, new Date().toISOString());
        cr.undo = { schemaId: cr.payload.definition.id, version: v.number };
        return { schemaId: cr.payload.definition.id, version: v.number };
      },
      revert: (cr) => {
        const e = store.data.schemas[cr.undo.schemaId];
        if (e && e.versions.length === cr.undo.version) e.versions.pop();
        if (e && !e.versions.length) delete store.data.schemas[cr.undo.schemaId];
      },
      verify: (cr) => {
        const ok = schema.latest(store.data.schemas, cr.undo.schemaId)?.number >= cr.undo.version;
        return { ok, detail: ok ? 'schema version is recorded' : 'schema version is missing' };
      },
    },

    'geography.migrate': {
      title: 'Migrate monitored units into the administrative hierarchy',
      perm: 'geography:manage',
      risk: 'medium',
      riskNote: 'medium: creates the hierarchy that scope checks and reports will use; codes are local until official tables are loaded',
      approverRoles: ['geography_admin', 'data_steward', 'admin'],
      roleDiversity: false,
      scope: () => ['geography'],
      validate: () => {
        const plan = geography.planUnitMigration(store.data.units);
        if (!plan.records.length) return ['no administrative units to migrate'];
        const clash = plan.records.find((r) => geoOf().units[r.id]);
        if (clash) return [`unit ${clash.id} is already in the hierarchy; the migration runs once`];
        return [];
      },
      preview: () => {
        const plan = geography.planUnitMigration(store.data.units);
        return { toAdd: plan.records.length, skipped: plan.skipped };
      },
      prepare: () => ({}),
      redact: (p) => p,
      apply: (cr) => {
        const plan = geography.planUnitMigration(store.data.units);
        try {
          const ids = geography.applyUnitMigration(store.data, plan.records, null);
          cr.undo = { ids };
          return { added: ids.length, skipped: plan.skipped.length };
        } catch (err) {
          for (const id of err.addedBeforeFailure ?? []) delete geoOf().units[id];
          throw err;
        }
      },
      revert: (cr) => {
        const ids = cr.undo?.ids ?? [];
        const g = geoOf();
        for (const id of [...ids].reverse()) {
          if (Object.values(g.units).some((u) => u.parentId === id && !ids.includes(u.id))) {
            throw new Error('migrated unit has later children; retire or move them first');
          }
          delete g.units[id];
        }
      },
      verify: (cr) => {
        const ids = cr.undo?.ids ?? [];
        const ok = ids.length > 0 && ids.every((id) => !!geoOf().units[id]);
        return { ok, detail: ok ? 'all planned units are in the hierarchy' : 'some migrated units are missing' };
      },
    },

    'unit.thresholds.set': {
      title: 'Change monitored-area thresholds',
      perm: 'config:manage',
      risk: 'high',
      riskNote: 'high: changes the stage levels that raise shadow alerts for a monitored reach',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['unit:' + (p.unit_id ?? 'unknown')],
      validate: (p) => {
        const u = store.data.units[p.unit_id];
        const errs = [];
        if (!u) errs.push('monitored unit does not exist');
        else if (u.kind !== 'reach') errs.push('only monitored reaches have thresholds');
        return [...errs, ...validateThresholds(p.thresholds)];
      },
      preview: (p) => {
        const u = store.data.units[p.unit_id];
        return { unit_id: p.unit_id, name: u?.name ?? null, before: u?.thresholds ?? cfg.levels.defaultThresholds, after: p.thresholds };
      },
      prepare: (p) => ({ unit_id: p.unit_id, thresholds: { WATCH: p.thresholds.WATCH, WARNING: p.thresholds.WARNING, EMERGENCY: p.thresholds.EMERGENCY } }),
      redact: (p) => p,
      apply: (cr) => {
        const u = store.data.units[cr.payload.unit_id];
        if (!u) throw new Error('monitored unit does not exist');
        cr.undo = { unitId: u.unit_id, before: u.thresholds ?? null };
        u.thresholds = { ...cr.payload.thresholds };
        u.updatedAt = now();
        return { unitId: u.unit_id };
      },
      revert: (cr) => {
        const u = store.data.units[cr.undo?.unitId];
        if (!u) return;
        if (cr.undo.before) u.thresholds = cr.undo.before;
        else delete u.thresholds;
        u.updatedAt = now();
      },
      verify: (cr) => {
        const u = store.data.units[cr.payload.unit_id];
        const t = cr.payload.thresholds;
        const ok = !!u && THRESHOLD_KEYS.every((k) => u.thresholds?.[k] === t[k]);
        return { ok, detail: ok ? 'thresholds match the approved values' : 'thresholds do not match the approved values' };
      },
    },

    'geography.boundary.set': {
      title: 'Set a unit boundary (new version)',
      perm: 'geography:manage',
      risk: 'high',
      riskNote: 'high: changes the area a unit covers; point lookups and later analysis use it',
      approverRoles: ['geography_admin', 'data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['geography:' + (p.unit_id ?? 'unknown')],
      validate: (p) => {
        const errs = [];
        if (!store.data.geography?.units?.[p.unit_id]) errs.push('unit is not in the hierarchy');
        errs.push(...boundaries.validateGeometry(p.geometry, p.crs ?? boundaries.CRS));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(p.validFrom ?? ''))) errs.push('validFrom must be YYYY-MM-DD');
        if (!p.source || !String(p.source).trim()) errs.push('a source is required');
        return errs;
      },
      preview: (p) => ({
        unit_id: p.unit_id, validFrom: p.validFrom, source: p.source, crs: p.crs ?? boundaries.CRS,
        polygons: boundaries.polygonsOf(p.geometry).length, bbox: boundaries.bboxOf(p.geometry),
      }),
      prepare: (p) => ({ unit_id: p.unit_id, geometry: p.geometry, crs: p.crs ?? boundaries.CRS, validFrom: p.validFrom, source: String(p.source).trim(), licence: p.licence ?? null }),
      redact: (p) => p,
      apply: (cr) => {
        const v = boundaries.setBoundary(store.data, cr.payload.unit_id, cr.payload, cr.requestedBy);
        cr.undo = { unitId: cr.payload.unit_id, version: v.version };
        return { unitId: cr.payload.unit_id, version: v.version };
      },
      revert: (cr) => {
        const hist = store.data.geography?.boundaries?.[cr.undo?.unitId];
        if (!hist) return;
        const i = hist.findIndex((b) => b.version === cr.undo.version);
        if (i < 0) return;
        hist.splice(i, 1);
        const prev = hist[hist.length - 1];
        if (prev) prev.validTo = null;
      },
      verify: (cr) => {
        const hist = store.data.geography?.boundaries?.[cr.undo?.unitId] ?? [];
        const ok = hist.some((b) => b.version === cr.undo?.version);
        return { ok, detail: ok ? 'boundary version is recorded' : 'boundary version is missing' };
      },
    },

    'roadnetwork.set': {
      title: 'Load a road network (new version)',
      perm: 'config:manage',
      risk: 'medium',
      riskNote: 'medium: replaces the network that travel-time access is computed on; the previous version is kept for rollback',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: false,
      scope: () => ['network:roads'],
      validate: (p) => {
        const errs = [];
        const { problems } = accessibility.validateNetwork({ nodes: p.nodes, edges: p.edges });
        errs.push(...problems);
        if (!p.source || !String(p.source).trim()) errs.push('a source is required');
        if (!p.licence || !String(p.licence).trim()) errs.push('a licence is required; confirm it before first use');
        return errs;
      },
      preview: (p) => {
        const { defaultSpeedEdges } = accessibility.validateNetwork({ nodes: p.nodes ?? [], edges: p.edges ?? [] });
        return { nodes: p.nodes?.length ?? 0, edges: p.edges?.length ?? 0, source: p.source, licence: p.licence, asOf: p.asOf ?? null, edgesWithDefaultSpeed: defaultSpeedEdges };
      },
      prepare: (p) => ({ nodes: p.nodes, edges: p.edges, source: String(p.source).trim(), licence: String(p.licence).trim(), asOf: p.asOf ?? null }),
      redact: (p) => p,
      apply: (cr) => {
        const r = accessibility.setNetwork(store.data, cr.payload, cr.requestedBy);
        cr.undo = { previous: r.previous };
        return { version: r.version };
      },
      revert: (cr) => {
        if (cr.undo?.previous) store.data.roadNetwork = cr.undo.previous;
        else delete store.data.roadNetwork;
      },
      verify: (cr) => {
        const ok = store.data.roadNetwork?.source === cr.payload.source;
        return { ok, detail: ok ? 'network version is loaded' : 'network version is not loaded' };
      },
    },

    'flood.model.promote': {
      title: 'Promote a trained flood model',
      perm: 'model:promote',
      risk: 'high',
      riskNote: 'high: a promoted model produces the flood probability shown for the unit',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['unit:' + (p.unit_id ?? 'unknown')],
      validate: (p) => {
        const c = store.data.floodCandidates?.[p.unit_id];
        if (!c) return ['no trained candidate for this unit; train one first'];
        if (c.status !== 'trained') return [`the candidate is ${c.status}`];
        if (!c.promotable) return ['the candidate does not beat the baselines on the held-out record'];
        return [];
      },
      preview: (p) => {
        const c = store.data.floodCandidates?.[p.unit_id] ?? {};
        return { unit_id: p.unit_id, metrics: c.metrics ?? null, trainedAt: c.trainedAt ?? null, horizonHours: c.horizonHours ?? null, threshold: c.threshold ?? null };
      },
      prepare: (p) => ({ unit_id: p.unit_id }),
      redact: (p) => p,
      apply: (cr) => {
        const c = store.data.floodCandidates?.[cr.payload.unit_id];
        store.data.floodModels ??= {};
        cr.undo = { unitId: cr.payload.unit_id, previous: store.data.floodModels[cr.payload.unit_id] ?? null, trainedAt: c.trainedAt };
        store.data.floodModels[cr.payload.unit_id] = { ...c, promotedBy: cr.requestedBy, promotedAt: now() };
        return { unitId: cr.payload.unit_id };
      },
      revert: (cr) => {
        if (cr.undo?.previous) store.data.floodModels[cr.undo.unitId] = cr.undo.previous;
        else if (store.data.floodModels) delete store.data.floodModels[cr.undo?.unitId];
      },
      verify: (cr) => {
        const m = store.data.floodModels?.[cr.payload.unit_id];
        const ok = !!m && m.trainedAt === cr.undo?.trainedAt;
        return { ok, detail: ok ? 'promoted model matches the trained candidate' : 'promoted model does not match' };
      },
    },

    'geography.unit.add': {
      title: 'Add an administrative unit',
      perm: 'geography:manage',
      risk: 'medium',
      riskNote: 'medium: adds a geographic unit that data and scope checks will rely on',
      approverRoles: ['geography_admin', 'data_steward', 'admin'],
      roleDiversity: false,
      scope: () => ['geography'],
      validate: (p) => {
        try {
          geography.addUnit({ geography: structuredClone(geoOf()) }, p, null);
          return [];
        } catch (err) {
          return [err.message];
        }
      },
      preview: (p) => ({ hierarchy: p.hierarchy, level: p.level, name: p.name, code: p.code, codeSystem: p.codeSystem, parentId: p.parentId ?? null, validFrom: p.validFrom, validTo: p.validTo ?? null }),
      prepare: (p) => ({ ...p, id: p.id || globalThis.crypto.randomUUID(), parentId: p.parentId || null, validTo: p.validTo || null }),
      redact: (p) => p,
      apply: (cr) => {
        const unit = geography.addUnit(store.data, cr.payload, null);
        cr.undo = { unitId: unit.id };
        return { unitId: unit.id };
      },
      revert: (cr) => {
        const id = cr.undo?.unitId;
        if (!id) return;
        if (Object.values(geoOf().units).some((u) => u.parentId === id)) throw new Error('unit has children; retire or move them first');
        delete geoOf().units[id];
      },
      verify: (cr) => {
        const ok = !!geoOf().units[cr.payload.id];
        return { ok, detail: ok ? 'unit is in the hierarchy' : 'unit is missing' };
      },
    },

    'geography.unit.retire': {
      title: 'Retire an administrative unit from a date',
      perm: 'geography:manage',
      risk: 'high',
      riskNote: 'high: ends a unit; its history is kept but later uploads for it will be refused',
      approverRoles: ['geography_admin', 'data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['geography:' + (p.id ?? 'unknown')],
      validate: (p) => {
        try {
          geography.retireUnit({ geography: structuredClone(geoOf()) }, p.id, p.validTo);
          return [];
        } catch (err) {
          return [err.message];
        }
      },
      preview: (p) => ({ unitId: p.id, validTo: p.validTo, unitName: geoOf().units[p.id]?.name ?? null }),
      prepare: (p) => ({ id: p.id, validTo: p.validTo, previousValidTo: geoOf().units[p.id]?.validTo ?? null }),
      redact: (p) => p,
      apply: (cr) => {
        geography.retireUnit(store.data, cr.payload.id, cr.payload.validTo);
        cr.undo = { unitId: cr.payload.id, previousValidTo: cr.payload.previousValidTo };
      },
      revert: (cr) => {
        const u = geoOf().units[cr.undo.unitId];
        if (u) u.validTo = cr.undo.previousValidTo;
      },
      verify: (cr) => {
        const ok = geoOf().units[cr.payload.id]?.validTo === cr.payload.validTo;
        return { ok, detail: ok ? 'unit ends on the requested date' : 'unit end date differs' };
      },
    },

    'upload.review': {
      title: 'Review the quarantined rows of an upload version',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium: decides whether a partial upload may go forward; accepting it keeps every quarantined row on record',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: false,
      scope: (p) => ['dataset:' + (udbhav.findVersion(store.data, p.versionId)?.datasetId ?? 'unknown')],
      validate: (p) => {
        const v = udbhav.findVersion(store.data, p.versionId);
        if (!v) return ['upload version not found'];
        if (workflow.currentState(v) !== 'quarantined') return [`version is ${workflow.currentState(v)}; only a quarantined version can be reviewed`];
        if (!['accept_partial', 'reject'].includes(p.decision)) return ['decision must be accept_partial or reject'];
        return [];
      },
      preview: (p) => {
        const v = udbhav.findVersion(store.data, p.versionId);
        return v ? { versionId: v.id, accepted: v.acceptedCount, quarantined: v.quarantineCount, decision: p.decision, quarantineReasons: [...new Set(v.quarantine.flatMap((q) => q.reasons.map((r) => r.code)))] } : {};
      },
      prepare: (p) => ({ versionId: p.versionId, decision: p.decision }),
      redact: (p) => p,
      apply: (cr) => {
        const v = udbhav.findVersion(store.data, cr.payload.versionId);
        const at = new Date().toISOString();
        if (cr.payload.decision === 'accept_partial') {
          workflow.move(v, 'ready_for_review', { at, by: cr.requestedBy ?? null, reason: `quarantine reviewed: accepted as a labelled partial import (${v.quarantineCount} row(s) kept on record)` });
        } else {
          workflow.move(v, 'rejected', { at, by: cr.requestedBy ?? null, reason: 'quarantine reviewed: version rejected' });
        }
        cr.undo = { versionId: v.id };
        return { versionId: v.id, state: workflow.currentState(v) };
      },
      revert: (cr) => {
        const v = udbhav.findVersion(store.data, cr.undo.versionId);
        if (v && v.workflow.length > 1 && v.workflow.at(-1).state !== 'published') v.workflow.pop();
      },
      verify: (cr) => {
        const v = udbhav.findVersion(store.data, cr.payload.versionId);
        const want = cr.payload.decision === 'accept_partial' ? 'ready_for_review' : 'rejected';
        const ok = workflow.currentState(v) === want;
        return { ok, detail: ok ? `version is ${want}` : `version is ${workflow.currentState(v)}` };
      },
    },

    'dataset.publish': {
      title: 'Publish an approved dataset version',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium: makes a governed dataset version current for its consumers',
      approverRoles: ['data_reviewer'],
      roleDiversity: false,
      scope: (p) => ['dataset:' + (udbhav.findVersion(store.data, p.versionId)?.datasetId ?? 'unknown')],
      validate: (p) => {
        const v = udbhav.findVersion(store.data, p.versionId);
        if (!v) return ['dataset version not found'];
        if (v.status !== 'pending') return [`version is ${v.status}; only pending versions can be published`];
        if (!v.acceptedCount) return ['version has no accepted rows'];
        return [];
      },
      preview: (p) => {
        const v = udbhav.findVersion(store.data, p.versionId);
        return v ? { datasetId: v.datasetId, version: v.number, accepted: v.acceptedCount, quarantined: v.quarantineCount } : {};
      },
      prepare: (p) => ({ versionId: p.versionId, datasetId: udbhav.findVersion(store.data, p.versionId)?.datasetId ?? null }),
      redact: (p) => p,
      apply: (cr) => {
        const before = udbhav.snapshotDataset(store.data, cr.payload.datasetId);
        const at = new Date().toISOString();
        const r = udbhav.publishVersion(store.data, cr.payload.versionId, 'change:' + cr.id, at);
        // The publication is recorded as an outbox event before its consumers run; a failed run is retried, then dead-lettered.
        const d = outbox.emit(
          store.data,
          { type: 'dataset.version.published', key: `dataset.version.published#${r.event.datasetId}#${r.event.version}`, payload: r.event, at },
          (event) => recalc.runForPublished(store.data, event.payload, new Date().toISOString()).map((j) => ({ subsystem: j.subsystem, status: j.status })),
        );
        const jobs = Array.isArray(d.result) ? d.result : [];
        return { before, version: r.version.number, jobs, event: { id: d.event.id, status: d.event.status } };
      },
      revert: (cr) => {
        udbhav.restoreDataset(store.data, cr.payload.datasetId, cr.undo.before);
        recalc.recomputeForActive(store.data, cr.payload.datasetId);
      },
      verify: (cr) => {
        const ok = udbhav.activeVersion(store.data, cr.payload.datasetId)?.id === cr.payload.versionId;
        return { ok, detail: ok ? 'version is current' : 'version is not current' };
      },
    },

    'field.correction': {
      title: 'Field correction to a unit',
      perm: 'data:upload',
      risk: 'high',
      riskNote: 'high: changes governed unit data from a field report',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['unit:' + p.unitId],
      validate: (p) => {
        const sub = findSubmission(p.submissionId);
        if (!sub) return ['field submission not found'];
        const e = [];
        if (sub.status !== 'accepted') e.push('only an accepted field submission can be applied');
        if (sub.kind !== 'correction') e.push('submission is not a correction');
        if (sub.appliedChangeId) e.push('submission was already applied');
        if (sub.unitId !== p.unitId) e.push('unit does not match the submission');
        const unit = store.data.units[p.unitId];
        if (!unit) return [...e, 'unknown unit'];
        if ((unit.updatedAt ?? null) !== (sub.baseVersion ?? null)) {
          e.push('unit changed since the field worker saw it; it needs review as a conflict');
        }
        const fields = correctionFields(sub);
        if (!Object.keys(fields).length) e.push('the submission has no correctable fields');
        if ('name' in fields && (!fields.name.trim() || fields.name.length > 120)) e.push('name must be 1 to 120 characters');
        if ('population' in fields && !(fields.population >= 0)) e.push('population must be a non-negative number');
        if ('lat' in fields && !(Math.abs(fields.lat) <= 90)) e.push('lat must be between -90 and 90');
        if ('lon' in fields && !(Math.abs(fields.lon) <= 180)) e.push('lon must be between -180 and 180');
        return e;
      },
      preview: (p) => ({ unitId: p.unitId, fields: correctionFields(findSubmission(p.submissionId)) }),
      prepare: (p) => ({ submissionId: p.submissionId, unitId: p.unitId, fields: correctionFields(findSubmission(p.submissionId)) }),
      redact: (p) => p,
      apply: (cr) => {
        const unit = store.data.units[cr.payload.unitId];
        const before = { updatedAt: unit.updatedAt ?? null };
        for (const k of Object.keys(cr.payload.fields)) before[k] = unit[k] ?? null;
        Object.assign(unit, cr.payload.fields, { updatedAt: new Date().toISOString() });
        findSubmission(cr.payload.submissionId).appliedChangeId = cr.id;
        return { before, submissionId: cr.payload.submissionId };
      },
      revert: (cr) => {
        const unit = store.data.units[cr.payload.unitId];
        if (unit) Object.assign(unit, cr.undo.before);
        const sub = findSubmission(cr.payload.submissionId);
        if (sub) sub.appliedChangeId = null;
      },
      verify: (cr) => {
        const unit = store.data.units[cr.payload.unitId];
        const ok = !!unit && Object.entries(cr.payload.fields).every(([k, v]) => unit[k] === v);
        return { ok, detail: ok ? 'unit carries the corrected fields' : 'corrected fields not found on the unit' };
      },
    },

    'observation.ingest': {
      title: 'Public observations from a source connector',
      perm: 'data:upload',
      risk: 'medium',
      riskNote: 'medium',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: false,
      scope: (p) => ['obs:' + p.connectorId],
      validate: (p) => {
        if (!CONNECTOR_IDS.includes(p.connectorId)) return [`connectorId must be one of ${CONNECTOR_IDS.join(', ')}`];
        if (!p.csv || !String(p.csv).trim()) return ['csv is empty'];
        if (p.csv.length > core.UPLOAD_MAX_BYTES) return ['csv exceeds 5 MB; split the file'];
        try {
          const r = runConnector(p.connectorId, { csvText: p.csv, unitIds: unitIdSet(), retrievedAt: new Date().toISOString() });
          return r.accepted.length ? [] : ['no rows accepted by the connector'];
        } catch (err) {
          return [err.message];
        }
      },
      preview: (p) => {
        const r = runConnector(p.connectorId, { csvText: p.csv, unitIds: unitIdSet(), retrievedAt: new Date().toISOString() });
        return { connectorId: p.connectorId, accepted: r.accepted.length, rejected: r.rejected.length, problems: r.rejected.slice(0, 20) };
      },
      prepare: (p) => ({ connectorId: p.connectorId, filename: String(p.filename || 'observations.csv').slice(0, 120), csv: p.csv, sha256: sha256(p.csv) }),
      redact: (p) => ({ connectorId: p.connectorId, filename: p.filename, sha256: p.sha256, bytes: p.csv.length }),
      apply: (cr) => {
        const r = runConnector(cr.payload.connectorId, { csvText: cr.payload.csv, unitIds: unitIdSet(), retrievedAt: new Date().toISOString() });
        store.data.observations ??= [];
        r.accepted.forEach((rec, i) => store.data.observations.push({ ...rec, obsId: `${cr.id}#${i + 1}`, changeId: cr.id }));
        return { count: r.accepted.length };
      },
      revert: (cr) => {
        store.data.observations = (store.data.observations ?? []).filter((o) => o.changeId !== cr.id);
      },
      verify: (cr) => {
        const n = (store.data.observations ?? []).filter((o) => o.changeId === cr.id).length;
        return { ok: n === cr.undo.count, detail: `${n} observations stored for this change` };
      },
    },

    'data.ingest': {
      title: 'Dataset upload',
      perm: 'data:upload',
      risk: (p) => (p.kind === 'units' ? 'high' : 'medium'),
      riskNote: 'medium; high for units (they define monitored areas)',
      approverRoles: ['data_steward', 'admin'],
      roleDiversity: true,
      scope: (p) => ['data:' + p.kind],
      validate: (p) => {
        if (!core.UPLOAD_KINDS.includes(p.kind)) return [`kind must be ${core.UPLOAD_KINDS.join(', ')}`];
        if (!p.csv.trim()) return ['csv is empty'];
        if (p.csv.length > core.UPLOAD_MAX_BYTES) return ['csv exceeds 5 MB; split the file'];
        const miss = core.missingColumns(p.kind, core.parseCsv(p.csv).headers);
        return miss.length ? [`missing columns: ${miss.join(', ')}`] : [];
      },
      preview: (p) => {
        const { rows } = core.parseCsv(p.csv);
        const res = core.checkRows(p.kind, rows, new Set(Object.keys(store.data.units)));
        const bad = res.filter((r) => !r.ok);
        return {
          kind: p.kind,
          rows: rows.length,
          accepted: rows.length - bad.length,
          quarantined: bad.length,
          problems: bad.slice(0, 20).map((r) => ({ line: r.line, errors: r.errors })),
        };
      },
      prepare: (p) => ({ kind: p.kind, filename: String(p.filename || 'upload.csv').slice(0, 120), csv: p.csv, sha256: sha256(p.csv) }),
      redact: (p) => ({ kind: p.kind, filename: p.filename, sha256: p.sha256, bytes: p.csv.length }),
      apply: (cr, _ctx, actor) => {
        const { upload, undo } = ingest(cr.payload.kind, cr.payload.csv, actor, cr.payload.filename);
        upload.changeId = cr.id;
        evaluateAll(actor);
        return { uploadId: upload.id, ops: undo };
      },
      verify: (cr) => {
        const up = store.data.uploads.find((u) => u.id === cr.undo?.uploadId);
        const ok = !!up && up.accepted + up.replaced + up.quarantined === up.rows;
        return { ok, detail: up ? `${up.accepted} accepted, ${up.replaced} replaced, ${up.quarantined} quarantined of ${up.rows}` : 'upload record missing' };
      },
      revert: (cr, _ctx, actor) => {
        revertIngest(cr.undo.uploadId, cr.undo.ops);
        evaluateAll(actor);
      },
    },

    'weights.change': {
      title: 'Index weights change',
      perm: 'weights:propose',
      risk: 'high',
      riskNote: 'high',
      approverRoles: ['model_steward', 'admin'],
      roleDiversity: true,
      scope: () => ['weights'],
      validate: (p) => {
        const errs = core.validateWeights(p.weights);
        if (String(p.rationale || '').trim().length < 10) errs.push('rationale of at least 10 characters is required');
        return errs;
      },
      preview: (p) => ({ from: store.data.weights.active?.version ?? null, to: p.weights.version }),
      prepare: (p) => ({ weights: p.weights, rationale: String(p.rationale || '').trim().slice(0, 1000) }),
      redact: (p) => p,
      apply: (cr) => {
        const before = store.data.weights.active;
        store.data.weights.active = {
          ...cr.payload.weights,
          activatedAt: now(),
          approvedBy: cr.approvals.map((a) => a.by).join(', '),
          proposedBy: cr.requestedBy,
          changeId: cr.id,
        };
        return { before };
      },
      revert: (t) => {
        store.data.weights.active = t.undo.before;
      },
      verify: (cr) => ({ ok: store.data.weights.active?.changeId === cr.id, detail: 'active weights carry this change' }),
    },

    'retention.purge': {
      title: 'Purge expired operational records',
      perm: 'system:admin',
      risk: 'high',
      riskNote: 'high (irreversible: removes expired sessions, reviewed dead events and old jobs; never audit or dataset versions)',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: () => ['retention:operational'],
      validate: (p) => {
        const e = [];
        if (!Array.isArray(p.classes) || !p.classes.length) e.push('choose at least one class to purge');
        else for (const c of p.classes) if (!PURGEABLE_CLASSES.includes(c)) e.push(`"${c}" cannot be purged`);
        return e;
      },
      preview: (p) => ({ classes: Array.isArray(p.classes) ? [...new Set(p.classes)] : [], eligible: eligibleForPurge(store.data).counts }),
      prepare: (p) => ({ classes: [...new Set(p.classes)] }),
      apply: (cr) => ({ removed: applyPurge(store.data, cr.payload.classes) }),
      // Verified after apply: nothing eligible remains in the classes that were purged.
      verify: (cr) => {
        const left = eligibleForPurge(store.data).counts;
        const remaining = cr.payload.classes.filter((c) => left[c] > 0);
        return { ok: remaining.length === 0, detail: remaining.length ? `still eligible: ${remaining.join(', ')}` : 'no eligible records remain in the purged classes' };
      },
    },

    // Quarantine override (spec: fresh passkey, separate explicit authorisation, never imports or publishes).
    // Requires the quarantine:override permission (administrators only), two different approvers, and a fresh passkey
    // check both at submission and at each approval. Applying it records the decision on the quarantined row and
    // nothing else: accepted data, units, readings and published versions are not touched.
    'quarantine.override': {
      title: 'Record an override for a quarantined row (not imported)',
      perm: 'quarantine:override',
      risk: 'high',
      riskNote: 'high: a recorded override is a governance decision; the row is not imported or published',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['quarantine:' + String(p.quarantineId)],
      validate: (p) => {
        const e = [];
        const q = store.data.quarantine.find((x) => x.id === p.quarantineId);
        if (!q) e.push('quarantined row not found');
        else {
          if (q.guard) e.push('Phase 0 guard rejections cannot be overridden; the dataset class is not permitted in Phase 0');
          if (q.resolved) e.push('this row is already resolved');
          if (q.override) e.push('an override is already recorded for this row');
        }
        return e;
      },
      preview: (p) => {
        const q = store.data.quarantine.find((x) => x.id === p.quarantineId);
        return { quarantineId: p.quarantineId, kind: q?.kind ?? null, line: q?.line ?? null, reason: q?.reason ?? null, imports: false, publishes: false };
      },
      prepare: (p) => ({ quarantineId: String(p.quarantineId) }),
      apply: (cr) => {
        const q = store.data.quarantine.find((x) => x.id === cr.payload.quarantineId);
        if (!q) throw new ChangeError(404, 'quarantined row not found');
        q.override = { change: cr.id, requestedBy: cr.requestedBy, approvedBy: cr.approvals.map((a) => a.email ?? a.by ?? a), reason: cr.reason, at: now(), imported: false, published: false };
        store.audit(cr.requestedBy, 'quarantine.override_recorded', { id: q.id, change: cr.id, imported: false });
        return () => { delete q.override; };
      },
      verify: (cr) => {
        const q = store.data.quarantine.find((x) => x.id === cr.payload.quarantineId);
        const ok = !!q && !!q.override && q.override.imported === false && q.override.published === false;
        return { ok, detail: ok ? 'override recorded; nothing imported or published' : 'override record missing or not in the no-import state' };
      },
    },
    'user.passkey_reset': {
      title: 'Reset passkeys of an account',
      perm: 'users:manage',
      risk: 'high',
      riskNote: 'high (removes the account\'s sign-in devices and ends its sessions)',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['user:' + (store.data.users.find((u) => u.id === p.userId)?.email || String(p.userId))],
      validate: (p, actor) => {
        const e = [];
        const target = store.data.users.find((u) => u.id === p.userId);
        if (!target) e.push('user not found');
        else if (target.email === actor.email) e.push('an administrator cannot reset their own passkeys');
        return e;
      },
      preview: (p) => {
        const t = store.data.users.find((u) => u.id === p.userId);
        return { email: t?.email || null, passkeysToRemove: (t?.passkeys || []).length, sessionsToEnd: store.data.sessions.filter((x) => x.userId === p.userId).length };
      },
      prepare: (p) => ({ userId: String(p.userId) }),
      apply: (cr) => {
        const t = store.data.users.find((u) => u.id === cr.payload.userId);
        if (!t) throw new ChangeError(404, 'user not found');
        const removed = (t.passkeys || []).length;
        t.passkeys = [];
        const before = store.data.sessions.length;
        store.data.sessions = store.data.sessions.filter((x) => x.userId !== t.id);
        store.audit(cr.requestedBy, 'user.passkey_reset', { target: t.email, removed, sessionsEnded: before - store.data.sessions.length, change: cr.id });
        if (typeof mailer === 'function' && t.email && !t.email.endsWith('.invalid')) {
          Promise.resolve(mailer({ to: t.email, subject: 'NIRAPAD: your passkeys were reset', text: 'An administrator reset the passkeys on your account and ended your sessions. Sign in and add a passkey again. If this was not expected, contact your administrator.' })).catch(() => {});
        }
        return { removed };
      },
      verify: (cr) => {
        const t = store.data.users.find((u) => u.id === cr.payload.userId);
        const ok = !!t && (t.passkeys || []).length === 0;
        return { ok, detail: ok ? 'no passkeys remain on the account' : 'passkeys still present' };
      },
    },

    'account.recover': {
      title: 'Recover a locked-out account',
      perm: null, // raised by the account holder after confirming their email; see /api/auth/recover/*
      risk: 'high',
      riskNote: 'high (clears the password, two-step sign-in and passkeys of an account and ends its sessions)',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['user:' + (store.data.users.find((u) => u.id === p.userId)?.email || String(p.userId))],
      validate: (p) => (store.data.users.some((u) => u.id === p.userId) ? [] : ['user not found']),
      preview: (p) => {
        const t = store.data.users.find((u) => u.id === p.userId);
        return {
          email: t?.email || null,
          passkeysToRemove: (t?.passkeys || []).length,
          twoStepToReset: Boolean(t?.mfa),
          sessionsToEnd: store.data.sessions.filter((x) => x.userId === p.userId).length,
        };
      },
      prepare: (p) => ({ userId: String(p.userId) }),
      apply: (cr) => {
        const t = store.data.users.find((u) => u.id === cr.payload.userId);
        if (!t) throw new ChangeError(404, 'user not found');
        const completion = newToken();
        t.passwordHash = null; // no password sign-in until the holder completes recovery
        t.mfa = null;
        t.mfaPending = null;
        t.passkeys = [];
        const before = store.data.sessions.length;
        store.data.sessions = store.data.sessions.filter((x) => x.userId !== t.id);
        t.recovery = { change: cr.id, hash: sha256(completion), expires: new Date(Date.now() + RECOVERY_COMPLETE_MS).toISOString(), usedAt: null };
        store.audit(cr.requestedBy, 'account.recovery_approved', { target: t.email, change: cr.id, sessionsEnded: before - store.data.sessions.length });
        if (typeof mailer === 'function' && t.email && !t.email.endsWith('.invalid')) {
          const origin = process.env.NIRAPAD_PUBLIC_ORIGIN || '';
          Promise.resolve(mailer({ to: t.email, subject: 'NIRAPAD: finish account recovery', text: `Your account recovery was approved. Set a new password within 60 minutes at ${origin}/login/?recover=${completion} . You will then set up two-step sign-in and add a passkey. If you did not ask for this, contact your administrator at once.` })).catch(() => {});
        }
        return { ok: true };
      },
      verify: (cr) => {
        const t = store.data.users.find((u) => u.id === cr.payload.userId);
        const ok = !!t && !t.passwordHash && !t.mfa && (t.passkeys || []).length === 0 && !!t.recovery && t.recovery.change === cr.id;
        return { ok, detail: ok ? 'password, two-step sign-in and passkeys cleared; sessions ended' : 'recovery state not in place' };
      },
    },
    'user.create': {
      title: 'New user account',
      perm: 'users:manage',
      risk: 'high',
      riskNote: 'high (grants a role)',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['user:' + normEmail(p.email)],
      validate: (p, actor) => {
        const e = [];
        if (!ROLES[p.role]) e.push(`unknown role "${p.role}"`);
        const em = normEmail(p.email);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) e.push('valid email required');
        else if (store.data.users.some((u) => u.email === em)) e.push('email already registered');
        if (String(p.password || '').length < 12) e.push('password must be at least 12 characters');
        if (actor?.role === 'domain_admin') {
          if (!DOMAIN_ASSIGNABLE.includes(p.role)) e.push('a domain administrator can only create viewer or field officer accounts');
          if ((p.geoScope || '*') !== actor.geoScope) e.push('a domain administrator can only create accounts in its own district');
        }
        return e;
      },
      preview: (p) => ({ email: normEmail(p.email), role: p.role, geoScope: p.geoScope || '*' }),
      prepare: (p) => ({
        email: normEmail(p.email),
        name: String(p.name || normEmail(p.email)).slice(0, 120),
        role: p.role,
        geoScope: p.geoScope || '*',
        passwordHash: hashPassword(String(p.password)),
      }),
      redact: ({ passwordHash, ...rest }) => rest,
      apply: (cr) => {
        const p = cr.payload;
        if (store.data.users.some((u) => u.email === p.email)) throw new ChangeError(409, 'email already registered');
        const u = {
          id: 'u-' + crypto.randomBytes(6).toString('hex'),
          email: p.email,
          name: p.name,
          role: p.role,
          geoScope: p.geoScope,
          active: true,
          passwordHash: p.passwordHash,
          createdAt: now(),
          lastLoginAt: null,
        };
        store.data.users.push(u);
        return { userId: u.id };
      },
      revert: (t) => {
        store.data.users = store.data.users.filter((u) => u.id !== t.undo.userId);
        store.data.sessions = store.data.sessions.filter((s) => s.userId !== t.undo.userId);
      },
      verify: (cr) => {
        const u = userById(cr.undo?.userId);
        return { ok: !!u && u.role === cr.payload.role, detail: u ? 'account exists with the approved role' : 'account missing' };
      },
    },

    'user.update': {
      title: 'User role, scope or account change',
      perm: 'users:manage',
      risk: (p) => (Object.keys(p.changes || {}).every((k) => k === 'name') ? 'low' : 'high'),
      riskNote: 'low for display name; high for role, scope or account status',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['user:' + p.target],
      validate: (p, actor) => {
        const u = userById(p.target);
        if (!u) return ['user not found'];
        const c = p.changes || {};
        if (!Object.keys(c).length) return ['no changes given'];
        const e = [];
        const bad = Object.keys(c).filter((k) => !['role', 'active', 'geoScope', 'name'].includes(k));
        if (bad.length) e.push('cannot change: ' + bad.join(', '));
        if (c.role !== undefined && !ROLES[c.role]) e.push('unknown role');
        if (actor?.role === 'domain_admin') {
          if (u.geoScope !== actor.geoScope) e.push('a domain administrator can only change accounts in its own district');
          if (u.id === actor.id) e.push('a domain administrator cannot change its own account');
          if (c.role !== undefined && !DOMAIN_ASSIGNABLE.includes(c.role)) e.push('a domain administrator can only grant viewer or field officer roles');
          if (c.geoScope !== undefined && c.geoScope !== actor.geoScope) e.push('a domain administrator can only keep accounts in its own district');
        }
        if (u.id === actor.id && ((c.role !== undefined && c.role !== 'admin') || c.active === false)) {
          e.push('you cannot remove your own administrator role or deactivate your own account');
        }
        return e;
      },
      preview: (p) => {
        const u = userById(p.target);
        const diff = {};
        for (const [k, v] of Object.entries(p.changes || {})) diff[k] = { before: u?.[k] ?? null, after: v };
        return { target: u?.email ?? null, diff };
      },
      prepare: (p) => ({ target: p.target, changes: p.changes }),
      redact: (p) => p,
      apply: (cr) => {
        const u = userById(cr.payload.target);
        if (!u) throw new ChangeError(404, 'user not found');
        const c = cr.payload.changes;
        const before = { role: u.role, active: u.active, geoScope: u.geoScope, name: u.name };
        const demotes = u.role === 'admin' && ((c.role !== undefined && c.role !== 'admin') || c.active === false);
        if (demotes && activeAdmins() <= 1) throw new ChangeError(409, 'at least one active administrator must remain');
        if (c.role !== undefined) u.role = c.role;
        if (c.active !== undefined) u.active = !!c.active;
        if (c.geoScope !== undefined) u.geoScope = String(c.geoScope || '*');
        if (c.name !== undefined) u.name = String(c.name).slice(0, 120);
        if (!u.active) store.data.sessions = store.data.sessions.filter((s) => s.userId !== u.id);
        return { userId: u.id, before };
      },
      revert: (t) => {
        const u = userById(t.undo.userId);
        if (u) Object.assign(u, t.undo.before);
      },
      verify: (cr) => {
        const u = userById(cr.payload.target);
        const ok = !!u && Object.entries(cr.payload.changes).every(([k, v]) => (k === 'active' ? u.active === !!v : u[k] === (k === 'geoScope' ? String(v || '*') : v)));
        return { ok, detail: 'account matches the approved change' };
      },
    },

    'user.password_reset': {
      title: 'Password reset',
      perm: 'users:manage',
      risk: 'medium',
      riskNote: 'medium',
      approverRoles: ['admin'],
      roleDiversity: false,
      scope: (p) => ['user:' + p.target],
      validate: (p) => {
        const e = [];
        if (!userById(p.target)) e.push('user not found');
        if (String(p.password || '').length < 12) e.push('password must be at least 12 characters');
        return e;
      },
      preview: (p) => ({ target: userById(p.target)?.email ?? null }),
      prepare: (p) => ({ target: p.target, passwordHash: hashPassword(String(p.password)) }),
      redact: (p) => ({ target: p.target }),
      apply: (cr) => {
        const u = userById(cr.payload.target);
        if (!u) throw new ChangeError(404, 'user not found');
        u.passwordHash = cr.payload.passwordHash;
        store.data.sessions = store.data.sessions.filter((s) => s.userId !== u.id);
        return null;
      },
      verify: (cr) => ({
        ok: userById(cr.payload.target)?.passwordHash === cr.payload.passwordHash,
        detail: 'new password is set and sessions are ended',
      }),
    },
  };

  const engine = createChangeEngine({
    store,
    actions,
    now,
    audit: (actor, action, detail) => store.audit(actor, action, detail),
    can,
    ctx: {},
  });

  // ---------- routes ----------
  const routes = [];
  const metrics = createMetrics();
  const route = (method, pattern, perm, fn) =>
    routes.push({ method, pattern, perm, fn, specificity: (pattern.match(/:/g) || []).length, re: new RegExp('^' + pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });

  route('GET', '/api/metrics', 'public', ({ req }) => {
    const want = process.env.NIRAPAD_METRICS_TOKEN || '';
    const got = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const ok = want.length >= 32 && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
    if (!ok) throw httpErr(404, 'no such endpoint');
    const deadCount = (store.data.outbox ?? []).filter((e) => e.status === 'dead').length;
    return { __reply: true, raw: true, status: 200, headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }, body: metrics.render({ gauges: { nirapad_outbox_dead_events: { help: 'Outbox events in the dead-letter state.', value: deadCount } } }) };
  });
  // Queue depth shows whether jobs are being worked: many waiting jobs with no worker running is an outage.
  route('GET', '/api/health', 'public', async () => ({
    ok: true,
    phase: cfg.flags.phase,
    shadowMode: cfg.flags.shadow_mode,
    time: now(),
    lastEvaluatedAt: store.data.lastEvaluatedAt,
    build: BUILD_ID,
    jobs: store.client ? await queue.depth(store.client) : null,
    recoveryMail: process.env.NIRAPAD_MAIL_WEBHOOK_URL ? 'configured' : 'missing',
  }));

  const loginCore = ({ body, req }) => {
    const ip = clientKey(req);
    pruneAttempts(loginAttempts);
    const a = loginAttempts.get(ip) ?? { n: 0, since: Date.now() };
    if (Date.now() - a.since > 15 * MIN) Object.assign(a, { n: 0, since: Date.now() });
    if (a.n >= 10) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const email = String(body.email || '').trim().toLowerCase();
    const u = store.data.users.find((x) => x.email === email);
    const ok = u && u.active && verifyPassword(String(body.password || ''), u.passwordHash);
    if (!ok) {
      a.n++;
      loginAttempts.set(ip, a);
      store.audit('anonymous', 'login.failed', { emailRef: crypto.createHash('sha256').update(email).digest('hex') });
      store.save();
      throw httpErr(401, 'invalid email or password');
    }
    // Privileged roles sign in with a passkey once one is enrolled (spec addendum §5). Password sign-in is refused, so the
    // second factor cannot be bypassed by someone who holds the password alone. Accounts without a passkey use password + two-step
    // sign-in and are then required to enrol one before any protected action.
    // Fail closed: a privileged role cannot sign in at all on a server where passkeys are not configured (spec addendum §7).
    if (stepUpMode === 'enforce' && PASSKEY_REQUIRED_ROLES.has(u.role) && !passkeys.configured) {
      store.audit(u.email, 'login.refused_no_passkey_service', {});
      store.save();
      throw unavailable('passkey sign-in is not configured on this server; privileged accounts cannot sign in', 'passkey_signin_unavailable');
    }
    // Password plus two-step sign-in is a controlled migration path only: for a privileged account with no passkey it yields an
    // enrolment-only session (every other route is refused until a passkey is added). It never yields a full privileged session.
    if (passkeys.configured && stepUpMode === 'enforce' && PASSKEY_REQUIRED_ROLES.has(u.role) && (u.passkeys || []).length) {
      store.audit(u.email, 'login.passkey_required', {});
      store.save();
      throw withDetails(httpErr(401, 'this account signs in with its passkey'), { passkeyRequired: true });
    }
    if (PRIVILEGED_ROLES.includes(u.role)) {
      const code = String(body.otp ?? '').replace(/\s+/g, '');
      const failCode = (msg) => {
        a.n++;
        loginAttempts.set(ip, a);
        store.audit('anonymous', 'login.mfa_failed', { emailRef: crypto.createHash('sha256').update(email).digest('hex') });
        store.save();
        throw httpErr(401, msg);
      };
      if (!u.mfa?.secret) {
        u.mfaPending ??= { secret: mfa.newSecret(), createdAt: now() };
        if (!code) {
          store.save();
          throw withDetails(httpErr(401, 'set up two-step sign-in to continue'), {
            mfaSetupRequired: true,
            mfaSecret: u.mfaPending.secret,
            otpauth: mfa.otpauthUri(u.mfaPending.secret, u.email),
          });
        }
        const v = mfa.verifyTotp(u.mfaPending.secret, code, { nowMs: (opts.clock ?? Date.now)() });
        if (!v.ok) failCode('invalid code');
        u.mfa = { secret: u.mfaPending.secret, lastStep: v.step, enabledAt: now() };
        delete u.mfaPending;
        store.audit(u.email, 'mfa.enabled');
      } else {
        if (!code) throw withDetails(httpErr(401, 'enter the code from your authenticator app'), { mfaRequired: true });
        const v = mfa.verifyTotp(u.mfa.secret, code, { lastStep: u.mfa.lastStep ?? null, nowMs: (opts.clock ?? Date.now)() });
        if (!v.ok) failCode('invalid code');
        u.mfa.lastStep = v.step;
      }
    }
    loginAttempts.delete(ip);
    const token = newToken();
    store.data.sessions = store.data.sessions.filter((s) => Date.parse(s.expires) > Date.now());
    store.data.sessions.push(sessionFor(u, token));
    u.lastLoginAt = now();
    store.audit(u.email, 'login');
    store.save();
    const enrolmentOnly = stepUpMode === 'enforce' && PASSKEY_REQUIRED_ROLES.has(u.role) && !(u.passkeys || []).length;
    return reply(
      { user: publicUser(u), permissions: permissionsFor(u.role), passkeyEnrolmentRequired: enrolmentOnly, passwordChangeRequired: Boolean(u.mustRotatePassword) },
      { headers: { 'Set-Cookie': `nirapad_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secureCookie}` } },
    );
  };
  // Shared sign-in limit (audit P2): failures are counted in the database, so attempts cannot be spread across instances.
  route('POST', '/api/auth/login', 'public', async (ctx) => {
    const key = `login:${clientKey(ctx.req)}`;
    if (store.client && !(await sharedLimit.sharedAllowed(store.client, key, { max: 10, windowSec: 900 }))) {
      throw httpErr(429, 'too many attempts; wait 15 minutes');
    }
    try {
      const out = loginCore(ctx);
      if (store.client) await sharedLimit.sharedReset(store.client, key);
      return out;
    } catch (err) {
      if (store.client && err.status === 401) await sharedLimit.sharedBump(store.client, key, { windowSec: 900 });
      throw err;
    }
  });

  route('POST', '/api/auth/logout', 'auth', ({ req, user }) => {
    const m = /(?:^|;\s*)nirapad_session=([^;]+)/.exec(req.headers.cookie || '');
    if (m) store.data.sessions = store.data.sessions.filter((s) => s.hash !== sha256(m[1]));
    store.audit(user.email, 'logout');
    store.save();
    return reply({ ok: true }, { headers: { 'Set-Cookie': `nirapad_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureCookie}` } });
  });

  // Account recovery for a locked-out user. None of these steps signs anyone in.
  //   request: mails a confirmation link (the reply is identical whether or not the account exists)
  //   confirm: raises a high-risk change that two different administrators must approve, each with a fresh passkey
  //   complete: after approval, the one-time link sets a new password; two-step sign-in and a passkey follow.
  // Sending mail is the costly step, so requests are tight. Token-gated steps are guessing-resistant (256-bit tokens) but get a looser budget.
  const recoveryRequestLimiter = createRateLimiter({ limit: 5, windowMs: 60 * MIN });
  const recoveryTokenLimiter = createRateLimiter({ limit: 20, windowMs: 15 * MIN });
  const RECOVERY_REPLY = { ok: true, message: 'If this account can be recovered, we have sent instructions to its email address.' };
  const recoveryLimit = (req, limiter = recoveryTokenLimiter) => {
    if (!limiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many recovery attempts; wait and try again');
  };

  route('POST', '/api/auth/recover/request', 'public', ({ body, req }) => {
    recoveryLimit(req, recoveryRequestLimiter);
    const email = String(body.email || '').trim().toLowerCase();
    const u = store.data.users.find((x) => x.email === email && x.active);
    if (u && u.email && !u.email.endsWith('.invalid') && typeof mailer === 'function') {
      const token = newToken();
      u.recoveryRequest = { hash: sha256(token), expires: new Date(Date.now() + RECOVERY_REQUEST_MS).toISOString() };
      store.audit(u.email, 'account.recovery_requested', {});
      store.save();
      const origin = process.env.NIRAPAD_PUBLIC_ORIGIN || '';
      Promise.resolve(mailer({ to: u.email, subject: 'NIRAPAD: confirm account recovery', text: `Confirm within 30 minutes that you need to recover your account: ${origin}/login/?recover-confirm=${token} . Nothing changes until you confirm and two administrators approve. If you did not ask for this, ignore this message.` })).catch(() => {});
    }
    return reply(RECOVERY_REPLY);
  });

  route('POST', '/api/auth/recover/confirm', 'public', ({ body, req }) => {
    recoveryLimit(req);
    const hash = sha256(String(body.token || ''));
    const u = store.data.users.find((x) => x.recoveryRequest && x.recoveryRequest.hash === hash);
    if (!u || !u.active || Date.parse(u.recoveryRequest.expires) <= Date.now()) throw httpErr(400, 'this recovery link is invalid or has expired');
    const open = store.data.changes.some((c) => c.type === 'account.recover' && c.payload.userId === u.id && (c.status === 'submitted' || c.status === 'scheduled'));
    u.recoveryRequest = null;
    if (open) { store.save(); throw httpErr(409, 'a recovery for this account is already awaiting approval'); }
    try {
      engine.submit({
        type: 'account.recover',
        payload: { userId: u.id },
        reason: 'Account recovery requested by the account holder after confirming their email address',
        evidence: null,
        effectiveAt: now(),
        actor: { email: u.email, role: u.role, id: u.id },
        action: actions['account.recover'],
      });
    } finally {
      store.save();
    }
    store.audit(u.email, 'account.recovery_confirmed', {});
    store.save();
    return reply(RECOVERY_REPLY);
  });

  route('POST', '/api/auth/recover/complete', 'public', ({ body, req }) => {
    recoveryLimit(req);
    const hash = sha256(String(body.token || ''));
    const u = store.data.users.find((x) => x.recovery && x.recovery.hash === hash);
    if (!u || !u.active || u.recovery.usedAt || u.passwordHash || Date.parse(u.recovery.expires) <= Date.now()) {
      throw httpErr(400, 'this recovery link is invalid or has expired');
    }
    const password = String(body.password || '');
    if (password.length < 12) throw httpErr(400, 'the password must be at least 12 characters');
    u.passwordHash = hashPassword(password);
    u.recovery.usedAt = now();
    u.recovery.hash = null; // single use
    u.recoveryRequest = null;
    store.audit(u.email, 'account.recovered', { change: u.recovery.change });
    if (typeof mailer === 'function' && u.email && !u.email.endsWith('.invalid')) {
      Promise.resolve(mailer({ to: u.email, subject: 'NIRAPAD: your account was recovered', text: 'Your account was recovered and a new password was set. Sign in, set up two-step sign-in and add a passkey. If this was not you, contact your administrator at once.' })).catch(() => {});
    }
    store.save();
    return reply({ ok: true, nextStep: 'sign-in' });
  });

  // Change the signed-in user's own password. Required before anything else after a production bootstrap. Ends every other session.
  route('POST', '/api/me/password', 'auth', ({ body, user, req }) => {
    const holder = findUser(user.id);
    if (!holder) throw httpErr(400, 'password change is not available for this account');
    const current = String(body.currentPassword || '');
    const next = String(body.newPassword || '');
    if (!verifyPassword(current, holder.passwordHash)) {
      store.audit(holder.email, 'password.change_failed', {});
      store.save();
      throw httpErr(401, 'current password is incorrect');
    }
    if (next.length < 12) throw httpErr(400, 'the new password must be at least 12 characters');
    if (next === current) throw httpErr(400, 'choose a password that differs from the current one');
    holder.passwordHash = hashPassword(next);
    holder.mustRotatePassword = false;
    const mine = cookieHash(req);
    const before = store.data.sessions.length;
    store.data.sessions = store.data.sessions.filter((x) => x.userId !== holder.id || x.hash === mine);
    store.audit(holder.email, 'password.changed', { sessionsEnded: before - store.data.sessions.length });
    store.save();
    return reply({ ok: true });
  });

  // A user's own sessions. Ids are the first 16 hex characters of the stored token hash; no token is ever returned.
  const cookieHash = (req) => {
    const m = /(?:^|;\s*)nirapad_session=([^;]+)/.exec(req.headers.cookie || '');
    return m ? sha256(m[1]) : null;
  };
  const liveSessionsOf = (userId) => store.data.sessions.filter((s) => s.userId === userId && Date.parse(s.expires) > Date.now());
  // Public citizen accounts. Sign-up always answers the same way, so it cannot be used to discover which emails have accounts.
  route('POST', '/api/citizen/signup', 'public', async ({ body, req }) => {
    if (!citizenSignupLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many sign-up attempts; try again later');
    // Without a mail transport no account could ever be verified, so refuse before creating one (defect M3).
    if (!mailerConfigured) throw unavailable('account sign-up is not available: no verification email service is configured', 'signup_unavailable');
    const email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const password = String(body.password || '');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpErr(400, 'enter a valid email address');
    if (name.length < 1 || name.length > 120) throw httpErr(400, 'enter your name (up to 120 characters)');
    if (password.length < 12) throw httpErr(400, 'password must be at least 12 characters');
    const notice = { ok: true, message: 'If this email can be used, a verification link has been sent. The link expires in 24 hours.' };
    if (store.data.users.some((u) => u.email === email)) return notice;
    const token = crypto.randomBytes(32).toString('base64url');
    store.data.users.push({
      id: 'u-' + crypto.randomBytes(6).toString('hex'), email, name, role: 'citizen', geoScope: 'none', active: false,
      passwordHash: hashPassword(password), verify: { hash: sha256(token), expires: new Date(Date.now() + 24 * 3600e3).toISOString() },
      createdAt: new Date().toISOString(), lastLoginAt: null,
    });
    store.audit('anonymous', 'citizen.signup', { email });
    store.save();
    const origin = process.env.NIRAPAD_PUBLIC_ORIGIN || '';
    await mailer({ to: email, subject: 'Verify your NIRAPAD account', text: `Verify your account within 24 hours: ${origin}/citizen/?verify=${token}` });
    return notice;
  });
  route('POST', '/api/citizen/verify', 'public', ({ body }) => {
    const token = String(body.token || '');
    const bad = () => httpErr(400, 'this link is invalid or has expired');
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw bad();
    const u = store.data.users.find((x) => x.role === 'citizen' && x.verify && x.verify.hash === sha256(token));
    if (!u || Date.parse(u.verify.expires) < Date.now()) throw bad();
    u.active = true;
    delete u.verify;
    store.audit(u.email, 'citizen.verified');
    store.save();
    return { ok: true };
  });

  // Citizen reports. Stored as guidance records for administrators; they never change scores, states or alerts.
  const recs = () => (store.data.recommendations ??= []);
  const valid = (fn) => { try { return fn(); } catch (e) { if (e.validation) throw httpErr(400, e.message); throw e; } };
  route('POST', '/api/recommendations', 'recommend:submit', ({ user, body }) => {
    if (!recLimiter.hit(user.id).allowed) throw httpErr(429, 'too many reports this hour; try again later');
    const clean = valid(() => validateRecommendation(body));
    const nowIso = new Date().toISOString();
    const rec = { id: 'rec-' + crypto.randomBytes(6).toString('hex'), submittedBy: user.id, submittedAt: nowIso, updatedAt: nowIso, ...clean, originalText: clean.text, status: 'new', reviewNote: '', history: [] };
    recs().push(rec);
    store.audit(user.email, 'recommendation.submit', { id: rec.id, category: rec.category });
    store.save();
    return { __reply: true, status: 201, body: citizenView(rec) };
  });
  route('GET', '/api/me/recommendations', 'recommend:submit', ({ user }) => ({
    recommendations: recs().filter((r) => r.submittedBy === user.id).map(citizenView).sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1)),
  }));
  route('GET', '/api/recommendations', 'recommend:review', () => {
    const nowMs = Date.now();
    const all = recs();
    const recommendations = all.map((r) => adminView(r, all, nowMs)).sort((a, b) => Number(b.priority) - Number(a.priority) || (a.submittedAt < b.submittedAt ? 1 : -1));
    return { recommendations, priorityThreshold: PRIORITY_THRESHOLD };
  });
  route('POST', '/api/recommendations/:id/review', 'recommend:review', ({ user, params, body }) => {
    const r = recs().find((x) => x.id === params.id);
    if (!r) throw httpErr(404, 'recommendation not found');
    valid(() => applyReview(r, body, { actor: user.email }));
    store.audit(user.email, 'recommendation.' + body.action, { id: r.id, category: r.category });
    store.save();
    return adminView(r, recs());
  });

  // Passkeys: a device-bound key that unlocks with the device's own check (PIN, fingerprint or face). Users can
  // register several and remove any of them. Passkey sign-in is user-verified, so it also satisfies two-step sign-in.
  const findUser = (id) => store.data.users.find((x) => x.id === id);
  const passkeysOf = (u) => (u.passkeys ??= []);
  // Step-up: a fresh passkey check, bound to one protected action, lasting five minutes and used up on first use.
  // Mode "enforce" (the default) is fail-closed. "off" exists only for tests that do not exercise this gate.
  const stepUpMode = String(opts.stepUp ?? process.env.NIRAPAD_STEP_UP ?? 'enforce').toLowerCase();
  if (stepUpMode !== 'enforce' && stepUpMode !== 'off') throw new Error('NIRAPAD_STEP_UP must be enforce or off');
  const STEP_UP_ACTIONS = new Set(['alert.approve', 'change.approve', 'field.export', 'replay.run', 'quarantine.discard', 'quarantine.override', ...ALL_RISK_ACTIONS]);
  // Privileged roles must have a passkey on their account (addendum §5). Until one exists they can only enrol one.
  const PASSKEY_REQUIRED_ROLES = new Set(['data_steward', 'model_steward', 'alert_approver', 'geography_admin', 'domain_admin', 'admin']);
  const PASSKEY_EXEMPT = new Set(['/api/auth/logout', '/api/me', '/api/me/passkeys', '/api/me/password', '/api/passkeys/register/options', '/api/passkeys/register/verify']);
  const ROTATION_EXEMPT = new Set(['/api/auth/logout', '/api/me', '/api/me/password']);
  // A break-glass session (D10) lasts one hour and reaches only emergency recovery: sign-out, the own account, and the
  // approval of changes (recovery approvals). Everything else is refused for that session.
  const BREAK_GLASS_MS = 3600e3;
  const EMERGENCY_API = /^\/api\/(auth\/logout|me|me\/password|changes|changes\/[^/]+\/(approve|reject))$/;
  const sessionFor = (u, token) => (u.breakGlass
    ? { hash: sha256(token), userId: u.id, created: now(), expires: new Date(Date.now() + BREAK_GLASS_MS).toISOString(), restricted: true }
    : { hash: sha256(token), userId: u.id, created: now(), expires: new Date(Date.now() + SESSION_MS).toISOString() });
  const STEP_UP_MS = 5 * 60e3;
  const currentSessionRecord = (req) => {
    if (req.accessEmail) return null; // Cloudflare Access sessions have no server session to confirm against
    const m = /(?:^|;\s*)nirapad_session=([^;]+)/.exec(req.headers.cookie || '');
    if (!m) return null;
    const hash = sha256(m[1]);
    return store.data.sessions.find((x) => x.hash === hash && Date.parse(x.expires) > Date.now()) || null;
  };
  const requireStepUp = (req, action) => {
    if (stepUpMode === 'off') return;
    const s = currentSessionRecord(req);
    const fresh = Boolean(s && s.stepUp && s.stepUp.action === action && s.stepUp.until > Date.now());
    if (s) s.stepUp = null; // single use, whatever the outcome
    if (!fresh) throw httpErr(403, 'passkey confirmation required');
  };
  // Adding or removing a passkey (audit finding 11). With no passkey yet, the first enrolment needs a password sign-in
  // made within the last 10 minutes; with one or more, the change needs a fresh passkey confirmation for that action.
  const requirePasskeyChange = (req, u, action) => {
    if (stepUpMode === 'off') return;
    if (!passkeysOf(u).length) {
      const s = currentSessionRecord(req);
      const recent = Boolean(s && Date.parse(s.created) > Date.now() - 10 * 60e3);
      if (!recent) throw httpErr(403, 'sign in again to add your first passkey');
      return;
    }
    requireStepUp(req, action);
  };
  const protectedRoute = (method, pattern, perm, action, fn) =>
    route(method, pattern, perm, (ctx) => { requireStepUp(ctx.req, action); return fn(ctx); });

  route('POST', '/api/passkeys/stepup/options', 'auth', async ({ req, user, body }) => {
    needPasskeys();
    const action = String(body.action || '');
    if (!STEP_UP_ACTIONS.has(action)) throw httpErr(400, 'unknown action');
    const u = findUser(user.id);
    const creds = u ? passkeysOf(u) : [];
    if (!creds.length) throw httpErr(400, 'register a passkey on this account first');
    if (!passkeyLoginLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    if (store.client && (await sharedLimit.sharedBump(store.client, `stepup:${clientKey(req)}`, { windowSec: 900 })) > 20) {
      throw httpErr(429, 'too many attempts; wait 15 minutes');
    }
    const { key, options } = await passkeys.stepUpOptions(u.id, creds, action);
    return { key, options };
  });
  route('POST', '/api/passkeys/stepup/verify', 'auth', async ({ req, user, body }) => {
    needPasskeys();
    const action = String(body.action || '');
    if (!STEP_UP_ACTIONS.has(action)) throw httpErr(400, 'unknown action');
    const u = findUser(user.id);
    const creds = u ? passkeysOf(u) : [];
    const verdict = await passkeys.verifyStepUp(body.key, body.response, creds, action).catch(() => null);
    const s = currentSessionRecord(req);
    if (!verdict || !s) {
      store.audit(user.email, 'stepup.failed', { action });
      store.save();
      throw httpErr(401, 'passkey confirmation failed');
    }
    const cred = creds.find((c) => c.id === verdict.credentialId);
    cred.counter = verdict.newCounter;
    cred.lastUsedAt = now();
    s.stepUp = { action, until: Date.now() + STEP_UP_MS };
    store.audit(user.email, 'stepup.ok', { action, passkey: cred.name });
    store.save();
    return { ok: true, action, validSeconds: STEP_UP_MS / 1000 };
  });
  route('POST', '/api/me/passkeys/:id/lost', 'auth', ({ req, user, params }) => {
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(params.id)) throw httpErr(400, 'bad passkey id');
    const u = findUser(user.id);
    if (u) requirePasskeyChange(req, u, 'passkey.remove');
    const list = u ? passkeysOf(u) : [];
    const at = list.findIndex((c) => c.id === params.id);
    if (at < 0) throw httpErr(404, 'passkey not found');
    const [gone] = list.splice(at, 1);
    // A reported device stops being trusted at once: its credential is removed and every session on the account ends.
    const before = store.data.sessions.length;
    store.data.sessions = store.data.sessions.filter((x) => x.userId !== u.id);
    store.audit(u.email, 'passkey.lost', { name: gone.name, sessionsEnded: before - store.data.sessions.length });
    store.save();
    if (typeof mailer === 'function' && u.email && !u.email.endsWith('.invalid')) {
      Promise.resolve(mailer({ to: u.email, subject: 'NIRAPAD: a passkey was reported lost', text: 'A passkey on your account was reported lost and removed. All sessions on your account have been ended. If this was not you, contact your administrator.' })).catch(() => {});
    }
    return { ok: true, sessionsEnded: true };
  });

  route('POST', '/api/passkeys/register/options', 'auth', async ({ user }) => {
    needPasskeys();
    const u = findUser(user.id);
    if (!u) throw httpErr(401, 'sign in required');
    const { key, options } = await passkeys.registrationOptions(u, passkeysOf(u));
    return { key, options };
  });
  route('POST', '/api/passkeys/register/verify', 'auth', async ({ req, user, body }) => {
    needPasskeys();
    const u = findUser(user.id);
    if (!u) throw httpErr(401, 'sign in required');
    requirePasskeyChange(req, u, 'passkey.register');
    const name = String(body.name || 'Passkey').trim().slice(0, 60) || 'Passkey';
    const cred = await passkeys.verifyRegistration(u, body.key, body.response).catch(() => null);
    if (!cred) throw httpErr(400, 'the passkey could not be verified; try again');
    if (store.data.users.some((x) => (x.passkeys || []).some((c) => c.id === cred.id))) throw httpErr(409, 'this passkey is already registered');
    passkeysOf(u).push({ ...cred, name, createdAt: now(), lastUsedAt: null });
    store.audit(u.email, 'passkey.add', { name });
    store.save();
    return { ok: true, id: cred.id };
  });
  route('GET', '/api/me/passkeys', 'auth', ({ user }) => {
    const u = findUser(user.id);
    return { passkeys: (u ? passkeysOf(u) : []).map((c) => ({ id: c.id, name: c.name, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt })) };
  });
  route('POST', '/api/me/passkeys/:id/remove', 'auth', ({ req, user, params }) => {
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(params.id)) throw httpErr(400, 'bad passkey id');
    const u = findUser(user.id);
    if (u) requirePasskeyChange(req, u, 'passkey.remove');
    const list = u ? passkeysOf(u) : [];
    const at = list.findIndex((c) => c.id === params.id);
    if (at < 0) throw httpErr(404, 'passkey not found');
    const [gone] = list.splice(at, 1);
    store.audit(user.email, 'passkey.remove', { name: gone.name });
    store.save();
    return { ok: true };
  });
  route('POST', '/api/passkeys/login/options', 'public', async ({ req }) => {
    needPasskeys();
    if (!passkeyLoginLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const { key, options } = await passkeys.loginOptions();
    return { key, options };
  });
  route('POST', '/api/passkeys/login/verify', 'public', async ({ req, body }) => {
    needPasskeys();
    const ip = clientKey(req);
    if (!passkeyLoginLimiter.hit(ip).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const findCredential = (id) => {
      const owner = store.data.users.find((x) => (x.passkeys || []).some((c) => c.id === id));
      return owner && owner.active ? owner.passkeys.find((c) => c.id === id) : undefined;
    };
    const verdict = await passkeys.verifyLogin(body.key, body.response, findCredential).catch(() => null);
    const failed = () => {
      store.audit('anonymous', 'login.passkey_failed', {});
      store.save();
      return httpErr(401, 'passkey sign-in failed');
    };
    if (!verdict) throw failed();
    const owner = store.data.users.find((x) => (x.passkeys || []).some((c) => c.id === verdict.credentialId));
    if (!owner || !owner.active) throw failed();
    const cred = owner.passkeys.find((c) => c.id === verdict.credentialId);
    cred.counter = verdict.newCounter;
    cred.lastUsedAt = now();
    passkeyLoginLimiter.hit(ip);
    const token = newToken();
    store.data.sessions = store.data.sessions.filter((s) => Date.parse(s.expires) > Date.now());
    store.data.sessions.push(sessionFor(owner, token));
    owner.lastLoginAt = now();
    store.audit(owner.email, 'login.passkey', { name: cred.name });
    store.save();
    return reply(
      { user: publicUser(owner), permissions: permissionsFor(owner.role) },
      { headers: { 'Set-Cookie': `nirapad_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secureCookie}` } },
    );
  });

  // Sign in with a mobile number and a passkey. No SMS is sent. The number only chooses the account; the passkey,
  // which lives on that person's device and needs its own PIN, fingerprint or face check, is what proves it.
  // Citizens only. The number is stored as a keyed hash, never in plain text.
  const phoneSecret = process.env.NIRAPAD_PHONE_KEY || '';
  const phoneKeyFor = phoneSecret.length >= 32 ? (p) => keyedHash(phoneSecret, `phone:${p}`) : null;
  const needPhone = () => { if (!phoneKeyFor || !passkeys.configured) throw unavailable('number sign-in is not configured on this server', 'number_signin_unavailable'); };
  route('POST', '/api/me/phone', 'auth', ({ user, body }) => {
    needPhone();
    const u = findUser(user.id);
    if (!u || u.role !== 'citizen') throw httpErr(403, 'only citizen accounts can link a number');
    if (!passkeysOf(u).length) throw httpErr(400, 'add a passkey to this device first, then link your number');
    const phone = normalisePhone(body.phone);
    if (!phone) throw httpErr(400, 'enter the mobile number with its country code, for example +91 98xxxxxxxx');
    const key = phoneKeyFor(phone);
    if (store.data.users.some((x) => x.id !== u.id && x.phoneKey === key)) throw httpErr(400, 'this number cannot be linked; contact the helpdesk');
    u.phoneKey = key;
    store.audit(u.email, 'phone.link', {});
    store.save();
    return { ok: true };
  });
  route('POST', '/api/me/phone/remove', 'auth', ({ user }) => {
    const u = findUser(user.id);
    if (!u) throw httpErr(401, 'sign in required');
    delete u.phoneKey;
    store.audit(u.email, 'phone.unlink', {});
    store.save();
    return { ok: true };
  });
  route('POST', '/api/passkeys/phone-login/options', 'public', async ({ req, body }) => {
    needPhone();
    if (!passkeyLoginLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const phone = normalisePhone(body.phone);
    if (!phone) throw httpErr(400, 'enter the mobile number with its country code');
    const key = phoneKeyFor(phone);
    const owner = store.data.users.find((x) => x.phoneKey === key && x.role === 'citizen' && x.active && passkeysOf(x).length > 0);
    // An unknown number gets the same shape of answer: a made-up credential id and a user id that matches nobody.
    const ids = owner ? owner.passkeys.map((c) => c.id) : [crypto.randomBytes(32).toString('base64url')];
    const userId = owner ? owner.id : `none:${crypto.randomBytes(12).toString('hex')}`;
    const { key: challenge, options } = await passkeys.loginOptionsFor(ids, userId);
    return { key: challenge, options };
  });
  route('POST', '/api/passkeys/phone-login/verify', 'public', async ({ req, body }) => {
    needPhone();
    const ip = clientKey(req);
    if (!passkeyLoginLimiter.hit(ip).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const findCredential = (id) => {
      const owner = store.data.users.find((x) => (x.passkeys || []).some((c) => c.id === id));
      return owner && owner.active ? owner.passkeys.find((c) => c.id === id) : undefined;
    };
    const verdict = await passkeys.verifyLogin(body.key, body.response, findCredential).catch(() => null);
    const owner = verdict ? store.data.users.find((x) => x.id === verdict.userId) : null;
    const ok = owner && owner.active && owner.role === 'citizen' && owner.phoneKey
      && (owner.passkeys || []).some((c) => c.id === verdict.credentialId);
    if (!ok) {
      store.audit('anonymous', 'login.phone_passkey_failed', {});
      store.save();
      throw httpErr(401, 'passkey sign-in failed');
    }
    const cred = owner.passkeys.find((c) => c.id === verdict.credentialId);
    cred.counter = verdict.newCounter;
    cred.lastUsedAt = now();
    store.audit(owner.email, 'login.phone_passkey', { name: cred.name });
    const out = sessionReply(owner);
    store.save();
    return out;
  });

  // One-time codes by SMS. Only citizen accounts can use them; staff keep the two-step sign-in with passkeys or codes.
  const sessionReply = (u) => {
    const token = newToken();
    store.data.sessions = store.data.sessions.filter((s) => Date.parse(s.expires) > Date.now());
    store.data.sessions.push(sessionFor(u, token));
    u.lastLoginAt = now();
    return reply({ user: publicUser(u), permissions: permissionsFor(u.role) }, { headers: { 'Set-Cookie': `nirapad_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secureCookie}` } });
  };
  route('GET', '/api/otp/status', 'public', () => ({ available: otpAvailable }));
  route('POST', '/api/otp/request', 'public', async ({ req, body }) => {
    if (!otpAvailable) throw httpErr(503, 'codes by SMS are not configured on this server');
    if (!otpLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const phone = normalisePhone(body.phone);
    if (!phone) throw httpErr(400, 'enter the mobile number with its country code, for example +91 98xxxxxxxx');
    const issued = otpStore.issue(phone);
    const notice = { ok: true, message: 'If this number can receive codes, a code has been sent. It expires in 5 minutes.' };
    if (!issued) return notice; // limit reached: same answer, nothing sent
    try {
      await smsSend({ to: phone, text: `Your NIRAPAD code is ${issued.code}. It expires in 5 minutes. Do not share it.` });
    } catch {
      log('[nirapad] SMS gateway did not accept a code; no number is logged');
    }
    store.audit('anonymous', 'otp.requested', {});
    store.save();
    return notice;
  });
  route('POST', '/api/otp/verify', 'public', ({ req, body }) => {
    if (!otpAvailable) throw httpErr(503, 'codes by SMS are not configured on this server');
    if (!otpLimiter.hit(clientKey(req)).allowed) throw httpErr(429, 'too many attempts; wait 15 minutes');
    const phone = normalisePhone(body.phone);
    if (!phone || !otpStore.check(phone, body.code)) throw httpErr(401, 'the code is wrong or has expired');
    const key = otpStore.phoneKey(phone);
    let u = store.data.users.find((x) => x.phoneKey === key);
    if (u && u.role !== 'citizen') throw httpErr(403, 'staff accounts do not sign in with codes');
    if (u && !u.active) throw httpErr(401, 'the code is wrong or has expired');
    if (!u) {
      u = { id: 'u-' + crypto.randomBytes(6).toString('hex'), email: `phone-${key.slice(0, 16)}@phone.invalid`, name: 'Citizen', role: 'citizen', geoScope: 'none', active: true, phoneKey: key, passwordHash: hashPassword(crypto.randomBytes(48).toString('base64url')), createdAt: new Date().toISOString(), lastLoginAt: null };
      store.data.users.push(u);
    }
    store.audit(u.email, 'login.otp', {});
    store.save();
    return sessionReply(u);
  });

  // Google and Facebook sign-in. Only a provider-verified email can sign in or link an account.
  route('GET', '/api/social/providers', 'public', () => ({
    providers: Object.entries(PROVIDERS_LABEL).map(([id, label]) => ({ id, label, available: social.available(id) })),
  }));
  route('GET', '/api/oauth/:provider/start', 'public', ({ params }) => {
    const target = social.start(params.provider);
    if (!target) throw httpErr(404, 'sign-in with this provider is not enabled');
    return { __reply: true, raw: true, status: 302, headers: { Location: target }, body: '' };
  });
  route('GET', '/api/oauth/:provider/callback', 'public', async ({ params, url }) => {
    const failed = () => ({ __reply: true, raw: true, status: 302, headers: { Location: '/citizen/?oauth=failed' }, body: '' });
    const who = await social.finish(params.provider, url.searchParams.get('state'), url.searchParams.get('code')).catch(() => null);
    if (!who) return failed();
    let u = store.data.users.find((x) => (x.identities || []).some((i) => i.provider === who.provider && i.sub === who.sub));
    if (!u) {
      const byEmail = store.data.users.find((x) => x.email === who.email);
      if (byEmail) {
        if (byEmail.role !== 'citizen') return failed();
        u = byEmail;
        u.identities = [...(u.identities || []), { provider: who.provider, sub: who.sub }];
      } else {
        u = { id: 'u-' + crypto.randomBytes(6).toString('hex'), email: who.email, name: (who.name || 'Citizen').slice(0, 120), role: 'citizen', geoScope: 'none', active: true, identities: [{ provider: who.provider, sub: who.sub }], passwordHash: hashPassword(crypto.randomBytes(48).toString('base64url')), createdAt: new Date().toISOString(), lastLoginAt: null };
        store.data.users.push(u);
      }
    }
    if (!u.active) return failed();
    store.audit(u.email, 'login.' + who.provider, {});
    store.save();
    const ok = sessionReply(u);
    return { __reply: true, raw: true, status: 302, headers: { Location: '/citizen/', 'Set-Cookie': ok.headers['Set-Cookie'] }, body: '' };
  });

  route('GET', '/api/me/sessions', 'auth', ({ req, user }) => {
    const current = cookieHash(req);
    const sessions = liveSessionsOf(user.id)
      .map((s) => ({ id: s.hash.slice(0, 16), created: s.created, expires: s.expires, current: s.hash === current }))
      .sort((a, b) => (a.created < b.created ? 1 : -1));
    return { sessions };
  });
  route('POST', '/api/me/sessions/revoke-others', 'auth', ({ req, user }) => {
    const current = cookieHash(req);
    const before = store.data.sessions.length;
    store.data.sessions = store.data.sessions.filter((s) => s.userId !== user.id || s.hash === current);
    const ended = before - store.data.sessions.length;
    store.audit(user.email, 'session.revoke_others', { ended });
    store.save();
    return { ok: true, ended };
  });
  route('POST', '/api/me/sessions/:id/revoke', 'auth', ({ req, user, params }) => {
    if (!/^[0-9a-f]{16}$/.test(params.id)) throw httpErr(400, 'bad session id');
    const current = cookieHash(req);
    const target = liveSessionsOf(user.id).find((s) => s.hash.startsWith(params.id));
    if (!target) throw httpErr(404, 'session not found');
    if (target.hash === current) throw httpErr(409, 'this is your current session; sign out instead');
    store.data.sessions = store.data.sessions.filter((s) => s !== target);
    store.audit(user.email, 'session.revoke', { id: params.id });
    store.save();
    return { ok: true };
  });
  route('GET', '/api/me', 'auth', ({ user }) => ({
    user,
    roleLabel: ROLE_LABELS[user.role],
    permissions: permissionsFor(user.role),
    flags: { shadowMode: cfg.flags.shadow_mode, phase: cfg.flags.phase },
  }));

  route('GET', '/api/units', 'read:public', ({ user, url }) => {
    const p = apiContract.paginate(url, Object.values(store.data.units).filter((u) => inScope(user, u)).map(unitSummary));
    return { units: p.items, total: p.total, limit: p.limit, offset: p.offset, nextOffset: p.nextOffset };
  });

  route('GET', '/api/monitored-areas', 'read:public', ({ user }) => ({
    areas: monitoredAreas(store.data, cfg.levels.defaultThresholds, (u) => inScope(user, u)),
  }));

  route('GET', '/api/facilities', 'read:public', ({ user }) => {
    const f = activeFacilities(store.data);
    const rows = f.unitColumn
      ? f.rows.filter((r) => {
          const u = store.data.units[r[f.unitColumn]];
          return !!u && inScope(user, u);
        })
      : [];
    return { version: f.version, unitColumn: f.unitColumn, rows, rejectedCount: f.rejectedCount };
  });

  route('GET', '/api/units/:id/surface', 'read:public', ({ user, params, url }) => {
    const u = store.data.units[params.id];
    if (!u || !inScope(user, u)) throw httpErr(404, 'unit not found');
    const b = boundaries.activeBoundary(store.data, params.id);
    if (!b) return { status: 'insufficient_data', missing: ['unit boundary'], method: surface.SURFACE_METHOD };
    const ds = store.data.datasets.air_quality;
    const v = ds ? udbhav.activeVersion(store.data, 'air_quality') : null;
    if (!v) return { status: 'insufficient_data', missing: ['air_quality dataset'], method: surface.SURFACE_METHOD };
    const { accepted } = udbhav.validateUpload({
      csvText: udbhav.csvOf(store.data, v),
      spec: { columns: ds.columns, required: ds.required, key_columns: ds.key_columns, unit_column: ds.unit_column },
      unitIds: null,
    });
    const rows = accepted.filter((r) => r[ds.unit_column] === params.id);
    const { stations, rowsWithoutCoordinates } = surface.stationMeans(rows, { at: url.searchParams.get('at') ?? now() });
    const cols = Math.min(60, Math.max(4, Number(url.searchParams.get('cols')) || 20));
    const rws = Math.min(60, Math.max(4, Number(url.searchParams.get('rows')) || 20));
    const inside = (lon, lat) => boundaries.containsPoint(b.geometry, lon, lat);
    const out = surface.idwSurface({ stations, bbox: b.bbox, cols, rows: rws, inside });
    return { ...out, variable: 'pm25', unitId: params.id, boundaryVersion: b.version, rowsWithoutCoordinates };
  });

  route('GET', '/api/openapi.json', 'public', () => {
    const doc = apiContract.openapiDocument(routes, { title: 'NIRAPAD API', version: '0.3.0' });
    // Advertise the versioned /v1 surface as well (Architecture §12).
    const v1Paths = {};
    for (const [pathKey, methods] of Object.entries(doc.paths)) {
      if (pathKey.startsWith('/api/')) {
        const rest = pathKey.slice(5);
        v1Paths['/v1/' + rest] = methods;
        v1Paths['/api/v1/' + rest] = methods;
      }
    }
    doc.paths = { ...doc.paths, ...v1Paths };
    doc.info.description = 'Generated from the route table. Prefer /v1/* or /api/v1/*; bare /api/* is retained for Phase 0 clients. Writes go through change requests.';
    return doc;
  });

  route('GET', '/api/flood-model', 'read:public', ({ user }) => {
    const visible = (m) => Object.fromEntries(Object.entries(m ?? {}).filter(([unitId]) => geoGuard.unitInScope(store.data, user, unitId)));
    return { candidates: visible(store.data.floodCandidates), models: visible(store.data.floodModels) };
  });

  route('POST', '/api/flood-model/train', 'system:admin', ({ user, body }) => {
    const u = store.data.units[body.unit_id];
    if (!u) throw httpErr(404, 'unit not found');
    if (!inScope(user, u)) throw httpErr(403, 'outside your scope');
    const threshold = u.thresholds?.WARNING ?? (u.watch_m != null && u.emergency_m != null
      ? (Number(u.watch_m) + Number(u.emergency_m)) / 2 : cfg.levels.defaultThresholds.WARNING);
    const readings = (store.data.readings ?? []).filter((r) => r.unit_id === u.unit_id);
    const candidate = floodModel.trainCandidate(readings, { threshold, at: now() });
    store.data.floodCandidates ??= {};
    store.data.floodCandidates[u.unit_id] = candidate;
    store.audit(user.email, 'flood.train', { unit: u.unit_id, status: candidate.status, promotable: !!candidate.promotable });
    store.save();
    return { candidate };
  });

  route('GET', '/api/units/:id/flood-forecast', 'read:public', ({ user, params }) => {
    const u = store.data.units[params.id];
    if (!u || !inScope(user, u)) throw httpErr(404, 'unit not found');
    const model = store.data.floodModels?.[params.id];
    if (!model) return { status: 'not_promoted', reason: 'no approved flood model for this unit', method: floodModel.FLOOD_METHOD };
    return floodModel.forecast(model, (store.data.readings ?? []).filter((r) => r.unit_id === params.id), now());
  });

  route('GET', '/api/units/:id/access', 'read:public', ({ user, params }) => {
    const u = store.data.units[params.id];
    if (!u || !inScope(user, u)) throw httpErr(404, 'unit not found');
    const b = boundaries.activeBoundary(store.data, params.id);
    const origin = b
      ? { lon: (b.bbox[0] + b.bbox[2]) / 2, lat: (b.bbox[1] + b.bbox[3]) / 2 }
      : (u.lon != null && u.lat != null ? { lon: Number(u.lon), lat: Number(u.lat) } : null);
    const f = activeFacilities(store.data);
    const facilities = f.unitColumn ? f.rows.filter((r) => r[f.unitColumn] === params.id) : [];
    return accessibility.unitAccess({ net: store.data.roadNetwork ?? null, origin, facilities });
  });

  route('GET', '/api/units/:id', 'read:public', ({ user, params }) => {
    const u = store.data.units[params.id];
    if (!u || !inScope(user, u)) throw httpErr(404, 'unit not found');
    const series = store.data.readings
      .filter((r) => r.unit_id === u.unit_id)
      .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1))
      .slice(-240)
      .map((r) => ({ observed_at: r.observed_at, stage_m: r.stage_m, rainfall_mm: r.rainfall_mm, data_class: r.data_class, source: r.source }));
    return {
      unit: { ...unitSummary(u), population: u.population ?? null, updatedAt: u.updatedAt },
      series,
      transitions: store.data.transitions.filter((t) => t.unitId === u.unit_id),
      alerts: Object.values(store.data.alerts).filter((a) => a.unitId === u.unit_id).sort((a, b) => (a.at < b.at ? 1 : -1)),
      index: indexFor(u.unit_id),
      weightsVersion: store.data.weights.active.version,
    };
  });

  route('GET', '/api/alerts', 'read:public', ({ user }) => {
    const alerts = Object.values(store.data.alerts)
      .filter((a) => user.geoScope === '*' || user.geoScope === a.district)
      .sort((a, b) => (a.at < b.at ? 1 : -1))
      .map(({ cap, capHi, ...rest }) => rest);
    return { alerts };
  });

  route('GET', '/api/alerts/:id', 'read:public', ({ user, params }) => {
    const a = store.data.alerts[params.id];
    if (!a || (user.geoScope !== '*' && user.geoScope !== a.district)) throw httpErr(404, 'alert not found');
    return { alert: a };
  });

  protectedRoute('POST', '/api/alerts/:id/approve', 'alert:approve', 'alert.approve', ({ user, params }) => {
    const a = store.data.alerts[params.id];
    if (!a) throw httpErr(404, 'alert not found');
    if (!geoGuard.alertInScope(store.data, user, a)) throw httpErr(404, 'alert not found');
    if (a.status !== 'pending_approval') throw httpErr(409, `alert is ${a.status}; only pending alerts can be approved`);
    // EMERGENCY needs two different approvers, as the SANKHNAD rule does (defect M2). Other levels need one.
    const needed = a.level === 'EMERGENCY' ? 2 : 1;
    a.approvals = a.approvals ?? [];
    if (a.approvals.some((x) => x.by === user.email)) throw httpErr(409, 'you have already approved this alert');
    a.approvals.push({ by: user.email, at: now() });
    if (a.approvals.length < needed) {
      store.audit(user.email, 'alert.approve', { id: a.id, level: a.level, approvals: a.approvals.length, needed, note: 'waiting for a second approver' });
      store.save();
      return { alert: a };
    }
    a.status = 'shadow_approved';
    a.decision = { by: a.approvals.map((x) => x.by).join(', '), at: now(), decision: 'approve' };
    store.audit(user.email, 'alert.approve', { id: a.id, level: a.level, approvals: a.approvals.length, note: 'shadow mode: not dispatched' });
    store.save();
    return { alert: a };
  });

  protectedRoute('POST', '/api/alerts/:id/reject', 'alert:approve', 'alert.approve', ({ user, params, body }) => {
    const a = store.data.alerts[params.id];
    if (!a) throw httpErr(404, 'alert not found');
    if (!geoGuard.alertInScope(store.data, user, a)) throw httpErr(404, 'alert not found');
    if (a.status !== 'pending_approval') throw httpErr(409, `alert is ${a.status}`);
    a.status = 'rejected';
    a.decision = { by: user.email, at: now(), decision: 'reject', reason: String(body.reason || '').slice(0, 300) };
    store.audit(user.email, 'alert.reject', { id: a.id, reason: a.decision.reason });
    store.save();
    return { alert: a };
  });

  route('POST', '/api/alerts/:id/acknowledge', 'alert:acknowledge', ({ user, params }) => {
    const a = store.data.alerts[params.id];
    if (!a) throw httpErr(404, 'alert not found');
    if (!geoGuard.alertInScope(store.data, user, a)) throw httpErr(404, 'alert not found');
    a.acknowledgements.push({ by: user.email, at: now() });
    store.audit(user.email, 'alert.acknowledge', { id: a.id });
    store.save();
    return { alert: a };
  });

  route('GET', '/api/data/uploads', 'data:upload', () => ({ uploads: store.data.uploads.slice().reverse() }));

  // Uploads are change requests: nothing is stored until an approver applies it (architecture 7.1, 17.2).
  route('POST', '/api/data/upload', 'data:upload', changeRoute(({ user, body }) => {
    const cr = engine.submit({
      type: 'data.ingest',
      payload: { kind: String(body.kind || ''), csv: String(body.csv ?? ''), filename: body.filename },
      reason: body.reason,
      evidence: body.evidence,
      effectiveAt: body.effectiveAt || null,
      actor: user,
      draft: !!body.draft,
    });
    return { change: publicChange(cr, actions) };
  }));

  // The format the server accepts, for the admin guide and downloadable templates.
  route('GET', '/api/data/spec', 'data:upload', () => ({
    kinds: core.FORMAT_SPEC,
    order: core.UPLOAD_KINDS,
    maxBytes: core.UPLOAD_MAX_BYTES,
    dataClasses: core.DATA_CLASSES,
  }));

  // Dry run: the same checks as the upload, with nothing stored and no audit entry.
  route('POST', '/api/data/validate', 'data:upload', ({ body }) => {
    const kind = String(body.kind || '');
    if (!core.UPLOAD_KINDS.includes(kind)) throw httpErr(400, `kind must be ${core.UPLOAD_KINDS.join(', ')}`);
    const text = String(body.csv || '');
    if (!text.trim()) throw httpErr(400, 'csv is empty');
    if (text.length > core.UPLOAD_MAX_BYTES) throw httpErr(413, 'csv exceeds 5 MB; split the file');
    const { headers, rows } = core.parseCsv(text);
    const missingColumns = core.missingColumns(kind, headers);
    if (missingColumns.length) {
      return { kind, rows: rows.length, missingColumns, accepted: 0, quarantined: rows.length, problems: [], dryRun: true };
    }
    const results = core.checkRows(kind, rows, new Set(Object.keys(store.data.units)));
    const bad = results.filter((r) => !r.ok);
    return {
      kind,
      rows: rows.length,
      missingColumns: [],
      accepted: results.length - bad.length,
      quarantined: bad.length,
      problems: bad.slice(0, 100).map((r) => ({ line: r.line, unit_id: r.row.unit_id || '', errors: r.errors })),
      truncated: bad.length > 100,
      dryRun: true,
    };
  });

  route('GET', '/api/data/quarantine', 'data:quarantine', () => ({
    items: store.data.quarantine.slice().reverse(),
    open: store.data.quarantine.filter((q) => !q.resolved).length,
  }));

  protectedRoute('POST', '/api/data/quarantine/:id/discard', 'data:quarantine', 'quarantine.discard', ({ user, params }) => {
    const q = store.data.quarantine.find((x) => x.id === params.id);
    if (!q) throw httpErr(404, 'quarantine item not found');
    if (q.guard) throw httpErr(409, 'Phase 0 guard rejections cannot be released; the dataset class is not permitted in Phase 0');
    q.resolved = true;
    q.resolvedBy = user.email;
    q.resolvedAt = now();
    store.audit(user.email, 'quarantine.discard', { id: q.id });
    store.save();
    return { item: q };
  });

  route('POST', '/api/evaluate', 'evaluate:run', ({ user }) => {
    const result = evaluateAll(user.email);
    store.save();
    return result;
  });

  route('GET', '/api/weights', 'read:public', () => ({
    active: store.data.weights.active,
    changes: store.data.changes.filter((c) => c.type === 'weights.change').slice().reverse().map((c) => publicChange(c, actions)),
  }));

  route('GET', '/api/replay/events', 'replay:run', () => ({
    events: fs.readdirSync(path.join(SYN, 'replay'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
  }));

  route('GET', '/api/replay/runs', 'replay:run', () => ({ runs: store.data.replayRuns.slice().reverse() }));

  // Replay over STORED data: a reach's uploaded readings against its uploaded official warnings.
  protectedRoute('POST', '/api/replay/stored', 'replay:run', 'replay.run', ({ user, body }) => {
    const run = runStoredReplay(String(body.unit_id || ''), user.email);
    store.save();
    return { run };
  });
  function runStoredReplay(unitId, actor) {
    const u = store.data.units[unitId];
    if (!u || u.kind !== 'reach') throw httpErr(400, 'choose a reach unit');
    const mine = store.data.readings.filter((r) => r.unit_id === unitId && r.stage_m !== null);
    if (mine.length < 2) throw httpErr(400, 'upload readings for this reach first');
    const warnings = store.data.warnings.filter((w) => w.unit_id === unitId).map((w) => ({ issued_at: w.issued_at }));
    if (!warnings.length) throw httpErr(400, 'upload official warnings for this reach first');
    const series = mine
      .map((r) => ({ observed_at: r.observed_at, stage_m: r.stage_m }))
      .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1));
    const res = core.runSeries('replay-' + unitId, series, unitCfg(u));
    const alerts = res.transitions.filter((t) => t.to === 'WARNING' || t.to === 'EMERGENCY').map((t) => ({ at: t.at }));
    const classes = [...new Set(mine.map((r) => r.data_class))].sort();
    const run = {
      id: 'rp-' + (store.data.replayRuns.length + 1),
      event: 'stored:' + unitId,
      at: now(),
      by: actor,
      dataClass: classes.join('+'),
      note: `Built from stored readings (${series.length}) and ${warnings.length} stored warning(s) for ${u.name}. Scores are only as good as the warning record.`,
      transitions: res.transitions.length,
      metrics: core.replayMetrics(alerts, warnings),
    };
    store.data.replayRuns.push(run);
    store.audit(actor, 'replay.stored', { unitId, metrics: run.metrics });
    return run;
  }

  protectedRoute('POST', '/api/replay', 'replay:run', 'replay.run', ({ user, body }) =>
    submitOrRun({ kind: 'replay.run', payload: { event: String(body.event || ''), actor: user.email } }));

  route('GET', '/api/jobs/:id', 'read:public', async ({ user, params }) => {
    const st = await jobs.status(store, params.id);
    if (!st) throw httpErr(404, 'no such job');
    const owner = st.payload?.requestedBy ?? st.payload?.user?.email ?? st.payload?.actor ?? null;
    if (owner !== user.email && !can(user, 'ops:replay')) throw httpErr(403, 'this job belongs to another user');
    return { id: st.id, kind: st.kind, status: st.status, attempts: st.attempts, maxAttempts: st.maxAttempts, result: st.status === 'done' ? st.result : null, lastError: st.lastError ?? null, finishedAt: st.finishedAt ?? null };
  });
  // The worker's entry point: runs one job's handler in this process (the single writer of the state).
  route('POST', '/api/internal/queue/run', 'public', async ({ req, body }) => {
    const expected = opts.workerToken ?? process.env.NIRAPAD_WORKER_TOKEN ?? '';
    if (!expected) throw httpErr(503, 'the job worker is not enabled on this server');
    const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const same = crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(expected).digest());
    if (!same) throw httpErr(401, 'worker token rejected');
    const runner = runners[body.kind];
    if (!runner) throw httpErr(400, 'unknown job kind');
    // Fencing (audit finding 8): on a database deployment the job must still be claimed by the caller under that fence.
    if (store.client) {
      const holder = String(req.headers['x-queue-holder'] || '');
      const fence = Number(req.headers['x-queue-fence']);
      if (!holder || !(await queue.holdsClaim(store.client, { id: Number(body.id), holder, fence }))) {
        throw httpErr(409, 'stale claim: the job was taken over');
      }
    }
    try {
      return { ok: true, result: await runner({ id: body.id, payload: body.payload, attempts: body.attempts }) };
    } catch (err) {
      if (err.permanent) return { __reply: true, status: 422, body: { ok: false, permanent: true, error: err.message } };
      throw err;
    }
  });

  route('GET', '/api/users', 'users:manage', ({ user }) => ({
    // A domain administrator sees only the accounts in its own district.
    users: store.data.users.filter((u) => user.role !== 'domain_admin' || u.geoScope === user.geoScope).map(publicUser),
    roles: Object.keys(ROLES).map((r) => ({ id: r, label: ROLE_LABELS[r], permissions: ROLES[r] })),
  }));


  const csvCell = safeCell;
  const toCsv = (headers, rows) => [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))].join('\r\n') + '\r\n';
  const csvReply = (name, text) =>
    rawReply(text, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });

  route('GET', '/api/units/:id/export.csv', 'read:public', ({ user, params }) => {
    const u = store.data.units[params.id];
    if (!u || !inScope(user, u)) throw httpErr(404, 'unit not found');
    const idx = indexFor(u.unit_id);
    const rows = store.data.readings
      .filter((r) => r.unit_id === u.unit_id)
      .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1))
      .map((r) => ({ unit_id: r.unit_id, observed_at: r.observed_at, stage_m: r.stage_m, rainfall_mm: r.rainfall_mm, data_class: r.data_class, source: r.source, upload_id: r.uploadId, index_status: idx.status, index_value: idx.value, weights_version: idx.weightsVersion }));
    const note = `# NIRAPAD Phase 0 export (shadow mode, ${new Date().toISOString()}). Data classes: ${[...new Set(rows.map((r) => r.data_class))].join('/') || 'none'}. Not for operational use.\r\n`;
    return csvReply(`nirapad-${u.unit_id}-readings.csv`, note + toCsv(['unit_id', 'observed_at', 'stage_m', 'rainfall_mm', 'data_class', 'source', 'upload_id', 'index_status', 'index_value', 'weights_version'], rows));
  });

  route('GET', '/api/alerts/export.csv', 'read:public', ({ user }) => {
    const rows = Object.values(store.data.alerts)
      .filter((a) => user.geoScope === '*' || user.geoScope === a.district)
      .sort((a, b) => (a.at < b.at ? -1 : 1))
      .map((a) => ({ id: a.id, at: a.at, unit: a.unitName, district: a.district, level: a.level, stage_m: a.stage_m, status: a.status, mode: a.mode, decision: a.decision ? `${a.decision.decision} by ${a.decision.by}` : '' }));
    return csvReply('nirapad-shadow-alerts.csv', toCsv(['id', 'at', 'unit', 'district', 'level', 'stage_m', 'status', 'mode', 'decision'], rows));
  });

  // Written feedback from officers on the Phase 0 views. Stored and audited; reviewed by administrators.
  const FEEDBACK_AREAS = ['control-room', 'map', 'admin', 'guide', 'other'];
  route('POST', '/api/feedback', 'read:public', ({ user, body }) => {
    const ratings = {};
    for (const k of ['clarity', 'usefulness', 'trust']) {
      const n = Number(body[k]);
      if (!Number.isInteger(n) || n < 1 || n > 5) throw httpErr(400, `${k} must be a whole number from 1 to 5`);
      ratings[k] = n;
    }
    const comment = String(body.comment || '').trim().slice(0, 1000);
    const item = {
      id: 'fb-' + (store.data.feedback.length + 1),
      at: now(),
      by: user.email,
      role: user.role,
      district: user.geoScope,
      area: FEEDBACK_AREAS.includes(body.area) ? body.area : 'other',
      ...ratings,
      comment,
    };
    store.data.feedback.push(item);
    store.audit(user.email, 'feedback.submit', { id: item.id, area: item.area });
    store.save();
    return { feedback: item };
  });
  route('GET', '/api/feedback', 'system:admin', () => ({ feedback: store.data.feedback.slice().reverse() }));
  route('GET', '/api/feedback/export.csv', 'system:admin', () =>
    csvReply('nirapad-phase0-feedback.csv', toCsv(['id', 'at', 'by', 'role', 'district', 'area', 'clarity', 'usefulness', 'trust', 'comment'], store.data.feedback)));

  // GRAM-MITRA field sync (architecture 8.3). Submissions are reviewed before they can touch governed data.
  const fieldRoute = (fn) => (ctx) => {
    try {
      return fn(ctx);
    } catch (err) {
      if (err instanceof SyncError) throw httpErr(err.status, err.message);
      throw err;
    }
  };
  route('POST', '/api/field/sync', 'field:submit', fieldRoute(({ user, body }) =>
    applySyncBatch(store, user, body, { inScope, now: new Date() })));
  // Mobile client contract (NIRAPAD Native Applications Architecture §4, §9–§13).
  route('GET', '/api/mobile/policy', 'public', () => {
    store.data.mobileMinimumVersions ??= {
      androidField: '1.0.0',
      androidCitizen: '1.0.0',
      iosField: '1.0.0',
      iosCitizen: '1.0.0',
    };
    const configuredMinimum = /^\d+\.\d+\.\d+$/.test(process.env.NIRAPAD_MINIMUM_APP_VERSION || '')
      ? process.env.NIRAPAD_MINIMUM_APP_VERSION
      : null;
    return {
      phase: '0',
      shadowMode: true,
      dispatchEnabled: false,
      minimumVersions: Object.fromEntries(Object.entries(store.data.mobileMinimumVersions)
        .map(([app, version]) => [app, configuredMinimum ?? version])),
      minimumSupportedAppVersion: configuredMinimum,
      push: { enabled: false, securityNotices: false, alerts: false },
      passkeys: { requiredForPrivilegedRoles: true, biometricMaterialReceived: false },
    };
  });
  route('POST', '/api/mobile/devices', 'auth', ({ user, body, req }) => {
    const platform = String(body.platform || '');
    const app = String(body.app || '');
    const deviceId = String(body.deviceId || '');
    const version = String(body.version || '');
    if (!['android', 'ios', 'ipados'].includes(platform)) throw httpErr(400, 'platform must be android, ios or ipados');
    if (!['field', 'citizen', 'operations'].includes(app)) throw httpErr(400, 'app must be field, citizen or operations');
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(deviceId)) throw httpErr(400, 'deviceId must contain 8 to 80 safe characters');
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw httpErr(400, 'version must be a semantic version');
    store.data.mobileDevices ??= [];
    const nowAt = now();
    const device = {
      id: deviceId,
      userId: user.id,
      platform,
      app,
      version,
      attestation: body.attestation === true ? 'reported' : 'none',
      registeredAt: nowAt,
      lastSeenAt: nowAt,
      revokedAt: null,
      pushNoticeEnabled: body.pushNoticeEnabled === true,
    };
    const at = store.data.mobileDevices.findIndex((d) => d.userId === user.id && d.id === deviceId);
    if (at >= 0) store.data.mobileDevices[at] = { ...store.data.mobileDevices[at], ...device };
    else store.data.mobileDevices.push(device);
    store.audit(user.email, 'mobile.device.register', { deviceId, platform, app, version });
    store.save();
    return { device: { id: deviceId, platform, app, version, revokedAt: null } };
  });
  route('DELETE', '/api/mobile/devices/:deviceId', 'auth', ({ user, params }) => {
    store.data.mobileDevices ??= [];
    const d = store.data.mobileDevices.find((x) => x.userId === user.id && x.id === params.deviceId);
    if (!d) throw httpErr(404, 'device not found');
    d.revokedAt = now();
    d.lastSeenAt = d.revokedAt;
    store.audit(user.email, 'mobile.device.revoke', { deviceId: d.id, platform: d.platform, app: d.app });
    store.save();
    return { ok: true, deviceId: d.id, revokedAt: d.revokedAt };
  });
  route('POST', '/api/mobile/evidence/upload-url', 'field:submit', ({ user, body }) => {
    const hash = String(body.sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(hash)) throw httpErr(400, 'sha256 must be 64 hexadecimal characters');
    const mime = String(body.mime || '');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) throw httpErr(400, 'mime must be jpeg, png or webp');
    const size = Number(body.size);
    if (!Number.isInteger(size) || size < 1 || size > 150 * 1024 * 1024) throw httpErr(400, 'size must be from 1 byte to 150 MB');
    const r2 = r2FromEnv(process.env);
    if (!r2) throw httpErr(503, 'evidence object storage is not configured');
    const key = `evidence/${user.id}/${hash}`;
    const signed = presignPutHash(r2, key, hash, mime);
    store.audit(user.email, 'mobile.evidence.url', { sha256: hash, size, mime });
    store.save();
    return { uploadUrl: signed.url, headers: signed.headers, objectKey: key, sha256: hash, expiresInSeconds: 900 };
  });
  route('POST', '/api/mobile/sync', 'field:submit', fieldRoute(({ user, body }) =>
    applySyncBatch(store, user, body, { inScope, now: new Date() })));
  route('GET', '/api/field/submissions', 'field:review', ({ user }) => ({
    submissions: (store.data.fieldSubmissions ?? []).filter((s) => inScope(user, { district: s.district })).slice().reverse(),
  }));
  route('POST', '/api/field/submissions/:id/review', 'field:review', fieldRoute(({ user, params, body }) => ({
    submission: reviewSubmission(store, user, params.id, body.decision, body.note, { inScope, now: new Date() }),
  })));

  // Accepted field correction becomes a change request (architecture 17.1). The steward who accepted it
  // does not approve it; approvals must come from two different roles (see the field.correction action).
  route('POST', '/api/field/submissions/:id/change', 'data:upload', changeRoute(({ user, params }) => {
    const sub = findSubmission(params.id);
    if (!sub) throw httpErr(404, 'no such submission');
    if (!inScope(user, { district: sub.district })) throw httpErr(403, 'submission is outside your assigned scope');
    if (sub.status !== 'accepted') throw httpErr(409, 'accept the submission before raising a change');
    const cr = engine.submit({
      type: 'field.correction',
      payload: { submissionId: sub.id, unitId: sub.unitId },
      reason: `Field correction ${sub.id}, accepted by ${sub.review?.by ?? 'a data steward'}`,
      evidence: null,
      actor: user,
      draft: false,
    });
    return { change: publicChange(cr, actions) };
  }));

  // UDBHAV routes. Writes here create records; publishing is a change request (dataset.publish).
  const geoOf = () => {
    store.data.geography ??= { units: {}, crosswalks: [] };
    return store.data.geography;
  };
  const today = () => new Date().toISOString().slice(0, 10);

  route('GET', '/api/geography', 'read:public', () => {
    const g = geoOf();
    const day = today();
    const units = Object.values(g.units)
      .map((u) => ({ ...u, active: u.validFrom <= day && (u.validTo === null || day < u.validTo) }))
      .sort((a, b) => a.hierarchy.localeCompare(b.hierarchy) || a.code.localeCompare(b.code));
    return { asOf: day, units, crosswalks: g.crosswalks };
  });

  route('GET', '/api/geography/units/:id/boundary', 'read:public', ({ params, url }) => ({
    history: boundaries.boundaryHistory(store.data, params.id),
    active: boundaries.activeBoundary(store.data, params.id, url.searchParams.get('on') ?? undefined),
  }));

  route('GET', '/api/geography/locate', 'read:public', ({ url }) => {
    const num = (k) => {
      const v = url.searchParams.get(k);
      return v == null || v === '' ? NaN : Number(v);
    };
    try {
      return boundaries.locate(store.data, num('lon'), num('lat'), url.searchParams.get('on') ?? undefined);
    } catch (err) {
      if (err instanceof boundaries.BoundaryError) throw httpErr(400, err.message);
      throw err;
    }
  });

  route('GET', '/api/geography/overlaps', 'read:public', ({ url }) => ({
    overlaps: boundaries.overlapCandidates(store.data, url.searchParams.get('on') ?? undefined),
  }));

  route('GET', '/api/geography/units/:id', 'read:public', ({ params }) => {
    const g = geoOf();
    const unit = g.units[params.id];
    if (!unit) throw httpErr(404, 'unit not found');
    const day = today();
    return {
      unit,
      ancestors: geography.ancestorsOf({ geography: g }, unit.id).map((a) => ({ id: a.id, level: a.level, name: a.name, code: a.code })),
      children: geography.childrenOn({ geography: g }, unit.id, day),
      crosswalks: geography.crosswalksFor({ geography: g }, unit.id),
    };
  });

  route('GET', '/api/schemas', 'read:public', () => ({
    schemas: Object.values(store.data.schemas ?? {}).map((e) => {
      const last = e.versions[e.versions.length - 1];
      return { id: e.id, name: last.definition.name, latestVersion: last.number, versions: e.versions.length, fields: last.definition.fields.length };
    }),
  }));

  route('GET', '/api/schemas/:id', 'read:public', ({ params }) => {
    const e = (store.data.schemas ?? {})[params.id];
    if (!e) throw httpErr(404, 'schema not found');
    return { id: e.id, versions: e.versions.map((v) => ({ number: v.number, createdBy: v.createdBy, createdAt: v.createdAt, hash: v.hash, fields: v.definition.fields.length })), definition: e.versions[e.versions.length - 1].definition };
  });

  route('GET', '/api/schemas/:id/template', 'read:public', ({ params }) => {
    const latest = schema.latest(store.data.schemas ?? {}, params.id);
    if (!latest) throw httpErr(404, 'schema not found');
    return { schema: params.id, version: latest.number, csv: schema.templateCsv(latest.definition), form: schema.formFields(latest.definition) };
  });

  route('POST', '/api/datasets/from-schema', 'data:upload', changeRoute(({ user, body }) => {
    const cr = engine.submit({
      type: 'dataset.register',
      payload: { schemaId: String(body.schemaId ?? '') },
      reason: body.reason,
      evidence: body.evidence,
      effectiveAt: body.effectiveAt || null,
      actor: user,
      draft: !!body.draft,
    });
    return { change: publicChange(cr, actions) };
  }));

  // Reports (PDF section 10): built from published data only; every export is audited with its content hash.
  route('POST', '/api/reports', 'read:public', ({ user, body }) => {
    const format = String(body.format || 'csv');
    if (!['csv', 'json', 'pdf', 'xlsx'].includes(format)) throw httpErr(400, 'format must be csv, json, pdf or xlsx');
    return submitOrRun({ kind: 'report.build', payload: { format, scopeUnitId: body.scopeUnitId ? String(body.scopeUnitId) : null, requestedBy: user.email, at: new Date().toISOString() } });
  });

  // Field to governed data (PDF Workflow C): accepted field submissions are staged as a dataset upload version.
  // The version is then checked, reviewed and published like any other upload. Idempotent per set of submissions.
  protectedRoute('POST', '/api/field/export', 'data:upload', 'field.export', ({ user, body }) =>
    submitOrRun({ kind: 'field.export', payload: { datasetId: String(body.datasetId ?? ''), kind: body.kind ?? null, requestedBy: user.email } }));

  route('GET', '/api/datasets', 'read:public', ({ url }) => {
    const p = apiContract.paginate(url, Object.values(store.data.datasets).map(udbhav.publicDataset));
    return { datasets: p.items, total: p.total, limit: p.limit, offset: p.offset, nextOffset: p.nextOffset };
  });

  route('GET', '/api/datasets/:id/versions', 'read:public', ({ params }) => {
    if (!store.data.datasets[params.id]) throw httpErr(404, 'no such dataset');
    return { versions: store.data.datasetVersions.filter((v) => v.datasetId === params.id).map(udbhav.publicVersion) };
  });

  route('POST', '/api/datasets', 'data:upload', ({ user, body }) => {
    try {
      const ds = udbhav.registerDataset(store.data, body, user.email);
      store.audit(user.email, 'dataset.register', { id: ds.id, classification: ds.classification });
      store.save();
      return { dataset: udbhav.publicDataset(ds) };
    } catch (err) {
      if (err instanceof udbhav.UdbhavError) throw httpErr(400, err.message);
      throw err;
    }
  });

  const processVersion = ({ user, params, body, jobId = null }) => {
    let csv = String(body.csv ?? '');
    let inputFormat = 'csv';
    let inputErrors = [];
    if (body.contentBase64 !== undefined) {
      // Binary input (Excel): base64 from the browser, scanned and converted to CSV.
      try {
        const r = inputs.toCsvFromBytes(Buffer.from(String(body.contentBase64), 'base64'), String(body.filename || 'upload'));
        csv = r.csvText;
        inputFormat = r.format;
        inputErrors = r.errors;
      } catch (err) {
        if (err instanceof inputs.InputError) throw httpErr(400, err.message);
        throw err;
      }
    } else if (body.content !== undefined) {
      // JSON, JSON Lines or GeoJSON: scanned and converted to CSV; conversion errors are returned, never dropped.
      try {
        const r = inputs.toCsv(String(body.content), String(body.filename || 'upload'));
        csv = r.csvText;
        inputFormat = r.format;
        inputErrors = r.errors;
      } catch (err) {
        if (err instanceof inputs.InputError) throw httpErr(400, err.message);
        throw err;
      }
    }
    if (!csv.trim()) throw httpErr(400, 'csv or content is required');
    if (csv.length > core.UPLOAD_MAX_BYTES) throw httpErr(413, 'input exceeds 5 MB; split the file');
    try {
      // Idempotency key (PDF section 12): a retried request with the same key returns the version it already made.
      const idemKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 128) : null;
      if (idemKey) {
        const prior = store.data.datasetVersions.find((x) => x.datasetId === params.id && x.idempotencyKey === idemKey);
        if (prior) return { version: udbhav.publicVersion(prior), schema: udbhav.detectSchema(csv), format: inputFormat, inputErrors, duplicate: true };
      }
      let scopeIds = null;
      const scopeUnitId = body.scopeUnitId ? String(body.scopeUnitId) : null;
      if (scopeUnitId) {
        try {
          scopeIds = geography.unitsWithin(store.data, scopeUnitId);
        } catch (err) {
          throw httpErr(400, err.message);
        }
      }
      const v = udbhav.createVersion(store.data, params.id, csv, { jobId,
        idempotencyKey: idemKey,
        uploadedBy: user.email,
        filename: body.filename,
        unitIds: new Set(Object.keys(store.data.units)),
        scopeIds,
        scopeUnitId,
      });
      store.audit(user.email, 'dataset.upload', { id: v.id, accepted: v.acceptedCount, quarantined: v.quarantineCount });
      store.save();
      return { version: udbhav.publicVersion(v), schema: udbhav.detectSchema(csv), format: inputFormat, inputErrors };
    } catch (err) {
      if (err instanceof udbhav.UdbhavError) throw httpErr(400, err.message);
      throw err;
    }
  };

  // ---- Jobs (D7). Long work runs as a job. Production records the job and returns 202; the worker runs it. Development
  // and tests (NIRAPAD_JOB_MODE=inline, or any store without a database) run the same job inside the request.
  const jobMode = opts.jobMode ?? process.env.NIRAPAD_JOB_MODE ?? (store.client ? 'worker' : 'inline');
  const asPermanent = (fn) => async (job) => {
    try { return await fn(job); } catch (err) {
      if (err.status && err.status >= 400 && err.status < 500) err.permanent = true;
      throw err;
    }
  };
  async function submitOrRun({ kind, payload, dedupeKey = null }) {
    const sub = await jobs.submit(store, { kind, payload, dedupeKey });
    if (jobMode !== 'inline') {
      store.save();
      return { __reply: true, status: 202, body: { job: { id: sub.id, kind, status: 'queued' } } };
    }
    // A repeat of a job that already finished returns its result, marked as a duplicate: nothing is done twice.
    if (!sub.created) {
      const prior = await jobs.status(store, sub.id);
      if (prior?.status === 'done') return { ...prior.result, duplicate: true };
    }
    for (let i = 0; i < 100; i++) {
      const st = await jobs.status(store, sub.id);
      if (st?.status === 'done') return st.result;
      if (st?.status === 'dead') throw httpErr(500, st.lastError || 'the job failed');
      const r = await jobs.runOne(store, runners, { holder: 'inline' });
      if (!r) break;
      if (r.id === sub.id && r.outcome !== 'done') throw httpErr(r.status ?? 500, r.error || 'the job failed');
    }
    throw httpErr(500, 'the job did not complete');
  }
  // Report generation (D7): the job's handler. Renders the report and returns it as the job's result.
  function buildReportResult(payload) {
    const format = String(payload.format || 'csv');
    const scopeUnitId = payload.scopeUnitId ? String(payload.scopeUnitId) : null;
    try {
      const report = reports.buildReport(store.data, { scopeUnitId, requestedBy: payload.requestedBy, at: payload.at });
      let bytes;
      let mime;
      if (format === 'csv') { bytes = Buffer.from(reports.renderCsv(report), 'utf8'); mime = 'text/csv'; }
      else if (format === 'json') { bytes = Buffer.from(reports.renderJson(report), 'utf8'); mime = 'application/json'; }
      else if (format === 'pdf') { bytes = reports.renderPdf(report); mime = 'application/pdf'; }
      else if (format === 'xlsx') { bytes = reports.renderXlsx(report); mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'; }
      else throw httpErr(400, 'format must be csv, json, pdf or xlsx');
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const filename = `nirapad-report-${report.scope ? report.scope.code : 'all'}-${report.meta.generatedAt.slice(0, 10)}.${format}`;
      store.audit(payload.requestedBy, 'report.export', { format, scope: report.scope ? report.scope.id : null, sources: report.meta.sourceCount, units: report.meta.unitCount, sha256 });
      store.save();
      return { filename, mime, format, sha256, bytes: bytes.length, contentBase64: bytes.toString('base64'), meta: report.meta };
    } catch (err) {
      if (err instanceof reports.ReportError) throw httpErr(400, err.message);
      throw err;
    }
  }

  // Field export (D7): the job's handler. Builds the CSV of accepted submissions and versions it once per set.
  function fieldExportResult(payload) {
    const datasetId = String(payload.datasetId ?? '');
    const ds = store.data.datasets[datasetId];
    if (!ds) throw httpErr(404, 'dataset not found');
    const picked = (store.data.fieldSubmissions ?? []).filter((x) => x.status === 'accepted' && (!payload.kind || x.kind === payload.kind));
    if (!picked.length) throw httpErr(400, 'no accepted field submissions to export');
    const payloadKeys = [...new Set(picked.flatMap((x) => Object.keys(x.payload ?? {})))].filter((k) => !['unit_id', 'observed_at'].includes(k));
    const header = ['unit_id', 'observed_at', ...payloadKeys];
    const cell = safeCell;
    const lines = [header.join(',')];
    for (const x of picked) lines.push([x.unitId, x.observedAt, ...payloadKeys.map((k) => (x.payload ?? {})[k])].map(cell).join(','));
    const key = 'field-export:' + crypto.createHash('sha256').update(picked.map((x) => x.id).sort().join('|')).digest('hex').slice(0, 40);
    const prior = store.data.datasetVersions.find((v) => v.datasetId === datasetId && v.idempotencyKey === key);
    if (prior) return { version: udbhav.publicVersion(prior), exported: picked.length, duplicate: true };
    let v;
    try {
      v = udbhav.createVersion(store.data, datasetId, lines.join('\n') + '\n', {
        uploadedBy: payload.requestedBy, filename: `field-export-${datasetId}.csv`, idempotencyKey: key,
        unitIds: new Set(Object.keys(store.data.units)),
      });
    } catch (err) {
      if (err instanceof udbhav.UdbhavError) throw httpErr(400, err.message);
      throw err;
    }
    store.audit(payload.requestedBy, 'field.export', { datasetId, version: v.number, submissions: picked.length, accepted: v.acceptedCount, quarantined: v.quarantineCount });
    store.save();
    return { version: udbhav.publicVersion(v), exported: picked.length, duplicate: false };
  }

  // Scheduled ingestion (D7). The system account is the uploader; the source's licence and approvals are recorded with it.
  const sha256Bytes = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const INGESTION_USER = { id: 'system:ingestion', email: 'ingestion@system.nirapad', role: 'data_steward', geoScope: '*' };
  async function ingestSourceResult(payload, jobId) {
    // Approvals are re-checked against the live registries at run time (audit finding 12). A failure is permanent.
    const verdict = ingestion.verifyApprovals({ ...payload, configHash: undefined, approvals: payload.approvals }, {
      users: store.data.users, datasets: store.data.datasets, now: new Date(),
    });
    const expectedHash = ingestion.sourceConfigHash(payload);
    if (payload.configHash !== expectedHash) verdict.push('the source configuration does not match the hash its approvals cover');
    if (verdict.length) throw Object.assign(new Error(`ingestion refused: ${verdict.join('; ')}`), { permanent: true });
    const source = { url: payload.url, maxBytes: payload.maxBytes };
    const buf = await ingestion.fetchSource(source, { fetchImpl: opts.fetchImpl, lookup: opts.lookup });
    const hash = sha256Bytes(buf);
    const last = store.data.ingestionState[payload.sourceId];
    if (last && last.lastHash === hash) {
      store.data.ingestionState[payload.sourceId] = { ...last, lastCheckedAt: new Date().toISOString(), lastOutcome: 'unchanged' };
      store.audit('system:ingestion', 'ingestion.unchanged', { sourceId: payload.sourceId, licence: payload.licence });
      return { sourceId: payload.sourceId, outcome: 'unchanged' };
    }
    const body = payload.format === 'csv' ? { csv: buf.toString('utf8'), filename: `${payload.sourceId}.csv` } : { content: buf.toString('utf8'), filename: `${payload.sourceId}.${payload.format}` };
    const out = await processVersion({ user: INGESTION_USER, params: { id: payload.datasetId }, body, jobId });
    const now = new Date().toISOString();
    store.data.ingestionState[payload.sourceId] = { lastHash: hash, lastRunAt: now, lastCheckedAt: now, lastOutcome: 'ingested', version: out.version?.number ?? null, licence: payload.licence };
    store.audit('system:ingestion', 'ingestion.ingested', { sourceId: payload.sourceId, datasetId: payload.datasetId, version: out.version?.number ?? null, licence: payload.licence, sha256: hash });
    return { sourceId: payload.sourceId, outcome: 'ingested', version: out.version };
  }
  const runners = {
    'dataset.process': asPermanent(({ id, payload }) => {
      const prior = store.data.datasetVersions.find((v) => v.jobId === id);
      if (prior) return { version: udbhav.publicVersion(prior), duplicate: true };
      return processVersion({ user: payload.user, params: { id: payload.datasetId }, body: payload.body, jobId: id });
    }),
    'replay.run': asPermanent(({ id, payload }) => {
      const prior = store.data.replayRuns.find((r) => r.jobId === id);
      if (prior) return { run: prior, duplicate: true };
      const run = runReplay(payload.event, payload.actor);
      run.jobId = id;
      store.save();
      return { run };
    }),
    'report.build': asPermanent(({ payload }) => buildReportResult(payload)),
    'field.export': asPermanent(({ payload }) => fieldExportResult(payload)),
    'ingest.source': asPermanent(({ id, payload }) => ingestSourceResult(payload, id)),
  };

  // The dataset version request: the body becomes the job payload; validation, conversion and versioning run in the job.
  route('POST', '/api/datasets/:id/versions', 'data:upload', async ({ user, params, body }) => {
    if (body.csv === undefined && body.content === undefined && body.contentBase64 === undefined) throw httpErr(400, 'csv or content is required');
    const dedupeKey = body.idempotencyKey ? `version:${params.id}:${String(body.idempotencyKey).slice(0, 128)}:${user.email}` : null;
    return submitOrRun({ kind: 'dataset.process', payload: { datasetId: params.id, user: { id: user.id, email: user.email, role: user.role, geoScope: user.geoScope }, body }, dedupeKey });
  });


  route('GET', '/api/units/:id/indicators', 'read:public', ({ params, user }) => {
    geoGuard.requireUnitScope(store.data, user, params.id, httpErr);
    return { unitId: params.id, indicators: store.data.indicators[params.id] ?? {} };
  });

  // Handlers for outbox event types. Each must be idempotent: recalc records a completed job and skips it on repeat.
  function outboxHandlers() {
    return {
      'dataset.version.published': (event) =>
        recalc.runForPublished(store.data, event.payload, new Date().toISOString()).map((j) => ({ subsystem: j.subsystem, status: j.status })),
    };
  }

  route('POST', '/api/recalc/hazard', 'system:scheduler', ({ user }) => {
    const units = Object.keys(store.data.units);
    const job = recalc.runVarsha(store.data, units, new Date().toISOString());
    store.audit(user.email, 'hazard.recompute', { units: units.length, status: job.status });
    store.save();
    return { job };
  });

  route('POST', '/api/recalc/landslide', 'system:scheduler', ({ user }) => {
    const units = Object.keys(store.data.units);
    const job = recalc.runLandslide(store.data, units, new Date().toISOString());
    store.audit(user.email, 'landslide.recompute', { units: units.length, status: job.status });
    store.save();
    return { job };
  });

  route('POST', '/api/recalc/agriculture', 'system:scheduler', ({ user }) => {
    const units = Object.keys(store.data.units);
    const job = recalc.runAgriculture(store.data, units, new Date().toISOString());
    store.audit(user.email, 'agriculture.recompute', { units: units.length, status: job.status });
    store.save();
    return { job };
  });

  route('POST', '/api/recalc/urban', 'system:scheduler', ({ user }) => {
    const units = Object.keys(store.data.units);
    const job = recalc.runUrban(store.data, units, new Date().toISOString());
    store.audit(user.email, 'urban.recompute', { units: units.length, status: job.status });
    store.save();
    return { job };
  });

  route('GET', '/api/villages/:id', 'read:public', ({ params, user }) => {
    geoGuard.requireUnitScope(store.data, user, params.id, httpErr);
    return { profile: villageProfile(store.data, params.id, new Date().toISOString()) };
  });

  // Dashboards at every geographic level (G13): the national view, then each unit's drill-down with coverage.
  const atParam = (url) => {
    const at = url.searchParams.get('at') || new Date().toISOString().slice(0, 10);
    if (!dashboards.DATE_RE.test(at)) throw httpErr(400, 'at must be a date in yyyy-mm-dd form');
    return at;
  };
  route('GET', '/api/dashboards/national', 'read:public', ({ url }) => dashboards.nationalView(store.data, atParam(url)));
  route('GET', '/api/dashboards/geography/:id', 'read:public', ({ params, url, user }) => {
    geoGuard.requireUnitScope(store.data, user, params.id, httpErr);
    const view = dashboards.geographyView(store.data, params.id, atParam(url));
    if (!view) throw httpErr(404, 'no such unit on that date');
    return view;
  });

  // The job worker's entry point (defect G5). It holds a database lease; this token proves the caller is that worker.
  route('POST', '/api/internal/jobs/tick', 'public', async ({ req, url }) => {
    const expected = opts.workerToken ?? process.env.NIRAPAD_WORKER_TOKEN ?? '';
    if (!expected) throw httpErr(503, 'the job worker is not enabled on this server');
    const given = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const same = crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(expected).digest());
    if (!same) throw httpErr(401, 'worker token rejected');
    const job = url.searchParams.get('job') || 'all';
    if (!['all', 'evaluation', 'outbox', 'integrity'].includes(job)) throw httpErr(400, 'job must be all, evaluation, outbox or integrity');
    // Fencing (audit finding 8): on a database deployment the tick must carry the lease the worker holds right now.
    // A worker that paused past its lease cannot trigger work that now belongs to another holder.
    if (store.client) {
      const name = String(req.headers['x-lease-name'] || '');
      const holder = String(req.headers['x-lease-holder'] || '');
      const fence = Number(req.headers['x-lease-fence']);
      if (name !== `job-${job}` && job !== 'all') throw httpErr(409, 'lease does not match the job');
      if (!holder || !(await assertLeaseFence(store.client, { name: name || `job-${job}`, holder, fence }))) {
        throw httpErr(409, 'stale lease holder: the job was taken over');
      }
    }
    return { ok: true, job, ...runJobs(job) };
  });

  route('GET', '/api/units/:id/aggregate', 'read:public', ({ params, user }) => {
    geoGuard.requireUnitScope(store.data, user, params.id, httpErr);
    return { aggregate: aggregateFor(store.data, params.id) };
  });

  // SANKHNAD routes. Phase 0 is shadow mode: dispatch records simulated receipts only.
  // A district-scoped account may only act on dispatch alerts for units in its district (404 otherwise).
  const requireDispatchScope = (user, id) => {
    const alert = (store.data.dispatchAlerts ?? []).find((a) => a.id === id);
    if (!geoGuard.alertInScope(store.data, user, alert)) throw httpErr(404, 'no such alert');
  };
  const dispatchErr = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof sankhnad.SankhnadError) throw httpErr(409, err.message);
      throw err;
    }
  };
  route('GET', '/api/dispatch/templates', 'alert:acknowledge', () => ({ templates: store.data.dispatchTemplates ?? [] }));
  route('POST', '/api/dispatch/templates', 'alert:approve', ({ user, body }) =>
    dispatchErr(() => {
      const template = sankhnad.registerTemplate(store.data, { ...body, approvedBy: user.email, approvedRole: user.role });
      store.audit(user.email, 'dispatch.template', { id: template.id, level: template.level });
      store.save();
      return { template };
    }));
  route('GET', '/api/dispatch/alerts', 'alert:acknowledge', ({ user }) => ({
    alerts: (store.data.dispatchAlerts ?? []).filter((a) => geoGuard.alertInScope(store.data, user, a)).slice().reverse(),
    mode: 'shadow',
  }));
  route('POST', '/api/dispatch/raise', 'system:scheduler', ({ user, body }) =>
    dispatchErr(() => {
      const r = sankhnad.raiseAlert(store.data, body);
      store.audit(user.email, 'dispatch.raise', { alert: r.alert?.id ?? null, created: r.created });
      store.save();
      return r;
    }));
  route('POST', '/api/dispatch/alerts/:id/confirm', 'alert:approve', ({ user, params }) =>
    dispatchErr(() => {
      requireDispatchScope(user, params.id);
      const alert = sankhnad.confirmAlert(store.data, params.id, { actor: user.email, role: user.role });
      store.audit(user.email, 'dispatch.confirm', { alert: alert.id, approvals: alert.approvals.length });
      store.save();
      return { alert };
    }));
  route('POST', '/api/dispatch/alerts/:id/dispatch', 'alert:approve', ({ user, params }) =>
    dispatchErr(() => {
      requireDispatchScope(user, params.id);
      const alert = sankhnad.dispatchAlert(store.data, params.id, { phase: process.env.NIRAPAD_PHASE ?? '0' });
      store.audit(user.email, 'dispatch.send', { alert: alert.id, mode: 'shadow' });
      store.save();
      return { alert };
    }));
  route('POST', '/api/dispatch/alerts/:id/ack', 'alert:acknowledge', ({ user, params }) =>
    dispatchErr(() => {
      requireDispatchScope(user, params.id);
      const alert = sankhnad.acknowledgeAlert(store.data, params.id, { actor: user.email });
      store.audit(user.email, 'dispatch.ack', { alert: alert.id });
      store.save();
      return { alert };
    }));
  route('POST', '/api/dispatch/escalate', 'system:scheduler', ({ user }) => {
    const escalated = sankhnad.escalationsDue(store.data, new Date().toISOString());
    store.audit(user.email, 'dispatch.escalate', { count: escalated.length });
    store.save();
    return { escalated };
  });

  route('GET', '/api/sources', 'read:public', () => ({
    sources: JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'config', 'sources.json'), 'utf8')).sources,
  }));

  route('GET', '/api/dispatch/kill', 'alert:acknowledge', () => ({ kill: store.data.killSwitch ?? { active: false } }));
  route('POST', '/api/dispatch/kill', 'alert:approve', ({ user, body }) =>
    dispatchErr(() => {
      const kill = sankhnad.activateKill(store.data, { actor: user.email, role: user.role, reason: body.reason, scope: body.scope });
      store.audit(user.email, 'dispatch.kill', { scope: kill.scope });
      store.save();
      return { kill };
    }));
  route('POST', '/api/dispatch/kill/release', 'alert:approve', ({ user }) =>
    dispatchErr(() => {
      const kill = sankhnad.releaseKill(store.data, { actor: user.email, role: user.role });
      store.audit(user.email, 'dispatch.kill.release', { active: kill.active, approvals: kill.releasedBy.length });
      store.save();
      return { kill };
    }));
  // Scoped stops: district and unit kills, emergency holds, break-glass (architecture 17.4).
  const ctlErr = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof killswitch.ControlError || err instanceof sankhnad.SankhnadError) throw httpErr(409, err.message);
      throw err;
    }
  };
  route('GET', '/api/dispatch/controls', 'alert:acknowledge', () => ({
    controls: store.data.scopedControls ?? [],
    overdueReviews: killswitch.overdueReviews(store.data).map((c) => c.id),
  }));
  route('POST', '/api/dispatch/controls', 'alert:approve', ({ user, body }) =>
    ctlErr(() => {
      const control = killswitch.activateControl(store.data, { actor: user.email, role: user.role, kind: body.kind, scope: body.scope, reason: body.reason });
      store.audit(user.email, 'dispatch.control.activate', { id: control.id, kind: control.kind, scope: control.scope });
      store.save();
      return { control };
    }));
  route('POST', '/api/dispatch/controls/:id/release', 'alert:approve', ({ user, params }) =>
    ctlErr(() => {
      const control = killswitch.releaseControl(store.data, { id: params.id, actor: user.email, role: user.role });
      store.audit(user.email, 'dispatch.control.release', { id: control.id, active: control.active, approvals: control.releasedBy.length });
      store.save();
      return { control };
    }));
  route('POST', '/api/dispatch/break-glass', 'system:admin', ({ user, body }) =>
    ctlErr(() => {
      const control = killswitch.breakGlass(store.data, { actor: user.email, role: user.role, scope: body.scope, reason: body.reason, minutes: body.minutes });
      store.audit(user.email, 'dispatch.break_glass', { id: control.id, scope: control.scope, expiresAt: control.expiresAt });
      store.save();
      return { control };
    }));
  route('POST', '/api/dispatch/break-glass/:id/review', 'system:admin', ({ user, params }) =>
    ctlErr(() => {
      const control = killswitch.reviewBreakGlass(store.data, { id: params.id, actor: user.email, role: user.role });
      store.audit(user.email, 'dispatch.break_glass.review', { id: control.id });
      store.save();
      return { control };
    }));

  route('GET', '/api/dispatch/alerts/:id/cap', 'alert:acknowledge', ({ params, user }) => {
    const alert = (store.data.dispatchAlerts ?? []).find((a) => a.id === params.id);
    if (!alert || !geoGuard.alertInScope(store.data, user, alert)) throw httpErr(404, 'no such alert');
    return { __reply: true, raw: true, status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${alert.id}.cap.xml"` }, body: Buffer.from(sankhnad.capXml(alert), 'utf8') };
  });

  route('POST', '/api/datasets/:id/dependencies', 'data:upload', ({ user, params, body }) => {
    try {
      const dep = udbhav.addDependency(store.data, params.id, body.subsystem, body.type, subsystemProducers());
      store.audit(user.email, 'dataset.dependency', dep);
      store.save();
      return { dependency: dep };
    } catch (err) {
      if (err instanceof udbhav.UdbhavError) throw httpErr(400, err.message);
      throw err;
    }
  });

  route('GET', '/api/field/submissions/:id/photo', 'field:review', async ({ user, params }) => {
    const s = (store.data.fieldSubmissions ?? []).find((x) => x.id === params.id);
    if (!s || !s.photoKey || !inScope(user, { district: s.district })) throw httpErr(404, 'no photo');
    const buf = store.data.blobs?.getAsync ? await store.data.blobs.getAsync(s.photoKey) : store.data.blobs?.get(s.photoKey);
    if (!buf) throw httpErr(404, 'photo is not available');
    return { __reply: true, raw: true, status: 200, headers: { 'Content-Type': s.photoMime || 'application/octet-stream' }, body: buf };
  });

  // Operational job and delivery detail is for auditors and administrators only, and never carries payloads or results.
  route('GET', '/api/jobs', 'audit:read', async () => {
    if (store.client) return { source: 'queue', jobs: await queue.recent(store.client, 200) };
    return { source: 'store', jobs: (store.data.jobs ?? []).slice(-200).reverse().map(({ payload, result, ...j }) => j) };
  });

  // Outbox (architecture 9): delivery status for everyone who can read jobs; drain, dead letters and replay are administrative.
  route('GET', '/api/outbox', 'audit:read', () => ({
    summary: outbox.summarize(store.data),
    events: (store.data.outbox ?? []).slice(-200).reverse().map(({ payload, ...e }) => e),
  }));
  route('GET', '/api/outbox/dead', 'ops:replay', () => ({ dead: outbox.deadLetters(store.data) }));
  route('POST', '/api/outbox/drain', 'ops:replay', ({ user }) => {
    const summary = outbox.drainDue(store.data, outboxHandlers(), new Date().toISOString());
    store.audit(user.email, 'outbox.drain', summary);
    store.save();
    return { summary, outbox: outbox.summarize(store.data) };
  });
  route('POST', '/api/outbox/:id/replay', 'ops:replay', ({ user, params }) => {
    let event;
    try {
      event = outbox.replay(store.data, params.id, { by: user.email, at: new Date().toISOString() });
    } catch (err) {
      if (err instanceof outbox.OutboxError) throw httpErr(409, err.message);
      throw err;
    }
    store.audit(user.email, 'outbox.replay', { id: event.id, type: event.type });
    store.save();
    return { event: { ...event, payload: undefined } };
  });

  // Subsystem contracts (architecture 8): public, contain no data values.
  route('GET', '/api/subsystems', 'read:public', () => ({
    handled: recalc.HANDLED_SUBSYSTEMS,
    contracts: listContracts().map((c) => ({ id: c.id, status: c.status, owner: c.owner, output: c.output, validated: c.validation.validated })),
  }));
  route('GET', '/api/subsystems/:id/contract', 'read:public', ({ params }) => {
    const c = contractFor(params.id);
    if (!c) throw httpErr(404, 'no such subsystem');
    return { contract: c };
  });

  route('GET', '/api/basemap', 'read:public', () => JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'config', 'basemap.json'), 'utf8')));

  route('GET', '/api/audit', 'audit:read', ({ url }) => {
    const p = apiContract.paginate(url, store.data.audit.slice().reverse(), { max: 500 });
    return { entries: p.items, total: p.total, limit: p.limit, offset: p.offset, nextOffset: p.nextOffset };
  });

  route('GET', '/api/ops/indicators', 'audit:read', () => {
    const v = store.verifyAudit();
    const auditOk = v === true || v?.ok === true ? true : v === false || v?.ok === false ? false : null;
    return ops.indicators(store.data, { auditOk });
  });

  route('GET', '/api/audit/verify', 'audit:read', ({ url }) => {
    // With checkpointEntries and checkpointHead (from /api/audit/checkpoint, stored off this server) the check also proves
    // the chain still contains that checkpoint: truncation and full rewrites fail here even when the plain chain verifies.
    const entries = url.searchParams.get('checkpointEntries');
    const head = url.searchParams.get('checkpointHead');
    if (entries === null && head === null) return store.verifyAudit();
    return store.verifyAgainstCheckpoint({ entries: Number(entries), head });
  });
  route('GET', '/api/audit/checkpoint', 'audit:read', () => store.auditCheckpoint());

  route('GET', '/api/status', 'read:public', () => {
    const counts = {};
    for (const r of [...store.data.readings, ...store.data.components, ...Object.values(store.data.units)]) {
      counts[r.data_class] = (counts[r.data_class] || 0) + 1;
    }
    return {
      phase: cfg.flags.phase,
      shadowMode: cfg.flags.shadow_mode,
      allowedDataClasses: core.DATA_CLASSES,
      dataClassCounts: counts,
      sources: cfg.sources,
      lastEvaluatedAt: store.data.lastEvaluatedAt,
      staleUnits: Object.values(store.data.units).filter((u) => u.kind === 'reach' && freshness(u.unit_id).stale).length,
      weightsVersion: store.data.weights.active.version,
      alertCounts: Object.values(store.data.alerts).reduce((m, a) => ((m[a.status] = (m[a.status] || 0) + 1), m), {}),
    };
  });

  route('GET', '/api/system', 'system:admin', () => ({
    flags: cfg.flags,
    store: {
      users: store.data.users.length,
      units: Object.keys(store.data.units).length,
      readings: store.data.readings.length,
      components: store.data.components.length,
      uploads: store.data.uploads.length,
      quarantineOpen: store.data.quarantine.filter((q) => !q.resolved).length,
      auditEntries: store.data.audit.length,
      sessions: store.data.sessions.filter((s) => Date.parse(s.expires) > Date.now()).length,
    },
    roles: ROLE_LABELS,
    lastEvaluatedAt: store.data.lastEvaluatedAt,
  }));

  route('GET', '/api/admin/export', 'system:admin', () => {
    return reply(
      {
        exportedAt: now(),
        phase: cfg.flags.phase,
        note: 'Phase 0 export. Password hashes and session tokens are excluded.',
        users: store.data.users.map(publicUser),
        changes: store.data.changes.map((c) => publicChange(c, actions)),
        units: store.data.units,
        readings: store.data.readings,
        components: store.data.components,
        transitions: store.data.transitions,
        alerts: store.data.alerts,
        weights: store.data.weights,
        replayRuns: store.data.replayRuns,
        uploads: store.data.uploads,
        quarantine: store.data.quarantine,
        audit: store.data.audit,
      },
      { headers: { 'Content-Disposition': `attachment; filename="nirapad-phase0-export-${now().slice(0, 10)}.json"` } },
    );
  });

  // ---------- change requests ----------
  route('GET', '/api/changes', 'read:public', ({ url }) => {
    const status = url.searchParams.get('status');
    const changes = store.data.changes
      .filter((c) => !status || c.status === status)
      .slice()
      .reverse()
      .map((c) => publicChange(c, actions));
    const open = store.data.changes.filter((c) => ['submitted', 'scheduled'].includes(c.status)).length;
    const p = apiContract.paginate(url, changes);
    return { changes: p.items, total: p.total, limit: p.limit, offset: p.offset, nextOffset: p.nextOffset, open };
  });

  // Retention: the policy and what it would purge now. Reading this changes nothing; a purge is a change request.
  route('GET', '/api/retention', 'system:admin', () => {
    const eligible = eligibleForPurge(store.data);
    return { policy: policySummary(), eligible: eligible.counts, purgeable: PURGEABLE_CLASSES };
  });
  route('GET', '/api/changes/types', 'read:public', () => ({
    types: Object.entries(actions).map(([type, a]) => ({
      type,
      title: a.title,
      perm: a.perm,
      risk: a.riskNote,
      approverRoles: a.approverRoles,
      roleDiversity: !!a.roleDiversity,
    })),
    riskClasses: Object.entries(RISK_CLASSES).map(([id, r]) => ({ id, ...r })),
    approvalWindowDays: APPROVAL_WINDOW_MS / 86400e3,
  }));

  route('GET', '/api/changes/:id', 'read:public', ({ params }) => ({ change: publicChange(engine.byId(params.id), actions) }));

  route('POST', '/api/changes', 'auth', changeRoute(({ user, body, req }) => {
    const unitId = body.payload?.unit_id;
    const ifMatch = req?.headers?.['if-match'];
    if (ifMatch && unitId) {
      const target = store.data.units[unitId];
      if (!target) throw httpErr(404, 'unit not found');
      if (String(ifMatch) !== etagOf(target)) throw httpErr(412, 'the unit changed since it was read; reload and submit again');
    }
    if (String(body.type || '') === 'quarantine.override') requireStepUp(req, 'quarantine.override');
    const cr = engine.submit({
      type: String(body.type || ''),
      payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
      reason: body.reason,
      evidence: body.evidence,
      effectiveAt: body.effectiveAt || null,
      actor: user,
      draft: !!body.draft,
    });
    return { change: publicChange(cr, actions) };
  }));

  route('POST', '/api/changes/:id/submit', 'auth', changeRoute(({ user, params }) => ({ change: publicChange(engine.submitDraft(params.id, user), actions) })));
  protectedRoute('POST', '/api/changes/:id/approve', 'auth', 'change.approve', changeRoute(({ user, params, body }) => ({ change: publicChange(engine.approve(params.id, user, body.note), actions) })));
  protectedRoute('POST', '/api/changes/:id/reject', 'auth', 'change.approve', changeRoute(({ user, params, body }) => ({ change: publicChange(engine.reject(params.id, user, body.reason), actions) })));
  route('POST', '/api/changes/:id/withdraw', 'auth', changeRoute(({ user, params }) => ({ change: publicChange(engine.withdraw(params.id, user), actions) })));
  route('POST', '/api/changes/:id/rollback', 'auth', changeRoute(({ user, params, body }) => ({ change: publicChange(engine.requestRollback(params.id, user, body.reason), actions) })));

  // Applies scheduled changes that are due and expires stale approvals. The same step runs on the timer.
  route('POST', '/api/changes/apply-due', 'system:admin', changeRoute(() => engine.tick()));

  // Literal routes must win over parameterised ones (e.g. /api/alerts/export.csv vs /api/alerts/:id).
  routes.sort((a, b) => a.specificity - b.specificity);

  // ---------- request pipeline ----------
  function setSecurityHeaders(res, hsts) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (hsts) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  function sendJson(res, status, body, headers = {}) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    });
    res.end(JSON.stringify(body));
  }

  const readBody = (req, limit = 6 * 1024 * 1024) =>
    new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(httpErr(413, 'request body too large'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return reject(httpErr(400, 'body must be JSON'));
        }
        if (hasReservedKey(parsed)) return reject(httpErr(400, 'the request uses a reserved field name'));
        resolve(parsed);
      });
      req.on('error', reject);
    });

  async function handleApi(req, res, url) {
    // Architecture v3.0 §12: /v1/... and /api/v1/... are served by the same handlers as /api/... ; bare /api/ stays.
    const apiPath = url.pathname.replace(/^\/(api\/)?v1(?=\/)/, '/api');
    const match = routes.find((r) => r.method === req.method && r.re.test(apiPath));
    if (match) req._route = match.pattern;
    if (!match) {
      const other = routes.some((r) => r.re.test(apiPath));
      throw httpErr(other ? 405 : 404, other ? 'method not allowed' : 'no such endpoint');
    }
    const mobileApp = String(req.headers['x-nirapad-app'] || '').trim().toLowerCase();
    const mobileVersion = String(req.headers['x-nirapad-app-version'] || '').trim();
    if (mobileApp && mobileVersion) {
      const minimums = store.data.mobileMinimumVersions ?? {};
      const minimumKey = ({
        'android-field': 'androidField',
        'android-citizen': 'androidCitizen',
        'ios-field': 'iosField',
        'ios-citizen': 'iosCitizen',
        'ipados-field': 'iosField',
        'ipados-citizen': 'iosCitizen',
      })[mobileApp];
      const configuredMinimum = /^\d+\.\d+\.\d+$/.test(process.env.NIRAPAD_MINIMUM_APP_VERSION || '')
        ? process.env.NIRAPAD_MINIMUM_APP_VERSION
        : null;
      const minimum = configuredMinimum ?? (minimumKey ? minimums[minimumKey] : null);
      if (minimum && /^\d+\.\d+\.\d+$/.test(mobileVersion) && /^\d+\.\d+\.\d+$/.test(minimum)) {
        const parts = (v) => v.split('.').map(Number);
        const actual = parts(mobileVersion);
        const required = parts(minimum);
        const outdated = actual[0] !== required[0] ? actual[0] < required[0] :
          actual[1] !== required[1] ? actual[1] < required[1] : actual[2] < required[2];
        if (outdated) throw Object.assign(httpErr(426, 'update this app before continuing'), { code: 'upgrade_required', details: { minimumVersion: minimum } });
      }
    }
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'nirapad') {
      throw httpErr(403, 'missing request header (CSRF protection)');
    }
    const user = currentUser(req);
    if (match.perm !== 'public') {
      if (!user) throw httpErr(401, 'sign in required');
      const rotating = findUser(user.id);
      if (rotating?.mustRotatePassword && !ROTATION_EXEMPT.has(apiPath)) throw httpErr(403, 'change your password before continuing');
      if (match.perm !== 'auth' && !can(user, match.perm)) throw httpErr(403, `requires permission: ${match.perm}`);
      if (stepUpMode === 'enforce' && passkeys.configured && PASSKEY_REQUIRED_ROLES.has(user.role) && !PASSKEY_EXEMPT.has(apiPath)) {
        const holder = findUser(user.id);
        if (!holder || !passkeysOf(holder).length) throw httpErr(403, 'add a passkey to this account to continue; privileged roles require one');
      }
    }
    // Sensitive actions (audit finding 10): a fresh passkey confirmation is required before the handler runs.
    const riskAction = riskActionFor(req.method, match.pattern);
    if (riskAction) requireStepUp(req, riskAction);
    const params = Object.fromEntries(Object.entries(apiPath.match(match.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    const body = req.method === 'GET' ? {} : await readBody(req);
    if (req.session?.restricted && !EMERGENCY_API.test(apiPath)) {
      throw httpErr(403, 'this session is restricted to emergency recovery tasks');
    }
    const out = await match.fn({ req, res, url, params, body, user });
    // A change is acknowledged only once it has reached the database (defect M5), so a crash cannot drop a reply the client saw.
    if (req.method !== 'GET') await store.flush?.();
    if (out?.__reply && out.raw) {
      res.writeHead(out.status ?? 200, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...out.headers });
      return res.end(out.body);
    }
    if (out?.__reply) return sendJson(res, out.status ?? 200, out.body, out.headers);
    return sendJson(res, 200, out);
  }

  // RFC 9116 disclosure file. Served only when both fields are configured, so nothing is published by default.
  function serveSecurityTxt(res) {
    const contact = process.env.NIRAPAD_SECURITY_CONTACT;
    const expires = process.env.NIRAPAD_SECURITY_EXPIRES;
    if (!contact || !expires || Number.isNaN(Date.parse(expires))) return sendText(res, 404, 'not found');
    const body = `Contact: ${contact}\nExpires: ${new Date(expires).toISOString()}\nPreferred-Languages: en, hi\nCanonical: ${process.env.NIRAPAD_PUBLIC_ORIGIN ? `${process.env.NIRAPAD_PUBLIC_ORIGIN}/.well-known/security.txt` : ''}\n`.replace(/^Canonical: \n$/m, '');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
  }

  // App links: these two files prove that the Android and iOS apps belong to this site, so the apps can open
  // it directly and use passkeys. Each is served only when its setting is present and in the expected format.
  function serveAppLinks(res, which) {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' };
    if (which === 'android') {
      const legacyPkg = process.env.NIRAPAD_ANDROID_PACKAGE || '';
      const fieldPkg = process.env.NIRAPAD_ANDROID_FIELD_PACKAGE || '';
      const citizenPkg = process.env.NIRAPAD_ANDROID_CITIZEN_PACKAGE || '';
      const configuredPkgs = fieldPkg || citizenPkg
        ? [fieldPkg, citizenPkg].filter(Boolean)
        : (legacyPkg ? [legacyPkg] : []);
      const certs = (process.env.NIRAPAD_ANDROID_SHA256 || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
      const uniquePkgs = [...new Set(configuredPkgs)];
      const okPkgs = uniquePkgs.length > 0 && uniquePkgs.every((pkg) => /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(pkg));
      const okCerts = certs.length > 0 && certs.every((c) => /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(c));
      if (!okPkgs || !okCerts) return sendText(res, 404, 'not found');
      const body = uniquePkgs.map((packageName) => ({
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: packageName, sha256_cert_fingerprints: certs },
      }));
      res.writeHead(200, headers);
      return res.end(JSON.stringify(body));
    }
    const legacyAppId = process.env.NIRAPAD_IOS_APP_ID || '';
    const fieldAppId = process.env.NIRAPAD_IOS_FIELD_APP_ID || '';
    const citizenAppId = process.env.NIRAPAD_IOS_CITIZEN_APP_ID || '';
    const appIds = fieldAppId || citizenAppId
      ? [fieldAppId, citizenAppId].filter(Boolean)
      : (legacyAppId ? [legacyAppId] : []);
    const uniqueAppIds = [...new Set(appIds)];
    if (!uniqueAppIds.length || !uniqueAppIds.every((appId) => /^[A-Z0-9]{10}\.[a-zA-Z0-9.-]+$/.test(appId))) {
      return sendText(res, 404, 'not found');
    }
    const body = {
      webcredentials: { apps: uniqueAppIds },
      applinks: { details: uniqueAppIds.map((appId) => ({ appID: appId, paths: ['/citizen/*', '/field/*', '/control-room/*'] })) },
    };
    res.writeHead(200, headers);
    return res.end(JSON.stringify(body));
  }

  function serveFile(res, rel) {
    const file = path.normalize(path.join(WEB, rel));
    if (!file.startsWith(WEB + path.sep) && file !== WEB) return sendText(res, 404, 'not found');
    let target = file;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return sendText(res, 404, 'not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(target)] || 'application/octet-stream',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; font-src 'self'; object-src 'none'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      // Pages hold signed-in content: never store them. Scripts and styles may revalidate.
      'Cache-Control': target.endsWith('.html') ? 'no-store' : 'no-cache',
    });
    fs.createReadStream(target).pipe(res);
  }

  function sendText(res, status, text, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
    res.end(text);
  }

  function handlePage(req, res, url) {
    const p = url.pathname;
    if (p === '/') {
      res.writeHead(302, { Location: '/login/' });
      return res.end();
    }
    const area = p.split('/')[1];
    // Service workers are generated per build so an installed app always gets the newest version without reinstalling.
    if (p === '/field/sw.js' || p === '/citizen/sw.js') {
      const area = p.split('/')[1];
      const tpl = fs.readFileSync(path.join(WEB, p), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      return res.end(renderServiceWorker(tpl, BUILD_ID, shellFor(WEB, area)));
    }
    if (area === 'shared' || area === 'login' || area === 'citizen') return serveFile(res, p);
    if (area === 'field' && FIELD_PUBLIC_FILES.has(p)) return serveFile(res, p);
    if (area !== 'control-room' && area !== 'admin' && area !== 'field') return sendText(res, 404, 'not found');
    const user = currentUser(req);
    if (!user) {
      res.writeHead(302, { Location: `/login/?next=${encodeURIComponent(p)}` });
      return res.end();
    }
    if (user.role === 'citizen' && area !== 'citizen') return sendText(res, 403, 'Citizen accounts use the citizen page.');
    if (area === 'admin' && (user.role === 'viewer' || user.role === 'field_officer')) {
      return sendText(res, 403, 'The administrator dashboard is for authorised personnel only.');
    }
    if (area === 'field' && !can(user, 'field:submit') && !can(user, 'field:review')) {
      return sendText(res, 403, 'The field app is for authorised field staff.');
    }
    return serveFile(res, p);
  }

  // Slow-client protection: bound header, request and idle time per connection.
  const server = http.createServer({ headersTimeout: 15000, requestTimeout: 30000, keepAliveTimeout: 5000, maxHeadersCount: 100 }, async (req, res) => {
    const t0 = process.hrtime.bigint();
    setSecurityHeaders(res, secureFlag === '1');
    res.on('finish', () => metrics.record({ method: req.method, route: req._route ?? (req.url?.startsWith('/api') ? 'unmatched' : 'static'), status: res.statusCode, durationMs: Number(process.hrtime.bigint() - t0) / 1e6 }));
    try {
      req.requestId = String(req.headers['x-request-id'] ?? crypto.randomUUID()).slice(0, 64);
      res.setHeader('X-Request-Id', req.requestId);
      const url = new URL(req.url, 'http://localhost');
      const unitPath = url.pathname.match(/^\/api\/units\/([^/]+)$/);
      if (req.method === 'GET' && unitPath && store.data.units[decodeURIComponent(unitPath[1])]) {
        res.setHeader('ETag', etagOf(store.data.units[decodeURIComponent(unitPath[1])]));
      }
      if (accessVerifier && url.pathname !== '/api/health') {
        try {
          req.accessEmail = (await accessVerifier(req.headers['cf-access-jwt-assertion'])).email;
        } catch (err) {
          if (!(err instanceof AccessError)) throw err;
          return sendText(res, 403, 'Access sign-in is required.');
        }
      }
      res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
      if (url.pathname === '/robots.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
        return res.end('User-agent: *\nDisallow: /\n');
      }
      if (url.pathname === '/.well-known/security.txt') return serveSecurityTxt(res);
      if (url.pathname === '/.well-known/assetlinks.json') return serveAppLinks(res, 'android');
      if (url.pathname === '/.well-known/apple-app-site-association') return serveAppLinks(res, 'ios');
      if (apiLimiter && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) && url.pathname !== '/api/health') {
        const verdict = apiLimiter.hit(clientKey(req));
        if (!verdict.allowed) {
          res.setHeader('Retry-After', String(verdict.retryAfterSec));
          return sendJson(res, 429, { error: 'rate limit exceeded', code: apiContract.errorCode(429), requestId: req.requestId });
        }
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/')) await handleApi(req, res, url);
      else handlePage(req, res, url);
    } catch (err) {
      const status =
        err instanceof HttpError || err instanceof ChangeError
          ? err.status
          : core.GuardError && err instanceof core.GuardError
            ? 400
            : 500;
      if (status === 500) log(`[nirapad] error: ${err.stack || err}`);
      // Changes made before a rejected request (such as a failed sign-in audit entry) are kept too.
      if (req.method !== 'GET') await store.flush?.().catch(() => {});
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'internal error' : err.message, ...(err.details ?? {}), code: err.code ?? apiContract.errorCode(status), requestId: req.requestId });
      else res.end();
    }
  });

  // Periodic evaluation: stands in for the one-minute Cron Trigger of the fast path.
  // Evaluation is pure over stored readings, so repeated runs are idempotent.
  const intervalSec = Number(opts.evalIntervalSec ?? process.env.NIRAPAD_EVAL_INTERVAL_SEC ?? 60);
  // The scheduled work, as functions, so the in-process timers and the job worker (POST /api/internal/jobs/tick) run the same code.
  const runEvaluation = () => {
    engine.tick();
    evaluateAll('system:scheduler', { audit: false });
    // Alerts still waiting for approval past their window are escalated, once. Escalation approves nothing (D6).
    const stamp = new Date().toISOString();
    for (const o of sankhnad.overdueApprovals(store.data.alerts, stamp)) {
      const a = store.data.alerts[o.id];
      a.escalatedAt = stamp;
      a.escalation = `waiting ${o.waitingMinutes} min for ${o.needed} approval(s); ${o.approvals} recorded`;
      store.audit('system:scheduler', 'alert.approval.escalated', { id: o.id, level: o.level, waitingMinutes: o.waitingMinutes, approvals: o.approvals, needed: o.needed });
    }
    store.save();
  };
  const runOutbox = () => {
    const summary = outbox.drainDue(store.data, outboxHandlers(), new Date().toISOString());
    if (summary.attempted > 0 || summary.dead > 0) {
      store.audit('system:scheduler', 'outbox.drain', summary);
      store.save();
      log(`[nirapad] outbox drain: attempted=${summary.attempted} delivered=${summary.delivered} failed=${summary.failed} dead=${summary.dead}`);
    }
    return summary;
  };
  // Runs both jobs once. A failure in one does not stop the other, and each outcome is reported.
  // The scheduled jobs. The worker takes one lease per job, so each runs on one holder at a time (D7).
  // The integrity job checks the audit chain and records the result; a break is audited and logged, never repaired.
  const runIntegrity = () => {
    const at = new Date().toISOString();
    const v = store.verifyAudit();
    store.data.integrityChecks ??= [];
    store.data.integrityChecks.push({ at, ok: !!v.ok, entries: v.entries ?? store.data.audit.length, brokenAt: v.brokenAt ?? null, reason: v.reason ?? null });
    if (store.data.integrityChecks.length > 500) store.data.integrityChecks.splice(0, store.data.integrityChecks.length - 500);
    store.audit('system:scheduler', v.ok ? 'integrity.checked' : 'integrity.failed', { ok: !!v.ok, entries: v.entries ?? null, brokenAt: v.brokenAt ?? null, reason: v.reason ?? null });
    store.save();
    if (!v.ok) log(`[nirapad] audit chain check FAILED at entry ${v.brokenAt}: ${v.reason}`);
    return { ok: !!v.ok, entries: v.entries ?? null, brokenAt: v.brokenAt ?? null };
  };
  const JOB_NAMES = ['all', 'evaluation', 'outbox', 'integrity'];
  const runJobs = (which = 'all') => {
    if (!JOB_NAMES.includes(which)) throw new Error(`unknown job "${which}"`);
    const out = {};
    if (which === 'integrity') {
      try { out.integrity = { ok: true, ...runIntegrity() }; } catch (err) { log(`[nirapad] integrity check failed: ${err.message}`); out.integrity = { ok: false, error: err.message }; }
      return out;
    }
    if (which === 'all' || which === 'evaluation') {
      try { runEvaluation(); out.evaluation = { ok: true }; } catch (err) { log(`[nirapad] scheduled evaluation failed: ${err.message}`); out.evaluation = { ok: false, error: err.message }; }
    }
    if (which === 'all' || which === 'outbox') {
      try { out.outbox = { ok: true, ...runOutbox() }; } catch (err) { log(`[nirapad] outbox drain failed: ${err.message}`); out.outbox = { ok: false, error: err.message }; }
    }
    return out;
  };

  // With NIRAPAD_EXTERNAL_JOBS=1 the job worker runs these instead of the in-process timers (defect G5).
  const externalJobs = opts.externalJobs ?? process.env.NIRAPAD_EXTERNAL_JOBS === '1';
  let timer = null;
  if (intervalSec > 0 && !externalJobs) {
    timer = setInterval(() => { try { runEvaluation(); } catch (err) { log(`[nirapad] scheduled evaluation failed: ${err.message}`); } }, intervalSec * 1000);
    timer.unref();
  }
  // Outbox interval: opts.outboxIntervalSec, then NIRAPAD_OUTBOX_INTERVAL_SEC, then the legacy names; default 30; 0 disables.
  const drainSec = Number(opts.outboxIntervalSec ?? opts.outboxDrainIntervalSec ?? process.env.NIRAPAD_OUTBOX_INTERVAL_SEC ?? process.env.NIRAPAD_OUTBOX_DRAIN_SEC ?? 30);
  let drainTimer = null;
  if (drainSec > 0 && !externalJobs) {
    drainTimer = setInterval(() => { try { runOutbox(); } catch (err) { log(`[nirapad] outbox drain failed: ${err.message}`); } }, drainSec * 1000);
    drainTimer.unref();
  }

  server.maxHeadersCount = 100; // not a constructor option in Node; set on the instance
  return {
    server,
    store,
    runJobs,
    runners,
    close: () =>
      new Promise((resolve) => {
        if (timer) clearInterval(timer);
        if (drainTimer) clearInterval(drainTimer);
        server.close(() => {
          Promise.resolve(store.close()).finally(resolve);
        });
      }),
  };
}

// Chooses the PostgreSQL client by host: Neon's HTTP endpoint for Neon hosts, the native driver for everything else.
// NIRAPAD_DB_DRIVER=neon or pg overrides the choice (defect C1).
export async function openDatabaseStore(url, env = process.env, { migrate = true } = {}) {
  const host = new URL(url).hostname;
  const driver = env.NIRAPAD_DB_DRIVER || (host.endsWith('.neon.tech') ? 'neon' : 'pg');
  if (driver === 'neon') return NeonStore.open(new NeonHttpClient({ connectionString: url }), { migrate });
  if (driver === 'pg') return openPgStore(url, { migrate });
  throw new Error('NIRAPAD_DB_DRIVER must be neon or pg');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.PORT || 8080);
  (async () => {
    // Production refuses to start unless every security-critical setting passes preflight (defect H4).
    if (process.env.NODE_ENV === 'production') {
      const pre = checkProduction(process.env);
      for (const w of pre.warnings) console.warn(`[nirapad] warning: ${w}`);
      if (!pre.ok) {
        for (const e of pre.errors) console.error(`[nirapad] refused to start: ${e}`);
        process.exit(1);
      }
    }
    // NIRAPAD_DATABASE_URL selects PostgreSQL (Neon or native). Without it the local SQLite store is used (Phase 0).
    let store;
    if (process.env.NIRAPAD_DATABASE_URL) {
      // Least privilege (defect M6): with NIRAPAD_MIGRATION_DATABASE_URL the owner connects only to migrate and to
      // provision the runtime role; the server then runs as that role, which has no BYPASSRLS and no ownership.
      const ownerUrl = process.env.NIRAPAD_MIGRATION_DATABASE_URL;
      if (ownerUrl) {
        const owner = PgClient.connect(ownerUrl, { max: 1 });
        try {
          await migratePg(owner);
          if (process.env.NIRAPAD_APP_DB_PASSWORD) {
            await provisionRuntimeRole(owner, { role: 'nirapad_app_login', password: process.env.NIRAPAD_APP_DB_PASSWORD });
          }
        } finally {
          await owner.close();
        }
      }
      store = await openDatabaseStore(process.env.NIRAPAD_DATABASE_URL, process.env, { migrate: !ownerUrl });
      await store.flush();
    }
    // Render's free web service has no persistent disk, so photos written there vanish on restart (defect H5).
    // On Render photo storage stays off unless NIRAPAD_BLOB_DIR names a durable directory. Datasets then keep their CSV inline.
    // With R2 configured (database deployments only) blobs are durable: pending uploads reach R2 before the state
    // that refers to them is written, and dataset files are loaded now so synchronous reads keep working (defect H5).
    const r2cfg = store ? r2FromEnv(process.env) : null;
    let blobStore = null;
    if (r2cfg) {
      blobStore = new DurableBlobStore(new R2Remote(r2cfg));
      const keys = [...new Set((store.data.datasetVersions ?? []).map((v) => v.blobKey).filter(Boolean))];
      await blobStore.prefetch(keys);
      console.log(`[nirapad] blob storage: R2 (${keys.length} dataset files loaded)`);
    }
    const onRender = Boolean(process.env.RENDER) && !process.env.NIRAPAD_BLOB_DIR && !blobStore;
    const app = createApp({
      ...(store ? { store } : {}),
      ...(blobStore ? { blobStore } : onRender ? {} : { blobDir: process.env.NIRAPAD_BLOB_DIR ?? path.join(ROOT, 'data', 'blobs') }),
    });
    if (store) {
      const flushMs = Number(process.env.NIRAPAD_FLUSH_MS ?? 5000);
      if (flushMs > 0) {
        const t = setInterval(() => store.flush().catch((err) => console.error('Neon flush failed:', err.message)), flushMs);
        t.unref?.();
      }
      const shutdown = () => app.close().then(() => process.exit(0));
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    }
    // Bootstrap changes (the first administrators, the initial state) reach the database before any request is served.
    if (store && typeof store.flush === 'function') await store.flush();
    app.server.listen(port, () => console.log(`NIRAPAD (shadow mode) on http://localhost:${port}${store ? ' (PostgreSQL)' : ' (SQLite)'}`));
  })().catch((err) => {
    console.error('Startup failed:', err.message);
    process.exit(1);
  });
}
