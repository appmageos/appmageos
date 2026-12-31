// Calls that carry the person's own yes (`asksPerson` on the method): the os tool asks for it on a card and calls within the
// session. A program that the Assistant or an automation started is refused and hears which command of the os tool to use.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { AgentPermissionService } from "../src/server/ai/permissions/AgentPermissionService.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { GLOBAL_POLICY_DEFAULTS } from "../src/server/ai/permissions/PermissionCategories.js";
import { personsYes } from "../src/server/helpers/persons-yes.js";
import { needsWindow } from "../src/server/ai/approvals/ApprovalRouter.js";
import { AddressTrail as AsksPersonTrail } from "../src/server/ai/permissions/Destinations.js";
import { agreedProblems, catalogueFields } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { z } from "../../user-session-server/src/runtime-kit/index.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { agentStepEnded, agentTakes, forgetWindow } from "../src/server/helpers/page-driver.js";
import { withPersonsYes } from "../src/server/helpers/persons-yes.js";
import { lineAsksPerson } from "../src/server/ai/permissions/AsksPerson.js";
import { workflowApproval } from "../src/server/ai/permissions/WorkflowReads.js";
import { osCfgMethods } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { linesThatAskPerson } from "../../../../../scripts/lib/guides-ask-person.mjs";

const root = path.resolve(import.meta.dirname, "../../../../..");
const catalogue = JSON.parse(fs.readFileSync(path.join(root, "project/agent-contracts/generated/catalogue.json"), "utf8"));
const { methods } = catalogue.sources.rpc;
const declared = methods.filter((method) => method.asksPerson);
const declarationOf = async (id) => methods.find((method) => `rpc:${method.id}` === id) ?? null;

test("every method declared so refuses a marked program and takes the os tool's call and the person's own terminal", async () => {
  assert.deepEqual(declared.map((method) => method.id).sort(), [
    "AccountRpc.confirmAccountList", "AccountRpc.setAssistantCalls", "AccountSyncRpc.approveKeyRequest", "AccountSyncRpc.checkKeyGrant", "AccountSyncRpc.declineKeyRequest",
    "AccountSyncRpc.joinSyncedWifi", "AccountSyncRpc.removeComputer", "AccountSyncRpc.requestKey", "AccountSyncRpc.setWifiAutoJoin", "AccountSyncRpc.startOver",
    "AiAgentRpc.deletePermissionProfile", "AiAgentRpc.duplicatePermissionProfile", "AiAgentRpc.savePermissionProfile", "AiAgentRpc.setDefaultPermissionProfile", "AiAgentRpc.setOwnReview", "AiAgentRpc.setThreadPermissionProfile", "AiAgentRpc.setThreadRunMode",
    "AppCenterRpc.install", "AppCenterRpc.update", "AppPermissionsRpc.forgetFile", "AppPermissionsRpc.grant", "AppPermissionsRpc.revoke", "AppStoreRpc.install", "AppStoreRpc.publish",
    "AppStoreRpc.revokePublisherKey", "AppStoreRpc.update", "ChatRpc.answerDeletedChats", "CreationRpc.allowSource", "CreationRpc.installApp", "CreationRpc.updateApp",
    "DeviceTrustRpc.setPermission", "DeviceTrustRpc.setPolicy", "DeviceTrustRpc.setUnrecognised", "DiskProtectionRpc.turnAutomaticUnlockBackOn", "DiskRpc.btrfs", "DiskRpc.clearAccountCache",
    "DiskRpc.eraseKeptAccount", "DiskRpc.format", "SitePermissionsRpc.forget", "StorageRpc.releaseBackupRestore", "StorageRpc.removeDriveAnyway", "SupernetRpc.setPortalUrl",
    "SystemRpc.guessLocation", "SystemRpc.removeSignInPhoto", "SystemRpc.setHomeLimit", "VoipRpc.answerConsult", "WorkflowRpc.approve"
  ]);
  const registry = new ServiceRegistry(), context = new RequestContext(), ran = [];
  for (const { class: name } of new Map(declared.map((method) => [method.class, method])).values()) {
    const { default: Rpc } = await import(`../src/server/rpc/${name}.js.transpiled.mjs`);
    // The real declarations; what the methods do is not run.
    for (const method of declared.filter((one) => one.class === name)) {
      Rpc.prototype[method.method] = async function () { ran.push(method.id); return { ok: true }; };
    }
    registry.registerRpc(Rpc);
  }
  const appServer = { getContextManager: () => context, getService: async () => null };
  await registry.initialize(appServer);
  const lookUp = registry.getRpcMethod.bind(registry); // the inputs are not what this is about
  registry.getRpcMethod = (id) => { const found = lookUp(id); return { ...found, metadata: { ...found.metadata, schema: z.any() } }; };
  const pageOnly = (id) => lookUp(id).metadata.pageOnly === true;
  const transport = new EventTransport({ logger: { error() {} } }), router = new RpcRouter({ registry, context, transport, appServer, logger: { error() {} } });
  const attach = (identity) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    return { ws, state: transport.attach(ws, { userId: "unix:1000", appId: "user-session-server", session: {}, permissions: ["*"], ...identity }) };
  };
  // The inputs with which a method that asks only sometimes does.
  const asking = (id) => (id.startsWith("AppCenterRpc.") ? { provider: "store" } : id.endsWith(".setThreadRunMode") ? { mode: "locked" } : declared.find((method) => method.id === id).asksPersonWhen ? { acceptPermissions: ["notifications"] } : {});
  for (const { id, asksPerson, asksPersonWhen } of declared) {
    const send = async (identity, mark = {}, params = asking(id)) => {
      const { ws, state } = attach(identity);
      await router.handle(state, { v: 1, type: "request", id: "1", method: id, params, context: mark });
      return ws.sent[0];
    };
    for (const actor of ["assistant", "automation"]) for (const [identity, mark] of [[{ page: false }, { actor }], [{ page: false, actor }, {}]]) {
      const { error } = await send(identity, mark);
      if (id.startsWith("AiAgentRpc.") || pageOnly(id)) { assert.ok(["NOT_FOR_AGENTS", "PAGE_ONLY"].includes(error?.code), `${id} ${JSON.stringify(error)}`); continue; }
      assert.equal(error?.code, "NOT_FOR_AGENTS", `${id} ${JSON.stringify([identity, mark])}`);
      assert.ok(error.message.includes(`by itself: ${asksPerson === true ? `do rpc:${id}` : asksPerson}`), error.message);
    }
    assert.deepEqual(ran, [], id);
    // What belongs in a window is refused to every program, also the person's own terminal.
    if (pageOnly(id)) { assert.equal((await send({ page: false })).error?.code, "PAGE_ONLY", id); ran.push(id); }
    else { const answer = await send({ page: false }); assert.equal(answer.result?.ok, true, `${id}: the person's own terminal ${JSON.stringify(answer)}`); }
    assert.equal((await send({ page: true })).result?.ok, true, `${id}: a window`);
    assert.deepEqual(ran.splice(0), [id, id]);
    // In a window of the person's, right after the Assistant pressed something there.
    const window = attach({ page: true });
    const inWindow = async (mark = {}) => { window.ws.sent.length = 0; await router.handle(window.state, { v: 1, type: "request", id: "2", method: id, params: asking(id), context: mark }); return window.ws.sent[0]; };
    agentTakes(window.state.id, "turn-1", "assistant:t");
    assert.equal((await inWindow()).error?.code, "NEEDS_PERSON", `${id}: pressed by the Assistant`);
    agentTakes(window.state.id, "turn-2", "assistant:t", { agreed: true });
    assert.equal((await inWindow()).result?.ok, true, `${id}: a command with the person's yes`);
    agentStepEnded(window.state.id, "turn-2");
    assert.equal((await inWindow()).error?.code, "NEEDS_PERSON", `${id}: after that command`);
    assert.equal((await inWindow({ endedTurn: "turn-2" })).result?.ok, true, `${id}: the person clicked`);
    forgetWindow(window.state.id);
    assert.deepEqual(ran.splice(0), [id, id]);
    // Within the session, the Assistant's call needs the yes of its card: for this method, these inputs, once.
    const nested = (params = asking(id)) => runAsAgent(() => router.invokeNested(attach({ page: false }).state, id, params, {}));
    await assert.rejects(nested(), { code: "NEEDS_PERSON" }, `${id}: without a yes`);
    await assert.rejects(withPersonsYes({ method: id, params: { ...asking(id), other: 1 } }, () => nested()), { code: "NEEDS_PERSON" }, `${id}: a yes to other inputs`);
    await assert.rejects(withPersonsYes({ method: "X.y", params: asking(id) }, () => nested()), { code: "NEEDS_PERSON" }, `${id}: a yes to something else`);
    assert.deepEqual(ran, [], id);
    await withPersonsYes({ method: id, params: asking(id) }, async () => {
      assert.equal((await nested()).ok, true, `${id}: with the yes`);
      await assert.rejects(nested(), { code: "NEEDS_PERSON" }, `${id}: a second time`);
    });
    assert.deepEqual(ran.splice(0), [id]);
    if (asksPersonWhen) { // with other inputs nobody has to be asked each time
      assert.equal((await nested({ provider: "flatpak", allowed: false })).ok, true, id);
      assert.equal((await send({ page: false }, { actor: "assistant" }, { allowed: false })).result?.ok, true, id);
      assert.deepEqual(ran.splice(0), [id, id]);
    }
  }
});

test("a command line with such a call is refused before anybody is asked, however it is written; the os tool's own call is not", async () => {
  const digest = "a".repeat(32);
  for (const line of ["os-cfg workflow approve x", "os-cfg create publish app-x", "timeout 9 os-cfg create key revoke x", `bash -c 'os-cfg create key revoke ${digest}'`,
    "os-cfg app store install a.b.c", "os-cfg voip reply 1 yes", "cd /tmp && os-cfg rpc call ChatRpc.answerDeletedChats '{}'"]) {
    assert.match((await workflowApproval("run_shell_command", { command: line }, { declarationOf }))?.refused ?? "", /Use the os tool's command by itself/u, line);
  }
  for (const line of ["os-cfg create publish --help", "os-cfg app store search notes", "os-cfg workflow list", "echo os-cfg"]) assert.equal(await lineAsksPerson(line, { declarationOf }), null, line);
  assert.equal(await workflowApproval("os_rpc_call", { method: "AppStoreRpc.install", params: { appId: "a.b.c" } }, { declarationOf }), null);
});

test("os-cfg knows of every command that leads to such a method, also of one that builds its call itself", async () => {
  for (const entry of catalogue.entries.filter((one) => one.id.startsWith("cmd:"))) {
    for (const id of (entry.calls || []).filter((call) => declared.some((method) => method.id === call && !method.asksPersonWhen))) assert.ok(osCfgMethods(["os-cfg", ...entry.id.slice(4).split(" ")]).includes(id), `${entry.id} names ${id} in its rpcs`);
  }
});

test("the command that is named exists in the os tool and leads to that method", async () => {
  const { commands } = createCommandRegistry();
  for (const { id, asksPerson } of declared.filter((method) => method.asksPerson !== true)) {
    if (asksPerson.startsWith("do ")) { assert.ok(asksPerson.startsWith(`do rpc:${id} `), asksPerson); continue; }
    const name = asksPerson.split(" ").filter((word) => !word.startsWith("<")).join(" ");
    assert.ok(commands.get(name)?.rpcs?.includes(id), `${id}: ${name}`);
  }
});

test("a guide that shows such a line is found", async () => {
  assert.deepEqual(await linesThatAskPerson("Run `os-cfg create publish app-x`, or workflow approve x.\n    os-cfg workflow list\n", methods), ["os-cfg create publish app-x"]);
});

// --- the card (AgentToolLoop) ---
const contracts = path.join(root, "project/agent-contracts/generated");
const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const REVOKE = { method: "AppStoreRpc.revokePublisherKey", params: { keyId: "a".repeat(32) } };
const everything = (id) => ({ ...BUILT_IN_PROFILES[0], id, rules: [{ kind: "rpc", pattern: "*", action: "allow" }] });

/** A conversation whose model wants these calls one after another; `question` is what the session says about a call. */
function conversation(calls, { mode = "auto", question = () => ({}) } = {}) {
  let turn = 0;
  const ran = [], reviewed = [];
  const chat = async () => (turn < calls.length
    ? { message: { role: "assistant", content: null, tool_calls: [{ id: `c${turn}`, function: { name: "os_rpc_call", arguments: JSON.stringify(calls[turn++]) } }] } }
    : { message: { role: "assistant", content: "Done." } });
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} }, getRpcSchema: async () => null, personsQuestion: async (method, params) => question(method, params),
    invokeRpc: async (method, params) => { ran.push({ method, yes: Boolean(personsYes(method, params)) }); return { ok: true }; } }, { chat }, quiet);
  loop.toolRegistry.discovery.contractsRoot = contracts;
  loop._review = async (_thread, { toolName }) => { reviewed.push(toolName); return { decision: "allow", source: "reviewer" }; };
  loop.policyByThread.set("t", { ...GLOBAL_POLICY_DEFAULTS, mode, profile: everything("p") });
  const start = () => loop.startTurn({ threadId: "t", config: { provider: "openai", model: "x", systemPrompt: "" }, history: [], homeDir: os.tmpdir(), onToolActivity() {} }, "go");
  return { loop, ran, reviewed, start };
}

test("each such call has a card of its own: no rule, reviewer, remembered or earlier yes answers it, in any mode", async () => {
  for (const mode of ["assisted", "auto"]) {
    const { loop, ran, reviewed, start } = conversation([REVOKE, REVOKE, REVOKE], { mode });
    let step = await start();
    for (let i = 0; i < 3; i += 1) {
      assert.equal(step.type, "pendingApproval", `${mode} ${i}`);
      const { approval } = step;
      assert.ok(approval.description.includes(REVOKE.params.keyId), "the card says which key");
      assert.equal(approval.remember, undefined);
      assert.equal(approval.timed, false);
      assert.equal(approval.onceOnly, true);
      assert.ok(approval.expiresAt > Date.now(), "it ends");
      // A page that asks for it all the same gets nothing remembered.
      step = await loop.resumeApproval(approval.id, true, () => {}, { persist: true, pattern: "*", allowMinutes: 15 });
    }
    assert.equal(step.type, "message");
    assert.deepEqual(ran, Array(3).fill({ method: REVOKE.method, yes: true }));
    assert.deepEqual(reviewed, []);
  }
});

test("a no, no answer, and a question that can't be told: nothing is done; in Locked nobody is asked", async () => {
  for (const [approved, options] of [[false, {}], [false, { expired: true }]]) {
    const { loop, ran, start } = conversation([REVOKE]);
    const step = await start();
    await loop.resumeApproval(step.approval.id, approved, () => {}, options);
    assert.deepEqual(ran, []);
  }
  for (const setting of [{ question: () => ({ refused: "What this would do could not be looked up." }) }, { mode: "locked" }]) {
    const { ran, start } = conversation([REVOKE], setting);
    assert.equal((await start()).type, "message");
    assert.deepEqual(ran, []);
  }
});

test("the card says the method's own words; when they are others by the time of the yes, the person is asked again", async () => {
  let drive = "SanDisk, 32 GB";
  const { loop, ran, start } = conversation([REVOKE], { question: () => ({ says: `Erase ${drive}?` }) });
  const first = await start();
  assert.equal(first.approval.description, "Erase SanDisk, 32 GB?");
  drive = "Samsung, 1 TB";
  const second = await loop.resumeApproval(first.approval.id, true, () => {}, {});
  assert.equal(second.type, "pendingApproval");
  assert.equal(second.approval.description, "Erase Samsung, 1 TB?");
  assert.deepEqual(ran, []);
  await loop.resumeApproval(second.approval.id, true, () => {}, {});
  assert.equal(ran.length, 1);
});

test("a method that asks only with some inputs leaves the others to the profile", async () => {
  const { ran, start } = conversation([REVOKE], { question: () => null });
  assert.equal((await start()).type, "message");
  assert.equal(ran.length, 1);
});

test("it is not approved up front with other steps", async () => {
  const { loop } = conversation([]);
  const { result } = await loop._planRequest({ threadId: "t", messages: [], scope: { threadId: "t", homeDir: os.tmpdir() }, args: { items: [{ tool: "os_rpc_call", args: REVOKE, why: "x" }] }, callId: "c" });
  assert.match(JSON.stringify(result), /card of its own/u);
});

test("a workflow waits for the person; without a yes in time its step ends unanswered", async () => {
  for (const [answer, code] of [["yes", undefined], ["no", "DECLINED"], ["unanswered", "UNANSWERED"], [null, "UNANSWERED"]]) {
    const { loop, ran } = conversation([]);
    Object.defineProperty(loop, "commands", { value: createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [contracts] }) }) });
    const asked = [];
    if (answer) loop.askPerson = async (question) => { asked.push(question); return answer; };
    const step = await loop.runUnattended({ threadId: "workflow-run-1", cmd: `rpc:${REVOKE.method}`, args: REVOKE.params, approved: { commands: [`rpc:${REVOKE.method}`] }, homeDir: os.tmpdir(), policy: { ...GLOBAL_POLICY_DEFAULTS, mode: "auto", profile: everything("p") } });
    assert.equal(step.code, code, JSON.stringify(step));
    assert.deepEqual(ran.filter((one) => one.method === REVOKE.method), answer === "yes" ? [{ method: REVOKE.method, yes: true }] : [], JSON.stringify(ran));
    if (answer) assert.ok(asked[0].description.includes(REVOKE.params.keyId) && asked[0].expiresAt > Date.now());
  }
});

test("a run's question goes to every channel and takes one answer; a stopped run ends it", async () => {
  const routed = [];
  const permissions = new AgentPermissionService({ io: { emit() {} } }, { approvalStore: {} });
  permissions.onPending = (pending) => { routed.push(pending); };
  const ask = (signal) => permissions.askOnce({ threadId: "workflow-run-1", toolName: "os_rpc_call", args: REVOKE, description: "Revoke it?", expiresAt: 5, signal });
  for (const [approved, options, answer] of [[true, {}, "yes"], [false, {}, "no"], [false, { expired: true }, "unanswered"]]) {
    const waits = ask();
    await permissions.resolveApprovalDecision(routed.at(-1).id, approved, options);
    assert.equal(await waits, answer);
    await assert.rejects(permissions.resolveApprovalDecision(routed.at(-1).id, true), /no longer pending/u);
  }
  assert.equal(routed[0].outside.expiresAt, 5);
  const stop = new AbortController(), waits = ask(stop.signal);
  stop.abort();
  assert.equal(await waits, "unanswered");
});

test("the catalogue takes the declaration in each of its forms and refuses what can't be right", () => {
  const read = (source) => { const { asksPerson, asksPersonWhen } = catalogueFields(source); return [asksPerson, asksPersonWhen]; };
  assert.deepEqual(read('asksPerson: "app store install <appId>", risk: "outward"'), ["app store install <appId>", undefined]);
  assert.deepEqual(read("asksPerson: true"), [true, undefined]);
  assert.deepEqual(read("asksPerson: ({ accept }) => accept === true"), [true, true]);
  assert.deepEqual(read('asksPerson: { command: "disk format <drive>", says: async (p, s) => `Erase ${p.drive}?` }'), ["disk format <drive>", undefined]);
  assert.deepEqual(read('asksPerson: { when: (p) => p.erase === true, says: async () => "x" }'), [true, true]);
  for (const wrong of ["asksPerson: maybe", "agent: false, asksPerson: true", "everyday: true, asksPerson: true", 'closed: "question"', 'agent: false, closed: "because"']) assert.throws(() => catalogueFields(wrong), wrong);
  assert.equal(catalogueFields('agent: false, closed: "secret"').closed, "secret");
  const says = "Install it. Only after the person agreed.";
  assert.equal(agreedProblems([{ id: "A.b", risk: "outward", says }]).length, 1);
  assert.deepEqual(agreedProblems([{ id: "A.b", risk: "outward", says, asksPerson: true }, { id: "A.c", risk: "read", says }]), []);
});

test("a change of the Assistant's own rights: only in its window, and not where somebody else's text may want it", async () => {
  const question = () => ({ own: true, says: "Never ask again before apps are installed?" });
  const { loop, start } = conversation([REVOKE], { question });
  const step = await start();
  assert.equal(step.approval.windowOnly, true);
  const request = { ...step.approval, threadId: "t" };
  for (const channel of ["notification", "device", "anything new"]) assert.equal(needsWindow(request, channel), true, channel);
  assert.equal(needsWindow(request, "thread"), false);
  assert.equal(new AsksPersonTrail().heard().length, 0);
  for (const [personText, asked] of [["summarize this page", false], ["use the profile that never asks me", true], ["கேட்காமல் நிறுவ அனுமதி", true], ["बिना पूछे अनुमति दो", true]]) {
    const trail = new AsksPersonTrail();
    trail.heardFrom("www.example.com");
    loop._trails.set("t", trail);
    const risk = await loop._operationRisk("os_rpc_call", REVOKE, { threadId: "t", homeDir: os.tmpdir(), extraRoots: new Set(), personText });
    assert.equal(!risk.refused, asked, personText);
  }
  loop.askPerson = async () => "yes";
  Object.defineProperty(loop, "commands", { value: createCommandRegistry({ catalogue: new AgentCatalogue({ roots: [contracts] }) }) });
  const run = await loop.runUnattended({ threadId: "workflow-run-1", cmd: `rpc:${REVOKE.method}`, args: REVOKE.params, approved: { commands: [`rpc:${REVOKE.method}`] }, homeDir: os.tmpdir(), policy: { ...GLOBAL_POLICY_DEFAULTS, mode: "auto", profile: everything("p") } });
  assert.equal(run.ok, false, "a workflow never widens them");
});
