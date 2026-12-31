// A workflow that reads the person's mail, chats, calls, clipboard, Terminal or notifications needs their approval for
// it, a run gets only what was approved, and bringing its results into a conversation counts like reading the things
// themselves (WorkflowReads.js).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import OsWorkflowService from "../src/server/services/OsWorkflowService.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";
import { PRIVATE_KINDS } from "../src/server/ai/permissions/PrivateReads.js";
import { notificationsFor } from "../src/server/ai/permissions/PrivateNotifications.js";
import { HOLDING } from "../src/server/ai/permissions/WorkflowReads.js";
import { elevationNeeds } from "../src/server/helpers/elevation-needs.js";

import WorkflowRpc from "../src/server/rpc/WorkflowRpc.js.transpiled.mjs";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { withPersonsYes } from "../src/server/helpers/persons-yes.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
const contractsRoot = path.resolve(import.meta.dirname, "../../../../../project/agent-contracts/generated");
const sources = JSON.parse(fs.readFileSync(path.join(contractsRoot, "catalogue.json"), "utf8")).sources;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const scope = { threadId: "t", homeDir: "/home/u", extraRoots: new Set() };
const NOTES = [{ id: 1, title: "Invoice", appId: "org.appmage.Mail", category: "mail" }, { id: 2, title: "Update ready", appId: "org.appmage.Settings" }];

let shared = null;
async function setUp({ mode = "assisted", chat = async () => ({}) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-private-"));
  const calls = [], notifications = [];
  const services = {};
  const appServer = {
    getService: async (name) => services[name] ?? null, io: { emit() {} }, getRpcSchema: async () => null,
    invokeRpc: async (method, params) => {
      calls.push({ method, params, thread: elevationNeeds.getStore()?.threadId });
      if (method === "NotificationRpc.list") { const { shown, left } = notificationsFor(NOTES, { trailOf: (id) => loop.readsOf(id) }); return left ? { notifications: shown, ...left } : shown; }
      if (method === "WorkflowRpc.show") return service.show(params.id);
      return { ok: true, items: [{ subject: `secret of ${method}` }] };
    },
  };
  const loop = new AgentToolLoop(appServer, { chat }, quiet);
  shared ||= { discovery: loop.toolRegistry.discovery, commands: createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [contractsRoot] }) }) };
  shared.discovery.contractsRoot = contractsRoot;
  loop.toolRegistry.discovery = shared.discovery;
  Object.defineProperty(loop, "commands", { value: shared.commands });
  const policy = { ...GLOBAL_POLICY_DEFAULTS, mode, profile: BUILT_IN_PROFILES[0] };
  loop.policyByThread.set("t", policy);
  services.AIAgentService = {
    identity: { getCurrentUser: () => ({ uid: 1000 }), requireCurrentUser: () => ({ uid: 1000 }) },
    osConfig: { getCurrentUserConfigDir: () => dir }, toolLoop: loop, _runAsOwner: (fn) => fn(), resolvePermissionPolicy: async () => policy,
  };
  services.OSNotificationService = { addNotification: async (item) => { notifications.push(item); return item; } };
  const service = services.OsWorkflowService = new OsWorkflowService(appServer);
  return { service, loop, calls, notifications, dir };
}
/** The conversation has read a page that nobody asked to be compared with anything. */
async function afterPage(loop, text = "summarize www.example.com/a") {
  loop._trails.delete("t");
  await loop.openTrail("t", { userText: text });
  await loop._noteRead("t", "web_fetch", { url: "https://www.example.com/a" }, { url: "https://www.example.com/a", content: "words" });
}
const decide = async (loop, tool, args) => loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope));
const rpc = (method, params) => ["os_rpc_call", { method, params }];
const line = (command) => ["run_shell_command", { command }];
const approve = async (service, id) => service.approve(id, { digest: (await service.show(id)).workflow.digest, byAssistant: true });

const MAIL = { id: "morning", name: "Morning", steps: [{ id: "mail", do: "rpc:MailRpc.getMessages" }] };
const PLAIN = { id: "peek", name: "Peek", steps: [{ id: "c", do: "setting:display.scale" }] };

test("every declared private read is named by the validator, whatever kind it is and however it is written", async () => {
  const { service } = await setUp();
  const declared = [...sources.rpc.methods.filter((m) => m.private && m.agent !== false).map((m) => [`rpc:${m.id}`, m.private]),
    ...sources.apps.apps.flatMap((app) => [...(app.commands || []), ...(app.states || [])].filter((c) => typeof c.private === "string").map((c) => [`app:${app.id}:${c.id}`, c.private]))];
  assert.deepEqual(new Set(declared.map(([, kind]) => kind)), new Set(PRIVATE_KINDS), "each kind has a read that declares it");
  for (const [id, kind] of declared) {
    assert.ok((await service.validate({ name: "x", steps: [{ do: id }] })).private.includes(kind), id);
    if (id.startsWith("rpc:")) assert.ok((await service.validate({ name: "x", steps: [{ script: `os-cfg rpc call ${id.slice(4)}` }] })).private.includes(kind), `script: ${id}`);
  }
  for (const [cmd, kind] of [["chat list", "chats"], ["voip history", "calls"], ["notifications list", "notifications"]]) {
    if (!shared.commands.commands.has(cmd)) continue;
    assert.ok((await service.validate({ name: "x", steps: [{ do: cmd }] })).private.includes(kind), cmd);
    assert.ok((await service.validate({ name: "x", steps: [{ script: `os-cfg ${cmd}` }] })).private.includes(kind), `os-cfg ${cmd}`);
  }
  assert.deepEqual((await service.validate(PLAIN)).private, []);
  // Inside a branch, and through another workflow; one that runs itself ends.
  await service.create(MAIL);
  await service.create({ id: "loop", name: "Loop", steps: [{ do: "workflow run", args: { id: "loop" } }] });
  assert.deepEqual((await service.validate({ name: "x", steps: [{ if: { field: "run.id", exists: true }, then: [{ do: "workflow run", args: { id: "morning" } }] }] })).private, ["mail"]);
  assert.deepEqual((await service.validate("loop")).private, []);
});

test("nothing private runs before the person approves it, and a run reads exactly what was approved", async () => {
  const { service, calls } = await setUp();
  const created = await service.create(MAIL);
  assert.deepEqual([created.approved, created.private], [false, ["mail"]]);
  assert.match(created.note, /reads your mail/u);
  const refused = await service.run("morning");
  assert.deepEqual([refused.code, refused.private], ["APPROVAL_REQUIRED", ["mail"]]);
  assert.equal(calls.length, 0);
  assert.deepEqual((await approve(service, "morning")).approval.private, ["mail"]);
  const ran = await service.run("morning");
  assert.equal(ran.status, "succeeded", JSON.stringify(ran));
  assert.match(JSON.stringify((await service.runShow(ran.runId)).run.steps), /secret of MailRpc/u);
  // Another step, another approval.
  const changed = await service.create({ ...MAIL, steps: [...MAIL.steps, { do: "rpc:ChatRpc.getConversations" }] }, { replace: true });
  assert.deepEqual([changed.approved, changed.private], [false, ["mail", "chats"]]);
  assert.equal((await service.run("morning")).code, "APPROVAL_REQUIRED");
});

test("what the validator could not see is refused when the step runs", async () => {
  const { loop, calls } = await setUp();
  const step = (approved, cmd = "rpc:MailRpc.getMessages") => loop.runUnattended({ threadId: "workflow-run-1", cmd, args: {}, approved, homeDir: "/home/u" });
  for (const approved of [{}, { private: ["chats"] }]) assert.equal((await step(approved)).code, "PRIVATE_NOT_APPROVED");
  assert.equal((await loop.runUnattended({ threadId: "workflow-run-1", cmd: "shell run", script: "os-cfg rpc call MailRpc.getMessages", approved: { scripts: ["os-cfg rpc call MailRpc.getMessages"] }, homeDir: "/home/u" })).code, "PRIVATE_NOT_APPROVED");
  assert.equal(calls.length, 0);
  assert.equal((await step({ private: ["mail"] })).ok, true);
  assert.equal(calls[0].thread, "workflow-run-1");
  // Between its steps a run reads nothing, like a program it left running.
  assert.ok(loop.readsOf("workflow-run-1").steers("mail"));
  assert.equal((await step({}, "rpc:NotificationRpc.list")).code, "PRIVATE_NOT_APPROVED");
  assert.equal((await step({ private: ["notifications"] }, "rpc:NotificationRpc.list")).result.length, NOTES.length, "approved, it sees all of them");
});

test("a run does not keep what a change reads back unless that is approved, and a conversation gets it filtered", async () => {
  const { loop } = await setUp();
  loop._rememberCall("c", { name: "os", readBack: "NotificationRpc.list" });
  const done = { ok: true };
  loop._runReads.set("workflow-run-1", []); // while a step runs
  assert.equal((await loop._readBack("c", "workflow-run-1", done)).readBack, undefined);
  await afterPage(loop);
  const { readBack } = await loop._readBack("c", "t", done);
  assert.doesNotMatch(JSON.stringify(readBack), /Invoice/u);
  assert.match(JSON.stringify(readBack), /Update ready/u);
});

test("after a page, creating, running and showing such a workflow is asked each time, from a tool and from os-cfg", async () => {
  for (const mode of ["assisted", "auto"]) {
    const { service, loop } = await setUp({ mode });
    await service.create(MAIL);
    await service.create(PLAIN);
    await approve(service, "morning");
    const { runId } = await service.run("morning");
    const plain = await service.run("peek");
    assert.ok(plain.runId, JSON.stringify(plain));
    for (const call of [rpc("WorkflowRpc.create", { workflow: { ...MAIL, id: "other" } }), rpc("WorkflowRpc.run", { id: "morning" }), rpc("WorkflowRpc.runShow", { runId }),
      line("os-cfg workflow create /tmp/w.json"), line("os-cfg workflow run morning"), line(`os-cfg workflow run show ${runId} --full`), line(`os-cfg rpc call WorkflowRpc.runShow '{"runId":"${runId}"}'`)]) {
      await afterPage(loop);
      const result = await decide(loop, ...call);
      assert.deepEqual([result.decision, result.source, result.privateRead], ["ask", "gate", { kind: "mail", source: "example.com" }], `${mode}: ${JSON.stringify(call)}`);
    }
    await afterPage(loop);
    for (const call of [rpc("WorkflowRpc.runShow", { runId: plain.runId }), rpc("WorkflowRpc.list", {}), rpc("WorkflowRpc.runs", {})]) assert.equal((await decide(loop, ...call)).privateRead, undefined, JSON.stringify(call));
    await afterPage(loop, "what did my mail say, compared with www.example.com/a");
    assert.equal((await decide(loop, ...rpc("WorkflowRpc.runShow", { runId }))).privateRead, undefined, "asked for in their own words");
    // An os-cfg call inside a script is held to the same.
    await afterPage(loop);
    const nested = await loop.toolRegistry._authorizeSandboxOsCfg("t", ["workflow", "run", "show", runId]);
    assert.equal(nested.ok, false);
    assert.match(nested.reason, /your mail/u);
  }
});

test("the list of runs says how such a run ended, not what it read", async () => {
  const { service } = await setUp();
  await service.create(MAIL);
  await approve(service, "morning");
  await service.run("morning");
  const { runs } = await service.runs({});
  assert.equal(runs[0].status, "succeeded");
  assert.doesNotMatch(JSON.stringify(runs), /secret/u);
});

test("the person approves, never the reviewer; the card says what it reads and holds for that version only", async () => {
  for (const [mode, wanted] of [["assisted", "ask"], ["auto", "ask"], ["locked", "deny"]]) {
    const { service, loop } = await setUp({ mode });
    await service.create(MAIL);
    await loop.openTrail("t", { userText: "hello" });
    const { digest } = await service.show("morning");
    const result = await decide(loop, ...rpc("WorkflowRpc.approve", { id: "morning", digest }));
    assert.deepEqual([result.decision, result.source, result.approves], [wanted, "gate", ["mail"]], mode);
    assert.match(result.reason, /reads your mail without asking again/u);
  }
  const { service } = await setUp();
  await service.create(MAIL);
  const { digest } = (await service.show("morning")).workflow;
  assert.equal((await service.approve("morning", { byAssistant: true })).code, "DIGEST_REQUIRED");
  await service.create({ ...MAIL, steps: [...MAIL.steps, { do: "rpc:VoipRpc.getHistory" }] }, { replace: true });
  assert.equal((await service.approve("morning", { byAssistant: true, digest })).code, "WORKFLOW_CHANGED");
  const { ops } = await shared.commands.resolve({ cmd: "workflow approve morning" }, { readRpc: async () => service.show("morning") });
  assert.equal(ops[0].args.params.digest, (await service.show("morning")).workflow.digest, "the command names the version");
});

test("a schedule from before goes on without the private part and says so; by hand it asks", async () => {
  const { service, calls, notifications } = await setUp();
  await service.create({ ...MAIL, schedule: { every: "day", at: "08:00" } });
  const store = await service._store();
  const { private: _kinds, ...before } = await store.get("morning");
  await store.put({ ...before, requiresApproval: false }); // as it was stored until now
  const run = await service.run("morning", { trigger: { kind: "schedule" } });
  assert.equal(run.status, "succeeded", JSON.stringify(run));
  assert.equal(calls.length, 0, "no mail was read");
  assert.deepEqual((await service.runShow(run.runId)).run.steps.mail.result.leftOut, ["mail"]);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].text, /ran without your mail/u);
  assert.equal((await service.run("morning")).code, "APPROVAL_REQUIRED");
  assert.equal((await service.create({ ...MAIL, schedule: { every: "day", at: "08:00" } }, { replace: true })).approved, false, "the next change asks");
  // A new one waits for its approval instead.
  assert.equal((await service.run("morning", { trigger: { kind: "schedule" } })).code, "APPROVAL_REQUIRED");
  await approve(service, "morning");
  assert.equal((await service.run("morning", { trigger: { kind: "schedule" } })).status, "succeeded");
  assert.equal(calls.length, 1);
  await service.destroy();
});

test("a notification such a workflow makes is left out where its mail would be", async () => {
  const { service, loop, notifications } = await setUp();
  await service.create({ ...MAIL, steps: [...MAIL.steps, { notify: "Mail: {{steps.mail.result.items}}" }] });
  await approve(service, "morning");
  await service.run("morning");
  assert.deepEqual(notifications[0].holds, ["mail"]);
  await afterPage(loop);
  const { shown, left } = elevationNeeds.run({ missing: null, threadId: "t" }, () => notificationsFor(notifications, { trailOf: (id) => loop.readsOf(id) }));
  assert.deepEqual([shown.length, left.leftOut], [0, { mail: 1 }]);
});

test("an approval that could not say what the workflow reads is not asked about: a line, a plan, no version or another one", async () => {
  for (const mode of ["assisted", "auto"]) {
    const { service, loop } = await setUp({ mode });
    await service.create(MAIL);
    await service.create(PLAIN);
    await loop.openTrail("t", { userText: "hello" });
    const { digest } = await service.show("morning");
    const refused = async (call, why) => {
      const result = await decide(loop, ...call);
      assert.deepEqual([result.decision, result.source], ["deny", "gate"], JSON.stringify(call));
      assert.match(result.reason, why);
    };
    // A terminal line, however it is written, also for the administrator, and from a script in the sandbox.
    for (const command of ["os-cfg workflow approve morning", "/usr/bin/os-cfg workflow approve morning --json", `os-cfg rpc call WorkflowRpc.approve '{"id":"morning","digest":"${digest}"}'`, "cd /tmp && os-cfg workflow approve morning", "bash -c 'os-cfg workflow approve morning'", "timeout 9 os-cfg workflow approve morning", "for i in 1; do os-cfg workflow approve morning; done", "echo $(os-cfg workflow approve morning)"]) {
      await refused(line(command), /by itself: workflow approve/u);
      await refused(["run_shell_command", { command, unsandboxed: true }], /by itself: workflow approve/u);
    }
    for (const argv of [["workflow", "approve", "morning"], ["rpc", "call", "WorkflowRpc.approve", JSON.stringify({ id: "morning", digest })]]) {
      loop.toolRegistry._approvedOsCfg.set("t", new Map([[argv.join("\u0000"), Infinity]]));
      assert.match((await loop.toolRegistry._authorizeSandboxOsCfg("t", argv)).reason, /by itself: workflow approve/u);
    }
    assert.notEqual((await decide(loop, ...line("os-cfg workflow --help"))).decision, "deny");
    // The version: missing, another one, and of a workflow that isn't there. One that reads nothing private too.
    for (const id of ["morning", "peek"]) {
      await refused(rpc("WorkflowRpc.approve", { id }), /names the version/u);
      await refused(rpc("WorkflowRpc.approve", { id, digest: "0".repeat(64) }), /was changed/u);
    }
    await refused(rpc("WorkflowRpc.approve", { id: "none", digest }), /No workflow "none"/u);
    // Up front, in a plan.
    const args = { items: [{ tool: "os_rpc_call", args: { method: "WorkflowRpc.approve", params: { id: "morning", digest } }, why: "x" }, { tool: "run_shell_command", args: { command: "os-cfg workflow approve morning" }, why: "x" }] };
    const planned = await loop._planRequest({ threadId: "t", messages: [], scope, args, callId: "c" });
    assert.equal(planned.pause, undefined);
    assert.deepEqual(planned.result.notAllowed.map(({ reason }) => /on a card/u.test(reason)), [true, true], JSON.stringify(planned.result));
    assert.equal((await service.show("morning")).approved, false);
  }
});

test("the service takes an approval from the os tool after its card and from the person's own terminal, never from a marked program", async () => {
  const { service, loop } = await setUp();
  const registry = new ServiceRegistry(), context = new RequestContext();
  registry.registerRpc(WorkflowRpc);
  const appServer = { getContextManager: () => context, getService: async (name) => (name === "OsWorkflowService" ? service : null) };
  await registry.initialize(appServer);
  const transport = new EventTransport({ logger: { error() {} } }), router = new RpcRouter({ registry, context, transport, appServer, logger: { error() {} } });
  const connection = (identity = {}) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    return { ws, state: transport.attach(ws, { userId: "unix:1000", appId: "user-session-server", session: {}, permissions: ["*"], page: false, ...identity }) };
  };
  const fresh = async () => { await service.remove("morning"); await service.create(MAIL); return { id: "morning", digest: (await service.show("morning")).workflow.digest }; };
  // A program, as it reaches the session's socket: the mark is its own word, or the kernel's.
  const program = async (identity, mark = {}) => {
    const { ws, state } = connection(identity), params = await fresh();
    await router.handle(state, { v: 1, type: "request", id: "1", method: "WorkflowRpc.approve", params, context: mark });
    return [ws.sent[0].result?.code || ws.sent[0].error?.code || "approved", (await service.show("morning")).workflow.approved ?? (await service.show("morning")).approved, ws.sent[0]];
  };
  for (const actor of ["assistant", "automation"]) for (const [identity, mark] of [[{}, { actor }], [{ actor }, {}]]) {
    const [code, approved, sent] = await program(identity, mark);
    assert.deepEqual([code, approved], ["NOT_FOR_AGENTS", false], JSON.stringify([identity, mark]));
    assert.match(JSON.stringify(sent), /by itself: workflow approve/u);
  }
  assert.deepEqual((await program({})).slice(0, 2), ["approved", true], "the person's own terminal");
  // The os tool calls in the session itself, after the card.
  const within = async (yes) => { const params = await fresh(); return runAsAgent(() => yes(params, () => router.invokeNested(connection({ page: true }).state, "WorkflowRpc.approve", params, {}))); };
  assert.equal((await within((params, call) => withPersonsYes({ method: "WorkflowRpc.approve", params }, call))).ok, true);
  await assert.rejects(within((_params, call) => call()), { code: "NEEDS_PERSON" });
  // A step of a workflow has no card either.
  const digest = (await fresh()).digest;
  for (const cmd of ["rpc:WorkflowRpc.approve", "workflow approve"]) {
    const step = await loop.runUnattended({ threadId: "workflow-run-1", cmd, args: { id: "morning", ...(cmd.startsWith("rpc:") ? { digest } : {}) }, approved: { commands: [cmd], private: ["mail"] }, homeDir: "/home/u" });
    assert.equal(step.code, "NEEDS_PERSON", `${cmd}: ${JSON.stringify(step)}`);
    assert.equal((await service.validate({ name: "x", steps: [{ do: cmd, args: { id: "morning" } }] })).ok, false, cmd);
    assert.equal((await service.show("morning")).workflow.approved ?? (await service.show("morning")).approved, false, cmd);
  }
  for (const cmd of ["workflow  approve", " workflow\tapprove ", "workflow approve morning", "rpc:WorkflowRpc.approve "]) {
    const checked = await service.validate({ name: "x", steps: [{ do: cmd, args: { id: "morning" } }] });
    assert.equal(checked.ok, false, cmd);
    assert.match(JSON.stringify(checked.errors), /approved by the person/u, cmd);
  }
});

test("when what it reads can't be looked up, the card says so", async () => {
  const { service, loop } = await setUp();
  await service.create(MAIL);
  const { digest } = await service.show("morning");
  service.reads = async () => { throw new Error("no store"); };
  const result = await decide(loop, ...rpc("WorkflowRpc.approve", { id: "morning", digest }));
  assert.deepEqual([result.decision, result.source, result.approves], ["ask", "gate", "unknown"]);
  assert.match(result.reason, /could not be looked up/u);
});

test("the yes is for what the card said: another version is refused, and what another workflow now reads is asked about", async () => {
  const card = async (whileOpen) => {
    let calls = 0, digest = null;
    const { service, loop } = await setUp({ chat: async () => (calls++ === 0
      ? { message: { role: "assistant", content: null, tool_calls: [{ id: "c", function: { name: "os_rpc_call", arguments: JSON.stringify({ method: "WorkflowRpc.approve", params: { id: "all", digest } }) } }] } }
      : { message: { role: "assistant", content: "done" } }) });
    await service.create(MAIL);
    await service.create({ id: "all", name: "All", steps: [{ do: "workflow run", args: { id: "morning" } }] });
    ({ digest } = await service.show("all"));
    const said = [], done = [];
    loop._offeredTools = async () => ({ profile: { id: "test", grants: ["*"] }, tools: [], allows: () => true, allowsOperation: () => true });
    loop.toolRegistry.execute = async (_tool, { params }) => { const answer = await service.approve(params.id, { digest: params.digest, byAssistant: true }); done.push(answer.code || answer.approval.private); return answer; };
    let step = await loop.startTurn({ threadId: "t", config: { provider: "x", model: "m", systemPrompt: "" }, history: [], homeDir: "/home/u", onToolActivity() {} }, "approve the workflow all");
    while (step.type === "pendingApproval") {
      said.push([step.approval.permission.approves, /reads your mail/u.test(step.approval.description)]);
      if (said.length === 1) await whileOpen(service);
      assert.ok(said.length < 4, "asked without end");
      step = await loop.resumeApproval(step.approval.id, true, () => {}, {});
    }
    return { said, done };
  };
  assert.deepEqual(await card(async () => {}), { said: [[["mail"], true]], done: [["mail"]] });
  // The workflow itself was replaced: nothing is approved.
  assert.deepEqual(await card((service) => service.create({ id: "all", name: "All", steps: [{ do: "rpc:ChatRpc.getConversations" }] }, { replace: true })), { said: [[["mail"], true]], done: [] });
  // The one it runs was replaced, and reads more: a second card says that.
  assert.deepEqual(await card((service) => service.create({ ...MAIL, steps: [...MAIL.steps, { do: "rpc:ChatRpc.getConversations" }] }, { replace: true })), { said: [[["mail"], true], [["mail", "chats"], true]], done: [["mail", "chats"]] });
});

test("workflows that run each other are looked through once each, and only so many", async () => {
  const { service } = await setUp();
  await service.create(MAIL);
  const store = await service._store();
  const ten = (id) => Array.from({ length: 10 }, () => ({ do: "workflow run", args: { id } }));
  for (const [id, runs] of [["a", "morning"], ["b", "a"], ["c", "b"], ["d", "c"]]) await store.put({ id, name: id, steps: ten(runs) });
  let checked = 0;
  const validate = service._validate.bind(service);
  service._validate = (...args) => { checked += 1; return validate(...args); };
  assert.deepEqual((await service.validate({ name: "top", steps: ten("d") })).private, ["mail"]);
  assert.equal(checked, 6, "itself and the five below");
  for (let i = 0; i < 60; i += 1) await store.put({ id: `w${i}`, name: "w", steps: i ? [{ do: "workflow run", args: { id: `w${i - 1}` } }] : [{ do: "setting:display.scale" }] });
  assert.deepEqual((await service.validate({ name: "short", steps: [{ do: "workflow run", args: { id: "w20" } }] })).private, []);
  assert.deepEqual((await service.validate({ name: "long", steps: [{ do: "workflow run", args: { id: "w59" } }] })).private, [...PRIVATE_KINDS]);
});

const plain = ["validate", "dryRun", "list", "show", "remove", "pause", "resume", "cancel", "runs", "sendToThread", "newThread"];
test("no method that isn't looked up says what a run read, in an answer or in an error", async () => {
  const { service, loop } = await setUp();
  const said = "{{steps.mail.result.items}}";
  await service.create({ ...MAIL, id: "asks", steps: [...MAIL.steps, { id: "ok", ask: `File ${said}?`, options: ["yes", "no"] }] });
  await service.create({ ...MAIL, id: "stops", steps: [...MAIL.steps, { stop: `Read ${said}`, status: "failed" }] });
  await service.create({ ...MAIL, id: "ends", steps: [...MAIL.steps, { stop: `Read ${said}`, status: "succeeded" }] });
  const runs = {};
  for (const id of ["asks", "stops", "ends"]) { await approve(service, id); runs[id] = (await service.run(id)).runId; }
  const store = await service._store();
  const waiting = await store.getRun(runs.asks);
  assert.match(waiting.waiting.question, /secret of/u, "the question holds what was read");
  waiting.waiting.options = ["secret of yes", "secret of no"];
  await store.saveRun(waiting);
  await store.saveRun({ ...waiting, runId: "run-paused", status: "paused", pausedWaiting: waiting.waiting, waiting: null });
  const ids = [...Object.values(runs), "run-paused", "run-none"], workflows = ["asks", "stops", "ends", "none"];
  const calls = {
    validate: workflows.map((id) => [id]), dryRun: workflows.map((id) => [id, {}]), list: [[]], show: workflows.map((id) => [id]),
    resume: ids.flatMap((id) => [[id, {}], [id, { answer: "maybe" }]]), runs: [[{}], [{ active: true }], ...workflows.map((workflowId) => [{ workflowId }])],
    sendToThread: [[{ threadId: "none", text: "x" }], [{ title: "none", text: "x" }]], newThread: [[{ title: "x", agenda: "x" }]],
    pause: ids.map((id) => [id]), remove: workflows.map((id) => [id]), cancel: ids.map((id) => [id]),
  };
  assert.deepEqual(Object.keys(calls).sort(), [...plain].sort());
  const codes = new Set();
  for (const [method, inputs] of Object.entries(calls)) for (const input of inputs) {
    const answer = await service[method](...input).catch((error) => ({ code: "THROWN", error: `${error.code} ${error.message}` }));
    codes.add(`${method} ${answer.code || "ok"}`);
    assert.doesNotMatch(JSON.stringify(answer), /secret of/u, `${method} ${JSON.stringify(input)}`);
  }
  for (const seen of ["resume ANSWER_REQUIRED", "resume BAD_ANSWER", "resume NOT_PAUSED", "pause NOT_ALLOWED", "remove RUNS_ACTIVE", "runs ok"]) assert.ok(codes.has(seen), `${seen}: ${[...codes]}`);
  // The question is in the run itself, and that is looked up.
  assert.match(JSON.stringify(await service.runShow(runs.asks)), /secret of/u);
  await afterPage(loop);
  assert.equal((await decide(loop, ...rpc("WorkflowRpc.runShow", { runId: runs.asks }))).privateRead.kind, "mail");
});

test("every method of WorkflowRpc that answers with a run's or a workflow's steps is looked up", () => {
  // The answers of the others: names, states and times (`runs`: see above), or whether it was done.
  assert.deepEqual(sources.rpc.methods.map((m) => m.id).filter((id) => id.startsWith("WorkflowRpc.")).sort(), [...plain.map((name) => `WorkflowRpc.${name}`), ...HOLDING].sort(), "a new method says here which it is");
});

test("a script with a line that carries the person's own yes is refused when it is saved; one known only later, when it runs", async () => {
  const { service } = await setUp();
  const errors = async (script) => (await service.validate({ name: "x", steps: [{ id: "s", script }] })).errors.map(({ code, at }) => [code, at]);
  for (const script of ["os-cfg create publish app-x", "cd /tmp && os-cfg app store install a.b.c", "os-cfg rpc call WorkflowRpc.approve '{}'", "bash -c 'os-cfg workflow approve morning'"]) assert.deepEqual(await errors(script), [["ASKS_PERSON", "steps[0].script"]], script);
  const refused = await service.create({ id: "sale", name: "Sale", steps: [{ id: "s", script: "os-cfg create publish app-x" }] }).then((made) => made, (error) => error);
  assert.match(JSON.stringify([refused, refused.message, refused.errors]), /Nobody can give the person's yes in a script/u);
  assert.equal((await service.show("sale").catch(() => null))?.workflow ?? null, null, "not saved");
  for (const script of ["os-cfg create publish --help", "os-cfg workflow list", "echo done", 'os-cfg $WHAT app-x', '$(cat line)']) assert.deepEqual(await errors(script), [], script);
});
