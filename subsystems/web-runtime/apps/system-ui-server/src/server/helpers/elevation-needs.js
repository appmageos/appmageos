// Which administrator elevation an RPC wanted and did not get.
//
// Privileged RPCs check `OSElevationService.verifyElevationToken(token, { appId, scopes })`
// themselves (37 call sites) and throw their own message. When the Assistant calls one, it
// runs the call inside `elevationNeeds.run(capture, ...)`; a failed check records the exact
// app and scopes it required, so the Assistant can ask for that password (and nothing more)
// and retry with the token. Outside such a run nothing is recorded.
import { AsyncLocalStorage } from "node:async_hooks";

export const elevationNeeds = new AsyncLocalStorage();

/** Called by verifyElevationToken when a check fails. appId is null when the RPC checks
 * only the scope (BaseRpc has no appId), so a token for any app -- the Assistant's -- does. */
export function noteElevationNeed(appId, scopes) {
  const capture = elevationNeeds.getStore();
  const wanted = [...new Set((scopes || []).map(String))].sort();
  if (!capture || !wanted.length) return;
  capture.missing = { appId: appId ? String(appId) : null, scopes: wanted };
}

/** Stable key for one app + scope set. */
export function elevationKey(need) {
  return need ? `${need.appId}|${[...(need.scopes || [])].sort().join(",")}` : "";
}
