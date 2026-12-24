// Work for another conversation (ai/permissions/OtherConversation.js): the person decides about one that exists,
// in every profile and mode; Locked starts none; a new one has the permissions of the one that starts it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { HANDS_OVER } from "../src/server/ai/permissions/OtherConversation.js";
import { CLI_GROUPS } from "../src/server/ai/commands/cli/groups.js";
import { rpcMethodsOf } from "../src/server/ai/commands/cli/CliGroup.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { ThreadPermissionStore } from "../src/server/ai/permissions/ThreadPermissionStore.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";
import AIAgentService from "../src/server/services/AIAgentService.js";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import WorkflowRpc from "../src/server/rpc/WorkflowRpc.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, event() {} };
const contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
const HOME = "/home/u";
const newLoop = () => {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} }, invokeRpc: async () => ({ ok: true }) }, {}, quiet);
  loop.toolRegistry.discovery.contractsRoot = contractsRoot;
  loop.toolRegistry.threadTitleFor = async (id) => (id === "garden" ? "Garden jobs" : null);
  Object.defineProperty(loop, "commands", { value: createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [contractsRoot] }) }) });
  return loop;
};
const allowAll = { ...BUILT_IN_PROFILES[0], id: "mine", name: "Mine", rules: [{ kind: "command", pattern: "*", action: "allow" }, { kind: "command", pattern: "*", action: "allow", scope: "unsandboxed" }, { kind: "rpc", pattern: "*", action: "allow" }], fallback: Object.fromEntries(Object.keys(BUILT_IN_PROFILES[0].fallback || {}).map((name) => [name, "allow"])) };
const PROFILES = [...BUILT_IN_PROFILES, allowAll];
const MODES = ["assisted", "auto", "locked"];
async function decide(loop, tool, args, profile, mode) {
  const scope = { threadId: "t", homeDir: HOME, extraRoots: new Set(), userText: "" };
  loop.policyByThread.set("t", { mode, profile, triggers: "auto", osCfg: "auto", shell: "auto" });
  const risk = await loop._operationRisk(tool, args, scope);
  const permission = loop._decide(tool, args, scope, risk);
  return { ...permission, risk, earlier: loop._earlierYes("t", tool, args, scope, permission, risk) };
}
const shell = (command, more = {}) => ["run_shell_command", { command, ...more }];
const rpc = (method, params) => ["os_rpc_call", { method, params }];
const SEND = {
  rpc: rpc("WorkflowRpc.sendToThread", { threadId: "garden", text: "x" }),
  "rpc by title": rpc("WorkflowRpc.sendToThread", { title: "Garden jobs", text: "x" }),
  line: shell("os-cfg thread send garden x"),
  "line by title": shell("os-cfg thread send --title 'Garden jobs'"),
  "line with both": shell("os-cfg thread send --title Other garden x"),
  "rpc line": shell(`os-cfg rpc call WorkflowRpc.sendToThread '{"threadId":"garden","text":"x"}'`),
  "line beside another": shell("true && os-cfg thread send garden x"),
  "line outside the sandbox": shell("os-cfg thread send garden x", { unsandboxed: true }),
  "wake-up": ["manage_triggers", { action: "create", type: "schedule", inSeconds: 60, instruction: "x", targetThreadId: "garden" }],
  voice: ["os_semantic_ui", { kind: "command", id: "agent.voice.send", target: { appId: "org.appmage.Agent" }, value: { text: "x" } }],
};
const START = { rpc: rpc("WorkflowRpc.newThread", { title: "a", agenda: "b" }), line: shell("os-cfg thread new --title a --agenda b") };

test("work for an existing conversation: the person decides in every profile and mode, and Locked refuses", async () => {
  const loop = newLoop();
  for (const [way, [tool, args]] of Object.entries(SEND)) for (const profile of PROFILES) for (const mode of MODES) {
    const found = await decide(loop, tool, args, profile, mode);
    const what = `${way}, ${profile.id}, ${mode}`;
    if (mode === "locked") { assert.equal(found.decision, "deny", what); continue; }
    if (found.decision === "deny") { assert.equal(profile.id, "read-only", what); continue; }
    assert.deepEqual([found.decision, found.source, found.earlier], ["ask", "gate", null], what);
    assert.match(found.reason, way === "voice" ? /"avatar-live"/u : /"Garden jobs"/u, what);
  }
  assert.equal((await decide(loop, ...SEND.rpc, BUILT_IN_PROFILES.find((profile) => profile.id === "developer"), "auto")).decision, "ask");
});

test("a line that can't be read for sure names no conversation, and still asks", async () => {
  const found = await decide(newLoop(), ...shell("os-cfg thread send --other Safe garden x"), allowAll, "auto");
  assert.deepEqual([found.decision, /another conversation/u.test(found.reason)], ["ask", true]);
});

test("a new conversation: Locked refuses, and nothing else asks more than before", async () => {
  const loop = newLoop();
  for (const [way, [tool, args]] of Object.entries(START)) for (const profile of PROFILES) for (const mode of MODES) {
    const { decision, risk } = await decide(loop, tool, args, profile, mode);
    const { conversation, ...without } = risk;
    assert.deepEqual(conversation, { starts: true });
    const other = loop._decide(tool, args, { threadId: "t", homeDir: HOME, extraRoots: new Set(), userText: "" }, without).decision;
    assert.equal(decision, mode === "locked" ? "deny" : other, `${way}, ${profile.id}, ${mode}`);
  }
  assert.equal((await decide(loop, ...START.rpc, BUILT_IN_PROFILES.find((profile) => profile.id === "developer"), "assisted")).decision, "allow");
});

test("a message to this same conversation is decided as before", async () => {
  const found = await decide(newLoop(), ...rpc("WorkflowRpc.sendToThread", { threadId: "t", text: "x" }), BUILT_IN_PROFILES.find((profile) => profile.id === "developer"), "auto");
  assert.equal(found.decision, "allow");
});

test("a script in the sandbox and a CLI runtime don't pass either", async () => {
  const loop = newLoop();
  loop.toolRegistry._threadProfiles.set("t", { profile: allowAll, homeDir: HOME });
  assert.match((await loop.toolRegistry._authorizeSandboxOsCfg("t", ["thread", "send", "garden", "x"])).reason, /run it alone, as its own command: os-cfg thread send garden x$/u);
  for (const profile of PROFILES) {
    loop.toolRegistry._threadProfiles.set("t", { profile, homeDir: HOME });
    for (const argv of [["thread", "send", "garden", "x"], ["thread", "new", "--title", "a", "--agenda", "b"], ["rpc", "call", "WorkflowRpc.sendToThread", '{"threadId":"garden","text":"x"}']]) {
      assert.equal((await loop.toolRegistry._authorizeSandboxOsCfg("t", argv)).ok, false, `${argv.join(" ")}, ${profile.id}`);
    }
    const service = new AgentPermissionService({ getService: async () => null }, { policyOf: async () => ({ osCfg: "auto", shell: "auto", triggers: "auto", profile }), homeOf: () => HOME });
    for (const way of ["rpc", "line"]) {
      const [toolName, args] = SEND[way];
      assert.notEqual((await service.evaluatePermissionRequest({ threadId: "t", toolName, args })).decision, "auto", `${way}, ${profile.id}`);
    }
  }
});

test("a workflow the person approved with this step still runs it, one without it does not", async () => {
  const loop = newLoop();
  const run = (approved) => loop.runUnattended({ threadId: "workflow-r", cmd: "thread send", args: { threadId: "garden", text: "x" }, approved, homeDir: HOME, policy: { mode: "assisted", profile: BUILT_IN_PROFILES[0] } });
  const ran = await run({ commands: ["thread send"] });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  assert.equal((await run({})).ok, false);
});

function services(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "other-conversation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ThreadPermissionStore(dir), started = [], global = { shell: "approval", osCfg: "approval" };
  const agent = Object.assign(Object.create(AIAgentService.prototype), {
    permissionPolicyStore: { read: async () => ({ ...global }) }, _threadPermissionStoreForCurrentUser: () => store,
    _profileStoreForCurrentUser: () => ({ getDefault: async () => BUILT_IN_PROFILES.find((profile) => profile.id === "developer") }),
    getAgentConfig: async () => ({}), _runAsOwner: (fn) => fn(), _storeForCurrentUser: () => ({ setTitle: async () => {} }),
    converse: async (threadId) => { started.push({ threadId, ...(await store.getProfileState(threadId)), overrides: await store.getOverrides(threadId) }); },
  });
  const workflows = new OsWorkflowService({ getService: async () => agent });
  const newThread = async (context) => {
    const had = started.length, result = await WorkflowRpc.prototype.newThread.call({ service: async () => workflows }, { title: "a", agenda: "b" }, context);
    for (let at = 0; result.ok && started.length === had && at < 200; at += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return result;
  };
  return { store, started, newThread };
}

test("a new conversation has the permissions of the one that starts it", async (t) => {
  const { store, started, newThread } = services(t);
  const readOnly = BUILT_IN_PROFILES.find((profile) => profile.riskDefaults?.["local-write"] === "deny");
  await store.setProfileState("strict", { profile: readOnly, mode: "assisted" });
  await store.setOverride("strict", "shell", "auto");
  await store.setProfileState("fell-back", { profile: BUILT_IN_PROFILES[0], mode: "auto", autoFallback: { at: 1 } });
  await elevationNeeds.run({ threadId: "strict" }, () => newThread());
  await elevationNeeds.run({ threadId: "fell-back" }, () => newThread());
  await newThread({ actor: "assistant", thread: "strict" });   // through os-cfg
  assert.deepEqual(started.map(({ profile, mode, autoFallback, overrides }) => [profile.id, mode, Boolean(autoFallback), overrides]),
    [[readOnly.id, "assisted", false, { shell: "auto" }], [BUILT_IN_PROFILES[0].id, "auto", true, {}], [readOnly.id, "assisted", false, { shell: "auto" }]]);
});

test("without knowing which conversation starts it, the Assistant starts none; a person's own is as before", async (t) => {
  const { started, newThread } = services(t);
  assert.equal((await newThread({ actor: "assistant" })).code, "CONVERSATION_UNKNOWN");
  assert.equal(started.length, 0);
  assert.equal((await newThread()).ok, true);
  assert.equal(started[0].profile, null, "takes the person's default at its first turn");
});

test("every os-cfg command that hands work to a conversation is in the list", async () => {
  // Some commands look something up before they name their call: here every lookup answers nothing.
  const found = [], ctx = { readRpc: async () => null };
  for (const group of CLI_GROUPS) for (const [name, spec] of Object.entries(group.commands)) {
    const methods = [...rpcMethodsOf(spec)];
    if (typeof spec.to === "function") for (const input of [{}, ...(spec.examples || []).map((example) => example.args || {})]) try { methods.push([await spec.to(input, ctx)].flat().map((step) => step?.rpc)); } catch { /* this command needs other inputs */ }
    if (methods.flat().some((method) => Object.hasOwn(HANDS_OVER, `rpc:${method}`))) found.push(`cli:${group.namespace} ${name}`);
  }
  assert.deepEqual(found.sort(), Object.keys(HANDS_OVER).filter((id) => id.startsWith("cli:")).sort());
});

// Every place that starts a turn. A new one is judged here: can the Assistant reach it, and with whose permissions?
const STARTS_TURNS = {
  "services/OsWorkflowService.js": 2,         // in OtherConversation.js
  "ai/triggers/AgentTriggerRunner.js": 1,     // wake-ups: making one for another conversation is in OtherConversation.js
  "services/AIAgentService.js": 7,            // this conversation's own jobs, helpers, queue and approvals
  "ai/remote/RemoteAssistantAllowList.js": 1, // the person's phone
  "core/voice/engines/CustomRealtimeVoiceEngine.js": 1, // the person speaking
  "rpc/AiAgentRpc.js": 1,                     // closed to the Assistant (agent-self-services.js)
  "rpc/DesktopWindowRpc.js": 1, "services/AppStoreService.js": 1, // agent: false
};
test("every place that starts a turn is known here", () => {
  const root = fileURLToPath(new URL("../src/server/", import.meta.url)), found = {};
  for (const name of fs.readdirSync(root, { recursive: true })) {
    if (!name.endsWith(".js") || name.includes("transpiled")) continue;
    const count = fs.readFileSync(path.join(root, name), "utf8").split("\n").filter((line) => !/^\s*(?:\/\/|\*)/u.test(line) && /\.converse\(/u.test(line)).length;
    if (count) found[name] = count;
  }
  assert.deepEqual(found, STARTS_TURNS);
});
