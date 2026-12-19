// 2026-12-10 default VM, showcase b2/s05/s07a takes (Orion, auto mode):
// - "Write a one-page summary of the launch notes as a Word document and open it" made 2-3 documents:
//   the voice turn's saves failed, it handed the job to a background agent, and the next turn
//   ("zip last month's invoices") started another agent for the same document while the first ran.
// - The reply said "opened it in Office" while Office was not on screen.
// - "Zip last month's invoices" had no command, so a folder named November_Invoices.zip was tried; the
//   reviewer asked the person, the card sat unseen, and two minutes later its expiry resumed the turn.
// - An approval withdrawn by the person's next words was still stored and shown (the close came
//   first), and its timer later posted "This approval request is no longer pending" as the reply.
// - The voice card held two wordings of one reply (s05); a plan's reply was replaced with "I only got
//   part of that done" over "the closed beta" and "Nothing was closed" (s07a).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalRouter } from "../src/server/ai/approvals/ApprovalRouter.js";
import { SubAgentManager, sameTask } from "../src/server/ai/subagents/SubAgentManager.js";
import { AppCommandTarget } from "../src/server/ai/catalogue/AppCommandTarget.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { recordOf, claimCheck, partsLeft } from "../src/server/ai/tools/ClaimCheck.js";
import { withShown, shownAction, AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { CustomRealtimeVoiceEngine } from "../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js";
import { REVIEWER_INSTRUCTIONS } from "../src/server/ai/permissions/AutoModeReviewer.js";
import AIAgentService from "../src/server/services/AIAgentService.js";

const tmp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-b2-")), name);
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

test("regression b2: an approval closed before it was stored is never stored, shown or timed out", async () => {
  const delivered = [];
  const expired = [];
  const router = new ApprovalRouter({ file: tmp("approval-requests.json"), channels: [{ id: "thread", deliver: (r) => delivered.push(r.id), resolved() {} }], onExpire: (r) => expired.push(r.id) });
  // The person's message withdrew it while the request was still on its way to the router.
  const closed = await router.cancel("a-race", "You wrote before answering.");
  assert.equal(closed.code, "NOT_FOUND");
  const stored = await router.request({ id: "a-race", threadId: "avatar-live", toolName: "os_semantic_ui", description: "Make a document", expiresAt: Date.now() + 30 });
  assert.equal(stored, null);
  await tick(60);
  assert.deepEqual(delivered, [], "no card for a request already withdrawn");
  assert.deepEqual(expired, [], "no timer resumes a turn that is gone");
  assert.deepEqual(await router.list({ status: "pending" }), []);
  router.stop();
});

test("regression b2: an expired request whose paused turn is gone resumes nothing (no error reply)", async () => {
  const svc = new AIAgentService({ getService: async () => null, io: { emit() {} } }, {});
  svc.log = quiet;
  svc.identity = { requireCurrentUser: () => ({ uid: 1000 }) };
  svc.osConfig = { getCurrentUserConfigDir: () => path.dirname(tmp("x")) };
  svc.toolLoop = { pendingApprovals: new Map() };
  svc.permissionService = { getPendingApproval: () => null };
  const queued = [];
  svc._queueApprovalResume = async (...args) => { queued.push(args); return {}; };
  await svc._approvalRouter().onExpire({ id: "gone", threadId: "avatar-live" });
  assert.deepEqual(queued, []);
  svc.toolLoop.pendingApprovals.set("held", {});
  await svc._approvalRouter().onExpire({ id: "held", threadId: "avatar-live" });
  assert.equal(queued.length, 1, "a paused turn still there is resumed as before");
  svc.approvalRouter.stop();
});

test("regression b2: a new spoken request ends the turn that was waiting on an approval", async () => {
  const emitted = [];
  const svc = new AIAgentService({ getService: async () => null, io: { emit: (e, p) => emitted.push([e, p]) } }, {});
  svc.log = quiet;
  const loop = Object.create(AgentToolLoop.prototype);
  loop.pendingApprovals = new Map([["ap-zip", { threadId: "avatar-live", toolName: "os_rpc_call", description: "Make folder November_Invoices.zip", toolActivity: [] }]]);
  loop.planApprovals = { release() {} };
  loop.toolRegistry = { describeAction: () => "x" };
  loop.policyByThread = new Map();
  svc.toolLoop = loop;
  const cancelled = [];
  svc.approvalRouter = { cancel: async (id, reason) => { cancelled.push([id, reason]); return { ok: true }; } };
  const appended = [];
  const store = { append: async (threadId, messages) => appended.push([threadId, ...messages]) };
  svc._storeForCurrentUser = () => store;
  svc._restoreInboxOnce = async () => {};
  const ran = [];
  svc._runQueueFor = () => ({ submit: async (threadId, meta) => { ran.push(meta.kind); return { type: "message" }; } });
  await svc.converse("avatar-live", "Move my 3 PM to tomorrow.", { voiceMode: true, onTextDelta() {} });
  assert.deepEqual(cancelled.map(([id]) => id), ["ap-zip"], "its card is closed");
  assert.equal(loop.pendingApprovals.size, 0, "nothing is left to resume");
  assert.equal(appended.length, 1);
  assert.match(appended[0][1].content, /^Not done: Make folder November_Invoices\.zip was waiting for your OK/u);
  assert.ok(emitted.some(([e]) => e === "agent:approval-withdrawn"));
  assert.deepEqual(ran, ["user"], "the new request runs");
});

test("regression b2: the same work is not started on a second background agent while the first runs", async () => {
  const host = { turns: [], startChildTurn: async (a, text) => host.turns.push(text), emit() {}, isRunning: () => false, wakeParent() {} };
  const m = new SubAgentManager({ file: tmp("subagents.json"), host });
  const first = await m.spawn("avatar-live", { task: "Create a Word document summarizing the Tally launch notes with launch dates (beta January 6, public February 3) and open it" });
  await m._mutate((agents) => { agents.find((a) => a.id === first.agentId).status = "running"; });
  await assert.rejects(m.spawn("avatar-live", { task: "Create and open a one-page Word document summarizing the Tally launch notes" }), (error) => error.code === "ALREADY_RUNNING" && error.message.includes(first.agentId));
  const other = await m.spawn("avatar-live", { task: "Zip last month's invoices in Documents/Invoices into one archive" });
  assert.ok(other.agentId, "other work still starts");
  assert.equal(sameTask("Research the best budget laptops under 50000 rupees", "Research the best budget phones under 20000 rupees"), false);
});

test("regression b2: zip has a command (FileManagerRpc.compressPaths), and a wrong action is blocked, not asked", async () => {
  const registry = createCommandRegistry({ catalogue: await new AgentCatalogue().load() });
  const home = os.homedir();
  const zip = await registry.resolve({ cmd: "files zip", args: { paths: ["~/Documents/Invoices/a.pdf", "~/Documents/Invoices/b.pdf"], to: "~/Documents/Invoices/November invoices" } });
  assert.deepEqual(zip.ops[0].args, { method: "FileManagerRpc.compressPaths", params: { paths: [`${home}/Documents/Invoices/a.pdf`, `${home}/Documents/Invoices/b.pdf`], archivePath: `${home}/Documents/Invoices/November invoices.zip`, format: "zip" } });
  assert.match(REVIEWER_INSTRUCTIONS, /block:[^\n]*other than what they asked/u);
});

function windowsFake(states) {
  let i = 0;
  return { listCompositorWindows: async () => states[Math.min(i++, states.length - 1)] };
}
function server(windows, launches) {
  return { getService: async (name) => (name === "DesktopWindowService" ? windows : name === "DesktopAppRegistryService" ? { launchApp: async (appId, options) => launches.push([appId, options]) } : null) };
}
const officeTarget = { surface: "app:office", appId: "org.appmage.Office", windowInstanceId: "shared-org.appmage.Office" };

test("regression b2: an app command brings its window up first, and says whether it is on screen", async () => {
  const launches = [];
  const behind = [{ appId: "org.appmage.Office", windowInstanceId: "shared-org.appmage.Office", minimized: true, active: false }, { appId: "org.appmage.Agent", active: true }];
  const front = [{ appId: "org.appmage.Office", windowInstanceId: "shared-org.appmage.Office", minimized: false, active: true }];
  const target = new AppCommandTarget(server(windowsFake([behind, front]), launches), { pollMs: 1, shownWaitMs: 50 });
  assert.equal(await target._show("org.appmage.Office", officeTarget, false), true);
  assert.deepEqual(launches, [["org.appmage.Office", { windowInstanceId: "shared-org.appmage.Office" }]], "brought up the ordinary way");

  const never = new AppCommandTarget(server(windowsFake([behind]), []), { pollMs: 1, shownWaitMs: 10 });
  assert.equal(await never._show("org.appmage.Office", officeTarget, false), false);
  const already = [];
  assert.equal(await new AppCommandTarget(server(windowsFake([front]), already), { pollMs: 1 })._show("org.appmage.Office", officeTarget, false), true);
  assert.deepEqual(already, [], "a window already in front is left alone");
});

test("regression b2: \"opened it in Office\" is caught when the app did not come up, and backed when it did", () => {
  const said = "Write a one-page summary of the launch notes as a Word document and open it.";
  const call = { method: "office.writer.make-docx", params: { path: "/home/k/Documents/Tally Launch Summary.docx" } };
  const ran = { ok: true, verified: true };
  const hidden = withShown(ran, { shown: false, app: "org.appmage.Office" });
  const rec = recordOf("os_semantic_ui", "local-write", hidden, "app:org.appmage.Office", shownAction("os_semantic_ui office.writer.make-docx", { shown: false }, hidden), call);
  assert.match(claimCheck("I've created the Tally launch summary and opened it in Office.", [rec], { said })?.reason || "", /window did not come up/u);
  const up = withShown(ran, { shown: true, app: "org.appmage.Office" });
  const ok = recordOf("os_semantic_ui", "local-write", up, "app:org.appmage.Office", shownAction("os_semantic_ui office.writer.make-docx", { shown: true, app: "org.appmage.Office" }, up), call);
  assert.equal(claimCheck("I've created the Tally launch summary and opened it in Office.", [ok], { said }), null);
});

test("regression s07a: \"the closed beta\" and \"nothing was closed\" claim no close", () => {
  const said = "Plan the product launch: milestones for beta and launch day, and tasks for each.";
  const made = (title) => recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { id: title } }, "rpc:ProjectsRpc", "os_rpc_call projectsrpc.milestonecreate", { method: "ProjectsRpc.milestoneCreate", params: { title } });
  const record = [made("Tally Beta"), made("Tally Launch Day")];
  assert.equal(claimCheck("Both milestones (Tally Beta, the closed beta for 200 invited teams, and Tally Launch Day) are created, with 10 tasks in your backlog.", record, { said }), null);
  assert.equal(claimCheck("Both milestones are created, and all 10 tasks are in your backlog. Nothing was closed or archived.", record, { said }), null);
  assert.match(claimCheck("I've closed the beta milestone.", record, { said })?.reason || "", /closed/u, "a real close claim is still checked");
});

test("regression s05: the voice card shows the turn's one final reply, not every streamed try", async () => {
  const engine = new CustomRealtimeVoiceEngine({}, {});
  engine.threadId = "avatar-live";
  engine.log = quiet;
  const captions = [];
  engine.on("transcript", (t) => { if (t.speaker === "assistant" && t.isFinal) captions.push(t.text); });
  engine.aiInfManager = { async *streamSpeech(model, queue) { for await (const text of queue) yield Buffer.from(text); } };
  let turn = null;
  engine.agentService = { converse: (threadId, text, options) => new Promise((resolve) => { turn = { options, resolve }; }), takeVoiceEndRequest: () => null };
  const running = engine._processTurn("add lunch with Priya on Friday at one");
  await tick();
  turn.options.onTextDelta("I've added lunch.");
  turn.options.onTextDelta(" ");
  turn.options.onTextDelta("I've added lunch with Priya on Friday at 1 PM.");
  turn.resolve({ type: "message", message: { role: "assistant", content: "I've added lunch with Priya on Friday at 1 PM." } });
  await running;
  await tick(20);
  assert.deepEqual(captions, ["I've added lunch with Priya on Friday at 1 PM."]);
});

// b2 on a test VM: "… as a Word document, and open it" made the document (shown open in Office), then was sent on as
// "2 parts, 1 kind of thing changed" and asked to make it again. Opening what another part made is not a part.
test("'make X and open it' is one part: the turn is not sent on to make it again", () => {
  const record = [{ tool: "os_semantic_ui", change: true, ok: true, family: "office" }];
  for (const said of ["Write a one-page summary of the launch notes as a Word document and open it",
    "Write a three-line Word document called Prodfix check in my Documents saying the build passed, and open it."]) {
    assert.equal(partsLeft({ said, record, reply: "Done." }), null, said);
  }
  // Separate things are still parts.
  assert.ok(partsLeft({ said: "Move my 3pm to tomorrow, tell Priya, and play some focus music", record, reply: "Done." }));
  assert.ok(partsLeft({ said: "Make a folder called X and open the Files app", record, reply: "Done." }));
});

// b3 (2026-12-10 default, Orion): three background tasks were started and the reply listed two. The model's reply had
// all three; the plain-words filter dropped the third item for its `.gitkeep`. A list item is one task's report.
test("a list item is never silently dropped from a reply: the model says it again plainly", async () => {
  const { plainReply } = await import("../src/server/ai/tools/PlainReply.js");
  const reply = "I started three background tasks:\n- **Summarise launch notes:** running.\n- **Find a venue:** running.\n- **Tidy Downloads:** Finished—your Downloads folder only contains `.gitkeep`, with no other files or folders to organize, so nothing needed to be changed.";
  const plain = plainReply(reply);
  assert.equal(plain.rewrite, true);
  assert.match(plain.text, /Tidy Downloads/u);
  // A sentence that is not a list item is still dropped as before.
  assert.equal(plainReply("I changed your wallpaper. Note that `wallpaper change` picks the next one.", { commands: ["wallpaper change"] }).text, "I changed your wallpaper.");
});
