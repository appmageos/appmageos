// A password, passphrase, recovery key or installer profile never reaches a child
// process's argv (any local user can read it through /proc). Static scan of every spawn-family call
// in the server sources, plus regressions for the call sites that used to do it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { passwordHelperArgs, runPasswordHelper, PASSWORD_HELPER } from "../../user-session-server/src/runtime-kit/password-helper.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const SECRET_NAME = /\b(password|passphrase|recoveryKey|recoveryPassphrase|secret|profile|newPassword|currentPassword)\b/i;
const SPAWN = /\b(execFile|execFileSync|execFileAsync|spawn|spawnSync|spawnImpl|execInstallerctl)\s*\(/g;

/** The text of the call's argument list (balanced parentheses). */
function callText(source, at) {
  const open = source.indexOf("(", at);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") { depth -= 1; if (depth === 0) return source.slice(open + 1, i); }
  }
  return "";
}

/** The argv argument: the first top-level array literal in the call (or the 2nd argument). */
function argvOf(call) {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < call.length; i += 1) {
    const ch = call[i];
    if (ch === "[" && depth === 0) start = i;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") { depth -= 1; if (depth === 0 && start >= 0 && ch === "]") return call.slice(start, i + 1); }
  }
  return "";
}

/** Problems in one source: spawn-family calls whose argv names a secret. */
export function secretArgvProblems(file, source) {
  const problems = [];
  for (const match of source.matchAll(SPAWN)) {
    const argv = argvOf(callText(source, match.index));
    if (argv && SECRET_NAME.test(argv.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, ""))) {
      problems.push(`${file}: ${match[1]}(… ${argv.slice(0, 120)} …) puts a secret in argv`);
    }
  }
  return problems;
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(m?js)$/.test(entry.name) && !entry.name.endsWith(".transpiled.mjs")) out.push(full);
  }
  return out;
}

// The call sites that used to pass a password or the installer profile in argv, and the rest of
// the server code that spawns helpers.
const ROOTS = [
  "subsystems/web-runtime/apps/system-ui-server/src/server",
  "subsystems/web-runtime/apps/system-ui-server/src/bin",
  "subsystems/web-runtime/apps/user-session-server/src",
  "subsystems/web-runtime/apps/installer/src/server",
];

test("no spawn in the server sources passes a password-shaped value in argv", () => {
  const problems = [];
  for (const root of ROOTS) {
    for (const file of walk(path.join(REPO, root))) {
      problems.push(...secretArgvProblems(path.relative(REPO, file), fs.readFileSync(file, "utf8")));
    }
  }
  assert.deepEqual(problems, []);
});

test("the scan catches the old forms", () => {
  const old = [
    'execFile("python", ["/usr/local/bin/appmage-authenticate.py", username, password], {})',
    'await execFileAsync("python", ["/usr/local/bin/appmage-authenticate.py", username, password], { encoding: "utf8" })',
    'this.run(["plan-erase", stableId, JSON.stringify(profile)]); execFileAsync("/usr/lib/appmage/appmage-installerctl", ["plan-portable", JSON.stringify(profile)])',
    'spawn("tool", ["--key", recoveryKey])',
  ];
  for (const source of old) assert.notDeepEqual(secretArgvProblems("old.js", source), [], source);
  assert.deepEqual(secretArgvProblems("ok.js", 'spawn("python3", passwordHelperArgs(username), {}); execFile("x", ["--password-stdin"])'), []);
});

test("the password checker gets the password on stdin only", async () => {
  const seen = {};
  const spawnImpl = (file, args, options) => {
    const child = new EventEmitter();
    seen.file = file; seen.args = args; seen.options = options; seen.input = "";
    child.stdin = Object.assign(new EventEmitter(), { end: (data) => { seen.input += data; setImmediate(() => child.emit("close", 0)); } });
    child.kill = () => {};
    return child;
  };
  assert.deepEqual(await runPasswordHelper("alice", "s3cret pass", { spawnImpl }), { code: 0 });
  assert.deepEqual(seen.args, [PASSWORD_HELPER, "alice", "--stdin"]);
  assert.equal(seen.input, "s3cret pass\n");
  assert.deepEqual(seen.options.stdio, ["pipe", "ignore", "ignore"], "its output is never read or logged");
  assert.deepEqual(passwordHelperArgs("bob"), [PASSWORD_HELPER, "bob", "--stdin"]);
});

test("AuthRpc and the gateway check passwords through the stdin helper", () => {
  const auth = fs.readFileSync(path.join(REPO, "subsystems/web-runtime/apps/system-ui-server/src/server/rpc/AuthRpc.js"), "utf8");
  const gateway = fs.readFileSync(path.join(REPO, "subsystems/web-runtime/apps/user-session-server/src/gateway/GatewayServer.js"), "utf8");
  for (const source of [auth, gateway]) {
    assert.match(source, /runPasswordHelper\(username, password\)/);
    assert.doesNotMatch(source, /appmage-authenticate\.py", username, password/);
  }
  assert.doesNotMatch(gateway, /stdout: \$\{stdout/, "the helper's output is not logged");
});

test("the installer sends the profile to installerctl on stdin", async () => {
  const { default: InstallerService } = await import("../../installer/src/server/services/InstallerService.js");
  const service = Object.create(InstallerService.prototype);
  service.requireNotInstalled = async () => {};
  service.log = { warn() {} };
  service.appServer = { getService: async () => null }; // nobody is signed in
  const calls = [];
  service.execInstallerctl = async (args, options) => { calls.push({ args, ...options }); return { stdout: JSON.stringify({ id: "p" }) }; };
  const profile = { username: "meera", password: "correct horse battery" };
  await service.createErasePlan("disk-1", profile);
  await service.createPortablePlan(profile);
  await service.createCoexistPlan("disk-1", { useFreeSpaceBytes: 1 }, profile);
  await service.createReinstallPlan("disk-1", "retain", profile);
  assert.deepEqual(calls.map((c) => c.args), [
    ["plan-erase", "disk-1"], ["plan-portable"], ["plan-coexist", "disk-1", '{"useFreeSpaceBytes":1}'], ["plan-reinstall", "disk-1", "retain"],
  ]);
  for (const call of calls) {
    assert.equal(JSON.stringify(call.args).includes("correct horse"), false);
    assert.deepEqual(JSON.parse(call.input), profile);
  }
});
