// The Assistant's device-wide policy files in /var/lib/appmage/ai-agent are root-owned since 0.3
// (user-home-persistence.md section 1b): readable by every account, written only by Root1's
// SetAiDevicePolicy through the session agent's administrator window (verb ai-device-policy-set).
// Per-user approvals and caches live in each account's own folders instead.
// protected-place: the device folder is in ProtectedPlaces.js itself (outside every home).
export const AI_DEVICE_POLICY_DIR = "/var/lib/appmage/ai-agent";

/**
 * Writes one device policy file. `name` is "settings" or "permission-policy".
 * @param {object} appServer
 * @param {string} name
 * @param {object} value
 */
export async function writeAiDevicePolicy(appServer, name, value) {
  const root = await appServer?.getService?.("Root1ClientService");
  if (!root?.run) throw new Error("Changing the Assistant's device settings needs the system service.");
  return root.run(["ai-device-policy-set", name, JSON.stringify(value)], { timeout: 30_000, domain: "Assistant device settings" });
}
