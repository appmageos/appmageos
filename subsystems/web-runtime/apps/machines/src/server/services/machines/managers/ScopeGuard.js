/**
 * ScopeGuard: the single entry guard every manager operation with an engine effect runs BEFORE touching a provider.
 *
 * Only the caller's own user scope may be acted on from a user session. Device scope is the shared, privileged store: until a
 * privileged route with a real authorization decision exists, any operation that could affect an engine instance for it fails
 * closed, before the first provider call. `Root1ClientService` merely being present is not authorization.
 */
export function assertUserScope(scope = "user") {
  if (scope === "user") return "user";
  if (scope === "device") {
    throw Object.assign(new Error("Device-scope machines operations need privileged authorization and are not available from a user session"), { code: "DEVICE_SCOPE_FORBIDDEN" });
  }
  throw Object.assign(new Error(`Invalid machines scope: ${String(scope).slice(0, 16)}`), { code: "INVALID_SCOPE" });
}
