// The Assistant's approvals and replies go through the notification router. On the old
// code every approval became a desktop notification even while the person was answering it in
// the conversation, and a reply to work they did not just ask for reached them nowhere else.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AIAgentService from "../src/server/services/AIAgentService.js";

const tick = () => new Promise((r) => setTimeout(r, 10));

function service() {
  const added = [];
  const dismissed = [];
  const notifications = {
    addNotification: async (n) => { added.push(n); return n; },
    listNotifications: () => added,
    dismissNotification: (id) => { dismissed.push(id); },
    isDndEnabled: () => false,
  };
  const svc = Object.create(AIAgentService.prototype);
  svc.log = { info() {}, warn() {}, debug() {} };
  svc.appServer = { io: { emit() {} }, getService: async (name) => (name === "OSNotificationService" ? notifications : null) };
  svc.settingsStore = { read: async () => ({}) };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-notify-"));
  svc.identity = { requireCurrentUser: () => ({ uid: 1000 }) };
  svc.osConfig = { getCurrentUserConfigDir: () => dir };
  // Presence is the test's own: the real session's lock/idle state (SessionPresenceSource on the
  // session bus) must not overwrite what a test sets, whether or not test-env.js was imported.
  svc.presenceSource = { start: async () => {}, stop() {} };
  return { svc, added, dismissed };
}

test("an approval is not sent to the desktop while its conversation is on screen; it follows the person out", async () => {
  const { svc, added } = service();
  svc.reportViewing("win", { threadId: "t1", visible: true, focused: true });
  await svc._routeApproval("t1", { id: "ap1", toolName: "write_file", description: "Write notes.txt", risk: "local-write" });
  await tick();
  assert.deepEqual(added.map((n) => n.id), []);
  svc.reportViewing("win", { threadId: "t1", visible: false, focused: false });
  await tick();
  assert.deepEqual(added.map((n) => n.id), ["agent-approval-ap1"]);
  // Answered (anywhere): the card becomes its outcome.
  await svc._approvalRouter().answer("ap1", true, { channel: "thread" });
  await tick();
  assert.ok(added.some((n) => n.id === "agent-approval-ap1-outcome"));
});

test("an approval in another conversation, or with the window gone, goes to the desktop at once", async () => {
  const { svc, added } = service();
  svc.reportViewing("win", { threadId: "t2", visible: true, focused: true });
  await svc._routeApproval("t1", { id: "ap2", toolName: "write_file", description: "Write a.txt", risk: "local-write" });
  svc.viewerGone("win");
  await svc._routeApproval("t2", { id: "ap3", toolName: "write_file", description: "Write b.txt", risk: "local-write" });
  await tick();
  assert.deepEqual(added.map((n) => n.id), ["agent-approval-ap2", "agent-approval-ap3"]);
});

test("replies: background work always reaches the person, their own quick request does not", async () => {
  const { svc, added, dismissed } = service();
  const reply = (content) => ({ type: "message", message: { role: "assistant", content, timestamp: Date.now() } });
  svc._routeReply("t1", reply("Your video is ready."), { wakeKind: "subagent" }, Date.now());
  svc._routeReply("t2", reply("Done."), {}, Date.now());                       // quick, they are waiting
  svc._routeReply("t3", reply("Theme installed."), {}, Date.now() - 60_000);    // long: they may have left
  svc._routeReply("t4", reply("Spoken."), { wakeKind: "job", voiceMode: true }, Date.now() - 60_000);
  svc._routeReply("subagent-sa-1", reply("child"), { wakeKind: "subagent" }, Date.now());
  await tick();
  assert.deepEqual(added.map((n) => [n.data.threadId, n.category]), [["t1", "agent-message"], ["t3", "agent-result"]]);
  // Opening the conversation withdraws it.
  svc.reportViewing("win", { threadId: "t1", visible: true, focused: true });
  await tick();
  assert.equal(dismissed.length, 1);
  assert.match(dismissed[0], /^agent-message-reply-t1-/u);
  // Looking at it already: nothing is sent.
  svc._routeReply("t1", reply("Another update."), { wakeKind: "job" }, Date.now());
  await tick();
  assert.equal(added.length, 2);
});

// Wiring: the router gets the MageLink `device` channel after the desktop, and the default
// channel lists include it. On the old code the router had the desktop channel only, so an
// approval raised while the person was away never reached their phone or browser.
test("the device channel is wired after the desktop and an approval reaches the phone while away", async () => {
  const { svc } = service();
  const hints = [];
  const link = { sendPushHints: async (items) => { hints.push(...items); return { ok: true, results: items.map(() => ({ ok: true, devices: 1 })) }; } };
  const base = svc.appServer.getService;
  svc.appServer.getService = async (name) => (name === "AgentConnectionService" ? link : base(name));
  const router = svc._notifyRouter();
  assert.deepEqual([...router.channels.keys()], ["desktop", "device"]);
  assert.equal(router.channels.get("device").local, false);
  svc.presence.setLocked(true);
  await svc._routeApproval("t1", { id: "ap9", toolName: "write_file", description: "Write notes.txt", risk: "local-write" });
  // The device channel sends after async lookups; wait for the hint rather than a fixed tick.
  for (let i = 0; i < 100 && !hints.some((h) => h.id === "ap9"); i += 1) await tick();
  const open = hints.find((h) => h.id === "ap9" && h.state === "open");
  assert.ok(open, "the approval went out as a push hint");
  assert.equal(open.kind, "approval");
  assert.equal(JSON.stringify(open).includes("notes.txt"), false, "a hint carries ids, never the text");
  // Answered (anywhere): the phone's notification is withdrawn.
  await svc._approvalRouter().answer("ap9", true, { channel: "thread" });
  await tick();
  assert.ok(hints.some((h) => h.id === "ap9" && h.state === "closed"));
});

// On the old code a turn started from a phone asked and answered at the computer first.
async function phoneTurn(turn) {
  const { svc, added } = service();
  const hints = [];
  const link = { sendPushHints: async (items) => { hints.push(...items); return { ok: true, results: items.map(() => ({ ok: true, devices: 1 })) }; } };
  const base = svc.appServer.getService;
  svc.appServer.getService = async (name) => (name === "AgentConnectionService" ? link : base(name));
  svc.toolLoop = { pendingApprovals: new Map() };
  svc._isDeleted = async () => false;
  svc._notifyRouter();
  svc.reportViewing("win", { threadId: "t1", visible: true, focused: true }); // left open at the computer
  svc.turnOrigins.belongsTo("channel-1", "phone-a");
  await svc._asTurnOf("channel-1", "t1", null, () => turn(svc));
  for (let i = 0; i < 100 && !hints.length; i += 1) await tick();
  return { svc, added, hints };
}

test("a turn started on a phone asks and answers on that phone first", async () => {
  const asked = await phoneTurn((svc) => svc._routeApproval("t1", { id: "ap1", toolName: "write_file", description: "Write a.txt", risk: "local-write" }));
  assert.deepEqual(asked.hints.map((h) => [h.id, h.devices]), [["ap1", ["phone-a"]]]);
  assert.deepEqual(asked.added, []);
  const answered = await phoneTurn((svc) => svc._routeReply("t1", { type: "message", message: { content: "Done.", timestamp: 1 } }, {}, Date.now() - 60_000));
  assert.deepEqual(answered.hints.map((h) => [h.kind, h.devices]), [["result", ["phone-a"]]]);
  assert.deepEqual(answered.added, []);
});

test("the answer after an approval reaches the person like any other that took long", async () => {
  const { svc, added } = service();
  const clock = Date.now;
  svc.toolLoop = { pendingApprovals: new Map() };
  svc._isDeleted = async () => false;
  svc._storeForCurrentUser = () => ({});
  svc._runQueueFor = () => ({ submit: (_thread, _item, run) => run() });
  svc._resumeToolApprovalNow = async () => { const later = clock() + 60_000; Date.now = () => later; return { type: "message", message: { content: "The report is ready.", timestamp: 1 } }; };
  try { await svc._queueApprovalResume("t1", "ap1", true); } finally { Date.now = clock; }
  await tick();
  assert.deepEqual(added.map((n) => [n.category, n.text]), [["agent-result", "The report is ready."]]);
});

test("what a sub-agent brought back is announced when nobody looks", async () => {
  const { svc, added } = service();
  svc.toolLoop = { pendingApprovals: new Map() };
  svc._isDeleted = async () => false;
  svc._voiceEngineFor = async () => null;
  svc._restoreInboxOnce = async () => {};
  svc._storeForCurrentUser = () => ({ listThreads: async () => [{ threadId: "t1" }] });
  svc._subAgents = () => ({ takeParentEvents: async () => "done", ackParent: async () => {}, hasParentEvents: async () => true });
  svc._runQueueFor = () => ({ submit: (_thread, _item, run) => run() });
  svc._converseNow = async () => ({ type: "message", message: { content: "The comparison is ready.", timestamp: 1 } });
  await svc._wakeForSubAgents("t1");
  await tick();
  assert.deepEqual(added.map((n) => [n.category, n.text]), [["agent-message", "The comparison is ready."]]);
});
