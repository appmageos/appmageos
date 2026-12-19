import { contractError } from "@appmage/app-sdk/component";

/** Native launch verification, not an application readiness or domain verifier. */
export async function launchPopupApplication(owner, guard, target, signal, appId, args = {}) {
  guard.assert(target, signal);
  if (typeof owner.config?.requestClose !== "function") throw contractError("CONTROL_NOT_ACTIONABLE", "Exact popup dismissal is unavailable");
  const result = await launchTrackedApplication(owner, guard, target, signal, appId, args);
  guard.assert(target, signal);
  await owner.config.requestClose({ ...target, signal });
  return result;
}

/** Same tracked launch path for non-popup controls; the caller retains its surface. */
export async function launchTrackedApplication(owner, guard, target, signal, appId, args = {}) {
  guard.assert(target, signal);
  const launched = await owner.rpc("DesktopAppRegistryRpc.launchApp", { ...args, id: appId });
  guard.assert(target, signal);
  if (launched?.success !== true || typeof launched.windowInstanceId !== "string" || !launched.windowInstanceId) throw contractError("VERIFICATION_FAILED", "Application launch returned no tracked window identity");
  const deadline = Date.now() + 3000;
  do {
    const windows = await owner.rpc("DesktopWindowRpc.listWindows");
    guard.assert(target, signal);
    if (!Array.isArray(windows)) throw contractError("STATE_UNAVAILABLE", "Native window inventory is unavailable");
    const matches = windows.filter(win => win.appId === appId && win.windowInstanceId === launched.windowInstanceId);
    if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Application window identity is ambiguous");
    if (matches.length === 1 && typeof matches[0].nativeIncarnation === "string" && matches[0].nativeIncarnation) {
      const result = { appId, windowInstanceId: launched.windowInstanceId, id: matches[0].id, nativeIncarnation: matches[0].nativeIncarnation };
      return result;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw contractError("VERIFICATION_FAILED", "Application window was not observed before the deadline");
}

export async function verifyNativeApplication(owner, result, signal) {
  if (signal?.aborted) throw contractError("CANCELLED", "Native verification cancelled");
  const windows = await owner.rpc("DesktopWindowRpc.listWindows");
  if (signal?.aborted) throw contractError("CANCELLED", "Native verification cancelled");
  if (!Array.isArray(windows)) throw contractError("STATE_UNAVAILABLE", "Native window inventory is unavailable");
  const matches = windows.filter(win => win.appId === result.appId && win.windowInstanceId === result.windowInstanceId);
  if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Application window identity is ambiguous");
  if (matches.length && (matches[0].id !== result.id || matches[0].nativeIncarnation !== result.nativeIncarnation)) throw contractError("STALE_TARGET", "Native application window was replaced");
  return { passed: matches.length === 1, scope: "exact-native-window-not-app-readiness" };
}
