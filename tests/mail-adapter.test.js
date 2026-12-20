// Mail relay adapter: posts to the operator's endpoint, sends nothing when unconfigured, never throws into a request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mailerFromEnv } from '../services/api/mail.js';

function relay(status = 200) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { got.push({ auth: req.headers.authorization, body: JSON.parse(body) }); res.writeHead(status).end(); });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, got, url: `http://127.0.0.1:${server.address().port}/send` })));
}

test('an unconfigured server sends nothing', () => {
  assert.equal(mailerFromEnv({}), null);
});

test('a configured relay receives the message with the bearer token, and success is reported', async () => {
  const r = await relay(200);
  try {
    const send = mailerFromEnv({ NIRAPAD_MAIL_WEBHOOK_URL: r.url, NIRAPAD_MAIL_WEBHOOK_TOKEN: 'relay-secret' });
    assert.equal(await send({ to: 'a@x.local', subject: 'S', text: 'T' }), true);
    assert.equal(r.got[0].auth, 'Bearer relay-secret');
    assert.equal(r.got[0].body.to, 'a@x.local');
    assert.equal(r.got[0].body.subject, 'S');
  } finally { r.server.close(); }
});

test('a relay that refuses the message is reported as not sent, without throwing', async () => {
  const r = await relay(500);
  try {
    const send = mailerFromEnv({ NIRAPAD_MAIL_WEBHOOK_URL: r.url });
    assert.equal(await send({ to: 'a@x.local', subject: 'S', text: 'T' }), false);
  } finally { r.server.close(); }
});

test('an unreachable relay is reported as not sent, without throwing', async () => {
  const send = mailerFromEnv({ NIRAPAD_MAIL_WEBHOOK_URL: 'http://127.0.0.1:1/send' });
  assert.equal(await send({ to: 'a@x.local', subject: 'S', text: 'T' }), false);
});

test('a non-loopback plain-http relay is refused at start-up', () => {
  assert.throws(() => mailerFromEnv({ NIRAPAD_MAIL_WEBHOOK_URL: 'http://mail.example.org/send' }), /must be https/);
});
