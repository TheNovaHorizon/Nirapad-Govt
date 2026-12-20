// Scoped stop controls (architecture 17.4): a stop by district or by unit, an emergency threshold hold, and
// break-glass. The platform-wide kill switch stays in sankhnad.js (activateKill / releaseKill) and is checked here too.
// Every control is shadow-mode only in Phase 0. Nothing here dispatches, and every stop is audited by the caller.

export const CONTROL_KINDS = ['kill', 'emergency_hold', 'break_glass'];
export const BREAK_GLASS_MAX_MINUTES = 60;
export const BREAK_GLASS_REVIEW_HOURS = 24;

export class ControlError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ControlError';
  }
}

const ensure = (data) => {
  data.scopedControls ??= [];
  return data.scopedControls;
};

/** Accepts 'platform' (handled by sankhnad), 'district:<name>' or 'unit:<unit_id>'. Returns the normalised scope. */
export function normaliseScope(scope) {
  const s = String(scope ?? '').trim();
  if (/^district:[\w .-]{1,80}$/.test(s)) return s;
  if (/^unit:[\w.-]{1,120}$/.test(s)) return s;
  throw new ControlError('scope must be district:<name> or unit:<unit id>');
}

function nextId(list) {
  return `ctl-${list.length + 1}`;
}

/** Activates a scoped kill or an emergency threshold hold. Requires an alert approver and a reason. */
export function activateControl(data, { actor, role, kind, scope, reason }, at = new Date().toISOString()) {
  const list = ensure(data);
  if (!['alert_approver'].includes(role)) throw new ControlError('only an alert approver can activate this control');
  if (!['kill', 'emergency_hold'].includes(kind)) throw new ControlError('kind must be kill or emergency_hold');
  if (!reason || !String(reason).trim()) throw new ControlError('a reason is required');
  const sc = normaliseScope(scope);
  if (kind === 'emergency_hold' && sc.startsWith('district:')) {
    // A hold is a threshold decision for one reach or village; a district-wide hold is too broad to be a hold.
    throw new ControlError('an emergency hold applies to one unit, not a district');
  }
  if (list.some((c) => c.active && c.kind === kind && c.scope === sc)) throw new ControlError('an identical control is already active');
  const control = {
    id: nextId(list), kind, scope: sc, reason: String(reason).trim().slice(0, 300),
    activatedBy: actor, activatedAt: at, releasedBy: [], active: true,
  };
  list.push(control);
  data.events ??= [];
  data.events.push({ eventId: crypto.randomUUID(),  type: 'control.activated', kind, scope: sc, by: actor, at });
  return control;
}

/** Releases a scoped control. Two different alert approvers, neither of them the activator, must release it. */
export function releaseControl(data, { id, actor, role }, at = new Date().toISOString()) {
  const c = ensure(data).find((x) => x.id === id);
  if (!c) throw new ControlError('no such control');
  if (!c.active) throw new ControlError('this control is not active');
  if (role !== 'alert_approver') throw new ControlError('only an alert approver can release this control');
  if (c.releasedBy.some((x) => x.by === actor)) throw new ControlError('this person has already approved the release');
  if (actor === c.activatedBy) throw new ControlError('the person who activated the control cannot be one of the two releasers');
  c.releasedBy.push({ by: actor, at });
  if (c.releasedBy.length >= 2) {
    c.active = false;
    c.releasedAt = at;
    data.events.push({ eventId: crypto.randomUUID(),  type: 'control.released', id, at });
  }
  return c;
}

/**
 * Break-glass: an administrator stops dispatch for a scope immediately. It expires on its own within
 * BREAK_GLASS_MAX_MINUTES and must be reviewed by a different administrator within BREAK_GLASS_REVIEW_HOURS.
 */
export function breakGlass(data, { actor, role, scope, reason, minutes }, at = new Date().toISOString()) {
  const list = ensure(data);
  if (role !== 'admin') throw new ControlError('only an administrator can invoke break-glass');
  if (!reason || !String(reason).trim()) throw new ControlError('a reason is required');
  const m = Number(minutes);
  if (!Number.isInteger(m) || m < 1 || m > BREAK_GLASS_MAX_MINUTES) {
    throw new ControlError(`minutes must be a whole number from 1 to ${BREAK_GLASS_MAX_MINUTES}`);
  }
  const sc = normaliseScope(scope);
  const expiresAt = new Date(Date.parse(at) + m * 60000).toISOString();
  const control = {
    id: nextId(list), kind: 'break_glass', scope: sc, reason: String(reason).trim().slice(0, 300),
    activatedBy: actor, activatedAt: at, expiresAt, releasedBy: [], active: true,
    reviewedBy: null, reviewedAt: null,
  };
  list.push(control);
  data.events ??= [];
  data.events.push({ eventId: crypto.randomUUID(),  type: 'control.break_glass', scope: sc, by: actor, expiresAt, at });
  return control;
}

/** A second administrator reviews a break-glass invocation. The invoker cannot review their own. */
export function reviewBreakGlass(data, { id, actor, role }, at = new Date().toISOString()) {
  const c = ensure(data).find((x) => x.id === id && x.kind === 'break_glass');
  if (!c) throw new ControlError('no such break-glass invocation');
  if (role !== 'admin') throw new ControlError('only an administrator can review break-glass');
  if (actor === c.activatedBy) throw new ControlError('the administrator who invoked break-glass cannot review it');
  if (c.reviewedBy) throw new ControlError('this invocation has already been reviewed');
  c.reviewedBy = actor;
  c.reviewedAt = at;
  return c;
}

/** Scope match for a unit: its own id, its district, or the platform. */
function appliesTo(scope, unit, unitId) {
  if (scope === 'unit:' + unitId) return true;
  if (unit?.district && scope === 'district:' + unit.district) return true;
  return false;
}

/**
 * Returns why dispatch is stopped for a unit at a level, or null. Checks the platform kill, scoped kills, emergency
 * holds (EMERGENCY only) and unexpired break-glass. Expired break-glass no longer stops anything.
 */
export function stoppedFor(data, unitId, level, at = new Date().toISOString()) {
  if (data.killSwitch?.active) return { kind: 'platform', scope: 'platform', reason: data.killSwitch.reason };
  const unit = data.units?.[unitId];
  for (const c of data.scopedControls ?? []) {
    if (!c.active || !appliesTo(c.scope, unit, unitId)) continue;
    if (c.kind === 'kill') return { kind: 'kill', scope: c.scope, reason: c.reason, id: c.id };
    if (c.kind === 'emergency_hold' && level === 'EMERGENCY') return { kind: 'emergency_hold', scope: c.scope, reason: c.reason, id: c.id };
    if (c.kind === 'break_glass' && c.expiresAt > at) return { kind: 'break_glass', scope: c.scope, reason: c.reason, id: c.id, expiresAt: c.expiresAt };
  }
  return null;
}

/** Break-glass invocations that have expired without a second administrator's review past the review window. */
export function overdueReviews(data, at = new Date().toISOString()) {
  const cutoff = new Date(Date.parse(at) - BREAK_GLASS_REVIEW_HOURS * 3600000).toISOString();
  return (data.scopedControls ?? []).filter((c) => c.kind === 'break_glass' && !c.reviewedBy && c.activatedAt < cutoff);
}
