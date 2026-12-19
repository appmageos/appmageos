// Where this session keeps its per-user data (user-home-persistence.md section 1b).
//
// The one resolver is /usr/lib/appmage/appmage_user_dirs.py. It writes the session environment
// (/run/appmage/user-dirs/<uid>.env, read by user-session-server@.service and the shell units):
// for a person, XDG_CONFIG/DATA/STATE_HOME inside their home (so an encrypted home encrypts
// them); for the greeter, system and live accounts, /var/lib/appmage/users/<uid>. This module
// only reads that environment. It never builds a /var/lib/appmage/users/<uid> path itself:
// tests/no-hardcoded-user-data-paths.test.js fails on one anywhere in session code.
//
// The fallbacks are the XDG defaults inside the home (tests, development hosts), never /var.
import os from "node:os";
import path from "node:path";

function home(env) {
  return path.isAbsolute(env.HOME || "") ? env.HOME : os.homedir();
}

function absolute(value, fallback) {
  return path.isAbsolute(value || "") ? value : fallback;
}

export function userConfigHome(env = process.env) {
  return absolute(env.XDG_CONFIG_HOME, path.join(home(env), ".config"));
}

export function userDataHome(env = process.env) {
  return absolute(env.XDG_DATA_HOME, path.join(home(env), ".local", "share"));
}

export function userStateHome(env = process.env) {
  return absolute(env.XDG_STATE_HOME, path.join(home(env), ".local", "state"));
}

/** The cache: inside an encrypted home for a LUKS account, else the /var cache tier (resolver). */
export function userCacheHome(env = process.env) {
  return absolute(env.XDG_CACHE_HOME, path.join(home(env), ".cache"));
}

/** The session's own files: session/elevation secrets, agent token, machine account, Supernet and update state. */
export function appmageStateDir(env = process.env) {
  return absolute(env.APPMAGE_STATE_DIR, path.join(userStateHome(env), "appmage"));
}

/**
 * The per-user store in /var that stays there for every account (scope A for 0.3): the Flatpak user
 * installation and Waydroid's data. Null when the session did not get one (tests, other hosts).
 */
export function userStore(env = process.env) {
  return path.isAbsolute(env.APPMAGE_USER_STORE || "") ? env.APPMAGE_USER_STORE : null;
}

/**
 * The environment for Waydroid commands. Waydroid keeps its user data under XDG_DATA_HOME/waydroid,
 * which stays in the /var store (Android UIDs cannot be chowned inside an idmapped homed home; Root1
 * checks the mount against that store). Its generated launchers land in that store's applications.
 */
export function waydroidEnvironment(env = process.env) {
  const store = userStore(env);
  return store ? { ...env, XDG_DATA_HOME: path.join(store, "data") } : { ...env };
}

/** The move into the home failed and the old location is still in use: the reason code, else null. */
export function homeDataWarning(env = process.env) {
  return env.APPMAGE_HOME_DATA_WARNING || null;
}

const RESOLVER = "/usr/lib/appmage/appmage-user-dirs";

/**
 * Another account's locations, from the resolver itself (root-side callers: the gateway, first-boot
 * provisioning). Returns {class, layout, home, homeActive, config, data, state, appState, store,
 * cache, flatpak, waydroid}. A person's home paths are only usable while `homeActive` is true.
 * @param {number|string} uid
 * @param {{execFile?: Function, resolver?: string}} [options]
 */
export async function resolveUserDirs(uid, { execFile = defaultExecFile, resolver = RESOLVER } = {}) {
  const value = String(uid);
  if (!/^\d{1,10}$/.test(value)) throw new Error("Invalid uid");
  const { stdout } = await execFile(resolver, [value, "--json"], { timeout: 5000 });
  return JSON.parse(stdout);
}

async function defaultExecFile(file, args, options) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  return promisify(execFile)(file, args, options);
}
