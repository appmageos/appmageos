// Who may use an entry of a session: an RPC method, an event in either direction, or an HTTP route
// (AGENTS.md §10, "Every entry declares its audience"). One judgement for all of them.
//
// Callers:
//   person         the signed-in person's own surfaces: the shell, built-in apps, os-cfg, daemons;
//   login-screen   the page shown before anybody has signed in (the greeter account's runtime);
//   installed-app  an app from outside the image, whatever it was allowed.
//
// How each entry declares itself:
//   RPC method     `permission` says which installed apps may call it (AppPermissions.js), and
//                  `loginScreen: true` that the login screen may; both are in @rpcMethod;
//   event topic    EVENT_TOPICS in event-topics.js;
//   inbound event  `audience` in INBOUND_EVENTS (session/main.js);
//   HTTP route     `access` in its record (inert-files.js).
// An entry that declares nothing is the person's alone. scripts/check-shell-bridge.mjs fails the build
// on one that does not say.
import { INSTALLED_TRUST, SYSTEM_TRUST, trustOf } from "../../../system-ui-server/src/server/permissions/PermissionGate.js";
import { EVENT_TOPICS } from "./event-topics.js";
import { protocolError } from "./protocol.js";

export const PERSON = "person";
export const LOGIN_SCREEN = "login-screen";
export const INSTALLED_APP = "installed-app";
export const AUDIENCES = Object.freeze([PERSON, LOGIN_SCREEN, INSTALLED_APP]);

/** The kind of caller an identity is. Its role and trust come from the runtime and the token, never from a request. */
export function callerOf(identity) {
  const roles = identity?.osUser?.roles || identity?.user?.roles || [];
  // A program of the machine that opened the greeter's socket itself (os-cfg as root) is not the login page.
  if (roles.includes("os:greeter")) return identity.localProgram === true ? PERSON : LOGIN_SCREEN;
  if (identity?.trust === undefined && identity?.appId === undefined) return PERSON; // a connection of the runtime's own
  const trust = trustOf(identity);
  return trust === SYSTEM_TRUST ? PERSON : INSTALLED_APP;
}

/** Whether a method may be called at all by this kind of caller; an app's grants are PermissionGate's part. */
export function mayCall(identity, metadata = {}) {
  return callerOf(identity) !== LOGIN_SCREEN || metadata.loginScreen === true;
}

/** Whether an inbound event or a route with this audience is open to the caller. */
export function mayUse(identity, audience = [PERSON]) {
  return audience.includes(callerOf(identity));
}

/**
 * Whether an event may be delivered. `direct`: it is addressed to this one connection, not
 * broadcast. `holds(identity, permission)` answers for an installed app's grants.
 */
export function mayReceive(identity, topic, { direct = false, holds = () => false } = {}) {
  const caller = callerOf(identity);
  if (caller === PERSON) return true;
  const entry = Object.hasOwn(EVENT_TOPICS, topic) ? EVENT_TOPICS[topic] : null;
  if (!entry) return false;
  if (caller === LOGIN_SCREEN) return entry.loginScreen === true;
  if (!INSTALLED_TRUST.includes(trustOf(identity)) || !entry.app) return false;
  return entry.app === "own" ? direct : holds(identity, entry.app);
}

export function assertMayCall(identity, method, metadata) {
  if (!mayCall(identity, metadata)) throw protocolError("PERMISSION_DENIED", `${method} is not open to the login screen`);
}
