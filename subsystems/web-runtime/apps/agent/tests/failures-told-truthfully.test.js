// What didn't work never looks done, and what waits for the person stays on screen.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";
import { AssistantVoiceSession } from "../src/client/components/voiceSession.js";
import { AssistantVoiceOverlay } from "../src/client/components/AssistantVoiceOverlay.js";

const RAW = "org.freedesktop.DBus.Error.NoReply: did not receive a reply";
const broken = (...methods) => (method) => { if (methods.includes(method)) throw new Error(RAW); return undefined; };
async function window(server, run) { const w = await openAgent({ server }); try { await run(w); } finally { w.close(); } }

test("an answer to a request that didn't arrive brings the request back", () => window(broken("AiAgentRpc.resumeToolApproval"), async (w) => {
  const approval = { id: "a1", toolName: "run_command", description: "Restart the printer service", args: {} };
  w.app.pendingApproval = approval;
  await w.app.resolveApproval(approval, true);
  assert.equal(w.app.pendingApproval?.id, "a1");
  assert.deepEqual(w.notices, ["That didn't work."]);
  assert.equal(w.app.messages.some((m) => m.error || m.pending), false, "no reply says that a message was lost");
}));

test("sub-agents that can't be read again keep their waiting request on screen", async () => {
  let works = true;
  await window((method) => {
    if (method === "AiAgentRpc.listSubAgents" && !works) throw new Error(RAW);
    if (method === "AiAgentRpc.listApprovalRequests") return [{ id: "r1", rootThreadId: w0(), description: "Delete the folder" }];
    return undefined;
  }, async (w) => {
    thread = w.app.threadId;
    await w.app.subAgentsPanel.refresh();
    assert.equal(w.app.subAgentsPanel.approvals.length, 1);
    works = false;
    await w.app.subAgentsPanel.refresh();
    assert.equal(w.app.subAgentsPanel.approvals.length, 1);
  });
});
let thread = null;
const w0 = () => thread;

test("the system's own words never reach the person", () => window(broken("AiAgentRpc.compactThread", "AiAgentRpc.interruptTool", "AiAgentRpc.setThreadRunMode"), async (w) => {
  await w.app.modelBar.compact();
  w.app.runningStep.button.click();
  await settle();
  w.app.controlBox.state.permission = { mode: "assisted" };
  await w.app.controlBox.setMode("locked");
  assert.deepEqual(w.notices, ["Could not compact the conversation", "That didn't work.", "That did not work"]);
}));

test("the Assistant's view names what could not be loaded and why it can't answer", () => window((method) => {
  if (method === "AiAgentRpc.getHistoryPage") throw new Error(RAW);
  if (method === "AiAgentRpc.getAgentSettings") return { enabled: true, assistantAvailable: true, readiness: { chat: false, voice: false, reason: "offline", message: "I can't reach the internet right now." } };
  return undefined;
}, async (w) => {
  const seen = w.app.agentState();
  const view = seen?.result ?? seen;
  assert.deepEqual(view.problems, ["conversation"]);
  assert.equal(view.notReady, "offline");
}));

const session = (client) => {
  const said = [];
  const it = new AssistantVoiceSession({ rpc: async () => null, socket: null, onError: (words) => said.push(words), client: { on() {}, ...client } });
  return { it, said };
};
const fails = async () => { throw new Error(RAW); };

test("a microphone that could not be muted is never shown as muted", async () => {
  const { it, said } = session({ setMuted: fails });
  await it.setMuted(true);
  assert.equal(it.muted, false);
  assert.deepEqual(said, ["The microphone couldn't be muted. It is still on."]);
});

test("speech that could not be stopped is not shown as stopped", async () => {
  const { it, said } = session({ interrupt: fails });
  it.status = "speaking";
  await it.interrupt();
  assert.equal(it.status, "speaking");
  assert.deepEqual(said, ["That didn't work."]);
});

function pill(rpc) {
  const it = Object.create(AssistantVoiceOverlay.prototype);
  const own = { rpc, log: { warn() {}, info() {} }, view: "pill", session: { messages: [], enabled: false, status: "idle", muted: false }, timing: {}, voiceNotice: null, pendingApproval: null, _newTurn() {}, _sessionChanged() {}, _touchTyping() {}, close: async () => {} };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(it, name, { value, writable: true, configurable: true });
  return it;
}

test("a message typed in the pill that didn't go is told to the person and to the Assistant", async () => {
  const it = pill(fails);
  assert.equal(await it.send("Hello"), false);
  assert.equal(it.voiceNotice, "Something went wrong.");
  assert.equal(it.snapshot().notice, "Something went wrong.");
});

test("a request answered in the pill comes back when the answer didn't arrive", async () => {
  const it = pill(fails);
  await it.resolveApproval({ id: "a1" }, true);
  assert.equal(it.pendingApproval?.id, "a1");
});

test("the command that opens the conversation opens it, also while the pill offers something else, and fails when it fails", async () => {
  const opened = [];
  const it = pill(async (_method, params) => { opened.push(params.id); });
  it.voiceNotice = "Voice needs your AppMage Account."; it.voiceNoticeAction = "account-sign-in";
  await it.openConversation();
  assert.deepEqual(opened, ["org.appmage.Agent"]);
  await assert.rejects(pill(fails).openConversation());
});
