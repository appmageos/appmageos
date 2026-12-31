// Another conversation can be opened while a reply runs. The reply goes on in its own conversation and nothing of it
// shows in the other one.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";
import { seen } from "../../studio/tests/fixtures/mini-dom.js";

const answer = (content, extra = {}) => ({ type: "message", message: { role: "assistant", content, ...extra } });
const STORED = { t1: "Earlier in one", t2: "Earlier in two" };

async function withWindow(run, { status = {}, history = null } = {}) {
  const waiting = new Map();
  const w = await openAgent({ launch: "t1", server: (method, params) => {
    if (method === "AiAgentRpc.listThreadPage") return { threads: Object.keys(STORED).map((threadId) => ({ threadId, title: `Chat ${threadId}`, messageCount: 1, updatedAt: Date.now() })), total: 2 };
    if (method === "AiAgentRpc.getHistoryPage" && history?.[params.threadId]) return history[params.threadId];
    if (method === "AiAgentRpc.getHistoryPage") return { messages: STORED[params.threadId] ? [{ role: "user", content: STORED[params.threadId], seq: 0 }] : [], oldestSeq: 0, hasMore: false };
    if (method === "AiAgentRpc.getActiveTurnStatus") return status[params.threadId] || { status: waiting.has(params.threadId) ? "generating" : "idle" };
    if (method === "AiAgentRpc.chat" && params.steer) return { type: "steered" };
    if (method === "AiAgentRpc.chat" || method === "AiAgentRpc.resumeToolApproval") {
      return new Promise((resolve, reject) => waiting.set(params.threadId, { reply: async (value) => { waiting.delete(params.threadId); resolve(value); await settle(); }, fail: async (error) => { waiting.delete(params.threadId); reject(error); await settle(); } }));
    }
    return undefined;
  } });
  try { await run(w, waiting, () => seen(w.conversation())); } finally { w.close(); }
}

test("open another conversation while a reply runs, write there, and come back", async () => {
  await withWindow(async (w, waiting, page) => {
    void w.app.send("Long work");
    await settle();
    await w.app.switchThread("t2");
    assert.equal(w.app.threadId, "t2");
    assert.match(page(), /Earlier in two/);
    assert.doesNotMatch(page(), /Long work/);
    assert.equal(w.app.composer._sending, false, "nothing runs here");
    assert.ok(w.list().querySelector(".aga-sidebar-working"), "the list shows that the other one works");

    await w.emit("agent:stream-delta", { threadId: "t1", delta: "Half of it" });
    await w.emit("agent:tool-activity", { threadId: "t1", phase: "started", callId: "c1", toolName: "read_file", description: "Read a file" });
    assert.doesNotMatch(page(), /Half of it|Read a file/);

    void w.app.send("Short question");
    await settle();
    await waiting.get("t2").reply(answer("Short answer"));
    assert.match(page(), /Short question[\s\S]*Short answer/);

    await w.app.switchThread("t1");
    assert.match(page(), /Earlier in one[\s\S]*Long work[\s\S]*Half of it/);
    assert.doesNotMatch(page(), /Short/);
    assert.equal(w.app.composer._sending, true, "Stop is there");
    await waiting.get("t1").reply(answer("All of it"));
    assert.match(page(), /All of it/);
    assert.equal(w.list().querySelector(".aga-sidebar-working"), null);
  });
});

test("New chat works while a reply runs", async () => {
  await withWindow(async (w, waiting, page) => {
    void w.app.send("Long work");
    await settle();
    await w.app.startNewChat({});
    assert.notEqual(w.app.threadId, "t1");
    assert.doesNotMatch(page(), /Long work/);
    await waiting.get("t1").reply(answer("Finished elsewhere"));
    assert.doesNotMatch(page(), /Finished elsewhere/);
    assert.deepEqual(w.notices, []);
  });
});

test("an approval asked in the other conversation waits there, and its answer goes there", async () => {
  const status = {};
  await withWindow(async (w, waiting) => {
    void w.app.send("Delete the old files");
    await settle();
    await w.app.switchThread("t2");
    const approval = { id: "a1", toolName: "run_shell_command", description: "Delete 3 files", risk: "destructive" };
    status.t1 = { status: "pendingApproval", approval };
    await waiting.get("t1").reply({ type: "pendingApproval", approval });
    assert.equal(w.app.pendingApproval, null, "no card in this conversation");
    await w.app.switchThread("t1");
    assert.equal(w.app.pendingApproval?.id, "a1");
    delete status.t1;
    void w.app.resolveApproval(approval, true);
    await settle();
    await w.app.switchThread("t2");
    await waiting.get("t1").reply(answer("Deleted."));
    const [, sent] = w.calls.find(([method]) => method === "AiAgentRpc.resumeToolApproval");
    assert.deepEqual([sent.threadId, sent.approvalId, sent.approved], ["t1", "a1", true]);
    assert.doesNotMatch(seen(w.conversation()), /Deleted\./);
  }, { status });
});

test("while another conversation opens, the card of the first is gone, and a late answer goes to the first", async () => {
  const status = {}, history = {};
  await withWindow(async (w, waiting) => {
    void w.app.send("Delete the old files");
    await settle();
    const approval = { id: "a1", toolName: "run_shell_command", description: "Delete 3 files", risk: "destructive" };
    status.t1 = { status: "pendingApproval", approval };
    await waiting.get("t1").reply({ type: "pendingApproval", approval });
    const card = () => w.app.approvalBannerContainer.querySelector(".aga-approve-once");
    const button = card();
    assert.ok(button);
    let opened;
    history.t2 = new Promise((resolve) => { opened = resolve; });
    const opening = w.app.switchThread("t2");
    await settle();
    assert.equal(card(), null, "gone at once, not when the other one is loaded");
    button.click(); // pressed in the same moment
    await settle();
    const [, sent] = w.calls.find(([method]) => method === "AiAgentRpc.resumeToolApproval");
    assert.deepEqual([sent.threadId, sent.approvalId], ["t1", "a1"]);
    delete status.t1;
    opened({ messages: [{ role: "user", content: STORED.t2, seq: 0 }], oldestSeq: 0, hasMore: false });
    await opening;
    await waiting.get("t1").reply(answer("Deleted."));
    assert.doesNotMatch(seen(w.conversation()), /Deleted\./);
  }, { status, history });
});

test("a reply that fails in the other conversation can be retried there", async () => {
  await withWindow(async (w, waiting, page) => {
    void w.app.send("Will fail");
    await settle();
    await w.app.switchThread("t2");
    await waiting.get("t1").fail(new Error("socket closed"));
    assert.doesNotMatch(page(), /There was no answer/);
    await w.app.switchThread("t1");
    await settle(40);
    assert.equal(w.app.composer.textarea.value, "Will fail", "it never arrived, so it is back in the message box");
  });
});

test("a conversation opened while its reply runs elsewhere can be stopped and written to", async () => {
  await withWindow(async (w, _waiting, page) => {
    await w.app.switchThread("t2");
    assert.equal(w.app.composer._sending, true);
    await w.app.send("Also this");
    assert.equal(w.calls.findLast(([method]) => method === "AiAgentRpc.chat")[1].steer, true);
    await w.emit("agent:turn-outcome", { threadId: "t2", outcome: answer("Both done") });
    assert.match(page(), /Both done/);
    assert.equal(w.app.composer._sending, false);
  }, { status: { t2: { status: "generating" } } });
});

test("a voice call goes on in its own conversation when another one is opened", async () => {
  await withWindow(async (w, waiting, page) => {
    const on = {};
    w.app.voice._client = { on: (name, handler) => { on[name] = handler; }, start: async () => on.start(), stop: async () => {} };
    w.app._sayVoiceNotReady = async (why) => assert.fail(why);
    w.app.readiness = null;
    w.app.agentConfig = { ...w.app.agentConfig, standardVoiceEnabled: true, capabilities: { stt: true, tts: true }, voiceReady: true };
    await w.app.startVoiceMode();
    on.transcript({ speaker: "user", text: "Water the plants", isFinal: true });
    await settle();
    await w.app.switchThread("t2");
    on.transcript({ speaker: "assistant", text: "I set a reminder", isFinal: true });
    w.app._renderAll();
    assert.doesNotMatch(page(), /Water the plants|I set a reminder/, "nothing of the call shows in the other conversation");
    assert.equal(w.app.messages.some((m) => m.role === "voice_session"), false);

    await w.app.switchThread("t1");
    const call = w.app.messages.filter((m) => m.role === "voice_session");
    assert.deepEqual(call.map((m) => m.exchanges.map((e) => e.content)), [["Water the plants", "I set a reminder"]]);

    await w.app.switchThread("t2");
    await w.app.stopVoiceMode();
    assert.equal(w.app.views.get("t1"), undefined, "read from the server again when it is opened");
  });
});

test("when the password can't be asked for, the window says so and the request stays", async () => {
  await withWindow(async (w) => {
    const approval = { id: "a9", threadId: "t1", toolName: "run_command", description: "Install a package", elevation: "agent.run-privileged" };
    await w.emit("agent:approval-request", approval);
    w.app.pendingApproval ||= approval;
    w.notices.length = 0;
    w.app.requestElevationForApp = async () => { throw new Error("socket closed"); };
    await w.app.resolveApproval(approval, true);
    assert.equal(w.notices.length, 1);
    assert.match(JSON.stringify(w.notices[0]), /couldn't be asked for/);
    assert.equal(w.app.pendingApproval.id, "a9");
    w.app.requestElevationForApp = async () => { throw Object.assign(new Error("refused"), { told: true }); };
    await w.app.resolveApproval(approval, true);
    assert.equal(w.notices.length, 1, "a refusal has its own dialog");
  });
});

test("the steps of a reply open from the keyboard, and the focus stays on their line", async () => {
  await withWindow(async (w) => {
    const doc = w.conversation().ownerDocument;
    w.app.messages = [{ id: "r1", role: "assistant", content: "Done", toolActivity: [{ callId: "c1", toolName: "read_file", outcome: "executed", args: { path: "a" } }] }];
    w.app._renderAll();
    const line = () => w.conversation().querySelector(".aga-tool-group-header");
    const press = (key) => line().dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key }));
    const before = line().getAttribute("aria-expanded");
    assert.equal(line().getAttribute("role"), "button");
    line().focus();
    press("a");
    assert.equal(line().getAttribute("aria-expanded"), before);
    press("Enter");
    assert.notEqual(line().getAttribute("aria-expanded"), before);
    assert.equal(doc.activeElement === line(), true);
    press(" ");
    assert.equal(line().getAttribute("aria-expanded"), before);
  });
});

test("a conversation deleted in another window closes here, and nothing written there makes it again", async () => {
  await withWindow(async (w, _waiting, page) => {
    await w.app.switchThread("t1");
    const asked = [], rpc = w.app.rpc.bind(w.app);
    w.app.rpc = (method, params) => { asked.push([method, params?.threadId]); return rpc(method, params); };
    const kept = STORED.t1; delete STORED.t1; // the server has it no more
    try {
      await w.emit("agent:thread-deleted", { threadId: "t1" });
      await settle();
      assert.equal(w.app.threadId, "t2");
      assert.doesNotMatch(page(), /Earlier in one/);
      void w.app.send("Go on");
      await settle();
      assert.deepEqual(asked.filter(([method]) => method === "AiAgentRpc.chat"), [["AiAgentRpc.chat", "t2"]]);
    } finally { STORED.t1 = kept; }
  });
});

test("a conversation that was deleted and written to again stays open: only its old messages go", async () => {
  await withWindow(async (w, waiting, page) => {
    await w.app.switchThread("t1");
    void w.app.send("Good morning");
    await settle();
    await w.emit("agent:thread-deleted", { threadId: "t1", startsAgain: true });
    await settle();
    assert.equal(w.app.threadId, "t1");
    assert.doesNotMatch(page(), /Earlier in one/);
    assert.match(page(), /Good morning/);
    await waiting.get("t1").reply(answer("And to you"));
    await settle();
    assert.match(page(), /And to you/);
  });
});
