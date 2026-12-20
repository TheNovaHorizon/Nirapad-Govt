// Ingestion fetch hardening (audit finding 6): streaming byte limit, full IPv6 private ranges, DNS pinning, https only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchSource, isPrivateAddress, resolvePublic, readLimited, IngestionError } from '../services/api/ingestion.js';

const src = (over = {}) => ({ url: 'https://data.example.gov.in/x.csv', maxBytes: 1000, ...over });
const publicLookup = async () => [{ address: '203.0.113.7', family: 4 }];

test('the IPv6 link-local range fe80::/10 is refused in full, not only fe80', () => {
  for (const ip of ['fe80::1', 'fe81::1', 'fea0::1', 'febf::1']) assert.equal(isPrivateAddress(ip), true, `${ip} is link-local`);
  assert.equal(isPrivateAddress('fec0::1'), false, 'fec0 is outside fe80::/10');
});

test('the rest of the IPv6 private and multicast blocks are refused', () => {
  for (const ip of ['fc00::1', 'fdff::1', 'ff02::1', 'ffff::1']) assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('a body larger than the limit is refused while it streams, without buffering the excess', async () => {
  let pulled = 0;
  async function* chunks() {
    for (let i = 0; i < 1000; i++) { pulled += 1; yield Buffer.alloc(100, 97); }
  }
  await assert.rejects(readLimited(chunks(), 1000), (e) => e instanceof IngestionError && /approved limit/.test(e.message));
  assert.ok(pulled <= 11, `read ${pulled} chunks; the limit must stop reading after ~10`);
});

test('an endless body with no content-length is cut off at the approved limit', async () => {
  const endless = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(200)); } });
  const fetchImpl = async () => new Response(endless, { status: 200, headers: { 'content-type': 'text/csv' } });
  await assert.rejects(fetchSource(src({ maxBytes: 1000 }), { fetchImpl, lookup: publicLookup }), /approved limit/);
});

test('a body within the limit is returned intact', async () => {
  const fetchImpl = async () => new Response('a,b\n1,2\n', { status: 200, headers: { 'content-type': 'text/csv' } });
  const buf = await fetchSource(src(), { fetchImpl, lookup: publicLookup });
  assert.equal(buf.toString(), 'a,b\n1,2\n');
});

test('a host that resolves to any private address is refused before any request, and the lookup runs once', async () => {
  let lookups = 0;
  const lookup = async () => { lookups += 1; return [{ address: '203.0.113.7', family: 4 }, { address: '10.0.0.9', family: 4 }]; };
  let requested = false;
  await assert.rejects(fetchSource(src(), { fetchImpl: async () => { requested = true; return new Response('x'); }, lookup }), /private address/);
  assert.equal(requested, false);
  assert.equal(lookups, 1);
});

test('the validated address is the one returned for connection (pinned, not re-resolved)', async () => {
  const pinned = await resolvePublic('data.example.gov.in', async () => [{ address: '203.0.113.7', family: 4 }]);
  assert.deepEqual(pinned, { address: '203.0.113.7', family: 4 });
});

test('plain http sources are refused', async () => {
  await assert.rejects(fetchSource(src({ url: 'http://data.example.gov.in/x.csv' }), { lookup: publicLookup }), /must use https/);
});

test('an HTML page is refused as not data', async () => {
  const fetchImpl = async () => new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  await assert.rejects(fetchSource(src(), { fetchImpl, lookup: publicLookup }), /web page/);
});
