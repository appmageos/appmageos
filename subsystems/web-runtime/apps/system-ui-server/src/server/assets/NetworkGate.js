// Decides whether an Asset Engine operation that needs the network may start.
//
// The common source of truth is Root1's platform-capability state (`PlatformRpc.getState`), leaf
// `operational["network.internet"]`: available | degraded | blocked | unavailable | unknown.
//
// Policy: stop ONLY on a definite "unavailable" (connectivity-none) or "blocked" (captive portal) --
// proceeding would just create a doomed download job and a failed-transfer toast. "unknown" (a
// network manager is not reporting, as on the dev VM) and "degraded" must still be allowed to try;
// refusing them would break working machines. "available" obviously proceeds.
export const OFFLINE_CODE = "OFFLINE";

const BLOCKING = new Set(["unavailable", "blocked"]);

/** @returns {null | {code:string, message:string, state:string, reason:string|null}} */
export function internetBlock(platformState) {
  const leaf = platformState?.operational?.["network.internet"];
  const state = leaf?.state;
  if (!BLOCKING.has(state)) return null;
  const reason = leaf?.reason || null;
  const message = state === "blocked"
    ? "The network requires sign-in (captive portal) before assets can be downloaded."
    : "No internet connection: this operation needs to download assets that are not cached on this machine.";
  return { code: OFFLINE_CODE, message, state, reason };
}

export function isStale(platformState, now = Date.now()) {
  const leaf = platformState?.operational?.["network.internet"];
  return !leaf || (Number.isFinite(leaf.validUntil) && leaf.validUntil < now);
}

/**
 * Throws an Error with `.code === "OFFLINE"` when the machine definitely cannot download.
 * `platformService` is PlatformCapabilityService (getState/refresh). Any failure to read the state
 * is treated as "unknown" and does not block.
 */
export async function assertInternetForDownload(platformService, now = Date.now()) {
  if (!platformService?.getState) return;
  let state;
  try {
    state = await platformService.getState();
    if (isStale(state, now) && platformService.refresh) state = await platformService.refresh();
  } catch {
    return;
  }
  const block = internetBlock(state);
  if (!block) return;
  const error = new Error(block.message);
  error.code = block.code;
  error.details = { internet: block.state, reason: block.reason };
  throw error;
}
