// Loaded before every test (bunfig.toml "preload", node "--import"): gives the run a home of its own (test-home.mjs) and
// refuses to go on when the code under test would still use the person's.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import { TEST_HOME, createTestHome, testHomeProblem } from "./test-home.mjs";

const refuse = (reason) => { process.stderr.write(`\nTests don't run here: they would use your own folders (${reason}).\nSee "Tests have a home of their own" in project/docs/developer/testing/testing-and-validation.md.\n`); process.exit(1); };

if (!process.env[TEST_HOME]) {
  const home = createTestHome();
  if (globalThis.Bun) {
    // bun has already read its home; only a new process gets another one. The same command runs again, in the new home.
    let args = [];
    try { args = readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(1, -1); } catch { /* refused below */ }
    if (!args.length) { home.remove(); refuse("the command that started bun can't be read"); }
    const child = spawn(process.execPath, args, { stdio: "inherit", env: home.env });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
    const code = await new Promise((resolve) => {
      child.on("error", () => resolve(1));
      child.on("exit", (status, signal) => resolve(status ?? 128 + (os.constants.signals[signal] || 1)));
    });
    home.remove();
    process.exit(code);
  }
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(home.env, name)) delete process.env[name];
  Object.assign(process.env, home.env);
  process.once("exit", home.remove);
}
let problem = testHomeProblem();
if (!problem) {
  // The product's own answer to where a person's data is, read only now.
  const paths = await import("../../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/user-data-paths.js");
  problem = testHomeProblem(process.env, os.homedir(), Object.fromEntries(["userConfigHome", "userDataHome", "userStateHome", "userCacheHome", "appmageStateDir", "settingsDir"].map((name) => [name, paths[name]()])));
}
if (problem) refuse(problem);
