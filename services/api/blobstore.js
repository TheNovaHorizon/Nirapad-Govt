// Content-addressed blob storage (architecture 15, storage strategy). Each object's key is its SHA-256, so an
// object cannot change without its key changing, and every read is verified against its key.
// FsBlobStore is the Phase 0 adapter. R2BlobStore wraps a Cloudflare R2 bucket binding inside a Worker.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class BlobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlobError';
  }
}

const KEY_RE = /^[0-9a-f]{64}$/;
const hashOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function checkKey(key) {
  if (!KEY_RE.test(key)) throw new BlobError('blob key must be a 64-character hex SHA-256');
}

function verify(key, buf) {
  if (hashOf(buf) !== key) throw new BlobError(`blob ${key.slice(0, 12)} failed its integrity check`);
  return buf;
}

export class FsBlobStore {
  constructor(root) {
    this.root = root;
    fs.mkdirSync(root, { recursive: true });
  }

  #pathFor(key) {
    return path.join(this.root, key.slice(0, 2), key);
  }

  put(content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const key = hashOf(buf);
    const p = this.#pathFor(key);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, p);
    }
    return { key, bytes: buf.length };
  }

  get(key) {
    checkKey(key);
    const p = this.#pathFor(key);
    if (!fs.existsSync(p)) return null;
    return verify(key, fs.readFileSync(p));
  }

  has(key) {
    checkKey(key);
    return fs.existsSync(this.#pathFor(key));
  }
}

export class R2BlobStore {
  constructor(bucket) {
    if (!bucket || typeof bucket.put !== 'function') throw new BlobError('an R2 bucket binding is required');
    this.bucket = bucket;
  }

  async put(content) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const key = hashOf(buf);
    const existing = await this.bucket.head(key);
    if (!existing) await this.bucket.put(key, buf);
    return { key, bytes: buf.length };
  }

  async get(key) {
    checkKey(key);
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return verify(key, Buffer.from(await obj.arrayBuffer()));
  }

  async has(key) {
    checkKey(key);
    return (await this.bucket.head(key)) !== null;
  }
}

/**
 * Durable blob storage for the database deployment (defect H5). Writes are synchronous, like FsBlobStore, so the
 * synchronous modules keep working: a put is held in memory as pending, and the store flushes pending blobs to the
 * remote (R2) before it writes the state that refers to them, so the database never points at a blob that is not stored.
 * Reads are synchronous for pinned blobs (datasets, prefetched at start-up) and asynchronous for everything else.
 * Unpinned blobs (field photos) are dropped from memory once they are uploaded.
 */
export class DurableBlobStore {
  constructor(remote) {
    if (!remote || typeof remote.put !== 'function' || typeof remote.get !== 'function') {
      throw new BlobError('a remote blob store with put and get is required');
    }
    this.remote = remote;
    this.local = new Map();
    this.pending = new Map();
    this.pinned = new Set();
  }

  put(content, { pin = true } = {}) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const key = hashOf(buf);
    if (!this.local.has(key)) this.local.set(key, buf);
    if (pin) this.pinned.add(key);
    this.pending.set(key, buf);
    return { key, bytes: buf.length };
  }

  /** Synchronous read. Returns null when the blob is not held locally: use getAsync for those. */
  get(key) {
    checkKey(key);
    const buf = this.local.get(key);
    return buf ? verify(key, buf) : null;
  }

  async getAsync(key) {
    checkKey(key);
    const held = this.get(key);
    if (held) return held;
    const buf = await this.remote.get(key);
    return buf ? verify(key, buf) : null;
  }

  has(key) {
    checkKey(key);
    return this.local.has(key);
  }

  get pendingCount() {
    return this.pending.size;
  }

  /** Uploads every pending blob. Throws on the first failure and keeps the rest pending, so nothing is lost. */
  async flushPending() {
    for (const [key, buf] of [...this.pending]) {
      await this.remote.put(key, buf);
      this.pending.delete(key);
      if (!this.pinned.has(key)) this.local.delete(key);
    }
  }

  /** Loads the given blobs into memory so synchronous reads work. A missing or damaged blob stops start-up. */
  async prefetch(keys) {
    for (const key of keys) {
      checkKey(key);
      if (this.local.has(key)) { this.pinned.add(key); continue; }
      const buf = await this.remote.get(key);
      if (!buf) throw new BlobError(`blob ${key.slice(0, 12)} is missing from remote storage`);
      this.local.set(key, verify(key, buf));
      this.pinned.add(key);
    }
  }
}
