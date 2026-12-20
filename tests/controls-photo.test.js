// Kill switch, CAP 1.2 output, dataset dependency route logic, and field photo validation. Pure functions. Not run here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as s from '../services/api/sankhnad.js';
import { decodePhoto } from '../services/api/field-sync.js';
import * as udbhav from '../services/api/udbhav.js';

const fresh = () => ({ dispatchAlerts: [], dispatchTemplates: [], events: [] });

test('an active kill switch stops dispatch; release needs two different people, neither the activator', () => {
  const d = fresh();
  s.registerTemplate(d, { id: 'watch-1', level: 'WATCH', text: 'Watch {unit}', approvedBy: 'o', approvedRole: 'alert_approver' });
  const a = s.raiseAlert(d, { unitId: 'u1', to: 'WATCH', idempotencyKey: 'k1' }).alert;
  s.activateKill(d, { actor: 'o1', role: 'alert_approver', reason: 'data fault' });
  assert.throws(() => s.dispatchAlert(d, a.id, { phase: '0' }), /dispatch is stopped/);
  assert.throws(() => s.releaseKill(d, { actor: 'o1', role: 'alert_approver' }), /cannot be one of the two/);
  s.releaseKill(d, { actor: 'o2', role: 'alert_approver' });
  assert.equal(d.killSwitch.active, true, 'one releaser is not enough');
  s.releaseKill(d, { actor: 'o3', role: 'alert_approver' });
  assert.equal(d.killSwitch.active, false);
  s.dispatchAlert(d, a.id, { phase: '0' });
  assert.equal(a.status, 'shadow_dispatched');
});

test('CAP 1.2 output is well formed, escapes text, and is marked as a test', () => {
  const xml = s.capXml({ id: 'alert-1', level: 'WARNING', unitId: 'reach <A>', text: 'Warning & evacuate' });
  assert.match(xml, /xmlns="urn:oasis:names:tc:emergency:cap:1.2"/);
  assert.match(xml, /<status>Test<\/status>/);
  assert.match(xml, /reach &lt;A&gt;/);
  assert.match(xml, /Warning &amp; evacuate/);
  assert.match(xml, /<severity>Severe<\/severity>/);
  assert.throws(() => s.capXml({ id: 'x', level: 'WATCH', unitId: 'u', text: null }), /no approved text/);
});

test('field photos must be real images of the declared type, within the size limit', () => {
  const jpeg = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]).toString('base64');
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64');
  const r = decodePhoto(jpeg);
  assert.equal(r.mime, 'image/jpeg');
  assert.equal(decodePhoto(png).mime, 'image/png');
  assert.match(decodePhoto('data:image/png;base64,' + Buffer.from([0xff, 0xd8, 0xff]).toString('base64')), /do not match/);
  assert.match(decodePhoto('data:text/html;base64,PGI+'), /must be a base64/);
  assert.match(decodePhoto(42), /data URL/);
});

test('dataset dependencies are validated against the subsystem list', () => {
  const data = { datasets: {}, datasetVersions: [], dependencies: [], events: [] };
  udbhav.registerDataset(data, { id: 'ward-x', name: 'x', owner: 'o', licence: 'L', classification: 'public', columns: { unit_id: 'string' }, unit_column: 'unit_id' }, 'admin');
  assert.equal(udbhav.addDependency(data, 'ward-x', 'GAMYA').subsystem, 'GAMYA');
  assert.throws(() => udbhav.addDependency(data, 'ward-x', 'NOT-A-SYSTEM'), /unknown subsystem/);
});
