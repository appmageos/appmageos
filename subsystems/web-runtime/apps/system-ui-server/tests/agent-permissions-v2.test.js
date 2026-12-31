// Design §20.1: the reviewer decides what the profile left open; what the profile
// or the reviewer allowed is never asked again -- an administrator action costs at most the
// password; "Allow for 15 minutes in this conversation"; privileged RPCs get the exact
// administrator token they check.
import test from "node:test";
import assert from "node:assert/strict";
import { endsIn } from "../../user-session-server/src/runtime-kit/TimeSinceStart.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import OSElevationService from "../src/server/services/OSElevationService.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const withRules = (rules) => normalizeProfile({ ...DEFAULT, id: "custom", name: "Custom", rules: [...rules, ...DEFAULT.rules] });

test("auto mode: the reviewer decides every open case; the user's own ask rules and the sensitive gate stay with the user", () => {
  const decide = (toolName, args, { mode = "auto", risk = null, sensitive = false, profile = DEFAULT } = {}) =>
    decidePermission({ toolName, args, scope: { homeDir: "/h" }, operationRisk: risk ? { risk, sensitive } : null, policy: { profile, mode }, categoryOf: { run_shell_command: "shell" } });
  assert.equal(decide("run_shell_command", { command: "flatpak list", unsandboxed: true }).decision, "review", "outside the sandbox");
  assert.equal(decide("os_rpc_call", { method: "FileManagerRpc.deletePaths" }, { risk: "destructive" }).decision, "review", "destructive");
  assert.equal(decide("run_privileged", { argv: ["pacman", "-S", "htop"] }, { risk: "privileged" }).decision, "review", "root (the password still applies)");
  assert.equal(decide("os_rpc_call", { method: "SystemRpc.createUser" }, { risk: "privileged" }).decision, "review", "administrator RPC");
  const asking = withRules([{ kind: "command", pattern: "flatpak *", action: "ask" }]);
  assert.equal(decide("run_shell_command", { command: "flatpak list", unsandboxed: true }, { profile: asking }).decision, "ask", "a user-written ask rule");
  assert.equal(decide("os_rpc_call", { method: "KeyringRpc.getSecrets" }, { risk: "read", sensitive: true }).decision, "ask", "sensitive");
  assert.equal(decide("os_rpc_call", { method: "KeyringRpc.getSecrets" }, { mode: "locked", risk: "read", sensitive: true }).decision, "deny");
  assert.equal(decide("os_rpc_call", { method: "FileManagerRpc.deletePaths" }, { mode: "assisted", risk: "destructive" }).decision, "ask", "assisted: the user");
});

test("a privileged RPC records the exact app and scope it checked; an open grant's token is passed and retried", async () => {
  const elevation = Object.create(OSElevationService.prototype);
  elevation.activeElevations = new Map();
  elevation.secret = "s";
  const calls = [];
  const appServer = { invokeRpc: async (method, params, context = {}) => {
    calls.push(context.elevationToken || null);
    if (!elevation.verifyElevationToken(context.elevationToken, { appId: "org.appmage.Settings", scopes: ["settings.system"] })
      && context.elevationToken !== "tok") throw new Error("Administrator elevation is required.");
    return { created: true };
  } };
  const registry = new AgentToolRegistry(appServer, log);
  registry.discovery = { run: async () => ({ id: "SystemRpc.createUser" }), readShard: async () => ({ methods: [{ id: "SystemRpc.createUser" }] }) };
  const learned = new Map();
  let grant = null;
  registry.rpcElevation = { tokenFor: async (m) => (learned.has(m) ? grant : null), learn: (m, need) => learned.set(m, need), used: async () => {} };
  const first = await registry.execute("os_rpc_call", { method: "SystemRpc.createUser", params: {} }, {});
  assert.equal(first.code, "ELEVATION_REQUIRED");
  assert.deepEqual(first.elevation, { appId: "org.appmage.Settings", scopes: ["settings.system"] });
  assert.deepEqual(learned.get("SystemRpc.createUser"), first.elevation);
  grant = "tok";
  const second = await registry.execute("os_rpc_call", { method: "SystemRpc.createUser", params: {} }, {});
  assert.equal(second.ok, true);
  assert.equal(calls.at(-1), "tok", "the grant's token reaches the RPC");
  assert.equal(elevation.verifyElevationToken(undefined, { appId: "x", scopes: ["y"] }), null, "outside an Assistant call nothing is recorded or thrown");
});

test("an RPC that checks only the scope (no app id, like SystemRpc) asks under the Assistant's own app", async () => {
  const elevation = Object.create(OSElevationService.prototype);
  elevation.activeElevations = new Map();
  elevation.secret = "s";
  const registry = new AgentToolRegistry({ invokeRpc: async () => {
    if (!elevation.verifyElevationToken(undefined, { appId: undefined, scopes: ["settings.system"] })) throw new Error("Permission Denied: Administrator elevation is required.");
  } }, log);
  registry.discovery = { run: async () => ({}), readShard: async () => ({ methods: [{ id: "SystemRpc.listUsersWithDetails" }] }) };
  const result = await registry.execute("os_rpc_call", { method: "SystemRpc.listUsersWithDetails" }, {});
  assert.equal(result.code, "ELEVATION_REQUIRED");
  assert.deepEqual(result.elevation, { appId: "org.appmage.Agent", scopes: ["settings.system"] });
});

const home = () => fs.mkdtempSync(path.join(os.tmpdir(), "appmage-perm2-"));
const call = (id, name, args) => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });
const done = { message: { role: "assistant", content: "Done." } };

function loopWith(responses, policy, { execute = null, rpcRisk = [] } = {}) {
  let n = 0;
  const inference = { chat: async () => responses[Math.min(n++, responses.length - 1)] };
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: rpcRisk }) };
  if (execute) loop.toolRegistry.execute = execute;
  loop.rootTextCheck = { compare: async () => ({ matches: true, reason: "" }) }; // RootTextCheck has its own tests
  return loop;
}
const start = (loop, text = "go") => loop.startTurn({ threadId: "t1", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: home(), onToolActivity() {} }, text);

test("root allowed by the profile without an open window asks only for the password (no approval card)", async () => {
  const profile = withRules([{ kind: "command", pattern: "dmesg", action: "allow", scope: "privileged" }]);
  const loop = loopWith([call("c1", "run_privileged", { argv: ["dmesg"], reason: "Reads the kernel log" }), done], { mode: "assisted", profile });
  loop.privilegedGrantActive = async () => false;
  const outcome = await start(loop);
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.passwordOnly, true);
  assert.equal(outcome.approval.elevation, "agent.run-privileged");
  assert.equal(outcome.approval.remember, undefined, "nothing to remember: the profile already allows it");
  assert.equal(loop.findPendingApprovalByThread("t1").passwordOnly, true, "a reopened window opens the password dialog too");
});

test("an allowed privileged RPC runs, and when it needs a password asks only for that, then runs once", async () => {
  const profile = withRules([{ kind: "rpc", pattern: "SystemRpc.createUser", action: "allow" }]);
  let granted = false;
  const runs = [];
  const execute = async (name, args) => {
    runs.push(name);
    return granted ? { ok: true, method: args.method, result: { created: true } }
      : { ok: false, code: "ELEVATION_REQUIRED", elevation: { appId: "org.appmage.Settings", scopes: ["settings.system"] } };
  };
  const loop = loopWith([call("c1", "os_rpc_call", { method: "SystemRpc.createUser", params: { username: "x" } }), done], { mode: "assisted", profile },
    { execute, rpcRisk: [{ id: "SystemRpc.createUser", risk: "privileged" }] });
  const outcome = await start(loop);
  assert.equal(outcome.type, "pendingApproval");
  assert.equal(outcome.approval.passwordOnly, true);
  assert.deepEqual(outcome.approval.elevation, { appId: "org.appmage.Settings", scopes: ["settings.system"] });
  granted = true;
  const resumed = await loop.resumeApproval(outcome.approval.id, true, () => {}, {});
  assert.equal(resumed.type, "message");
  assert.deepEqual(runs, ["os_rpc_call", "os_rpc_call"]);
});

test("once the requirement is known and no window is open, an allowed RPC goes straight to the password", async () => {
  const profile = withRules([{ kind: "rpc", pattern: "SystemRpc.createUser", action: "allow" }]);
  const runs = [];
  const loop = loopWith([call("c1", "os_rpc_call", { method: "SystemRpc.createUser" }), done], { mode: "assisted", profile },
    { execute: async (name) => { runs.push(name); return { ok: true }; }, rpcRisk: [{ id: "SystemRpc.createUser", risk: "privileged" }] });
  loop.rpcElevationNeed = () => ({ appId: "org.appmage.Settings", scopes: ["settings.system"] });
  loop.rpcGrantActive = async () => false;
  const outcome = await start(loop);
  assert.equal(outcome.approval.passwordOnly, true);
  assert.deepEqual(runs, [], "nothing runs before the password");
  loop.rpcGrantActive = async () => true;
  const again = loopWith([call("c1", "os_rpc_call", { method: "SystemRpc.createUser" }), done], { mode: "assisted", profile },
    { execute: async (name) => { runs.push(name); return { ok: true }; }, rpcRisk: [{ id: "SystemRpc.createUser", risk: "privileged" }] });
  again.rpcElevationNeed = loop.rpcElevationNeed;
  again.rpcGrantActive = async () => true;
  assert.equal((await start(again)).type, "message", "inside the window it just runs");
});

test("'Allow for 15 minutes' answers the same kind of action in this conversation, and nothing broader", async () => {
  const loop = loopWith([call("c1", "write_file", { path: "notes/a.txt", content: "1" }), call("c2", "write_file", { path: "notes/b.txt", content: "2" }), done], { mode: "assisted", profile: DEFAULT });
  const outcome = await start(loop);
  assert.equal(outcome.type, "pendingApproval");
  const resumed = await loop.resumeApproval(outcome.approval.id, true, () => {}, { allowMinutes: 15 });
  assert.equal(resumed.type, "message", "the second write was not asked again");
  const trace = resumed.message.toolActivity.filter((e) => !e.kind);
  assert.equal(trace.at(-1).permission.source, "timed");
  loop._timedAllows.set("t1", [{ rule: { kind: "command", pattern: "flatpak *", action: "allow" }, ...endsIn(60_000) }]);
  const timed = (args) => loop._earlierYes("t1", "run_shell_command", args, { homeDir: "/h" }, { decision: "ask", source: "category" })?.source === "timed";
  assert.equal(timed({ command: "flatpak list" }), true);
  assert.equal(timed({ command: "flatpak list", unsandboxed: true }), false, "never opens a run outside the sandbox");
  loop._timedAllows.set("t1", [{ rule: { kind: "command", pattern: "flatpak *", action: "allow" }, ...endsIn(-1) }]);
  assert.equal(timed({ command: "flatpak list" }), false, "expired");
});

test("'Allow for 15 minutes' on a Studio change lets the next Studio change run; removing something still asks", async () => {
  const runs = [];
  const steps = ["StudioRpc.regionAdd", "StudioRpc.regionChange", "StudioRpc.regionRemove"];
  const loop = loopWith([...steps.map((method, i) => call(`c${i}`, "os_rpc_call", { method, params: { project: "p" } })), done], { mode: "assisted", profile: DEFAULT },
    { execute: async (name, args) => { runs.push(args.method); return { ok: true }; }, rpcRisk: steps.map((id, i) => ({ id, risk: i === 2 ? "destructive" : "local-write" })) });
  const first = await start(loop);
  assert.equal(first.type, "pendingApproval");
  assert.equal(first.approval.timed, undefined, "the choice is offered");
  const next = await loop.resumeApproval(first.approval.id, true, () => {}, { allowMinutes: 15 });
  assert.deepEqual(runs, steps.slice(0, 2));
  assert.equal(next.type, "pendingApproval");
  assert.equal(next.approval.args.method, steps[2]);
  assert.equal(next.approval.timed, false, "and not for a removal");
});

const t1 = { threadId: "t1" };
function service({ askEveryTime = false } = {}) {
  const s = Object.create(AIAgentService.prototype);
  s.log = log;
  const revoked = [];
  const valid = new Set(["tok-settings", "tok-root"]);
  const elevation = {
    verifyElevationToken: (token, { appId, scopes }) => {
      if (!valid.has(token)) return null;
      if (token === "tok-settings" && appId === "org.appmage.Settings" && scopes.join() === "settings.system") return { elevationId: "e1", ...endsIn(900_000) };
      if (token === "tok-root" && appId === "org.appmage.Agent" && scopes.join() === "agent.run-privileged") return { elevationId: "e2", ...endsIn(300_000) };
      return null;
    },
    giveToAssistant() {},
    revokeElevationToken: async (token) => { revoked.push(token); valid.delete(token); return true; },
  };
  s.appServer = { getService: async (name) => (name === "OSElevationService" ? elevation : null) };
  s.getAgentConfig = async () => ({ privileged: { askEveryTime } });
  s._approvalRouter = () => ({ answer: async () => ({ ok: true }) });
  s.toolLoop = { pendingApprovals: new Map([["rpc", { threadId: "t1", elevation: { appId: "org.appmage.Settings", scopes: ["settings.system"] } }]]) };
  return { s, revoked };
}

test("a privileged RPC's password becomes a grant for that app and scope only, for at most 5 minutes", async () => {
  const { s } = service();
  await assert.rejects(s._answerWith("rpc", true, "thread", "tok-root"), { code: "ELEVATION_REQUIRED" }, "a token for another scope is not accepted");
  const before = Date.now();
  await s._answerWith("rpc", true, "thread", "tok-settings");
  s._needMap().set("SystemRpc.createUser", { appId: "org.appmage.Settings", scopes: ["settings.system"] });
  assert.equal(await s._rpcGrantToken("SystemRpc.createUser", {}, t1), "tok-settings");
  assert.equal(await s._rpcGrantToken("DiskRpc.format", {}, t1), null, "an RPC with another requirement gets nothing");
  assert.equal(await s.privilegedGrantActive(null, t1), false, "it does not open root");
  assert.equal(await s.administratorWindowOpen(t1), true);
  assert.ok(s._grantMap().get("assistant:t1|org.appmage.Settings|settings.system").expiresAt <= before + 5 * 60_000 + 50);
});

test("a grant is for the conversation that asked: another one and an automation have none", async () => {
  const { s, revoked } = service();
  s._needMap().set("SystemRpc.createUser", { appId: "org.appmage.Settings", scopes: ["settings.system"] });
  await s._answerWith("rpc", true, "thread", "tok-settings");
  for (const other of [{ threadId: "t2" }, { threadId: "t1", actor: "automation" }, { actor: "automation" }, {}, undefined]) {
    assert.equal(await s._rpcGrantToken("SystemRpc.createUser", {}, other), null);
    assert.deepEqual([await s.administratorWindowOpen(other), (await s._administratorWindowState(other)).open], [false, false]);
    await s._dropPrivilegedGrant(other);
  }
  assert.deepEqual(revoked, [], "and they can't end it");
  assert.equal(await s._rpcGrantToken("SystemRpc.createUser", {}, t1), "tok-settings");
  s.toolLoop.pendingApprovals.set("nobody", { elevation: { appId: "org.appmage.Settings", scopes: ["settings.system"] } });
  await assert.rejects(s._answerWith("nobody", true, "thread", "tok-settings"), { code: "ELEVATION_REQUIRED" });
});

test("ask every time: an RPC grant covers one use", async () => {
  const { s, revoked } = service({ askEveryTime: true });
  await s._answerWith("rpc", true, "thread", "tok-settings");
  s._needMap().set("SystemRpc.createUser", { appId: "org.appmage.Settings", scopes: ["settings.system"] });
  await s._afterAdministratorUse(t1);
  assert.deepEqual(revoked, ["tok-settings"]);
  assert.equal(await s._rpcGrantToken("SystemRpc.createUser", {}, t1), null);
});

test("Assistant Box commands retain approval while provider scope controls administrator access", async () => {
  const { default: AppCenterService } = await import("../src/server/services/AppCenterService.js");
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const { agentSource } = await import("../../../../../scripts/lib/agent-catalogue-sources.mjs");
  const center = Object.create(AppCenterService.prototype);
  const service = Object.assign(Object.create(AIAgentService.prototype), {
    appServer: { getService: async name => {
      assert.equal(name, "AppCenterService");
      return center;
    } },
    _grantToken: async () => "active-system-token"
  });
  const commands = createCommandRegistry();
  const scope = { threadId: "t1", homeDir: "/home/fixture" };
  const profile = withRules([{ kind: "rpc", pattern: "AppCenterRpc.*", action: "allow" }]);
  const loop = loopWith([done], { mode: "assisted", profile }, { rpcRisk: (await agentSource("rpc")).methods });
  loop.toolRegistry.rpcElevation = { usesElevation: (method, params) => service._usesRpcElevation(method, params) };
  loop.rpcElevationNeed = method => service._needMap().get(method);
  loop.rpcGrantActive = async () => false;
  const resolve = async cmd => {
    const result = await commands.resolve({ cmd }, {});
    assert.equal(result.ops?.length, 1, cmd);
    return result.ops[0];
  };
  const digest = "a".repeat(64);
  for (const action of ["install", "update", "remove"]) {
    const operation = await resolve("app " + action + " ubuntu hello --box demo --plan " + digest);
    const { method, params } = operation.args;
    assert.deepEqual(params, { provider: "ubuntu", appId: "hello", box: "demo", approved: digest });
    service._needMap().set(method, { appId: "org.appmage.AppCenter", scopes: ["app.install"] });
    const system = await resolve("app " + action + " subsystem fixture");
    assert.equal((await loop.checkPermission(scope, system)).decision, "needs-password");
    const user = await loop.checkPermission(scope, operation);
    assert.equal(user.risk, "privileged");
    assert.equal(user.decision, "allow");
    assert.equal(await service._rpcGrantToken(method, params), null);
    assert.equal(await service._rpcGrantToken(method, system.args.params), "active-system-token");
    assert.equal((await loop.checkPermission(scope, system)).decision, "needs-password");
    for (const provider of ["android", "windows", "cli", "arch", "flatpak"]) {
      const other = await resolve("app " + action + " " + provider + " fixture");
      assert.equal((await loop.checkPermission(scope, other)).decision, "allow", provider);
    }
  }
  loop.policyByThread.set("t1", { mode: "assisted", profile: DEFAULT });
  const install = await resolve("app install ubuntu hello --box demo --plan " + digest);
  assert.equal((await loop.checkPermission(scope, install)).decision, "ask-user");
  const configure = await resolve("machines box configure demo --display on");
  assert.deepEqual(configure.args.params, { name: "demo", display: "on" });
  assert.equal((await loop.checkPermission(scope, configure)).decision, "ask-user");
  const invalid = await commands.resolve({ cmd: "machines box configure demo --display on --clear-project" }, {});
  assert.equal(invalid.result?.ok, false);
});

test("updating one app names its provider; the Flatpak default is only for updating all of them", async () => {
  // Test VM, 2026-12-15: "update galculator" (an Ubuntu Box app) reached the approval card as a
  // Flatpak update, because the app ID came without a provider and the provider defaulted to flatpak.
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const commands = createCommandRegistry();
  const missing = await commands.resolve({ cmd: "app update", args: { appId: "galculator" } }, {});
  assert.equal(missing.result?.ok, false);
  assert.match(JSON.stringify(missing.result), /provider/u);
  assert.equal(missing.ops, undefined, "nothing reaches an approval");
  const named = await commands.resolve({ cmd: "app update ubuntu galculator" }, {});
  assert.deepEqual(named.ops[0].args.params, { provider: "ubuntu", appId: "galculator" });
  const all = await commands.resolve({ cmd: "app update" }, {});
  assert.deepEqual(all.ops[0].args.params, { provider: "flatpak" });
});

test("a privileged RPC that needs no password here shows its command's risk on the card, never Administrator", async () => {
  // Test VM, 2026-12-15: approving "app install ubuntu galculator" showed an Administrator tag while its
  // own button asked for no password. The decision class stays privileged; only what the card says changes.
  const loop = loopWith([done], { mode: "assisted", profile: DEFAULT });
  const pause = async (command, operationRisk, method) => {
    const toolActivity = Object.assign([], { currentCommand: command });
    const { approval } = await loop._pauseForApproval({ threadId: "t1", messages: [], toolName: "os_rpc_call", args: { method, params: { provider: "ubuntu", appId: "hello" } },
      scope: {}, iteration: 0, maxIterations: 4, toolActivity, description: command, formattedInput: "", operationRisk, why: { decision: "ask" } });
    return approval;
  };
  const install = await pause("app install", { risk: "privileged", usesElevation: false }, "AppCenterRpc.install");
  assert.equal(install.risk, "privileged", "the approval class is unchanged");
  assert.equal(install.shownRisk, "local-write");
  assert.equal(loop.findPendingApprovalByThread("t1").shownRisk, "local-write", "a reopened card says the same");
  loop.pendingApprovals.clear();
  assert.equal((await pause("app remove", { risk: "privileged", usesElevation: false }, "AppCenterRpc.uninstall")).shownRisk, "destructive");
  loop.pendingApprovals.clear();
  assert.equal((await pause("app install", { risk: "privileged" }, "AppCenterRpc.install")).shownRisk, undefined, "a password step keeps Administrator");
  loop.pendingApprovals.clear();
  assert.equal((await pause(null, { risk: "privileged", usesElevation: false }, "AppCenterRpc.install")).shownRisk, undefined, "no command: nothing to show instead");
});

test("an approved os tool call reaches the Box provider once without an extension grant or a missing digest", async () => {
  const { default: AppCenterService } = await import("../src/server/services/AppCenterService.js");
  const { agentSource } = await import("../../../../../scripts/lib/agent-catalogue-sources.mjs");
  const digest = "d".repeat(64);
  const tasks = [], installed = [], routed = [];
  const box = { id: "8ec16d7f-8428-4681-83e8-c291896d0df2", box: { profile: "ubuntu" } };
  const boxes = {
    find: async name => name === "demo" ? box : undefined,
    changePackage: async (id, request) => installed.push([id, request.approved, request.name])
  };
  const runner = {
    createTask() {
      const task = { id: "fixture", metadata: {} };
      tasks.push(task);
      return task;
    }, updateTask() {}, broadcastTasks() {}
  };
  let work;
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    boxes: async () => boxes, assertCatalogAllowed: async () => {},
    appServer: { getService: async () => runner }, inventoryChanged: async () => {},
    enqueueOperation: (_task, _runner, run) => { work = run; }
  });
  const server = {
    getService: async () => center, io: { emit() {} },
    invokeRpc(method, params, options) {
      if (method === "AppWindowOptionsRpc.list" || method === "AppCenterRpc.listInstalled") return Promise.resolve([]);
      routed.push([method, params, options]);
      if (method !== "AppCenterRpc.install") throw new Error("Unexpected routing");
      return center.install(params.provider, params.appId, params.repository, params.box, params.approved);
    }
  };
  const service = Object.assign(Object.create(AIAgentService.prototype), {
    appServer: server, _grantToken: async () => "extension-only"
  });
  const method = "AppCenterRpc.install";
  service._needMap().set(method, { appId: "org.appmage.AppCenter", scopes: ["app.install"] });
  const loop = loopWith([call("install", "os", { cmd: "app install ubuntu hello --box demo --plan " + digest }), done],
    { mode: "assisted", profile: DEFAULT }, { rpcRisk: (await agentSource("rpc")).methods });
  loop.toolRegistry.appServer = server;
  loop.toolRegistry.rpcElevation = {
    tokenFor: (m, params) => service._rpcGrantToken(m, params),
    usesElevation: (m, params) => service._usesRpcElevation(m, params)
  };
  loop.rpcElevationNeed = m => service._needMap().get(m);
  const pending = await start(loop, "Install hello in demo using the reviewed plan");
  assert.equal(pending.type, "pendingApproval");
  assert.deepEqual(routed, []);
  assert.ok(!pending.approval.elevation);
  await loop.resumeApproval(pending.approval.id, true, () => {});
  assert.deepEqual(routed, [[method, { provider: "ubuntu", appId: "hello", box: "demo", approved: digest }, {}]]);
  assert.equal(tasks.length, 1);
  await work();
  assert.deepEqual(installed, [[box.id, digest, "hello"]]);
  assert.equal(tasks[0].status, "completed");
  const refused = await loop.toolRegistry.execute("os_rpc_call", { method, params: { provider: "ubuntu", appId: "hello", box: "demo" } }, {});
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Review the package transaction/);
  assert.equal(tasks.length, 1);
});

test("an authoritative Box read has no pending change verification, and inventory is not an install claim", async () => {
  const { claimCheck } = await import("../src/server/ai/tools/ClaimCheck.js");
  const method = "MachinesComponentRpc.listBoxes";
  const registry = new AgentToolRegistry({ invokeRpc: async () => [] }, log);
  registry.discovery = { readShard: async () => ({ methods: [{ id: method, risk: "read" }] }) };
  const observed = await registry.execute("os_rpc_call", { method, params: { details: true } }, {});
  assert.deepEqual(observed, { ok: true, method, dispatched: true, result: [] });
  const record = [{ tool: method, ok: true, change: false }];
  assert.equal(claimCheck("Your Box has no apps installed.", record), null);
  assert.equal(claimCheck("Nothing was installed or changed.", record), null);
  assert.ok(claimCheck("Nothing was installed. I removed the other Box.", record));
  assert.ok(claimCheck("I installed Prettier.", record));
});
