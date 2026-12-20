// Scheduled ingestion (D7), configurable and off by default. A source runs only when all of these hold:
//   - it is listed in config/ingestion-sources.json (or NIRAPAD_INGESTION_CONFIG),
//   - enabled is true,
//   - it is approved by two distinct people, each with a date and role, and
//   - its address is https on the host named in the source, and that host is not a private or loopback address.
// Nothing is approved by the code itself. The shipped configuration has no sources.
import fs from 'node:fs';
import net from 'node:net';
import dns from 'node:dns/promises';
import https from 'node:https';
import crypto from 'node:crypto';

export const FORMATS = ['csv', 'json', 'geojson'];
export const MIN_INTERVAL_MIN = 60;
export const MAX_BYTES = 5 * 1024 * 1024;
const ID_RE = /^[a-z][a-z0-9-]{1,62}$/;

export class IngestionError extends Error {}

/** True for loopback, private, link-local, multicast and unspecified addresses. */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::' || v === '::1') return true;
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    // First 16-bit group decides the block: fc00::/7 unique local, fe80::/10 link-local (all of fe80 to febf), ff00::/8 multicast.
    const first = parseInt(v.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
  }
  return true; // not an address at all: refuse
}

/** Problems with one source definition. An empty list means the source is not usable. */
export function validateSource(s) {
  const e = [];
  const id = s?.id ?? '';
  if (!ID_RE.test(id)) e.push('id must be lowercase letters, digits and hyphens, 2 to 63 characters');
  if (!s?.title || String(s.title).trim().length < 3) e.push('title is required');
  if (!s?.licence || String(s.licence).trim().length < 3) e.push('licence is required (the source licence, not a guess)');
  if (!FORMATS.includes(s?.format)) e.push(`format must be one of ${FORMATS.join(', ')}`);
  if (!ID_RE.test(s?.datasetId ?? '')) e.push('datasetId must name an existing dataset');
  if (!Number.isInteger(s?.intervalMinutes) || s.intervalMinutes < MIN_INTERVAL_MIN) e.push(`intervalMinutes must be at least ${MIN_INTERVAL_MIN}`);
  if (!Number.isInteger(s?.maxBytes) || s.maxBytes < 1 || s.maxBytes > MAX_BYTES) e.push(`maxBytes must be between 1 and ${MAX_BYTES}`);
  let url = null;
  try { url = new URL(String(s?.url ?? '')); } catch { e.push('url is not a valid address'); }
  if (url) {
    if (url.protocol !== 'https:') e.push('url must be https');
    if (url.username || url.password) e.push('url must not contain credentials');
    if (net.isIP(url.hostname) && isPrivateAddress(url.hostname)) e.push('url must not point at a private or loopback address');
    if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || url.hostname.endsWith('.internal')) e.push('url must not point at a local host');
  }
  const approvals = Array.isArray(s?.approvals) ? s.approvals : [];
  const people = new Set(approvals.filter((a) => a && a.by && a.at && a.role).map((a) => String(a.by).toLowerCase()));
  if (people.size < 2) e.push('approved by two distinct people is required (each with by, at and role)');
  if (s?.enabled !== true) e.push('enabled must be true');
  return e;
}

/** Roles whose accounts may approve a source for scheduled ingestion. Anyone else's approval is refused. */
export const SOURCE_APPROVER_ROLES = Object.freeze(['data_steward', 'geography_admin']);
const APPROVAL_MAX_AGE_MS = 365 * 24 * 3600e3;

/** Hash of the fields an approval covers. Changing any of them invalidates every approval given before the change. */
export function sourceConfigHash(s) {
  const covered = {
    id: s?.id ?? s?.sourceId, title: s?.title, licence: s?.licence, format: s?.format, datasetId: s?.datasetId,
    intervalMinutes: s?.intervalMinutes, maxBytes: s?.maxBytes, url: s?.url,
  };
  return crypto.createHash('sha256').update(JSON.stringify(covered)).digest('hex');
}

/**
 * Checks approvals against the live account and dataset registries (audit finding 12), not just their shape. Returns a
 * list of problems; an empty list means the source may run. Each approval must name an active account whose role is an
 * approver role, must match the current configuration hash, must not be in the future or too old, and no account may
 * approve twice. The target dataset must exist in the registry.
 */
export function verifyApprovals(source, { users = [], datasets = {}, now = new Date() } = {}) {
  const problems = [];
  if (!datasets || !datasets[source.datasetId]) problems.push('the target dataset is not in the dataset registry');
  const hash = sourceConfigHash(source);
  const approvals = Array.isArray(source.approvals) ? source.approvals : [];
  const accounts = new Set();
  for (const a of approvals) {
    const by = String(a?.by ?? '').trim().toLowerCase();
    const user = users.find((u) => String(u.email).toLowerCase() === by);
    if (!user) { problems.push(`approver ${by || '(blank)'} is not an account`); continue; }
    if (user.active === false) problems.push(`approver ${by} is deactivated`);
    if (!SOURCE_APPROVER_ROLES.includes(user.role)) problems.push(`approver ${by} does not hold an approver role`);
    if (a.role !== user.role) problems.push(`approver ${by} is recorded with a role their account does not hold`);
    const at = Date.parse(a.at);
    if (!Number.isFinite(at)) problems.push(`approval by ${by} has no valid date`);
    else if (at > now.getTime() + 60e3) problems.push(`approval by ${by} is dated in the future`);
    else if (now.getTime() - at > APPROVAL_MAX_AGE_MS) problems.push(`approval by ${by} is older than 365 days`);
    if (a.configHash !== hash) problems.push(`approval by ${by} was given for a different configuration`);
    if (accounts.has(by)) problems.push(`${by} approved more than once`);
    accounts.add(by);
  }
  if (accounts.size < 2) problems.push('two distinct approvers are required');
  return problems;
}

/** Reads the configuration. A missing file means no sources, which is the safe default. */
export function loadSources(file) {
  if (!file || !fs.existsSync(file)) return { sources: [], errors: [] };
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { throw new IngestionError(`ingestion configuration is not valid JSON: ${err.message}`); }
  const list = Array.isArray(raw?.sources) ? raw.sources : [];
  const errors = [];
  const usable = [];
  const ids = new Set();
  for (const s of list) {
    const problems = validateSource(s);
    if (ids.has(s?.id)) problems.push('duplicate id');
    ids.add(s?.id);
    if (problems.length) errors.push({ id: s?.id ?? null, problems });
    else usable.push(s);
  }
  return { sources: usable, errors };
}

/**
 * Resolves the host, refuses it when ANY address is private, and returns the address to connect to. The connection is
 * then made to this exact address (see pinnedGet), so a second DNS answer cannot move it to a private host (rebinding).
 */
export async function resolvePublic(hostname, lookup = dns.lookup) {
  const addrs = await lookup(hostname, { all: true });
  if (!addrs.length) throw new IngestionError('the host did not resolve');
  for (const a of addrs) if (isPrivateAddress(a.address)) throw new IngestionError('the host resolves to a private address');
  return { address: addrs[0].address, family: addrs[0].family };
}

/** Kept for callers that only need the check. */
export async function assertPublicHost(hostname, lookup = dns.lookup) {
  await resolvePublic(hostname, lookup);
}

/** HTTPS GET to a fixed, already-validated address. TLS still verifies the certificate against the hostname (SNI). */
export function pinnedGet(url, { address, family }, { timeoutMs, headers }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
      servername: url.hostname,
      lookup: (_host, _opts, cb) => cb(null, address, family),
    }, resolve);
    req.setTimeout(timeoutMs, () => req.destroy(new IngestionError('the source did not answer in time')));
    req.on('error', (e) => reject(e instanceof IngestionError ? e : new IngestionError('the source could not be reached')));
    req.end();
  });
}

/** Reads a body stream, stopping as soon as it exceeds the limit. Nothing beyond the limit is buffered. */
export async function readLimited(stream, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) throw new IngestionError('the source is larger than its approved limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Fetches a source. Refuses private addresses, connects only to the validated address, follows no redirects, and stops
 * reading at the approved byte limit (the limit applies while streaming, not after the whole body is in memory).
 * `fetchImpl` is a test seam; production uses the pinned transport.
 */
export async function fetchSource(source, { fetchImpl, lookup = dns.lookup, timeoutMs = 30000 } = {}) {
  const url = new URL(source.url);
  if (url.protocol !== 'https:') throw new IngestionError('the source must use https');
  const pinned = await resolvePublic(url.hostname, lookup);
  const headers = { accept: 'text/csv, application/json, application/geo+json' };
  let res;
  if (fetchImpl) {
    const r = await fetchImpl(source.url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers });
    res = { status: r.status, ok: r.ok, contentType: r.headers.get('content-type'), contentLength: r.headers.get('content-length'), body: r.body };
  } else {
    const r = await pinnedGet(url, pinned, { timeoutMs, headers });
    res = { status: r.statusCode, ok: r.statusCode >= 200 && r.statusCode < 300, contentType: r.headers['content-type'] ?? null, contentLength: r.headers['content-length'] ?? null, body: r };
  }
  if (!res.ok) {
    if (res.body && typeof res.body.destroy === 'function') res.body.destroy();
    throw new IngestionError(`the source answered HTTP ${res.status}`);
  }
  if (String(res.contentType || '').toLowerCase().includes('text/html')) throw new IngestionError('the source returned a web page, not data');
  const declared = Number(res.contentLength || 0);
  if (declared > source.maxBytes) throw new IngestionError('the source is larger than its approved limit');
  const buf = await readLimited(res.body, source.maxBytes);
  if (!buf.length) throw new IngestionError('the source is empty');
  return buf;
}

/** Sources that are due now: one run per interval, identified by the interval number so repeats are not queued twice. */
export function dueSlots(sources, nowMs = Date.now()) {
  return sources.map((s) => ({ source: s, slot: Math.floor(nowMs / (s.intervalMinutes * 60000)) }));
}
