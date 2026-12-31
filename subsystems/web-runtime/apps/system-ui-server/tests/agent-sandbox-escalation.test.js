// Design §20.2: a sandbox block is reported as such with the narrowest escalation;
// request_sandbox_access grants one folder, hidden path or host for the conversation; the
// profile's fileRead deny/ask rules are masked inside the sandbox too.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSandboxPlan } from "../src/server/ai/sandbox/AgentSandbox.js";
import { detectSandboxBlock } from "../src/server/ai/sandbox/SandboxBlock.js";
import { AgentNetworkProxy } from "../src/server/ai/sandbox/AgentNetworkProxy.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES, normalizeProfile, rememberRuleFor } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));

function makeHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-esc-")));
  for (const dir of ["Documents", "Private", "notes", ".ssh"]) fs.mkdirSync(path.join(home, dir));
  fs.writeFileSync(path.join(home, "notes", "a.key"), "k");
  fs.writeFileSync(path.join(home, "notes", "a.txt"), "t");
  fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "secret");
  return home;
}
const plan = (home, profile = DEFAULT, grants = {}) => buildSandboxPlan({ profile, homeDir: home, workspace: path.join(home, "Assistant"), grants });

test("the profile's fileRead deny and ask rules are masked inside the sandbox", async () => {
  const home = makeHome();
  const profile = normalizeProfile({ ...DEFAULT, id: "p", name: "P", rules: [
    { kind: "fileRead", pattern: "~/Private/**", action: "deny" },
    { kind: "fileRead", pattern: "~/notes/*.key", action: "ask" },
    { kind: "fileRead", pattern: "~/**", action: "deny" }, // never masks the home itself
    ...DEFAULT.rules] });
  const p = await plan(home, profile);
  const hidden = p.hidden.map((h) => h.path);
  assert.ok(hidden.includes(path.join(home, "Private")));
  assert.ok(hidden.includes(path.join(home, "notes", "a.key")));
  assert.ok(!hidden.includes(path.join(home, "notes", "a.txt")));
  assert.ok(!hidden.includes(home));
});

test("conversation grants: a writable folder, a lifted hidden path, a host; the plan key changes", async () => {
  const home = makeHome();
  const before = await plan(home);
  const after = await plan(home, DEFAULT, { writable: [path.join(home, "Documents")], lift: [path.join(home, ".ssh")], hosts: ["example.org"] });
  assert.ok(after.writable.includes(path.join(home, "Documents")));
  assert.ok(after.lifted.some((l) => l.path === path.join(home, ".ssh") && !l.writable));
  assert.ok(after.hosts.includes("example.org"));
  assert.notEqual(before.key, after.key, "the next command gets a new sandbox");
});

test("a sandbox block names its cause and the narrowest escalation", async () => {
  const home = makeHome();
  const p = await plan(home);
  const write = detectSandboxBlock({ plan: p, output: `touch: cannot touch '${home}/Documents/plan.txt': Read-only file system` });
  assert.deepEqual([write.kind, write.target], ["write", path.join(home, "Documents")]);
  assert.equal(write.escalation.tool, "request_sandbox_access");
  const hidden = detectSandboxBlock({ plan: p, output: `cat: ${home}/.ssh/id_ed25519: No such file or directory` });
  assert.deepEqual([hidden.kind, hidden.target], ["read", path.join(home, ".ssh")]);
  const host = detectSandboxBlock({ plan: p, output: "curl: (56) CONNECT tunnel failed, response 403", refusals: [{ host: "example.org", reason: "not in the allow-list" }] });
  assert.deepEqual([host.kind, host.target], ["host", "example.org"]);
  const bus = detectSandboxBlock({ plan: p, output: "Failed to connect to bus: No such file or directory", command: "systemctl --user restart foo" });
  assert.equal(bus.escalation.tool, "run_shell_command");
  assert.equal(bus.escalation.args.unsandboxed, true);
  const system = detectSandboxBlock({ plan: p, output: "tee: /etc/hosts: Read-only file system" });
  assert.equal(system.escalation.tool, "run_privileged");
  assert.equal(detectSandboxBlock({ plan: p, output: `rm: cannot remove '${home}/Assistant/x': Permission denied` }), null, "inside a writable folder it is not the sandbox");
  assert.equal(detectSandboxBlock({ plan: p, output: "grep: pattern not found" }), null);
  for (const stopped of [{ output: "", exitCode: 159 }, { output: "bash: line 1:    12 Bad system call         (core dumped) ./tool", exitCode: 0 }, { output: "before\nBad system call (core dumped)\n", exitCode: 1 }]) {
    const program = detectSandboxBlock({ plan: p, command: "./tool", ...stopped });
    assert.equal(program.cause, "program");
    assert.match(program.reason, /32-bit programs/u);
    assert.deepEqual(program.escalation.args, { command: "./tool", unsandboxed: true });
  }
  for (const output of ["The page explains the message Bad system call (core dumped).", "notes.txt:3:Bad system call", "Bad system call: what it means"]) {
    assert.equal(detectSandboxBlock({ plan: p, command: "cat notes.txt", output, exitCode: 1 }), null, `a program's own text is no stop: ${output}`);
  }
});

test("a failed sandboxed run carries sandboxBlocked; a successful one does not", async () => {
  const home = makeHome();
  const p = await plan(home);
  const registry = new AgentToolRegistry({ getService: async () => null }, log);
  const failed = registry._withSandboxBlock({ exitCode: 1, output: `mkdir: cannot create directory '${home}/Documents/x': Read-only file system` }, { plan: p, threadId: "t", since: 0, command: "mkdir ~/Documents/x" });
  assert.equal(failed.sandboxBlocked.kind, "write");
  assert.match(failed.sandboxBlocked.advice, /request_sandbox_access/u);
  assert.equal(registry._withSandboxBlock({ exitCode: 0, output: "Read-only file system" }, { plan: p, threadId: "t", since: 0 }).sandboxBlocked, undefined);
  const stopped = { exitCode: 0, output: "bash: line 1:    12 Bad system call         (core dumped) ./tool\ndone" };
  assert.equal(registry._withSandboxBlock(stopped, { plan: p, threadId: "t", since: 0, command: "./tool; echo done" }).sandboxBlocked.cause, "program", "a later part that worked does not hide it");
  assert.equal(registry._withSandboxBlock(stopped, { plan: null, threadId: "t", since: 0 }).sandboxBlocked, undefined);
  assert.equal(registry._withSandboxBlock({ exitCode: 1, output: "x" }, { plan: null, threadId: "t", since: 0 }).sandboxBlocked, undefined, "unsandboxed runs are not judged");
});

test("the proxy reports a refused host to the sandbox, per thread", () => {
  const refused = [];
  const proxy = new AgentNetworkProxy({ socketPath: "/nonexistent", mode: "allowlist", threadId: "t", onRefused: (r) => refused.push(r) });
  proxy._log("example.org", 443, false, "not in the allow-list");
  proxy._log("registry.npmjs.org", 443, true, null);
  assert.deepEqual(refused.map((r) => r.host), ["example.org"]);
});

test("request_sandbox_access grants exactly one thing and refuses broad or credential targets", async () => {
  const home = makeHome();
  const registry = new AgentToolRegistry({ getService: async () => null }, log);
  const scope = { threadId: "t", homeDir: home };
  assert.equal((await registry._grantSandboxAccess({ kind: "write", target: "~/Documents" }, scope)).ok, true);
  assert.equal((await registry._grantSandboxAccess({ kind: "host", target: "https://Example.org/path" }, scope)).granted.target, "example.org");
  for (const bad of [{ kind: "write", target: "~" }, { kind: "write", target: "/" }, { kind: "write", target: "/etc" },
    { kind: "write", target: "~/.ssh" }, { kind: "host", target: "*.example.org" }, { kind: "host", target: "192.0.2.7" }, { kind: "all", target: "~/x" }]) {
    assert.equal((await registry._grantSandboxAccess(bad, scope)).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(registry.sandboxGrantsFor("t"), { writable: [path.join(home, "Documents")], read: [], hosts: ["example.org"] });
  const p = await registry._sandboxPlanFor({ ...scope, permissionProfile: DEFAULT });
  assert.ok(p.writable.includes(path.join(home, "Documents")), "the next sandbox includes the grant");
  assert.ok(p.hosts.includes("example.org"));
});

test("the request is decided like the access it grants", async () => {
  const home = makeHome();
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  const scope = { threadId: "t1", homeDir: home };
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  const write = await loop.checkPermission(scope, { tool: "request_sandbox_access", args: { kind: "write", target: "~/Documents", reason: "r" } });
  assert.equal(write.decision, "ask-user");
  assert.match(write.narrowest, /fileWrite "~\/Documents\/\*\*"/u);
  assert.equal((await loop.checkPermission(scope, { tool: "request_sandbox_access", args: { kind: "write", target: "~/.ssh", reason: "r" } })).decision, "deny", "a deny rule refuses it");
  loop.policyByThread.set("t1", { mode: "auto", profile: DEFAULT, reviewer: null });
  assert.equal((await loop.checkPermission(scope, { tool: "request_sandbox_access", args: { kind: "host", target: "example.org", reason: "r" } })).decision, "ask-reviewer");
  assert.equal((await loop.checkPermission(scope, { tool: "request_sandbox_access", args: { kind: "read", target: "~/.gnupg", reason: "r" } })).decision, "ask-user", "un-hiding credentials always goes to the user");
  assert.deepEqual(rememberRuleFor("request_sandbox_access", { kind: "host", target: "Example.org" }), { kind: "url", pattern: "https://example.org/*" });
});

test("in Auto, a host grant is judged on need, not as sending something", async () => {
  const home = makeHome();
  const call = { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "request_sandbox_access", arguments: JSON.stringify({ kind: "host", target: "example.org", reason: "the user asked to curl it" }) } }] } };
  let n = 0;
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => [call, { message: { role: "assistant", content: "Done." } }][Math.min(n++, 1)] }, log);
  loop.policyByThread.set("t1", { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } });
  const seen = [];
  loop._review = async (_t, input) => { seen.push(input); return { decision: "allow", source: "reviewer" }; };
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: home }, "curl https://example.org");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].outward, false);
  assert.deepEqual(loop.toolRegistry.sandboxGrantsFor("t1").hosts, ["example.org"]);
});

test("an os-cfg call that needs administrator rights is pointed at os_rpc_call, sandboxed or not", () => {
  const registry = new AgentToolRegistry({ getService: async () => null }, log);
  const out = registry._withSandboxBlock({ exitCode: 1, output: "Error: Permission Denied: Administrator elevation is required." },
    { plan: null, threadId: "t", since: 0, command: "os-cfg rpc call SystemRpc.listUsersWithDetails" });
  assert.equal(out.needsAdministrator.escalation.tool, "os_rpc_call");
  assert.equal(out.needsAdministrator.escalation.args.method, "SystemRpc.listUsersWithDetails");
  assert.match(out.needsAdministrator.advice, /password once/u);
  const other = detectSandboxBlock({ plan: null, output: "needs administrator rights", command: "os-cfg user privilege bob --admin" });
  assert.equal(other.escalation.tool, "os_discover");
});

test("prediction: the folders and hosts a command will need, before it runs", async () => {
  const { predictSandboxNeeds } = await import("../src/server/ai/sandbox/SandboxBlock.js");
  const { BUILT_IN_HOSTS, hostMatches } = await import("../src/server/ai/sandbox/AgentNetworkProxy.js");
  const home = makeHome();
  const p = await plan(home);
  const needs = (command) => predictSandboxNeeds({ command, plan: p, builtInHosts: BUILT_IN_HOSTS, hostMatches }).map((n) => `${n.kind}:${n.target}`);
  assert.deepEqual(needs("mkdir -p ~/Documents/plan625 && curl -sS https://example.org/ -o ~/Documents/plan625/page.html && wc -l ~/Documents/plan625/page.html"),
    [`write:${home}/Documents/plan625`, "host:example.org"]);
  assert.deepEqual(needs("echo hi > ~/Documents/a.txt"), [`write:${home}/Documents`]);
  assert.deepEqual(needs("cp ~/Assistant/x.txt ~/Private/x.txt"), [`write:${home}/Private`]);
  assert.deepEqual(needs("git clone https://github.com/a/b ~/Projects/b"), [`write:${home}/Projects/b`], "github is a built-in host");
  assert.deepEqual(needs("ls ~/Documents && echo ok > ~/Assistant/out.txt"), [], "reads and writable folders need nothing");
});

test("a write grant for a folder the task will create creates it, so the sandbox can mount it", async () => {
  const home = makeHome();
  const registry = new AgentToolRegistry({ getService: async () => null }, log);
  const scope = { threadId: "t", homeDir: home };
  assert.equal((await registry._grantSandboxAccess({ kind: "write", target: "~/Documents/new/deeper" }, scope)).ok, true);
  assert.ok(fs.statSync(path.join(home, "Documents", "new", "deeper")).isDirectory());
  const p = await registry._sandboxPlanFor({ ...scope, permissionProfile: DEFAULT });
  assert.ok(p.writable.includes(path.join(home, "Documents", "new", "deeper")));
  const off = normalizeProfile({ ...DEFAULT, id: "o", name: "O", sandbox: { ...(DEFAULT.sandbox || {}), network: "none" } });
  assert.equal((await registry._grantSandboxAccess({ kind: "host", target: "example.org" }, { ...scope, permissionProfile: off })).ok, false);
});

test("prediction names hidden paths; the file tools ask before reading credentials", async () => {
  const { predictSandboxNeeds } = await import("../src/server/ai/sandbox/SandboxBlock.js");
  const home = makeHome();
  const p = await plan(home);
  const needs = predictSandboxNeeds({ command: 'find "$HOME/.ssh" -type f | wc -l', plan: p }).map((n) => `${n.kind}:${n.target}`);
  assert.deepEqual(needs, [`read:${home}/.ssh`]);
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, { chat: async () => ({}) }, log);
  loop.policyByThread.set("t1", { mode: "auto", profile: DEFAULT, reviewer: null });
  const scope = { threadId: "t1", homeDir: home };
  assert.equal((await loop.checkPermission(scope, { tool: "read_file", args: { path: "~/.gnupg/private-keys-v1.d/x.key" } })).decision, "ask-user");
  assert.equal((await loop.checkPermission(scope, { tool: "list_directory", args: { path: "~/.ssh" } })).decision, "ask-user");
  assert.equal((await loop.checkPermission(scope, { tool: "read_file", args: { path: "~/Documents/a.txt" } })).decision, "allow");
});
