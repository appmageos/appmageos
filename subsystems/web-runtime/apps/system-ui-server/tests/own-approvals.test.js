// An administrator approval that the person gave in a window is for the person's own actions; an agent never inherits it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import OSElevationService from "../src/server/services/OSElevationService.js";
import SystemMetricsService from "../src/server/services/SystemMetricsService.js";
import { ROOT_REQUESTS } from "../src/server/helpers/root-requests.js";
import { approvalsFor, requireOwnApproval } from "../src/server/helpers/root-approvals.js";
import { agentTakes, agentTaskOf, forgetWindow } from "../src/server/helpers/page-driver.js";
import { agentBehind, asCaller } from "../src/server/helpers/whose-words.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { KeptApprovals, pageActor } from "../src/client/core/PageActor.js";

const apps = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const inPage = (task, run) => asCaller("person", run, { agentTask: task });
const user = { userId: "u1", username: "me", roles: ["administrator"], uid: process.getuid() };

function elevationService() {
  const service = Object.create(OSElevationService.prototype);
  Object.assign(service, { activeElevations: new Map(), secret: "test", log: { info() {}, warn() {}, error() {} },
    identity: { requireCurrentUser: () => user }, notifySessionAgent: async () => ({}) });
  return service;
}
const grant = (service, scopes, appId = "org.appmage.Settings") => service.grantElevation({ user, appId, windowId: null, scopes, reason: "", method: "polkit-password" }).elevationToken;

test("the person's approval works for the person and for no agent: not the Assistant, not an automation, not one working in the window", () => {
  const service = elevationService(), token = grant(service, ["settings.system"]), need = { appId: "org.appmage.Settings", scopes: ["settings.system"] };
  const ok = () => Boolean(service.checkElevationToken(token, need));
  assert.equal(ok(), true);
  assert.equal(runAsAgent(ok), false);
  assert.equal(runAsAgent(ok, "automation"), false);
  assert.equal(asCaller("assistant", ok), false);
  assert.equal(inPage("assistant:t1", ok), false);
  assert.equal(ok(), true, "a refused agent takes nothing from the person");
});

test("an agent's own approval is for its conversation, ends after 5 minutes at most, and is not the person's", () => {
  const service = elevationService(), need = { appId: "org.appmage.Settings", scopes: ["settings.system"] };
  const token = inPage("assistant:t1", () => grant(service, need.scopes));
  const ok = () => Boolean(service.checkElevationToken(token, need));
  assert.equal(inPage("assistant:t1", ok), true);
  assert.equal(inPage("assistant:t2", ok), false);
  const [active] = service.activeElevations.values();
  assert.ok(active.expiresAt - active.issuedAt <= 5 * 60 * 1000);
});

test("an approval ends at its limit, counted from the start it names, also when the clock moves on in between", () => {
  const service = elevationService(), real = Date.now; let at = real();
  Date.now = () => at++;
  try { inPage("assistant:t1", () => grant(service, ["settings.system"])); grant(service, ["settings.system"]); } finally { Date.now = real; }
  assert.deepEqual([...service.activeElevations.values()].map((one) => one.expiresAt - one.issuedAt), [5 * 60 * 1000, 15 * 60 * 1000]);
});

test("an answer to a request of a conversation's is that conversation's while it lasts: not another's, not an automation's", async () => {
  const service = elevationService(), appServer = { getService: async () => service };
  const token = grant(service, ["settings.system"]), [active] = service.activeElevations.values();
  const ok = () => Boolean(service.checkElevationToken(token, { scopes: ["settings.system"] })), work = () => requireOwnApproval(appServer, ["clock-set", "1"]);
  const as = (actor, thread, run = ok) => runAsAgent(run, actor, { thread });
  const lasts = { expiresAt: active.expiresAt, endsAt: active.endsAt };
  service.giveToAssistant(active.elevationId, "assistant:t1", lasts);
  assert.equal(as("assistant", "t1"), true);
  await as("assistant", "t1", work);
  for (const [actor, thread] of [["assistant", "t2"], ["assistant", null], ["automation", "t1"], ["automation", "run1"], ["automation", null]]) {
    assert.equal(as(actor, thread), false, `${actor} ${thread}`);
    await assert.rejects(as(actor, thread, work), { code: "ELEVATION_REQUIRED" });
  }
  assert.equal(asCaller("assistant", ok, { thread: "t1" }), false, "a program only says for whom it runs");
  // The same password, given to a second request, takes nothing from the first; a run gets its own.
  service.giveToAssistant(active.elevationId, "automation:run1", lasts);
  assert.deepEqual([as("assistant", "t1"), as("automation", "run1"), as("assistant", "run1"), as("assistant", "t2")], [true, true, false, false]);
  service.giveToAssistant(active.elevationId, "assistant:t1", { expiresAt: Date.now() - 1, endsAt: 0 });
  assert.equal(as("assistant", "t1"), false);
});

test("the restart into an update is refused for an agent while only the person's approval is open", async () => {
  const service = elevationService(), appServer = { getService: async () => service }, work = () => requireOwnApproval(appServer, ["system-update-apply"]);
  await runAsAgent(work);                       // root looks who is signed in
  grant(service, ["storage.manage"]);
  await runAsAgent(work);                       // opens nothing here
  grant(service, ["settings.system"]);
  await work();
  await assert.rejects(runAsAgent(work), { code: "ELEVATION_REQUIRED" });
  inPage("assistant:t1", () => grant(service, ["settings.system"]));
  await inPage("assistant:t1", work);
});

test("an account without a password still answers what an agent asks for", async () => {
  const service = elevationService();
  Object.assign(service, { canAttemptElevation: () => true, hasPasswordlessSudo: async () => true, opensSeries: async () => false });
  const ask = () => service.requestElevation({ appId: "org.appmage.Settings", scopes: ["settings.system"] });
  assert.equal((await ask()).granted, true);
  assert.equal((await inPage("assistant:t1", ask)).granted, false);
});

test("every request to root that rests on an approval is refused for an agent while only the person's is open", async () => {
  for (const [request, scopes] of Object.entries(ROOT_REQUESTS.approval)) {
    const service = elevationService(), appServer = { getService: async () => service };
    for (const scope of scopes) grant(service, [scope]);
    await requireOwnApproval(appServer, [request, "x", "y"]);                           // the person
    for (const agent of [run => runAsAgent(run), run => inPage("assistant:t1", run)]) {
      await assert.rejects(agent(() => requireOwnApproval(appServer, [request, "x", "y"])), { code: "ELEVATION_REQUIRED" }, request);
    }
    inPage("assistant:t1", () => grant(service, [scopes[0]]));
    await inPage("assistant:t1", () => requireOwnApproval(appServer, [request, "x", "y"]));
  }
});

test("a request nobody lists is refused for an agent, one's own business is not", async () => {
  const service = elevationService(), appServer = { getService: async () => service };
  await assert.rejects(runAsAgent(() => requireOwnApproval(appServer, ["made-up"])), { code: "ELEVATION_REQUIRED" });
  for (const args of [["power-mode-set", "power-saver"], ["download-create", "{}"], ["login-screen-set", '{"settings":{"theme":"dark"}}'], ["sign-in-photo-remove"]]) {
    assert.equal(approvalsFor(args), null, args[0]);
    await runAsAgent(() => requireOwnApproval(appServer, args));
  }
  assert.deepEqual(approvalsFor(["login-screen-set", '{"settings":{"theme":"dark","user":"x"}}']), ["settings.system"]);
  assert.deepEqual(approvalsFor(["sign-in-photo-remove", "1001"]), ["settings.system"]);
  // Storage of one's own needs none; with the person's approval open root would let through what belongs to others too.
  await runAsAgent(() => requireOwnApproval(appServer, ["storage-drive-remove", "x"]));
  grant(service, ["storage.manage"]);
  await assert.rejects(runAsAgent(() => requireOwnApproval(appServer, ["storage-drive-remove", "x"])), { code: "ELEVATION_REQUIRED" });
});

test("a window belongs to the agent until the person ends exactly that turn", () => {
  agentTakes("s1", "turn-1", "assistant:t1");
  assert.equal(agentTaskOf("s1"), "assistant:t1");
  assert.equal(agentTaskOf("s1", "turn-0"), "assistant:t1");
  assert.equal(agentTaskOf("s1", "turn-1"), null);
  agentTakes("s1", "turn-2", "assistant:t1");
  assert.equal(agentTaskOf("s1", "turn-1"), "assistant:t1", "the same conversation came back");
  forgetWindow("s1");
  assert.equal(agentTaskOf("s1"), null);
  assert.equal(asCaller("person", agentBehind), null);
});

test("the page keeps the person's approval and an agent's apart", async () => {
  const kept = new KeptApprovals().set("", "person");
  await pageActor.during({ turn: "a", task: "assistant:t1" }, async () => {
    assert.equal(kept.get(), null);
    assert.equal(kept.held(), "person");
    pageActor.personActed();                                 // the password typed for the agent's own request
    assert.equal(pageActor.task, "assistant:t1");
    kept.set("", "agent");
    kept.set("", null);
    kept.set("", "agent");
  });
  assert.equal(kept.get(), "agent", "what the operation started goes on as the agent's");
  assert.equal(pageActor.endedTurn, null);
  pageActor.personActed();
  assert.equal(kept.get(), "person");
  assert.equal(pageActor.endedTurn, "a");
  await pageActor.during({ turn: "b", task: "assistant:t2" }, async () => assert.equal(kept.get(), null));
  pageActor.personActed();
  kept.forget();
  assert.equal(kept.held(), null);
});

test("every place in our apps that keeps an approval keeps it in the shared keeper", () => {
  const asks = [], wrong = [];
  const walk = folder => { for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) { if (!["node_modules", "vendor", "dist"].includes(entry.name)) walk(file); continue; }
    if (!entry.name.endsWith(".js") || entry.name.includes(".generated.")) continue;
    const source = fs.readFileSync(file, "utf8"), name = path.relative(apps, file);
    if (/requestElevationForApp\(/u.test(source) && !name.endsWith("DesktopComponentBase.js")) asks.push(name.split("/")[0]);
    // The answer goes into a local value for one action, or into the two names that are the shared keeper.
    for (const [, target] of source.matchAll(/([\w.]+)\s*=\s*await (?:this|shell|this\.\w+)\.(?:requestElevationForApp|ensureElevated)\(/gu)) {
      if (target.includes(".") && target !== "this.elevationToken") wrong.push(`${name}: ${target}`);
    }
    for (const [, made] of source.matchAll(/elevationTokens\s*=\s*([^;]+);/gu)) if (made !== "this.approvals") wrong.push(`${name}: elevationTokens = ${made}`);
    if (/(?:get|set) elevationToken\(/u.test(source) && !name.endsWith("DesktopComponentBase.js")) wrong.push(`${name}: its own keeper`);
  } };
  for (const app of fs.readdirSync(apps)) { const client = path.join(apps, app, "src/client"); if (fs.existsSync(client)) walk(client); }
  assert.deepEqual(wrong, []);
  for (const app of ["settings", "app-center", "task-manager"]) assert.ok(asks.includes(app), app);
});

test("the shared stream holds the person's own processes only", async () => {
  const own = process.getuid(), service = Object.create(SystemMetricsService.prototype), sent = [];
  Object.assign(service, { snapshot: { timestamp: 1, summary: {}, processes: [{ pid: 5, uid: own, name: "mine", cmd: "mine" }, { pid: 6, uid: own + 1, name: "theirs", cmd: "theirs --secret" }], applications: [] },
    history: [], groupApplications: async list => list.map(item => ({ id: item.name, pids: [item.pid] })), sampleStats: { count: 0, totalMs: 0, maxMs: 0 },
    activeSubscribers: () => [{ processes: true, allProcesses: true }], schedule() {}, log: { warn() {} }, appServer: { io: { emit: (...args) => sent.push(args) } } });
  service.collect = async () => service.snapshot;
  await service.tick();
  assert.deepEqual(sent[0][1].processes.map(item => item.name), ["mine"]);
  assert.deepEqual(sent[0][1].applications.map(item => item.id), ["mine"]);
  assert.equal(service.getSnapshot().processes.length, 2, "the approved window can still read them");
});
