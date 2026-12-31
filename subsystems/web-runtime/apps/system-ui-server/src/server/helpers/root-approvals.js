// Which requests to root rest on an administrator's approval, and whose approval an agent may use.
//
// Root keeps an approval open for the person for a while, whoever asks next in their session. The session knows who asks, so it
// decides here, at the one way out to root: an agent's request goes on only with an approval that was given to that agent
// (OSElevationService.coversCaller). root-requests.js names every request the session agent passes on; tests/root1/test_root_approvals.py
// compares it with the session agent and with Root1's own table, and a request it doesn't name is refused.
import os from "node:os";
import { ROOT_REQUESTS } from "./root-requests.js";
import { agentBehind } from "./whose-words.js";

/** Requests that are the person's own business with some values only, as the session agent decides too. */
const OWN_WITH = {
  "login-screen-set": ([payload]) => {
    try { const { settings, ...more } = JSON.parse(payload); return !Object.keys(more).length && Object.keys(settings).join() === "theme"; } catch { return false; }
  },
  "sign-in-photo-remove": (rest) => rest.length === 0,
  "user-manage": ([action, name]) => ["profile", "password"].includes(action) && name === os.userInfo().username,
};

/** The approvals that open this request ([] for one nobody knows), or null when it needs none. */
export function approvalsFor([request, ...rest]) {
  if (ROOT_REQUESTS.own.includes(request) || OWN_WITH[request]?.(rest)) return null;
  return ROOT_REQUESTS.approval[request] || [];
}

/** Refuses an agent's request that would run on an approval the person gave for their own actions. */
export async function requireOwnApproval(appServer, args) {
  if (!agentBehind()) return;
  // Sometimes the person's own business: root decides, by whose record it is or by who else is signed in.
  const sometimesOwn = ROOT_REQUESTS.ownOrShared.includes(args[0]) ? ROOT_REQUESTS.sharedApproval : ROOT_REQUESTS.ownElse[args[0]];
  const scopes = sometimesOwn || approvalsFor(args);
  if (!scopes) return;
  const elevation = await appServer?.getService?.("OSElevationService");
  if (elevation?.agentHolds?.(scopes)) return;
  // Without any open approval root itself refuses what isn't the person's own; with one of theirs open, it would not.
  if (sometimesOwn && elevation && !elevation.personHolds(scopes)) return;
  throw Object.assign(new Error("Administrator approval is required: the person has to approve this request itself."), { code: "ELEVATION_REQUIRED" });
}
