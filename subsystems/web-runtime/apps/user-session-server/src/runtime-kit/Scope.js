/**
 * AppMageOS Canonical Scope Primitive
 *
 * Defines the unified ownership and authorization scopes across AppMageOS:
 * - user: bound to an individual user identity and session
 * - group: shared across a defined local or domain user group
 * - device: system-wide machine configuration managed by administration
 * - organization: domain/fleet-managed policy (e.g. via OSPortal)
 *
 * Subsystems must authorize through the common authorization interface
 * using these primitives rather than hardcoded role or permission checks.
 */

export const Scope = Object.freeze({
  USER: "user",
  GROUP: "group",
  DEVICE: "device",
  ORGANIZATION: "organization"
});

export const ALL_SCOPES = Object.freeze(Object.values(Scope));

/**
 * Validates whether a given string is a recognized canonical Scope.
 * @param {*} scope
 * @returns {boolean}
 */
export function isValidScope(scope) {
  return typeof scope === "string" && ALL_SCOPES.includes(scope);
}

/**
 * Normalizes a scope string, applying a store-specific fallback if missing.
 * Does not apply a universal default blindly; the fallback must be contextually appropriate.
 *
 * @param {string|null|undefined} scope
 * @param {string} [fallbackScope]
 * @returns {string}
 * @throws {Error} if scope is provided but invalid
 */
export function normalizeScope(scope, fallbackScope) {
  if (scope === null || scope === undefined || scope === "") {
    if (fallbackScope !== undefined) {
      assertValidScope(fallbackScope);
      return fallbackScope;
    }
    return Scope.USER;
  }
  const lower = typeof scope === "string" ? scope.trim().toLowerCase() : "";
  if (isValidScope(lower)) {
    return lower;
  }
  if (fallbackScope !== undefined && isValidScope(fallbackScope)) {
    return fallbackScope;
  }
  throw new Error(`Invalid scope: "${scope}". Allowed scopes: ${ALL_SCOPES.join(", ")}`);
}

/**
 * Asserts that a given value is a valid canonical Scope.
 * @param {*} scope
 * @throws {Error} if invalid
 */
export function assertValidScope(scope) {
  if (!isValidScope(scope)) {
    throw new Error(`Invalid scope: "${scope}". Allowed scopes: ${ALL_SCOPES.join(", ")}`);
  }
}
