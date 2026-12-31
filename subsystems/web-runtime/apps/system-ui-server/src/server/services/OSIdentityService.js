import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import os from "os";
import path from "path";
import { execFile, execFileSync } from "child_process";

const REGULAR_UID_MIN = 1000;
// GetCurrentUser() runs on nearly every RPC and used to spawn `id -nG` (and
// resolveUser* `getent passwd`) synchronously each time. In Bun a sync spawn parks the event
// loop until the child exits; under load that stalled the session server for 2-13 s at a
// time and held new windows' first calls. Lookups are now served from memory: the first
// one for a name is synchronous once, after that a stale entry is refreshed in the
// background and the cached answer is returned meanwhile.
const LOOKUP_FRESH_MS = 30_000;
const lookups = new Map(); // key -> { value, at, refreshing }

// How lookups run their command; tests replace it (OSIdentityService.lookupRunner).
const runner = {
  sync: (command, args) => execFileSync(command, args, { env: childEnvironment(), encoding: "utf8", timeout: 10_000 }), // sync-once: first lookup per key, then cached
  async: (command, args) => new Promise((resolve, reject) => {
    execFile(command, args, { env: childEnvironment(), encoding: "utf8", timeout: 10_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  }),
};

/** A cached lookup: sync the first time, then from memory with a background refresh. */
function cachedLookup(key, command, args, parse) {
  const hit = lookups.get(key);
  const now = Date.now();
  if (hit) {
    if (now - hit.at > LOOKUP_FRESH_MS && !hit.refreshing) {
      hit.refreshing = true;
      runner.async(command, args).then((out) => lookups.set(key, { value: parse(out), at: Date.now(), refreshing: false }))
        .catch(() => { hit.refreshing = false; hit.at = Date.now(); });
    }
    return hit.value;
  }
  const value = parse(runner.sync(command, args));
  lookups.set(key, { value, at: now, refreshing: false });
  return value;
}
const REGULAR_UID_MAX = 65534;

export default class OSIdentityService extends BaseService {
  getCurrentUser({ allowFallback = true } = {}) {
    const fromContext = this.contextManager.get("osUser");
    if (fromContext?.username) return fromContext;

    const sessionUser = this.contextManager.get("user");
    if (sessionUser?.username && sessionUser?.uid !== undefined) {
      return this.normalizeUser(sessionUser);
    }

    if (!allowFallback) {
      throw new Error("Authenticated OS user context is required.");
    }

    return this.getDaemonUser();
  }

  requireCurrentUser() {
    return this.getCurrentUser({ allowFallback: false });
  }

  getDaemonUser() {
    try {
      const info = os.userInfo();
      return this.resolveUserByName(info.username);
    } catch {
      const username = process.env.USER || "appmage";
      return this.resolveUserByName(username);
    }
  }

  resolveUserByName(username) {
    if (!username || !/^[a-z_][a-z0-9_-]*[$]?$/i.test(username)) {
      throw new Error("Invalid Unix username.");
    }

    const user = this.readPasswdUsers().find(entry => entry.username === username);
    if (!user) {
      throw new Error(`Unix user not found: ${username}`);
    }
    return this.normalizeUser(user);
  }

  resolveUserByUid(uid) {
    const numericUid = Number(uid);
    if (!Number.isInteger(numericUid) || numericUid < 0) {
      throw new Error("Invalid Unix uid.");
    }

    const user = this.readPasswdUsers().find(entry => entry.uid === numericUid);
    if (!user) {
      throw new Error(`Unix uid not found: ${uid}`);
    }
    return this.normalizeUser(user);
  }

  isRegularLoginUser(user) {
    const uid = Number(user?.uid);
    // uid range: accounts of the installed system
    return Number.isInteger(uid) && uid >= REGULAR_UID_MIN && uid < REGULAR_UID_MAX;
  }

  userConfigDir(user = this.requireCurrentUser(), ...segments) {
    const baseDir = process.env.XDG_CONFIG_HOME || path.join(user.home, ".config");
    return path.join(baseDir, ...segments);
  }

  normalizeUser(user) {
    const uid = Number(user.uid);
    const gid = Number(user.gid);
    const username = String(user.username || user.name || "");
    const home = user.home || `/home/${username}`;
    return {
      userId: user.userId || `unix:${uid}`,
      username,
      uid,
      gid,
      home,
      shell: user.shell || "/bin/sh",
      runtimeDir: user.runtimeDir || `/run/user/${uid}`,
      roles: user.roles || this.rolesForUser({ username, uid, gid })
    };
  }

  rolesForUser(user) {
    const roles = ["os:user"];
    if (user.username === "root" || user.uid === 0 || this.isUserInAdminGroup(user.username)) {
      roles.push("os:admin");
    }
    return roles;
  }

  isUserInAdminGroup(username) {
    try {
      return cachedLookup(`groups:${username}`, "id", ["-nG", username], (out) => out.trim().split(/\s+/).includes("wheel"));
    } catch {
      return false;
    }
  }

  /** Drop cached account lookups, after a change to users or groups. */
  static forgetLookups() {
    lookups.clear();
  }

  static get lookupRunner() {
    return runner;
  }

  readPasswdUsers() {
    return cachedLookup("passwd", "getent", ["passwd"], OSIdentityService.parsePasswd).map((user) => ({ ...user }));
  }

  static parsePasswd(passwd) {
    return passwd
      .split("\n")
      .filter(Boolean)
      .map(line => {
        const [username, , uid, gid, gecos, home, shell] = line.split(":");
        return {
          username,
          uid: Number(uid),
          gid: Number(gid),
          gecos,
          home,
          shell
        };
      });
  }
}
