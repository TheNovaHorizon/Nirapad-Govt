// Cloudflare R2 object upload (decision 4 and 7). R2 speaks the S3 API, so each PUT is signed with AWS Signature Version 4
// using the bucket's access key. Credentials come from the environment and are never logged.
import crypto from 'node:crypto';

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();

export function r2FromEnv(env = process.env) {
  const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_ENDPOINT } = env;
  if (!R2_BUCKET || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || (!R2_ACCOUNT_ID && !R2_ENDPOINT)) return null;
  const endpoint = R2_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  if (!/^https:\/\//.test(endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(endpoint)) {
    throw new Error('the R2 endpoint must be https');
  }
  return { endpoint, bucket: R2_BUCKET, accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY };
}

/** Signs one S3 request (PUT, GET or HEAD) with AWS Signature Version 4. The body is hashed, never sent through the signer. */
export function signRequest(method, cfg, key, body, contentType = null, now = new Date(), query = null, payloadHashOverride = null) {
  const url = new URL(cfg.endpoint);
  const objectPath = `/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const qs = query ? Object.keys(query).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`).join('&') : '';
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = payloadHashOverride ?? sha256Hex(body ?? Buffer.alloc(0));
  const signed = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (contentType) signed['content-type'] = contentType;
  const names = Object.keys(signed).sort();
  const signedHeaders = names.join(';');
  const canonical = [method, objectPath, qs, names.map((n) => `${n}:${signed[n]}\n`).join(''), signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), 'auto'), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
  // The host header is set by the HTTP client from the URL, so it is signed but not sent explicitly.
  const { host, ...send } = signed;
  void host;
  return {
    url: `${cfg.endpoint.replace(/\/$/, '')}${objectPath}${qs ? '?' + qs : ''}`,
    headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
  };
}

export function signPut(cfg, key, body, contentType, now = new Date()) {
  return signRequest('PUT', cfg, key, body, contentType, now);
}

/** Signs a PUT when the client already has the SHA-256 of the payload. Used by resumable/mobile uploads. */
export function signPutHash(cfg, key, payloadHash, contentType, now = new Date()) {
  if (!/^[a-f0-9]{64}$/i.test(payloadHash)) throw new Error('payloadHash must be SHA-256 hex');
  return signRequest('PUT', cfg, key, null, contentType, now, null, payloadHash.toLowerCase());
}

/** Creates a short-lived AWS SigV4 presigned PUT URL. The mobile client sends the exact listed bytes. */
export function presignPutHash(cfg, key, payloadHash, contentType, now = new Date(), expiresSeconds = 900) {
  if (!/^[a-f0-9]{64}$/i.test(payloadHash)) throw new Error('payloadHash must be SHA-256 hex');
  if (!Number.isInteger(expiresSeconds) || expiresSeconds < 60 || expiresSeconds > 3600) throw new Error('expiry must be 60 to 3600 seconds');
  const url = new URL(cfg.endpoint);
  const objectPath = `/${cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const credential = `${cfg.accessKeyId}/${scope}`;
  const signed = {
    host: url.host,
    'content-type': contentType,
    'x-amz-content-sha256': payloadHash.toLowerCase(),
  };
  const names = Object.keys(signed).sort();
  const signedHeaders = names.join(';');
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': credential,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`).join('&');
  const canonical = [
    'PUT',
    objectPath,
    canonicalQuery,
    names.map((name) => `${name}:${signed[name]}\n`).join(''),
    signedHeaders,
    payloadHash.toLowerCase(),
  ].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), 'auto'), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(toSign).digest('hex');
  return {
    url: `${cfg.endpoint.replace(/\/$/, '')}${objectPath}?${canonicalQuery}&${encodeURIComponent('X-Amz-Signature')}=${signature}`,
    headers: { 'Content-Type': contentType, 'x-amz-content-sha256': payloadHash.toLowerCase() },
  };
}

export async function uploadObject(cfg, key, body, contentType, fetchImpl = fetch) {
  const req = signPut(cfg, key, body, contentType);
  const r = await fetchImpl(req.url, { method: 'PUT', headers: req.headers, body });
  if (!r.ok) throw new Error(`R2 upload failed: HTTP ${r.status}`);
  return true;
}

/**
 * Node client for R2 objects (defect H5). Content-addressed: callers use SHA-256 keys, and every read is verified
 * against its key, so a wrong or tampered object is refused. Missing objects are null, not errors.
 */
export class R2Remote {
  constructor(cfg, fetchImpl = fetch) {
    if (!cfg?.endpoint || !cfg.bucket) throw new Error('an R2 configuration is required');
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  objectKey(hash) {
    return `blobs/${hash}`;
  }

  async put(hash, buf) {
    const req = signRequest('PUT', this.cfg, this.objectKey(hash), buf, 'application/octet-stream');
    const r = await this.fetch(req.url, { method: 'PUT', headers: req.headers, body: buf });
    if (!r.ok) throw new Error(`R2 upload failed: HTTP ${r.status}`);
    return true;
  }

  async get(hash) {
    const req = signRequest('GET', this.cfg, this.objectKey(hash), Buffer.alloc(0));
    const r = await this.fetch(req.url, { method: 'GET', headers: req.headers });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`R2 read failed: HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (sha256Hex(buf) !== hash) throw new Error('R2 object failed its integrity check');
    return buf;
  }

  async has(hash) {
    const req = signRequest('HEAD', this.cfg, this.objectKey(hash), Buffer.alloc(0));
    const r = await this.fetch(req.url, { method: 'HEAD', headers: req.headers });
    if (r.status === 404) return false;
    if (!r.ok) throw new Error(`R2 check failed: HTTP ${r.status}`);
    return true;
  }
}

/** Deletes one object (used only by backup rotation). A missing object is not an error. */
export async function deleteObject(cfg, key, fetchImpl = fetch) {
  const req = signRequest('DELETE', cfg, key, Buffer.alloc(0));
  const r = await fetchImpl(req.url, { method: 'DELETE', headers: req.headers });
  if (!r.ok && r.status !== 404) throw new Error(`R2 delete failed: HTTP ${r.status}`);
  return true;
}

/** Lists object keys under a prefix (ListObjectsV2, first page is enough for backups kept for 30 days). */
export async function listObjects(cfg, prefix, fetchImpl = fetch) {
  const req = signRequest('GET', cfg, '', Buffer.alloc(0), null, new Date(), { 'list-type': '2', prefix });
  const r = await fetchImpl(req.url, { method: 'GET', headers: req.headers });
  if (!r.ok) throw new Error(`R2 list failed: HTTP ${r.status}`);
  const xml = await r.text();
  return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
}

/** Backup objects older than the keep window (default 30 days). Only names that carry their own timestamp are judged. */
export function backupsToDelete(keys, nowMs = Date.now(), keepDays = 30) {
  const cutoff = nowMs - keepDays * 86400e3;
  return keys.filter((k) => {
    const m = /nirapad-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/.exec(k);
    if (!m) return false;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return t < cutoff;
  });
}

/** Applies the 30-day rotation to encrypted backups in R2. Returns the keys removed. */
export async function rotateBackups(cfg, { nowMs = Date.now(), keepDays = 30, fetchImpl = fetch } = {}) {
  // A backup is its encrypted object and its manifest; both age out together. Checkpoints are kept (they are small and
  // are the anchor for verifying old backups after the objects themselves have rotated).
  const keys = (await listObjects(cfg, 'backups/', fetchImpl)).filter((k) => k.endsWith('.db.enc') || k.endsWith('.manifest.json'));
  const old = backupsToDelete(keys, nowMs, keepDays);
  for (const k of old) await deleteObject(cfg, k, fetchImpl);
  return old;
}
