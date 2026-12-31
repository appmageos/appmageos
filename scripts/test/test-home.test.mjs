// No test writes into the folders of the person who runs it. On the old state the Box tests left 213 launchers in
// ~/.local/share/applications, and others wrote into the person's own databases (2026-12-25).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEST_HOME, createTestHome, testHomeProblem, withTestHome } from "../lib/test-home.mjs";
import { bareTestCommands, bunfigProblem, startFolder } from "../check-test-home.mjs";

const ROOT = path.resolve(import.meta.dirname, "../..");
const APPS = path.join(ROOT, "subsystems/web-runtime/apps");
const PRELOAD = path.join(ROOT, "scripts/lib/test-home-preload.mjs");
const hasBun = spawnSync("bun", ["--version"]).status === 0;
const ownMounts = spawnSync("unshare", ["-Urm", "true"]).status === 0;
const files = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name)).sort();

/** A folder that stands in for the person's home, with something in it, and the environment that leads to it. */
function standIn(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "stand-in-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), runtime = path.join(root, "runtime"), temporary = path.join(root, "tmp");
  for (const folder of [path.join(home, ".local/share/applications"), runtime, temporary]) mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(home, ".local/share/applications/mine.desktop"), "[Desktop Entry]\n");
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: runtime, TMPDIR: temporary };
  for (const name of [TEST_HOME, "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS", "APPMAGE_STATE_DIR", "APPMAGE_TEST_ENV", "NODE_TEST_CONTEXT"]) delete env[name];
  return { root, home, temporary, env };
}

const WRITES = `import { test } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import { userDataHome } from "${APPS}/system-ui-server/src/server/helpers/user-data-paths.js";
test("writes to the defaults", () => {
  for (const folder of [os.homedir(), process.env.HOME, userDataHome()]) { mkdirSync(folder, { recursive: true }); writeFileSync(folder + "/written", ""); }
  if (globalThis.Bun) Bun.spawnSync(["sh", "-c", "echo > $HOME/by-bun"]);
  spawnSync("sh", ["-c", "echo > $HOME/by-node"]);
});
`;

for (const [name, skip, command] of [
  ["bun test", !hasBun && "bun not installed", (file) => ["bun", ["test", "--isolate", file]]],
  ["node --test", false, (file) => ["node", ["--import", PRELOAD, "--test", file]]],
]) {
  test(`${name}: what a test writes to the default folders never reaches the person's`, { skip }, (t) => {
    const place = standIn(t), before = files(place.home);
    const folder = path.join(place.root, "app");
    mkdirSync(folder);
    writeFileSync(path.join(folder, "bunfig.toml"), `[test]\npreload = ["${PRELOAD}"]\n`);
    writeFileSync(path.join(folder, "a.test.js"), WRITES);
    const [program, args] = command("./a.test.js");
    const run = spawnSync(program, args, { cwd: folder, env: place.env, encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout + run.stderr, /1 pass|pass 1/u);
    assert.deepEqual(files(place.home), before);
    assert.deepEqual(readdirSync(place.temporary).filter((entry) => entry.startsWith("appmage-test-")), [], "the test home is gone afterwards");
    writeFileSync(path.join(folder, "a.test.js"), 'import { test } from "node:test";\ntest("fails", () => { throw new Error("no"); });\n');
    assert.notEqual(spawnSync(program, args, { cwd: folder, env: place.env, timeout: 60_000 }).status, 0, "a failure stays a failure");
  });
}

// The user manager of a session tells its own home, whatever HOME a test has. A program that stands in for systemctl
// answers with the stand-in home here, in a mount namespace of this test.
test("the Box tests leave no launcher in the person's applications folder", { skip: (!hasBun && "bun not installed") || (!ownMounts && "no mount namespaces for this user here") || (!existsSync("/usr/bin/systemctl") && "no systemctl here") }, (t) => {
  const place = standIn(t), before = files(place.home);
  const systemctl = path.join(place.root, "systemctl");
  writeFileSync(systemctl, `#!/bin/sh\ncase "$XDG_RUNTIME_DIR $*" in "/run/user/"*show-environment*) echo "HOME=${place.home}";; *) exit 1;; esac\n`);
  chmodSync(systemctl, 0o755);
  const run = spawnSync("unshare", ["-Urm", "sh", "-c", 'mount --bind "$0" /usr/bin/systemctl && exec bun test --isolate ./tests/box-manager.test.js ./tests/box-folder-grants.test.js ./tests/box-maintenance.test.js', systemctl], { cwd: path.join(APPS, "machines"), env: place.env, encoding: "utf8", timeout: 120_000 });
  assert.match(run.stdout + run.stderr, /Ran \d+ tests across 3 files/u);
  assert.deepEqual(readdirSync(path.join(place.home, ".local/share/applications")), ["mine.desktop"]);
  assert.deepEqual(files(place.home), before);
});

test("a run whose folders are the person's, or half the person's, is refused", async () => {
  assert.match(testHomeProblem({ HOME: "/home/someone" }, "/home/someone"), /is not set/u);
  assert.match(testHomeProblem({ [TEST_HOME]: "/home/someone" }, "/home/someone"), /not a folder of a test run/u);
  const { env, root, remove } = createTestHome({ PATH: "/usr/bin", XDG_DATA_HOME: "/home/someone/.local/share", APPMAGE_STATE_DIR: "/home/someone/.local/state/appmage", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" });
  try {
    assert.equal(testHomeProblem(env, env.HOME), null);
    assert.match(testHomeProblem(env, "/home/someone"), /os\.homedir\(\) = \/home\/someone/u);
    assert.match(testHomeProblem({ ...env, XDG_DATA_HOME: "/home/someone/.local/share" }, env.HOME), /XDG_DATA_HOME/u);
    assert.match(testHomeProblem({ ...env, XDG_STATE_HOME: undefined }, env.HOME), /XDG_STATE_HOME/u);
    assert.match(testHomeProblem({ ...env, DBUS_SESSION_BUS_ADDRESS: "x" }, env.HOME), /still set/u);
    assert.match(testHomeProblem(env, env.HOME, { userDataHome: `${root}-other/share` }), /userDataHome/u);
  } finally { remove(); }
  assert.match(testHomeProblem(env, env.HOME), /is gone/u);
  let folder;
  await assert.rejects(withTestHome((own) => { folder = own[TEST_HOME]; assert.ok(existsSync(own.XDG_RUNTIME_DIR)); throw new Error("failed"); }), /failed/u);
  assert.equal(existsSync(folder), false);
});

test("the preload stops a run with a half-made home before any test starts", { skip: !hasBun && "bun not installed" }, (t) => {
  const place = standIn(t);
  const { env, remove } = createTestHome(place.env);
  t.after(remove);
  const folder = path.join(place.root, "app");
  mkdirSync(folder);
  writeFileSync(path.join(folder, "bunfig.toml"), `[test]\npreload = ["${PRELOAD}"]\n`);
  writeFileSync(path.join(folder, "a.test.js"), WRITES);
  const run = spawnSync("bun", ["test", "./a.test.js"], { cwd: folder, env: { ...env, XDG_DATA_HOME: path.join(place.home, ".local/share") }, encoding: "utf8", timeout: 60_000 });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /would use your own folders/u);
  assert.equal(existsSync(path.join(place.home, ".local/share/written")), false);
});

test("the gate finds a folder without the preload and a command without a home", () => {
  assert.equal(startFolder("subsystems/web-runtime/apps/machines/tests/unit/a.test.js"), "subsystems/web-runtime/apps/machines");
  assert.equal(startFolder("scripts/test/a.test.mjs"), "");
  const right = '[test]\npreload = ["../../../../scripts/lib/test-home-preload.mjs", "./tests/support/no-paid-ai.js"]\n';
  assert.equal(bunfigProblem("subsystems/web-runtime/apps/studio", right), null);
  assert.equal(bunfigProblem("", '[test]\npreload = ["./scripts/lib/test-home-preload.mjs"]\n'), null);
  for (const text of [null, "[test]\n", '[test]\npreload = ["./tests/support/no-paid-ai.js"]\n']) assert.match(bunfigProblem("subsystems/web-runtime/apps/studio", text), /first preload/u);
  for (const line of ["node --test a.test.mjs", '"test": "node --test tests/*.test.js"', "python3 -m unittest tests.test_a", "  python3 scripts/test/a.test.py", "bash scripts/test/a.test.sh", "node --import ./x.js \\\n  --test a.test.js"]) assert.equal(bareTestCommands(line).length, 1, line);
  for (const line of ["# node --test a", "own_home node --test a.test.mjs", "node scripts/with-test-home.mjs python3 -m unittest tests.test_a", "node --import ./tests/test-env.js --test a.test.js", "python3 scripts/check-oom-policy.py", "cargo test --test netns"]) assert.deepEqual(bareTestCommands(line), [], line);
});
