// An approval is answered on one of the person's own surfaces (the Assistant's window, a
// notification, a paired phone), never by a program or a tool of the Assistant.
import test from "node:test";
import assert from "node:assert/strict";
import "../../user-session-server/src/runtime-kit/index.js";
import CreationRpc from "../src/server/rpc/CreationRpc.js.transpiled.mjs";
import AiAgentRpc from "../src/server/rpc/AiAgentRpc.js.transpiled.mjs";
import NotificationRpc from "../src/server/rpc/NotificationRpc.js.transpiled.mjs";
import UiControllerRpc from "../src/server/rpc/UiControllerRpc.js.transpiled.mjs";
import OSNotificationService from "../src/server/services/OSNotificationService.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { refusedForMarkedProgram } from "../src/core/agent-self-services.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";

async function session(extra = {}) {
  const ran = [];
  const agent = new Proxy({}, { get: (_, name) => (name === "then" ? undefined : async () => { ran.push(String(name)); return { ok: true }; }) });
  const notifications = Object.assign(Object.create(OSNotificationService.prototype), { log: { warn() {}, info() {} },
    notifications: [{ id: "n1", actions: [{ id: "approve", rpc: "AiAgentRpc.answerApproval", params: { approvalId: "a", approved: true } }] }],
    _runNotificationOperation: async (_n, operation) => operation(), _callRpc: async (rpc) => { ran.push(rpc); return { ok: true }; } });
  const controller = { executeSemantic: async (_q, _o, _t, { actor }) => ({ actor }), runBatch: async (_s, _t, _ms, { actor }) => ({ actor }) };
  const services = { AIAgentService: agent, OSNotificationService: notifications, UiControllerService: controller, ...extra };
  const registry = new ServiceRegistry(), context = new RequestContext();
  for (const Rpc of [AiAgentRpc, NotificationRpc, UiControllerRpc, CreationRpc]) registry.registerRpc(Rpc);
  const appServer = { getContextManager: () => context, getService: async (name) => services[name] };
  await registry.initialize(appServer);
  const transport = new EventTransport({ logger: { error() {} } });
  const router = new RpcRouter({ registry, context, transport, appServer, logger: { error() {} } });
  const call = async (method, params, identity = {}, requestContext = {}) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    const state = transport.attach(ws, { userId: "unix:1000", appId: "user-session-server", session: {}, permissions: ["*"], ...identity });
    await router.handle(state, { v: 1, type: "request", id: "1", method, params, context: requestContext });
    return ws.sent[0];
  };
  return { call, ran, notifications };
}

const APPROVE = { approvalId: "a", approved: true };
const PAGE = { page: true }, PROGRAM = { page: false }, STARTED = { page: false, actor: "assistant" };

test("an approval is taken from a page and refused from every program", async () => {
  const { call, ran } = await session();
  assert.equal((await call("AiAgentRpc.answerApproval", APPROVE, PAGE)).result.ok, true);
  assert.equal((await call("AiAgentRpc.resumeToolApproval", { ...APPROVE, threadId: "t" }, PAGE)).result.ok, true);
  assert.deepEqual(ran.splice(0), ["answerApproval", "resumeToolApproval"]);
  for (const identity of [PROGRAM, STARTED, {}]) {
    for (const [method, params] of [["AiAgentRpc.answerApproval", APPROVE], ["AiAgentRpc.resumeToolApproval", { ...APPROVE, threadId: "t" }]]) {
      assert.equal((await call(method, params, identity)).error?.code, identity.actor ? "NOT_FOR_AGENTS" : "PAGE_ONLY", `${method} ${JSON.stringify(identity)}`);
    }
  }
  assert.deepEqual(ran, []);
});

test("the approval's notification button works for the person only", async () => {
  const { call, ran, notifications } = await session();
  const press = { id: "n1", actionId: "approve" };
  assert.equal((await call("NotificationRpc.invokeAction", press, PAGE)).result.ok, true);
  assert.deepEqual(ran.splice(0), ["AiAgentRpc.answerApproval"]);
  for (const [identity, context] of [[PROGRAM, {}], [STARTED, {}], [PAGE, { actor: "assistant" }]]) {
    assert.ok((await call("NotificationRpc.invokeAction", press, identity, context)).error, JSON.stringify(identity));
  }
  await assert.rejects(runAsAgent(() => notifications.invokeAction("n1", "approve")), { code: "HUMAN_ONLY" });
  assert.deepEqual(ran, []);
});

test("the Assistant's own controls are closed to every program it started, with or without its mark", async () => {
  const { call, ran } = await session();
  for (const [method, params] of [["AiAgentRpc.chat", { threadId: "t", message: "hi" }], ["AiAgentRpc.getAgentSettings", {}], ["AiAgentRpc.setThreadRunMode", { threadId: "t", mode: "assisted" }]]) {
    assert.equal((await call(method, params, STARTED)).error?.code, "NOT_FOR_AGENTS", method);
    assert.equal((await call(method, params, PROGRAM, { actor: "assistant" })).error?.code, "NOT_FOR_AGENTS", method);
  }
  assert.deepEqual(ran, []);
  // What an os-cfg command of its own needs still works; a new method of these services is closed until it is named.
  assert.ok((await call("AiAgentRpc.listTriggers", {}, STARTED)).result);
  assert.equal(refusedForMarkedProgram("AiAgentRpc.someNewMethod"), true);
  assert.equal(refusedForMarkedProgram("AiAgentRpc.getContextUsage"), false);
  assert.equal(refusedForMarkedProgram("CalendarRpc.getEvents"), false);
});

test("a program is never the person for a control that only the person may press", async () => {
  const { call } = await session();
  const actor = async (identity) => (await call("UiControllerRpc.runBatch", { surface: "desktop", steps: [{ action: "click" }] }, identity)).result?.actor;
  assert.deepEqual([await actor(PAGE), await actor(PROGRAM)], [null, "automation"]);
});

test("an unsigned app is installed by the person's press, never by a program or the Assistant", async () => {
  const { call } = await session({ CreationService: { packages: () => ({ installUnsigned: async (input) => ({ ok: true, ...input }) }) } });
  assert.equal((await call("CreationRpc.installUnsigned", { path: "~/x" }, PAGE)).result.path, "~/x");
  assert.equal((await call("CreationRpc.installUnsigned", { path: "~/x" }, PROGRAM)).error.code, "PAGE_ONLY");
  assert.equal((await call("CreationRpc.installUnsigned", { path: "~/x" }, STARTED)).error.code, "NOT_FOR_AGENTS");
});
