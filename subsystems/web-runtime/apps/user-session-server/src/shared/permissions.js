import { protocolError } from "./protocol.js";

export function normalizePermissions(permissions = []) {
  return new Set(Array.isArray(permissions) ? permissions : [permissions]);
}

export function hasPermission(granted, required) {
  if (!required) return true;
  const permissions = granted instanceof Set ? granted : normalizePermissions(granted);
  if (permissions.has("*")) return true;
  if (permissions.has(required)) return true;
  const segments = required.split(":");
  while (segments.length > 1) {
    segments.pop();
    if (permissions.has(`${segments.join(":")}:*`)) return true;
  }
  return false;
}

export function assertPermission(context, required) {
  if (!hasPermission(context?.permissions, required)) {
    throw protocolError("PERMISSION_DENIED", `Permission required: ${required}`);
  }
}
