// SANKHNAD: alert approval and dispatch (architecture 10, 14, FR-ALR). Pure over store.data.
// Phase 0 is shadow mode: every dispatch is recorded as simulated and nothing leaves the platform.
// Rules enforced here, not left to the UI:
//  - alert text comes only from an approved template for the level; free text is refused;
//  - WARNING and EMERGENCY need a named confirmation by a district administrator or alert protocol owner;
//  - EMERGENCY needs two different confirmers;
//  - each transition is raised once (idempotency key);
//  - an unacknowledged alert escalates after its level's timer.
// External channels are not built, so dispatch outside shadow mode is refused.
import * as killswitch from './killswitch.js';

export const SANKHNAD_METHOD = 'sankhnad-slice8-v1';
export const LEVELS = ['WATCH', 'WARNING', 'EMERGENCY'];
export const CONFIRM_REQUIRED = { WATCH: false, WARNING: true, EMERGENCY: true };
export const CONFIRMERS_NEEDED = { WATCH: 0, WARNING: 1, EMERGENCY: 2 };
export const ESCALATE_MINUTES = { WATCH: 120, WARNING: 30, EMERGENCY: 15 };
export const CONFIRM_ROLES = ['alert_approver'];
export const CHANNEL_ORDER = ['control_room', 'sms', 'ivrs', 'email'];
const MAX_TEXT = 480;

export class SankhnadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SankhnadError';
  }
}

function ensure(data) {
  data.dispatchAlerts ??= [];
  data.dispatchTemplates ??= [];
}

const render = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));

/** Registers an approved alert template. Approval must come from a confirmer role, not from the author. */
export function registerTemplate(data, { id, level, text, approvedBy, approvedRole, dltId = null }, at = new Date().toISOString()) {
  ensure(data);
  if (!LEVELS.includes(level)) throw new SankhnadError('level must be WATCH, WARNING or EMERGENCY');
  if (!id || !/^[a-z0-9-]{3,60}$/.test(id)) throw new SankhnadError('template id must be 3 to 60 lowercase letters, digits or hyphens');
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) throw new SankhnadError(`template text must be 1 to ${MAX_TEXT} characters`);
  if (!CONFIRM_ROLES.includes(approvedRole)) throw new SankhnadError('template approval needs an alert approver');
  if (!approvedBy) throw new SankhnadError('approvedBy is required');
  if (data.dispatchTemplates.some((t) => t.id === id)) throw new SankhnadError(`template "${id}" already exists`);
  const t = { id, level, text: text.trim(), approvedBy, approvedRole, approvedAt: at, dltId, status: 'approved' };
  data.dispatchTemplates.push(t);
  return t;
}

/** Turns a SAVDHAN transition into one alert. Raising the same transition twice returns the existing alert. */
export function raiseAlert(data, transition, at = new Date().toISOString()) {
  ensure(data);
  if (!transition.idempotencyKey) throw new SankhnadError('transition has no idempotency key');
  const existing = data.dispatchAlerts.find((a) => a.idempotencyKey === transition.idempotencyKey);
  if (existing) return { alert: existing, created: false };
  if (!LEVELS.includes(transition.to)) return { alert: null, created: false, reason: 'not an alert level' };
  const template = data.dispatchTemplates.find((t) => t.level === transition.to && t.status === 'approved');
  const alert = {
    id: `alert-${data.dispatchAlerts.length + 1}`,
    idempotencyKey: transition.idempotencyKey,
    unitId: transition.unitId,
    level: transition.to,
    raisedAt: at,
    templateId: template?.id ?? null,
    text: template ? render(template.text, { unit: transition.unitId, level: transition.to, stage: transition.stage ?? '' }) : null,
    status: !template ? 'blocked_no_template' : CONFIRM_REQUIRED[transition.to] ? 'awaiting_confirmation' : 'ready',
    approvals: [],
    dispatchedAt: null,
    receipts: [],
    ackedBy: null,
    ackedAt: null,
    escalatedAt: null,
    phase: '0',
  };
  data.dispatchAlerts.push(alert);
  data.events.push({ eventId: crypto.randomUUID(),  type: 'alert.raised', alertId: alert.id, level: alert.level, unitId: alert.unitId, at });
  return { alert, created: true };
}

/** A named confirmation. EMERGENCY needs two different people. */
export function confirmAlert(data, alertId, { actor, role }, at = new Date().toISOString()) {
  ensure(data);
  const alert = data.dispatchAlerts.find((a) => a.id === alertId);
  if (!alert) throw new SankhnadError('no such alert');
  if (alert.status === 'blocked_no_template') throw new SankhnadError('alert has no approved template and cannot be confirmed');
  if (!CONFIRM_REQUIRED[alert.level]) throw new SankhnadError('this level does not need confirmation');
  if (!CONFIRM_ROLES.includes(role)) throw new SankhnadError('only an alert approver can confirm');
  if (alert.approvals.some((x) => x.by === actor)) throw new SankhnadError('this person has already confirmed this alert');
  alert.approvals.push({ by: actor, role, at });
  if (alert.approvals.length >= CONFIRMERS_NEEDED[alert.level]) alert.status = 'ready';
  data.events.push({ eventId: crypto.randomUUID(),  type: 'alert.confirmed', alertId, by: actor, at });
  return alert;
}

/** Dispatch. In Phase 0 this only writes simulated receipts, one per channel, in priority order. */
export function dispatchAlert(data, alertId, { phase = '0' } = {}, at = new Date().toISOString()) {
  ensure(data);
  const alert = data.dispatchAlerts.find((a) => a.id === alertId);
  if (!alert) throw new SankhnadError('no such alert');
  const stop = killswitch.stoppedFor(data, alert.unitId, alert.level, at);
  if (stop) throw new SankhnadError(`dispatch is stopped (${stop.kind}, ${stop.scope}): ${stop.reason}`);
  if (phase !== '0') throw new SankhnadError('external dispatch is not built in this release; only shadow mode is available');
  if (alert.status !== 'ready') throw new SankhnadError(`alert is ${alert.status}; only ready alerts can be dispatched`);
  alert.receipts = CHANNEL_ORDER.map((channel) => ({ channel, mode: 'shadow', status: 'simulated', at }));
  alert.status = 'shadow_dispatched';
  alert.dispatchedAt = at;
  data.events.push({ eventId: crypto.randomUUID(),  type: 'alert.dispatched', alertId, mode: 'shadow', at });
  return alert;
}

export function acknowledgeAlert(data, alertId, { actor }, at = new Date().toISOString()) {
  ensure(data);
  const alert = data.dispatchAlerts.find((a) => a.id === alertId);
  if (!alert) throw new SankhnadError('no such alert');
  if (alert.status !== 'shadow_dispatched') throw new SankhnadError('only dispatched alerts can be acknowledged');
  alert.status = 'acknowledged';
  alert.ackedBy = actor;
  alert.ackedAt = at;
  data.events.push({ eventId: crypto.randomUUID(),  type: 'alert.acknowledged', alertId, by: actor, at });
  return alert;
}

/** Escalates dispatched alerts that have not been acknowledged within their level's timer. Each escalates once. */
export function escalationsDue(data, at = new Date().toISOString()) {
  ensure(data);
  const due = [];
  for (const a of data.dispatchAlerts) {
    if (a.status !== 'shadow_dispatched' || a.escalatedAt) continue;
    const minutes = (Date.parse(at) - Date.parse(a.dispatchedAt)) / 60000;
    if (minutes >= ESCALATE_MINUTES[a.level]) {
      a.escalatedAt = at;
      data.events.push({ eventId: crypto.randomUUID(),  type: 'alert.escalated', alertId: a.id, level: a.level, at });
      due.push(a.id);
    }
  }
  return due;
}

/** Kill switch (architecture 17.4). Activation needs an alert approver and a reason. Release needs two different people. */
export function activateKill(data, { actor, role, reason, scope = 'platform' }, at = new Date().toISOString()) {
  ensure(data);
  if (!CONFIRM_ROLES.includes(role)) throw new SankhnadError('only an alert approver can activate the kill switch');
  if (!reason || !String(reason).trim()) throw new SankhnadError('a reason is required');
  if (data.killSwitch?.active) throw new SankhnadError('the kill switch is already active');
  data.killSwitch = { active: true, scope: String(scope).slice(0, 80), reason: String(reason).trim().slice(0, 300), activatedBy: actor, activatedAt: at, releasedBy: [] };
  data.events.push({ eventId: crypto.randomUUID(),  type: 'kill.activated', by: actor, scope: data.killSwitch.scope, at });
  return data.killSwitch;
}

export function releaseKill(data, { actor, role }, at = new Date().toISOString()) {
  ensure(data);
  const k = data.killSwitch;
  if (!k?.active) throw new SankhnadError('the kill switch is not active');
  if (!CONFIRM_ROLES.includes(role)) throw new SankhnadError('only an alert approver can release the kill switch');
  if (k.releasedBy.some((x) => x.by === actor)) throw new SankhnadError('this person has already approved the release');
  if (actor === k.activatedBy) throw new SankhnadError('the person who activated the kill switch cannot be one of the two releasers');
  k.releasedBy.push({ by: actor, at });
  if (k.releasedBy.length >= 2) {
    k.active = false;
    k.releasedAt = at;
    data.events.push({ eventId: crypto.randomUUID(),  type: 'kill.released', at });
  }
  return k;
}

const xmlEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const CAP_LEVEL = {
  WATCH: { severity: 'Minor', urgency: 'Expected' },
  WARNING: { severity: 'Severe', urgency: 'Expected' },
  EMERGENCY: { severity: 'Extreme', urgency: 'Immediate' },
};

/** CAP 1.2 XML for an alert. Status is Test because Phase 0 is shadow mode: the message is never broadcast. */
export function capXml(alert, { sender = 'NIRAPAD', at = new Date().toISOString() } = {}) {
  if (!alert.text) throw new SankhnadError('an alert with no approved text cannot produce a CAP message');
  const lvl = CAP_LEVEL[alert.level];
  return `<?xml version="1.0" encoding="UTF-8"?>
<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2">
  <identifier>${xmlEsc(alert.id)}</identifier>
  <sender>${xmlEsc(sender)}</sender>
  <sent>${xmlEsc(at)}</sent>
  <status>Test</status>
  <msgType>Alert</msgType>
  <scope>Public</scope>
  <info>
    <category>Met</category>
    <event>${xmlEsc(alert.level)} flood advisory (shadow)</event>
    <urgency>${lvl.urgency}</urgency>
    <severity>${lvl.severity}</severity>
    <certainty>Possible</certainty>
    <senderName>${xmlEsc(sender)}</senderName>
    <headline>${xmlEsc(alert.level)}: ${xmlEsc(alert.unitId)} (shadow)</headline>
    <description>${xmlEsc(alert.text)}</description>
    <area>
      <areaDesc>${xmlEsc(alert.unitId)}</areaDesc>
    </area>
  </info>
</alert>
`;
}

/**
 * Alerts waiting for approval past their response window (D6). Pure: returns what needs escalating, changes nothing.
 * The window is the level's escalation timer. An overdue alert is escalated once; approving it is still two people.
 */
export function overdueApprovals(alerts, at = new Date().toISOString()) {
  const now = Date.parse(at);
  return Object.values(alerts ?? {})
    .filter((a) => a.status === 'pending_approval' && !a.escalatedAt && ESCALATE_MINUTES[a.level] != null)
    .filter((a) => now - Date.parse(a.createdAt) >= ESCALATE_MINUTES[a.level] * 60000)
    .map((a) => ({ id: a.id, level: a.level, waitingMinutes: Math.floor((now - Date.parse(a.createdAt)) / 60000), approvals: (a.approvals ?? []).length, needed: a.level === 'EMERGENCY' ? 2 : 1 }));
}
