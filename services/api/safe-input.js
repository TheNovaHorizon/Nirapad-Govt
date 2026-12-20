// Input safety. Request bodies are JSON. Three key names would change the behaviour of JavaScript objects if they were
// copied into records (__proto__, constructor, prototype). No legitimate field uses them, so any body that contains one,
// at any depth, is refused before it reaches the application.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

export function hasReservedKey(value, depth = 0) {
  if (depth > 64) return true; // absurdly deep input is refused too
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasReservedKey(v, depth + 1));
  for (const k of Object.keys(value)) {
    if (RESERVED.has(k) || hasReservedKey(value[k], depth + 1)) return true;
  }
  return false;
}
