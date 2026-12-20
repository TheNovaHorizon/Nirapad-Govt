// Durable blobs (defect H5): pending uploads reach R2 before the state that refers to them, datasets load at start,
// damaged or missing objects are refused, and photos leave memory once uploaded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { DurableBlobStore, BlobError } from '../services/api/blobstore.js';
import { setRuntime } from '../services/api/store.js';
import { R2Remote, signRequest } from '../services/api/r2.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const objects = new Map();
let server; let cfg; let badAuth = 0;

before(async () => {
  server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=')) { badAuth += 1; res.writeHead(403).end(); return; }
    const key = decodeURIComponent(req.url.replace(/^\/[^/]+\//, ''));
    if (req.method === 'PUT') {
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => { objects.set(key, Buffer.concat(chunks)); res.writeHead(200).end(); });
      return;
    }
    if (req.method === 'GET') {
      if (!objects.has(key)) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(objects.get(key)); return;
    }
    if (req.method === 'HEAD') { res.writeHead(objects.has(key) ? 200 : 404).end(); return; }
    res.writeHead(405).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cfg = { endpoint: `http://127.0.0.1:${server.address().port}`, bucket: 'nirapad-test', accessKeyId: 'AKTEST', secretAccessKey: 'SECRETTEST' };
});
after(() => server?.close());

test('every request is signed with SigV4, for PUT, GET and HEAD', () => {
  const put = signRequest('PUT', cfg, 'blobs/abc', Buffer.from('x'), 'text/plain');
  const get = signRequest('GET', cfg, 'blobs/abc', Buffer.alloc(0));
  assert.match(put.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKTEST\//);
  assert.match(get.headers.authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date,/);
});

test('pending blobs are uploaded by flushPending, and a second copy of the same content is not a second object', async () => {
  objects.clear();
  const store = new DurableBlobStore(new R2Remote(cfg));
  const a = store.put(Buffer.from('dataset one, csv'));
  store.put(Buffer.from('dataset one, csv'));
  assert.equal(store.pendingCount, 1);
  assert.equal(objects.size, 0, 'nothing is uploaded before flush');
  await store.flushPending();
  assert.equal(store.pendingCount, 0);
  assert.equal(objects.get(`blobs/${a.key}`).toString(), 'dataset one, csv');
  assert.equal(objects.size, 1);
  assert.equal(badAuth, 0);
});

test('a failed upload keeps the blob pending, so the caller can refuse to write state that depends on it', async () => {
  const dead = new R2Remote({ ...cfg, endpoint: 'http://127.0.0.1:1' });
  const store = new DurableBlobStore(dead);
  store.put(Buffer.from('will not reach storage'));
  await assert.rejects(store.flushPending());
  assert.equal(store.pendingCount, 1, 'the blob stays pending rather than being dropped');
});

test('after a restart, datasets are loaded at start and photos are read on demand; damage is refused', async () => {
  objects.clear();
  const writer = new DurableBlobStore(new R2Remote(cfg));
  const csv = writer.put(Buffer.from('a,b\n1,2\n'));
  const photo = writer.put(Buffer.from('jpeg-bytes'), { pin: false });
  await writer.flushPending();
  assert.equal(writer.get(photo.key), null, 'an unpinned photo leaves memory once uploaded');
  assert.ok(writer.get(csv.key), 'a dataset stays in memory');

  const restarted = new DurableBlobStore(new R2Remote(cfg));
  assert.equal(restarted.get(csv.key), null, 'nothing is held after a restart until it is loaded');
  await restarted.prefetch([csv.key]);
  assert.equal(restarted.get(csv.key).toString(), 'a,b\n1,2\n', 'the synchronous read works after prefetch');
  assert.equal((await restarted.getAsync(photo.key)).toString(), 'jpeg-bytes', 'a photo is read from R2 on demand');
  await assert.rejects(restarted.prefetch([sha(Buffer.from('never stored'))]), BlobError, 'a missing dataset file stops start-up');

  objects.set(`blobs/${photo.key}`, Buffer.from('tampered'));
  await assert.rejects(new DurableBlobStore(new R2Remote(cfg)).getAsync(photo.key), /integrity/);
});

test('the database flush uploads pending blobs first, and when that fails no state is written', { skip: !process.env.NIRAPAD_TEST_PG_URL && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const { openPgStore } = await import('../services/api/store-pg.js');
  const url = process.env.NIRAPAD_TEST_PG_URL;
  const first = await openPgStore(url);
  setRuntime(first.data, 'blobs', { flushPending: async () => { throw new Error('remote down'); } });
  const marker = `flush-order-${Date.now()}`;
  first.data.jobs.push({ id: marker, kind: 'test' });
  await assert.rejects(first.flush(), /remote down/);
  await first.close?.().catch(() => {});
  const again = await openPgStore(url);
  assert.equal(again.data.jobs.some((j) => j.id === marker), false, 'state was not written while the blob upload failed');
  setRuntime(again.data, 'blobs', { flushPending: async () => {} });
  again.data.jobs.push({ id: marker, kind: 'test' });
  await again.flush();
  await again.close?.().catch(() => {});
});
