// Central policy for sensitive actions (audit findings 10 and 11). Each entry names the action a route performs. The
// router requires a fresh passkey confirmation for that action before the handler runs, whichever way the route was
// registered, so a new sensitive route cannot skip confirmation by omission. Routes wrapped in protectedRoute must NOT
// appear here: step-up is single use, so a double check would always fail. tests/action-risk.test.js enforces this.
export const RISK_ROUTES = Object.freeze({
  'POST /api/dispatch/alerts/:id/confirm': 'dispatch.confirm',
  'POST /api/dispatch/alerts/:id/dispatch': 'dispatch.send',
  'POST /api/dispatch/kill': 'kill.activate',
  'POST /api/dispatch/kill/release': 'kill.release',
  'POST /api/dispatch/controls': 'control.activate',
  'POST /api/dispatch/controls/:id/release': 'control.release',
  'POST /api/dispatch/break-glass': 'breakglass.activate',
  'POST /api/dispatch/break-glass/:id/review': 'breakglass.review',
  'POST /api/datasets': 'dataset.upload',
  'POST /api/datasets/from-schema': 'dataset.upload',
  'POST /api/datasets/:id/versions': 'dataset.upload',
  'POST /api/datasets/:id/dependencies': 'dataset.dependency',
});

/** Passkey actions are checked inside their handlers (first enrolment has no passkey to confirm with), so they are listed
 *  here only so the step-up endpoint accepts them. */
export const PASSKEY_CHANGE_ACTIONS = Object.freeze(['passkey.register', 'passkey.remove']);

export const ALL_RISK_ACTIONS = Object.freeze([...new Set([...Object.values(RISK_ROUTES), ...PASSKEY_CHANGE_ACTIONS])]);

export function riskActionFor(method, pattern) {
  return RISK_ROUTES[`${method} ${pattern}`] ?? null;
}
