// Central geographic authorization for records that belong to a unit or a district.
// Every route that returns or acts on a unit-level record calls one of these. Out-of-scope records are reported as
// "not found" (404), so a district-scoped account cannot even confirm that another district's record exists.

/** True when the account may see records of this district. '*' is the national scope. */
export function canSeeDistrict(user, district) {
  if (!user || typeof user.geoScope !== 'string') return false;
  if (user.geoScope === '*') return true;
  return district != null && user.geoScope === district;
}

/** True when the unit exists and its district is inside the account's scope. */
export function unitInScope(data, user, unitId) {
  const u = data?.units?.[unitId];
  return Boolean(u) && canSeeDistrict(user, u.district);
}

/** A dispatch or legacy alert is in scope when its unit is (or when it carries its own district). */
export function alertInScope(data, user, alert) {
  if (!alert) return false;
  if (alert.district !== undefined) return canSeeDistrict(user, alert.district);
  return unitInScope(data, user, alert.unitId);
}

/** Throws a not-found error when the unit is not visible to the account. `httpErr` is the server's error factory. */
export function requireUnitScope(data, user, unitId, httpErr, message = 'no such unit') {
  if (!unitInScope(data, user, unitId)) throw httpErr(404, message);
}
