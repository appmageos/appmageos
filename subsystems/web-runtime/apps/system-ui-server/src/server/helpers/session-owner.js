// Whose session this server runs: the one answer for every service that works by itself, without a request that names a caller.
// Three accounts run a session server: a person's, the one of the live session (a system account, UID below 1000, but a full
// desktop in use) and the login screen's, which has no owner. "uid >= 1000" gets the live session wrong; it is not to be used for this
// (scripts/check-session-owner.mjs).
import os from "node:os";
import { isPersonUid } from "./person-uid.js";

export const LIVE_USERNAME = "appmage";
const LOGIN_SCREEN_USERNAME = "greeter";

/** The account whose desktop this process serves ({ uid, gid, username, homedir, shell }), or null: the login screen, root, another system account. */
export function sessionOwner(read = os.userInfo) {
  let info;
  try { info = read(); } catch { return null; } // no such account any more
  if (!info || info.username === LOGIN_SCREEN_USERNAME) return null;
  return isPersonUid(info.uid) || (info.uid > 0 && info.username === LIVE_USERNAME) ? info : null;
}

/** The request context of the session's owner, for work nobody asked for just now; null when there is none. */
export function ownerContext(owner = sessionOwner()) {
  if (!owner) return null;
  const osUser = { userId: `unix:${owner.uid}`, username: owner.username, uid: owner.uid, gid: owner.gid, home: owner.homedir, shell: owner.shell, roles: ["os:user"] };
  return { userId: osUser.userId, osUser, user: osUser, session: { userId: osUser.userId, user: osUser } };
}
