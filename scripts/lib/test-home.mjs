// Tests never touch the person's own folders: each run gets a new home, with every XDG folder in it, and removes it
// afterwards. 213 launchers in ~/.local/share/applications and rows in the developer's own chat and contacts databases
// came from tests that used the defaults (2026-12-25).
//
// Changing HOME inside a running test is too late: bun keeps the home and the environment it was started with for
// os.homedir() and Bun.spawn. So the environment is set before the test program starts:
//   - our runners start it with withTestHome();
//   - a plain "bun test" or "node --test" loads test-home-preload.mjs (bunfig.toml, --import), which sees to it.
// scripts/check-test-home.mjs keeps every way to start a test on one of the two.
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The variable that names the folder of this run. */
export const TEST_HOME = "APPMAGE_TEST_HOME";
const PREFIX = "appmage-test-";
const FOLDERS = Object.freeze({ HOME: "home", XDG_CONFIG_HOME: "home/.config", XDG_DATA_HOME: "home/.local/share", XDG_STATE_HOME: "home/.local/state", XDG_CACHE_HOME: "home/.cache", XDG_RUNTIME_DIR: "runtime" });
// They lead to the person's own state, or to their session, whose user manager knows the real home.
const LEFT_OUT = Object.freeze(["APPMAGE_STATE_DIR", "APPMAGE_USER_STORE", "DBUS_SESSION_BUS_ADDRESS"]);

/** Makes the folder of one run and the environment that leads there. `remove()` deletes it. */
export function createTestHome(inherited = process.env) {
  const root = mkdtempSync(path.join(os.tmpdir(), PREFIX));
  const env = { ...inherited, APPMAGE_TEST_ENV: "1", [TEST_HOME]: root };
  for (const name of LEFT_OUT) delete env[name];
  // For the few tests that need the session's user manager (tests/support/real-session.js), and for nothing else.
  env.APPMAGE_TEST_REAL_SESSION = inherited.APPMAGE_TEST_REAL_SESSION || JSON.stringify({ XDG_RUNTIME_DIR: inherited.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: inherited.DBUS_SESSION_BUS_ADDRESS });
  for (const [name, folder] of Object.entries(FOLDERS)) {
    env[name] = path.join(root, folder);
    mkdirSync(env[name], { recursive: true, mode: 0o700 });
  }
  return { root, env, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** Runs `run(env)` with a home of its own, which is gone afterwards, also after a failure. */
export async function withTestHome(run, inherited = process.env) {
  const home = createTestHome(inherited);
  try { return await run(home.env); } finally { home.remove(); }
}

const inside = (root, file) => file === root || String(file).startsWith(`${root}/`);

/**
 * Why a test must not run with this environment, or null. `places`: what the code under test would use, by name
 * (test-home-preload.mjs asks user-data-paths.js).
 */
export function testHomeProblem(env = process.env, homedir = os.homedir(), places = {}) {
  const root = env[TEST_HOME];
  if (!root) return `${TEST_HOME} is not set`;
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith(PREFIX)) return `${TEST_HOME} is not a folder of a test run: ${root}`;
  try { statSync(env.HOME); } catch { return `the test home is gone: ${env.HOME}`; }
  const used = { ...Object.fromEntries(Object.keys(FOLDERS).map((name) => [name, env[name]])), "os.homedir()": homedir, ...places };
  const outside = Object.entries(used).filter(([, file]) => !file || !inside(root, file));
  if (outside.length) return `outside the test home ${root}: ${outside.map(([name, file]) => `${name} = ${file}`).join(", ")}`;
  const left = LEFT_OUT.filter((name) => env[name]);
  return left.length ? `still set: ${left.join(", ")}` : null;
}
