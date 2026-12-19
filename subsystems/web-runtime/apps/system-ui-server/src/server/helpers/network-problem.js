// Which network problem stopped a request (First-Run Experience and Connectivity spec §2
// and §4 "say which problem it is"). It reads the one connectivity signal and never probes:
//
//   offline             the signal says "unavailable" (no internet)
//   network-sign-in     the signal says "blocked" (a Wi-Fi sign-in page answers instead)
//   portal-unreachable  the machine is online (or not known yet) but our service did not answer
//
// Callers return the code with their answer; the client picks its own translated sentence for it.
// Each surface owns its words (App Center, Updates, Online Accounts) because the next step differs.
import { isOffline } from "../services/PlatformCapabilityService.js";

export const NETWORK_PROBLEMS = Object.freeze(["offline", "network-sign-in", "portal-unreachable"]);

/** The problem code for a failed request, from the connectivity state at that moment. */
export function networkProblem(connectivity) {
  if (connectivity?.state === "unavailable") return "offline";
  if (connectivity?.state === "blocked") return "network-sign-in";
  return "portal-unreachable";
}

/** The session's connectivity state, or null when the signal is not there (tests, the machine agent). Never throws. */
export async function sessionConnectivity(appServer) {
  try {
    const platform = await appServer?.getService?.("PlatformCapabilityService");
    return (await platform?.getConnectivity?.()) || null;
  } catch {
    return null;
  }
}

/** True when the signal says not to start network work now (rule 1: ask before starting). */
export async function offlineNow(appServer) {
  return isOffline(await sessionConnectivity(appServer));
}
