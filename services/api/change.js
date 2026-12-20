// NIYANTRAN change-request engine (architecture section 17.2).
//
// Every configuration or data write becomes a change request (CR). Nothing takes effect until the CR
// is approved and applied. This module owns the lifecycle and the approval rules. What each kind of
// change does is supplied as an action handler by the server, so the rules here never touch data directly.
//
// Lifecycle:  draft -> submitted -> scheduled -> applied -> verified
//             submitted -> rejected | withdrawn | expired
//             scheduled -> withdrawn | failed (apply or verification failed; never retried silently)
//             verified  -> rolled_back (by a rollback CR, which is itself a CR)
//
// Action handler contract (all functions receive the engine context `ctx`):
//   title                     string
//   perm                      permission the requester needs
//   risk                      'low' | 'medium' | 'high' | 'critical', or (payload) => risk class
//   approverRoles             roles allowed to approve (the requester can never approve)
//   roleDiversity             true: approvals must come from different roles (architecture 17.2)
//   prepare(payload)          returns the payload to store (secrets hashed here, never stored in clear)
//   validate(payload, actor)  returns a list of error strings; empty when valid
//   preview(payload, ctx)     returns a human summary, stored on the CR; may throw ChangeError
//   scope(payload)           array of scope keys; CRs sharing a key are ordered, and rollback respects that
//   redact(payload)           returns the payload safe to show in the admin console
//   apply(cr, ctx, actor)     performs the change; must validate before mutating; returns an undo record
//   revert(cr, ctx, actor)    undoes a previously applied change (optional; absence = not reversible)
//   verify(cr, ctx)           returns { ok, detail } after applying
//
// Validation and checks happen before any mutation, so a failed apply leaves the store as it was.

export const RISK_CLASSES = {
  low: { approvals: 1, distinctApprovers: false, authorityRef: false },
  medium: { approvals: 1, distinctApprovers: false, authorityRef: false },
  high: { approvals: 2, distinctApprovers: true, authorityRef: false },
  critical: { approvals: 2, distinctApprovers: true, authorityRef: true },
};

export const APPROVAL_WINDOW_MS = 7 * 24 * 3600e3;
export const ROLLBACK_TYPE = 'change.rollback';

export class ChangeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createChangeEngine({ store, actions, now, audit, can, ctx }) {
  const fail = (status, message) => {
    throw new ChangeError(status, message);
  };
  const list = () => store.data.changes;
  const byId = (id) => {
    const cr = list().find((x) => x.id === id);
    if (!cr) fail(404, 'change request not found');
    return cr;
  };
  const record = (cr, actor, kind, detail = {}) => {
    cr.events.push({ at: now(), by: actor, event: kind, ...detail });
    audit(actor, 'change.' + kind, { crId: cr.id, type: cr.type, ...detail });
  };
  const riskOf = (action, payload) => (typeof action.risk === 'function' ? action.risk(payload) : action.risk);

  // A rollback is a CR that reverses a target. Its handler is derived from the target's handler.
  function actionFor(cr) {
    if (cr.type !== ROLLBACK_TYPE) return actions[cr.type];
    const target = byId(cr.payload.target);
    const base = actions[target.type];
    return {
      title: 'Rollback of ' + target.id + ' (' + target.title + ')',
      perm: base.perm,
      risk: target.risk,
      approverRoles: target.approverRoles,
      roleDiversity: target.roleDiversity,
      scope: () => target.scope,
      validate: () => [],
      preview: () => ({ rollsBack: target.id, title: target.title, appliedAt: target.appliedAt }),
      redact: (p) => p,
      apply: (cur, c, who) => {
        const t = byId(cur.payload.target);
        if (!['applied', 'verified'].includes(t.status)) fail(409, `${t.id} is ${t.status}; only applied changes can be rolled back`);
        if (laterOverlap(t)) fail(409, `a later applied change touches the same scope (${laterOverlap(t).id}); roll that back first`);
        base.revert(t, c, who);
        t.status = 'rolled_back';
        t.rolledBackBy = cur.id;
        t.rolledBackAt = now();
        return null;
      },
      verify: (cur) => ({ ok: byId(cur.payload.target).status === 'rolled_back', detail: 'original change marked rolled back' }),
    };
  }

  // A later applied change (other than a rollback) sharing a scope key blocks rolling back an earlier one.
  function laterOverlap(target) {
    const idx = list().indexOf(target);
    return (
      list()
        .slice(idx + 1)
        .find(
          (o) =>
            o.type !== ROLLBACK_TYPE &&
            ['applied', 'verified'].includes(o.status) &&
            o.scope.some((s) => target.scope.includes(s)),
        ) || null
    );
  }

  function expireIfDue(cr) {
    if (cr.status === 'submitted' && cr.expiresAt && Date.parse(cr.expiresAt) <= Date.now()) {
      cr.status = 'expired';
      record(cr, 'system:change-engine', 'expire');
    }
  }

  function checkApprover(cr, actor) {
    if (actor.email === cr.requestedBy) fail(403, 'the requester cannot approve or reject their own change');
    if (!cr.approverRoles.includes(actor.role)) fail(403, `approval needs one of: ${cr.approverRoles.join(', ')}`);
  }

  /** Create a CR. Drafts are saved but not submitted; submitted CRs start the approval window. */
  function submit({ type, payload, reason, evidence, effectiveAt, actor, draft = false, action: override }) {
    const action = override ?? actions[type];
    if (!action) fail(400, `unknown change type "${type}"`);
    if (action.perm && !can(actor, action.perm)) fail(403, `requires permission: ${action.perm}`);
    const why = String(reason || '').trim();
    if (why.length < 10) fail(400, 'a reason of at least 10 characters is required');
    const proof = String(evidence || '').trim().slice(0, 500);
    const risk = riskOf(action, payload);
    if (!RISK_CLASSES[risk]) fail(500, `invalid risk class for ${type}`);
    if (RISK_CLASSES[risk].authorityRef && !proof) fail(400, 'a critical change needs an authority reference in evidence');
    const errors = action.validate(payload, actor);
    if (errors.length) fail(400, errors.join('; '));
    const summary = action.preview(payload, ctx);
    let effective = now();
    if (effectiveAt) {
      const t = Date.parse(effectiveAt);
      if (Number.isNaN(t)) fail(400, 'effectiveAt must be a date and time');
      if (t < Date.now() - 60e3) fail(400, 'effectiveAt cannot be in the past');
      effective = new Date(t).toISOString();
    }
    const cr = {
      id: 'cr-' + (list().length + 1),
      type: action.type ?? type,
      title: action.title,
      risk,
      approverRoles: action.approverRoles,
      roleDiversity: !!action.roleDiversity,
      scope: action.scope(payload),
      payload: action.prepare ? action.prepare(payload, ctx) : payload,
      summary,
      reason: why.slice(0, 1000),
      evidence: proof || null,
      requestedBy: actor.email,
      requestedRole: actor.role,
      requestedAt: now(),
      effectiveAt: effective,
      status: draft ? 'draft' : 'submitted',
      expiresAt: draft ? null : new Date(Date.now() + APPROVAL_WINDOW_MS).toISOString(),
      approvals: [],
      rejection: null,
      appliedAt: null,
      appliedBy: null,
      verification: null,
      error: null,
      undo: null,
      rolledBackBy: null,
      events: [],
    };
    list().push(cr);
    record(cr, actor.email, draft ? 'draft' : 'submit', { risk, scope: cr.scope });
    return cr;
  }

  function submitDraft(id, actor) {
    const cr = byId(id);
    if (cr.status !== 'draft') fail(409, `change is ${cr.status}, not a draft`);
    if (cr.requestedBy !== actor.email) fail(403, 'only the author can submit a draft');
    cr.status = 'submitted';
    cr.expiresAt = new Date(Date.now() + APPROVAL_WINDOW_MS).toISOString();
    record(cr, actor.email, 'submit');
    return cr;
  }

  function runApply(cr, actor) {
    const action = actionFor(cr);
    try {
      if (cr.type === ROLLBACK_TYPE) {
        // The rollback CR is re-checked here: another change may have landed since it was requested.
        const t = byId(cr.payload.target);
        if (!['applied', 'verified'].includes(t.status)) fail(409, `${t.id} is ${t.status}; nothing to roll back`);
        if (laterOverlap(t)) fail(409, `a later applied change touches the same scope (${laterOverlap(t).id})`);
      }
      cr.appliedBy = actor;
      const undo = action.apply(cr, ctx, actor);
      cr.undo = undo ?? null;
      cr.status = 'applied';
      cr.appliedAt = now();
      record(cr, actor, 'apply');
      const v = action.verify(cr, ctx);
      cr.verification = { ok: !!v.ok, detail: v.detail ?? null, at: now() };
      if (cr.verification.ok) {
        cr.status = 'verified';
        record(cr, 'system:change-engine', 'verify', { ok: true });
      } else {
        cr.status = 'failed';
        cr.error = 'verification failed: ' + (v.detail ?? 'no detail');
        record(cr, 'system:change-engine', 'verify', { ok: false, detail: v.detail ?? null });
      }
    } catch (err) {
      cr.status = 'failed';
      cr.error = err.message;
      record(cr, 'system:change-engine', 'apply_failed', { error: err.message });
    }
    return cr;
  }

  function recordApproval(cr, actor, note) {
    expireIfDue(cr);
    if (cr.status !== 'submitted') fail(409, `change is ${cr.status}; only submitted changes can be approved`);
    checkApprover(cr, actor);
    if (cr.approvals.some((a) => a.by === actor.email)) fail(409, 'you have already approved this change');
    const rule = RISK_CLASSES[cr.risk];
    const roles = new Set([...cr.approvals.map((a) => a.role), actor.role]);
    const needed = rule.approvals;
    const willBeCount = cr.approvals.length + 1;
    if (cr.roleDiversity && willBeCount >= needed && roles.size < needed) {
      fail(409, 'a second approver from a different role is required for this change');
    }
    cr.approvals.push({ by: actor.email, role: actor.role, at: now(), note: String(note || '').slice(0, 300) || null });
    record(cr, actor.email, 'approve', { count: cr.approvals.length, needed });
    return needed;
  }

  /** Approve. When the approvals required by the risk class are in, the CR is scheduled, and applied if due. */
  function approve(id, actor, note) {
    const cr = byId(id);
    const needed = recordApproval(cr, actor, note);
    if (cr.approvals.length >= needed) {
      cr.status = 'scheduled';
      cr.approvedAt = now();
      record(cr, actor.email, 'schedule', { effectiveAt: cr.effectiveAt });
      if (Date.parse(cr.effectiveAt) <= Date.now()) runApply(cr, actor.email);
    }
    return cr;
  }

  function reject(id, actor, reason) {
    const cr = byId(id);
    expireIfDue(cr);
    if (cr.status !== 'submitted') fail(409, `change is ${cr.status}; only submitted changes can be rejected`);
    checkApprover(cr, actor);
    const why = String(reason || '').trim();
    if (why.length < 5) fail(400, 'a reason is required to reject a change');
    cr.status = 'rejected';
    cr.rejection = { by: actor.email, role: actor.role, at: now(), reason: why.slice(0, 300) };
    record(cr, actor.email, 'reject', { reason: cr.rejection.reason });
    return cr;
  }

  function withdraw(id, actor) {
    const cr = byId(id);
    if (cr.requestedBy !== actor.email) fail(403, 'only the requester can withdraw a change');
    if (!['draft', 'submitted', 'scheduled'].includes(cr.status)) fail(409, `change is ${cr.status}; it cannot be withdrawn`);
    cr.status = 'withdrawn';
    record(cr, actor.email, 'withdraw');
    return cr;
  }

  /** Rollback is a new CR, reviewed like any other change, with the same risk class as the original. */
  function requestRollback(id, actor, reason) {
    const target = byId(id);
    if (!['applied', 'verified'].includes(target.status)) fail(409, `${target.id} is ${target.status}; only applied changes can be rolled back`);
    if (target.type === ROLLBACK_TYPE) fail(400, 'a rollback cannot itself be rolled back');
    const base = actions[target.type];
    if (!base.revert) fail(409, `${target.type} changes cannot be reversed automatically`);
    const blocker = laterOverlap(target);
    if (blocker) fail(409, `a later applied change touches the same scope (${blocker.id}); roll that back first`);
    const rollbackAction = actionFor({ type: ROLLBACK_TYPE, payload: { target: id } });
    return submit({
      type: ROLLBACK_TYPE,
      payload: { target: id },
      reason,
      actor,
      action: { ...rollbackAction, type: ROLLBACK_TYPE, perm: base.perm, approverRoles: target.approverRoles, roleDiversity: target.roleDiversity, risk: target.risk, scope: () => target.scope, prepare: undefined, validate: () => [], preview: rollbackAction.preview },
    });
  }

  /** Time-driven work: expire stale approvals and apply scheduled changes that are due. Deterministic and idempotent. */
  function tick() {
    let applied = 0;
    for (const cr of list()) {
      expireIfDue(cr);
      if (cr.status === 'scheduled' && Date.parse(cr.effectiveAt) <= Date.now()) {
        runApply(cr, 'system:change-engine');
        applied++;
      }
    }
    return { applied };
  }

  return { submit, submitDraft, approve, reject, withdraw, requestRollback, tick, byId, laterOverlap, actionFor };
}

/** The part of a CR that every admin may see. Payload bodies (CSV text, password hashes) are redacted. */
export function publicChange(cr, actions) {
  const action = actions[cr.type];
  const { payload, undo, ...rest } = cr;
  const shown = cr.type === ROLLBACK_TYPE ? payload : action?.redact ? action.redact(payload) : {};
  return { ...rest, payload: shown };
}
