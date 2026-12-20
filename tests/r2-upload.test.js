// R2 uploads (decision 4): each PUT is signed with AWS Signature V4 for the bucket, the payload hash is correct, and the
// credentials are not echoed. Checked against a local stand-in; real R2 must be checked with real credentials.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { r2FromEnv, uploadObject } from '../services/api/r2.js';

const servers = [];
after(() => { for (const s of servers) s.close(); });

test('R2 is unconfigured unless every value is present, and a non-https endpoint is refused', () => {
  assert.equal(r2FromEnv({}), null);
  assert.equal(r2FromEnv({ R2_ACCOUNT_ID: 'acct', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k' }), null);
  assert.throws(() => r2FromEnv({ R2_ENDPOINT: 'http://storage.example.org', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' }), /https/);
});

test('an upload is a signed PUT to the bucket with the correct payload hash', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(200).end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const cfg = r2FromEnv({ R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`, R2_BUCKET: 'nirapad-backups', R2_ACCESS_KEY_ID: 'AKIDTEST', R2_SECRET_ACCESS_KEY: 'secret-test-value' });
  const body = Buffer.from('encrypted-bytes');
  assert.equal(await uploadObject(cfg, 'backups/nirapad-1.db.enc', body, 'application/octet-stream'), true);
  const req = seen[0];
  assert.equal(req.method, 'PUT');
  assert.equal(req.url, '/nirapad-backups/backups/nirapad-1.db.enc');
  assert.equal(req.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(body).digest('hex'));
  assert.match(req.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(req.headers).includes('secret-test-value'), false, 'the secret is never sent in a header');
  assert.deepEqual(req.body, body);
});

test('a refused upload is reported as an error', async () => {
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(403).end()); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const cfg = r2FromEnv({ R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`, R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' });
  await assert.rejects(uploadObject(cfg, 'x', Buffer.from('y'), 'text/plain'), /HTTP 403/);
});
