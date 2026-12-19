// b2 on default (2026-12-11): "Add three action items for the launch under my line." paused on the Office append's
// approval; the card was approved and the reply ("Added an Action items heading with three launch tasks ...") was
// said, but it was stored without the call's voiceSessionId. The call's next turn reads only the call's messages, so
// it never saw the reply and said "I also haven't added the three launch action items yet."
import { test } from "node:test";
import assert from "node:assert/strict";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

async function service(pending) {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  const appended = [];
  const store = { append: async (threadId, messages) => { appended.push(...messages); }, incrementUnread: async () => {} };
  svc.toolLoop = {
    pendingApprovals: new Map([["ap-1", pending]]),
    resumeApproval: async () => ({ type: "message", message: { role: "assistant", content: "Added three action items under your line." } }),
  };
  svc._voiceEngineFor = async () => null;
  svc.getAgentConfig = async () => ({ crossConversationMemory: false });
  svc._storeForCurrentUser = () => store;
  svc._traceTurn = () => {};
  svc._compactAfterTurn = () => {};
  svc._activeControllers = new Map();
  svc.permissionService = null;
  return { svc, appended, store };
}

test("a spoken turn resumed after its approval stores its reply in the call that asked", async () => {
  const { svc, appended, store } = await service({ threadId: "avatar-live", config: {}, voice: { sessionId: "vs_call" } });
  await svc._resumeToolApprovalNow("avatar-live", "ap-1", true, {});
  assert.equal(appended.length, 1);
  assert.equal(appended[0].isVoice, true);
  assert.equal(appended[0].voiceSessionId, "vs_call");
  // and the call's next turn sees it
  svc._memoryAllowed = async () => false;
  const history = [
    { role: "user", content: "Add three action items for the launch under my line.", isVoice: true, voiceSessionId: "vs_call" },
    appended[0],
  ];
  const view = await svc._voiceCallHistory(store, "avatar-live", history, "vs_call", { config: {} });
  assert.ok(view.some((m) => m.role === "assistant" && /Added three action items/u.test(m.content)));
});

test("a typed turn resumed after its approval stays a typed reply", async () => {
  const { svc, appended } = await service({ threadId: "t1", config: {}, voice: null });
  await svc._resumeToolApprovalNow("t1", "ap-1", true, {});
  assert.equal(appended[0].isVoice, undefined);
  assert.equal(appended[0].voiceSessionId, undefined);
});

test("the paused turn keeps the call it belongs to, whatever later turns do to the thread's scope", async () => {
  const { AgentToolLoop } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const loop = Object.create(AgentToolLoop.prototype);
  loop.pendingApprovals = new Map();
  loop.log = quiet;
  loop._plainDescription = async (_n, _a, d) => d;
  loop._approvalTiming = () => null;
  loop.toolRegistry = { auditArgs: (_n, a) => a };
  loop._rememberOffer = () => {};
  const scope = { threadId: "avatar-live", voiceMode: true, voiceSessionId: "vs_call" };
  const out = await loop._pauseForApproval({ threadId: "avatar-live", config: {}, messages: [], toolCallId: "c1", toolName: "os_semantic_ui", args: {}, scope, iteration: 1, maxIterations: 12, toolActivity: [], description: "Append text" });
  scope.voiceMode = false; scope.voiceSessionId = null; // a typed turn on the same thread
  const rec = [...loop.pendingApprovals.values()][0];
  assert.ok(out);
  assert.deepEqual(rec.voice, { sessionId: "vs_call" });
});
