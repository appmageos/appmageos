// Busy work at logout / restart / shutdown. One registry of activities, one dialog,
// "when these finish", and a logind delay inhibitor for shutdowns from elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ActivityRegistry, EndScheduler, ShutdownInhibitor, othersHaveWork } from "../src/server/desktop/SessionEnd.js";
import SessionEndService from "../src/server/services/SessionEndService.js";
import OSUpdateService from "../src/server/services/OSUpdateService.js";
import DesktopSessionService from "../src/server/services/DesktopSessionService.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";
import SessionEndRpc from "../src/server/rpc/SessionEndRpc.js.transpiled.mjs";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";
import { PermissionGate } from "../src/server/permissions/PermissionGate.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/ComponentMetadata.js";

/** A clock and timers the test moves by hand. */
function fakeTime(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => timers.delete(id),
    async advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        await due[1].fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = until;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const busy = (id, extra = {}) => ({ id, app: "org.appmage.Files", label: `Copy ${id}`, kind: "interrupts", ...extra });

function scheduler(time, options = {}) {
  const registry = new ActivityRegistry(time);
  const fired = [];
  const asked = [];
  const states = [];
  const s = new EndScheduler({
    registry, ...time,
    fire: async (schedule) => { fired.push(schedule); },
    ask: (schedule, unsaved) => { asked.push(unsaved.map((a) => a.id)); },
    onState: (schedule, event) => states.push([event.type, schedule?.state || null]),
    ...options,
  });
  return { registry, s, fired, asked, states };
}

// ---- registry ------------------------------------------------------------------------------

test("activities register, group by app, release, and expire with their owner or lease", async () => {
  const time = fakeTime();
  const registry = new ActivityRegistry(time);
  registry.register(busy("a"), { owner: "sock-1" });
  registry.register({ id: "b", app: "org.appmage.Studio", label: "Render", kind: "resumes" }, { owner: "sock-2" });
  registry.register({ id: "c", app: "org.appmage.Studio", label: "Lease", kind: "interrupts", ttlMs: 5000 });
  assert.deepEqual(registry.groups().map((g) => [g.app, g.activities.map((a) => a.id)]), [["org.appmage.Files", ["a"]], ["org.appmage.Studio", ["b", "c"]]]);
  assert.equal(registry.get("b").policy, "resume", "resumes defaults to resume after login");
  assert.equal(registry.get("a").policy, "lost");
  assert.throws(() => registry.release("a", { owner: "sock-2" }), /another connection/, "another connection cannot release it");
  assert.equal(registry.releaseOwner("sock-2"), 1, "a closed connection's activities go");
  assert.equal(registry.has("b"), false);
  await time.advance(5001);
  assert.equal(registry.has("c"), false, "an unrenewed lease expires");
  assert.equal(registry.release("a", { owner: "sock-1" }), true);
  assert.equal(registry.size(), 0);
  assert.throws(() => registry.register({ id: "x", app: "a", label: "x", kind: "nope" }), /kind/i);
});

// ---- when these finish ---------------------------------------------------------------------

test("when these finish: fires 60 s after the last waited activity, with a notice first", async () => {
  const time = fakeTime();
  const { registry, s, fired, states } = scheduler(time);
  registry.register(busy("a"));
  registry.register(busy("b"));
  await s.set("restart");
  assert.equal(s.current().action, "reboot");
  assert.deepEqual(s.current().waitFor.map((w) => w.id), ["a", "b"]);
  registry.release("a");
  await time.advance(10);
  assert.equal(s.current().state, "waiting");
  registry.release("b");
  await time.advance(10);
  assert.equal(s.current().state, "notice", "the 60 s notice with Cancel comes first");
  await time.advance(59_000);
  assert.equal(fired.length, 0);
  await time.advance(1_000);
  assert.equal(fired.length, 1);
  assert.equal(fired[0].action, "reboot");
  assert.ok(states.some(([type]) => type === "notice"));
});

test("new activities don't delay it, unless they are unsaved work, which asks again", async () => {
  const time = fakeTime();
  const { registry, s, fired, asked } = scheduler(time);
  registry.register(busy("a"));
  await s.set("poweroff");
  registry.register(busy("late"));
  registry.release("a");
  await time.advance(10);
  await time.advance(61_000);
  assert.equal(fired.length, 1, "an activity started later does not hold it");

  const second = scheduler(fakeTime());
  second.registry.register(busy("a"));
  await second.s.set("logout");
  second.registry.register({ id: "doc", app: "org.appmage.TextEditor", label: "notes.md", kind: "unsaved" });
  second.registry.release("a");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(second.s.current().state, "asking", "never fires over unsaved work");
  assert.deepEqual(second.asked, [["doc"]]);
  assert.equal(second.fired.length, 0);
});

test("unsaved work turning up during the 60 s notice stops the countdown and asks", async () => {
  const time = fakeTime();
  const { registry, s, fired, asked } = scheduler(time);
  registry.register(busy("a"));
  await s.set("reboot");
  registry.release("a");
  await time.advance(10);
  assert.equal(s.current().state, "notice");
  registry.register({ id: "doc", app: "org.appmage.TextEditor", label: "draft", kind: "unsaved" });
  await time.advance(70_000);
  assert.equal(fired.length, 0);
  assert.equal(s.current().state, "asking");
  assert.equal(asked.length, 1);
});

test("a deadline fires it even with work left; a failed activity counts as done and is named", async () => {
  const time = fakeTime();
  const { registry, s, fired } = scheduler(time);
  registry.register(busy("slow"));
  registry.register(busy("broken"));
  await s.set("reboot", { deadlineMs: 15 * 60_000 });
  registry.release("broken", { outcome: "failed" });
  await time.advance(15 * 60_000);
  assert.equal(s.current().state, "notice");
  assert.equal(s.current().deadlineReached, true);
  assert.deepEqual(s.current().failed.map((f) => f.id), ["broken"]);
  await time.advance(60_000);
  assert.equal(fired.length, 1);
});

test("cancel stops it for good; a stored schedule restores as waiting and settles first", async () => {
  const time = fakeTime();
  const saved = [];
  const { registry, s, fired } = scheduler(time, { save: async (schedule) => saved.push(schedule) });
  registry.register(busy("a"));
  await s.set("reboot");
  assert.equal(await s.cancel(), true);
  registry.release("a");
  await time.advance(10);
  await time.advance(120_000);
  assert.equal(fired.length, 0);
  assert.equal(saved.at(-1), null, "the stored schedule is cleared");

  // After a session-runtime restart: the activity has not re-registered yet.
  const later = fakeTime(2_000_000);
  const restored = scheduler(later);
  const stored = { ...saved[0], state: "notice", fireAt: 1 };
  await restored.s.restore(stored);
  assert.equal(restored.s.current().state, "waiting", "an interrupted countdown starts over");
  restored.registry.register(busy("a"));
  await later.advance(30_000);
  assert.equal(restored.s.current().state, "waiting", "still waits for the activity that came back");
  restored.registry.release("a");
  await later.advance(10);
  await later.advance(61_000);
  assert.equal(restored.fired.length, 1);
});

// ---- logind delay inhibitor ----------------------------------------------------------------

function fakeSpawn() {
  const spawned = [];
  const spawn = (argv) => {
    const child = new EventEmitter();
    child.argv = argv;
    child.killed = null;
    child.stdin = { ended: false, end() { this.ended = true; } };
    child.kill = (signal) => { child.killed = signal; };
    spawned.push(child);
    return child;
  };
  return { spawn, spawned };
}

test("the inhibitor is a delay lock (never block), taken once and released", () => {
  const { spawn, spawned } = fakeSpawn();
  const inhibitor = new ShutdownInhibitor({ spawn });
  assert.equal(inhibitor.take("Copying"), true);
  assert.equal(inhibitor.take("Copying"), true);
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].argv.includes("--mode=delay"));
  assert.ok(!spawned[0].argv.some((arg) => arg.includes("block")));
  assert.equal(inhibitor.release(), true);
  assert.equal(spawned[0].stdin.ended, true);
  assert.equal(inhibitor.held(), false);
  spawned[0].emit("exit", 1);
  // A refusal (for example no polkit right) is not retried in a loop.
  const refused = new ShutdownInhibitor({ spawn });
  refused.take();
  spawned[1].emit("exit", 1);
  assert.equal(refused.take(), false);
  assert.equal(spawned.length, 2);
});

// ---- the service: gate, dialog, cancel -----------------------------------------------------

async function service({ performed = [], configDir, running = null, machines = [], locked = async () => false } = {}) {
  const dir = configDir || fs.mkdtempSync(path.join(os.tmpdir(), "session-end-"));
  const emitted = [];
  const notifications = [];
  const appServer = {
    io: { emit: (event, data) => emitted.push([event, data]) },
    getService: async (name) => {
      if (name === "DesktopWindowService") return { isSessionLocked: locked };
      if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => dir, getSettings: async () => ({ language: "en" }) };
      if (name === "DesktopSessionService") return { performAction: async (action) => { performed.push(action); return { accepted: true }; } };
      if (name === "DesktopAppRegistryService") return { getApps: async () => [{ id: "org.appmage.Files", name: "Files" }] };
      if (name === "OSNotificationService") return { addNotification: async (n) => notifications.push(n), listNotifications: () => notifications, dismissNotification: (id) => { notifications.splice(0, Infinity, ...notifications.filter((n) => n.id !== id)); }, removeNotification: async () => {} };
      if (name === "PtySessionService" && running) return { runningPrograms: async () => (typeof running === "function" ? running() : running) };
      throw new Error(`no ${name}`);
    },
  };
  const svc = new SessionEndService(appServer);
  await svc.initialize();
  const { spawn, spawned } = fakeSpawn();
  svc.inhibitor = new ShutdownInhibitor({ spawn });
  svc.inhibitorTiming = { takeAfterMs: 0, lingerMs: 0 };
  svc._watchPrepare = async () => {};
  svc.login = { ListInhibitors: async () => [] };
  svc.incus = { isDaemonRunning: async () => machines !== null, listInstancesStrict: async () => (typeof machines === "function" ? machines() : machines) };
  return { svc, appServer, emitted, notifications, performed, spawned, dir };
}

test("nothing busy: the logout proceeds with no dialog", async () => {
  const { svc, emitted } = await service();
  assert.deepEqual(await svc.begin("logout"), { proceed: true });
  assert.equal(emitted.filter(([e]) => e === "session-end:confirm").length, 0);
});

test("busy: one dialog request; Cancel aborts and logind is never called", async () => {
  const { svc, emitted, performed } = await service();
  svc.register(busy("copy-1"));
  const gate = await svc.begin("reboot");
  assert.equal(gate.proceed, false);
  assert.equal(gate.code, "SESSION_END_BUSY");
  assert.equal(gate.groups[0].appName, "Files");
  assert.equal(emitted.filter(([e]) => e === "session-end:confirm").length, 1);
  assert.equal((await svc.claim(gate.requestId, "surface-a")).claimed, true);
  assert.equal((await svc.claim(gate.requestId, "surface-b")).claimed, false, "only one surface shows it");
  const decided = await svc.decide(gate.requestId, "cancel");
  assert.equal(decided.performed, false);
  assert.deepEqual(performed, [], "Cancel never reaches logind or uwsm");
  await assert.rejects(svc.decide(gate.requestId, "now"), /no longer open/);
});

test("Do it anyway performs; When these finish schedules and persists with an indicator", async () => {
  const { svc, performed, notifications, dir } = await service();
  svc.register(busy("copy-1"));
  const first = await svc.begin("poweroff");
  await svc.decide(first.requestId, "now");
  assert.deepEqual(performed, ["poweroff"]);

  const second = await svc.begin("reboot");
  const answer = await svc.decide(second.requestId, "when-done", { deadlineMs: 30 * 60_000 });
  assert.equal(answer.schedule.state, "waiting");
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "session-end-schedule.json"), "utf8"));
  assert.equal(stored.action, "reboot");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const indicator = notifications.filter((n) => n.id === "session-end-schedule").at(-1);
  assert.match(indicator.title, /Restart scheduled after 1 tasks/);
  assert.ok(indicator.actions.some((a) => /cancelSchedule/.test(JSON.stringify(a))), "the indicator has Cancel");
  await svc.cancelSchedule();
  assert.equal(svc.getSchedule(), null);
  assert.deepEqual(performed, ["poweroff"]);
  svc.scheduler._clearTimer();
});

const lock = (uid, { who = "AppMageOS", what = "shutdown", mode = "delay" } = {}) => [what, who, "Saving work before shutdown", mode, uid, 4711];

test("another person's work is known by the account that holds our lock, not by the name on it", () => {
  assert.equal(othersHaveWork([], 1000), false);
  assert.equal(othersHaveWork([lock(1001)], 1000), true);
  assert.equal(othersHaveWork([lock(60001, { what: "sleep:shutdown" })], 1000), true);
  assert.equal(othersHaveWork([lock(1000)], 1000), false, "one's own");
  assert.equal(othersHaveWork([lock(0), lock(953)], 1000), false, "a service or the login screen that uses our name");
  assert.equal(othersHaveWork([lock(1001, { who: "Some program" }), lock(1001, { what: "sleep:idle", mode: "block" })], 1000), false);
  for (const unreadable of [null, undefined, "x", [null], [["shutdown", "AppMageOS", "", "delay", "somebody"]], [["shutdown", "AppMageOS"]]]) assert.equal(othersHaveWork(unreadable, 1000), true);
});

test("a restart or shutdown warns that another person has unsaved work, says no more, and can go on", async () => {
  const { svc, performed } = await service();
  svc._otherPeople = svc._otherPeople.bind(svc, 1000);
  let locks = [lock(1001)];
  svc.login = { ListInhibitors: async () => { if (locks === "down") throw new Error("no bus"); return locks; } };
  assert.deepEqual(await svc.begin("logout"), { proceed: true }, "a log out ends only one's own session");
  for (const action of ["reboot", "poweroff"]) {
    const gate = await svc.begin(action);
    assert.deepEqual(gate.groups, [{ app: "AppMageOS", appName: "AppMageOS", activities: [{ id: "people:others", app: "AppMageOS", label: "Another person is signed in and has unsaved work", kind: "unsaved", policy: "lost" }] }]);
    assert.equal((await svc.decide(gate.requestId, "now")).performed, true);
  }
  assert.deepEqual(performed, ["reboot", "poweroff"]);
  locks = "down";
  const unknown = await svc.begin("reboot");
  assert.equal(unknown.code, "SESSION_END_BUSY", "not knowing asks");
  await svc.decide(unknown.requestId, "cancel");
  locks = []; // their work is done, or its program is gone
  assert.deepEqual(await svc.begin("reboot"), { proceed: true });
});

test("\"when these finish\" never registers another person's work as one's own, and asks about it at the end", async () => {
  const { svc, performed, spawned } = await service();
  svc._otherPeople = svc._otherPeople.bind(svc, 1000);
  svc.login = { ListInhibitors: async () => [lock(1001)] };
  svc.register(busy("copy-1"));
  const gate = await svc.begin("reboot");
  await svc.decide(gate.requestId, "when-done");
  assert.deepEqual(svc.list().map((a) => a.id), ["copy-1"]);
  assert.equal(spawned.length, 1);
  const asked = await svc._fireScheduled(svc.getSchedule());
  assert.ok(asked.requestId);
  assert.deepEqual(performed, []);
  await svc.decide(asked.requestId, "cancel");
  svc.scheduler._clearTimer();
});

test("the login screen has its own question", async () => {
  const { svc } = await service();
  svc.login = { ListInhibitors: async () => [lock(1001)] };
  assert.deepEqual(await svc._otherPeople(953), []);
});

test("a lock that was refused is asked for again at the next work, not over and over", async () => {
  const { svc, spawned } = await service();
  svc.register(busy("a"));
  spawned[0].emit("exit", 1);
  svc.register(busy("b"));
  assert.equal(spawned.length, 1);
  svc.release("a"); svc.release("b");
  svc.register(busy("c"));
  assert.equal(spawned.length, 2);
  assert.equal(svc.inhibitor.held(), true);
});

test("the inhibitor is held exactly while something is busy", async () => {
  const { svc, spawned } = await service();
  assert.equal(svc.inhibitor.held(), false);
  svc.register(busy("a"));
  assert.equal(svc.inhibitor.held(), true);
  svc.register(busy("b"));
  assert.equal(spawned.length, 1);
  svc.release("a");
  assert.equal(svc.inhibitor.held(), true);
  svc.release("b");
  assert.equal(svc.inhibitor.held(), false);
  assert.equal(spawned[0].stdin.ended, true);
});

test("DesktopSessionService gates logout/reboot/poweroff and never performs while busy", async () => {
  const calls = [];
  const sessionEnd = await service();
  const appServer = { getService: async (name) => (name === "SessionEndService" ? sessionEnd.svc : name === "DesktopWindowService" ? { isSessionLocked: async () => false } : null) };
  const desktop = new DesktopSessionService(appServer);
  desktop.privilegedActions = { requestAction: async (action) => { calls.push(action); return { accepted: true }; } };
  sessionEnd.svc.register(busy("a"));
  const result = await desktop.requestAction("reboot", { origin: "assistant" });
  assert.equal(result.accepted, false);
  assert.equal(result.code, "SESSION_END_BUSY");
  assert.deepEqual(calls, [], "the privileged reboot was never requested");
  sessionEnd.svc.release("a");
  await desktop.requestAction("reboot");
  assert.deepEqual(calls, ["os.power.reboot"]);
});

test("every window hears it before the session ends, busy or not, and nobody asks; a suspend tells nobody", async () => {
  const { svc, emitted } = await service();
  const order = [];
  svc.lastChangesMs = 30;
  const appServer = { getService: async (name) => (name === "SessionEndService" ? svc : name === "DesktopWindowService" ? { isSessionLocked: async () => false } : null) };
  const desktop = new DesktopSessionService(appServer);
  const told = () => emitted.filter(([event]) => event === "session-end:preparing").length;
  desktop.privilegedActions = { requestAction: async (action) => { order.push([action, told()]); return { accepted: true }; } };
  const started = Date.now();
  await desktop.performAction("reboot");
  assert.ok(Date.now() - started >= 25, "the windows get their moment first");
  await desktop.performAction("suspend");
  assert.deepEqual(order, [["os.power.reboot", 1], ["os.power.suspend", 1]]);
  svc.lastChanges = async () => { throw new Error("gone"); };
  assert.equal((await desktop.performAction("poweroff")).accepted, true, "a failure there never stops it");
});

// ---- the Assistant -------------------------------------------------------------------------

test("the Assistant can schedule and cancel but never answers the person's dialog", async () => {
  const { svc } = await service();
  svc.register(busy("a"));
  const gate = await svc.begin("logout", { origin: "assistant" });
  const appServer = { getService: async () => svc, jobGrants: { current: () => ({ jobId: "turn:t1" }) } };
  const rpc = new SessionEndRpc(null, appServer);
  await assert.rejects(rpc.decide({ requestId: gate.requestId, decision: "now" }), /Only the person/);
  const scheduled = await rpc.schedule({ action: "reboot", deadlineMinutes: 60 });
  assert.equal(scheduled.origin, "assistant");
  assert.equal((await rpc.cancelSchedule()).cancelled, true);
});

test("an Assistant turn does not close an app that has unsaved work", async () => {
  const { svc } = await service();
  svc.register({ id: "doc", app: "org.appmage.TextEditor", label: "notes.md", kind: "unsaved" });
  const closed = [];
  const appServer = {
    jobGrants: { current: () => ({ jobId: "turn:t1" }) },
    getService: async (name) => {
      if (name === "SessionEndService") return svc;
      if (name === "DesktopAppRegistryService") return { getApps: async () => [{ id: "org.appmage.TextEditor", name: "Text Editor" }] };
      if (name === "DesktopWindowService") return { windowAction: async (p) => { closed.push(p); return { ok: true }; } };
      throw new Error(name);
    },
  };
  const rpc = new DesktopWindowRpc(null, appServer);
  const refused = await rpc.windowAction({ app: "Text Editor", action: "close" });
  assert.equal(refused.code, "UNSAVED_WORK");
  assert.deepEqual(closed, []);
  await rpc.windowAction({ app: "files", action: "close" });
  assert.equal(closed.length, 1, "other apps close as before");
  appServer.jobGrants = { current: () => null };
  await rpc.windowAction({ app: "Text Editor", action: "close" });
  assert.equal(closed.length, 2, "the person's own close is not gated here");
});

// ---- one question for unsaved documents, programs in terminals and busy work ----------------

const letter = (id = "doc-1", over = {}) => ({ id, app: "org.appmage.TextEditor", label: `${id}.txt`, kind: "unsaved", review: true, ...over });
const program = (sessionId = "s1", name = "make") => ({ sessionId, title: "build", program: name, endsWithWindow: true });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const named = (emitted, event) => emitted.filter(([e]) => e === event).map(([, data]) => data);
const listed = (request) => request.groups.flatMap((g) => g.activities.map((a) => a.label));

for (const action of ["logout", "reboot", "poweroff"]) {
  test(`${action}: unsaved documents, a program in a terminal and a copy are one question`, async () => {
    const { svc, emitted, performed } = await service({ running: [program()] });
    svc.register(letter("doc-1")); svc.register(letter("doc-2")); svc.register(busy("copy-1"));
    const gate = await svc.begin(action);
    await tick();
    assert.equal(gate.proceed, false);
    assert.equal(named(emitted, "session-end:review").length, 0, "no window asks for itself");
    const confirms = named(emitted, "session-end:confirm");
    assert.equal(confirms.length, 1);
    assert.deepEqual(listed(confirms[0]).sort(), ["Copy copy-1", "doc-1.txt", "doc-2.txt", "make"]);
    assert.deepEqual(performed, []);
    await svc.decide(gate.requestId, "now");
    assert.deepEqual(performed, [action]);
    assert.equal(named(emitted, "session-end:confirm").length, 1);
  });
}

test("only a program in a terminal: the restart asks; Cancel ends nothing; with none it goes ahead", async () => {
  let running = [program("s1", "vim")];
  const { svc, performed } = await service({ running: () => running });
  const gate = await svc.begin("reboot");
  assert.deepEqual(gate.groups[0].activities.map((a) => [a.program, a.kind, a.policy]), [["vim", "interrupts", "lost"]]);
  await svc.decide(gate.requestId, "cancel");
  assert.deepEqual(performed, []);
  running = [];
  assert.deepEqual(await svc.begin("reboot"), { proceed: true });
});

test("when what runs in the terminals is not known, the person is asked", async () => {
  const { svc } = await service({ running: () => { throw new Error("no /proc"); } });
  const gate = await svc.begin("logout");
  assert.equal(gate.proceed, false);
  assert.deepEqual(gate.groups[0].activities.map((a) => [a.label, a.program]), [["A program in a terminal", ""]]);
});

test("Save: each window saves in turn, without a second question, and then it happens", async () => {
  const { svc, emitted, performed } = await service({ running: [program()] });
  svc.register(letter("doc-1"), { owner: "win-a" });
  svc.register(letter("doc-2"), { owner: "win-b" });
  const gate = await svc.begin("reboot");
  assert.equal((await svc.decide(gate.requestId, "save")).performed, false);
  assert.deepEqual(named(emitted, "session-end:review").map((r) => [r.activityId, r.action]), [["doc-1", "reboot"]], "one window at a time");
  for (const [id, owner] of [["doc-1", "win-a"], ["doc-2", "win-b"]]) {
    assert.deepEqual(performed, []);
    svc.reviewed(gate.requestId, id, "asking", { owner });
    svc.release(id, { owner });
    svc.reviewed(gate.requestId, id, "settled", { owner });
    await tick();
  }
  assert.deepEqual(performed, ["reboot"]);
  assert.equal(named(emitted, "session-end:confirm").length, 1);
});

test("Save answered before the screen was locked ends the session; something unsaved since then waits for unlocking", async () => {
  for (const later of [false, true]) {
    let locked = false;
    const { svc, emitted, performed } = await service({ locked: async () => locked });
    svc.register(letter("doc-1"));
    const gate = await svc.begin("logout");
    await svc.decide(gate.requestId, "save");
    locked = true;
    svc.reviewed(gate.requestId, "doc-1", "asking");
    // An app's own unsaved work: no window that Save could ask.
    if (later) svc.register(letter("doc-2", { review: false }));
    svc.release("doc-1");
    svc.reviewed(gate.requestId, "doc-1", "settled");
    await tick();
    assert.deepEqual(performed, later ? [] : ["logout"]);
    if (!later) continue;
    assert.equal(named(emitted, "session-end:confirm").length, 2, "asked about again");
    await assert.rejects(svc.decide(gate.requestId, "now"), { code: "SESSION_LOCKED" });
    assert.deepEqual(performed, []);
    locked = false;
    await svc.decide(gate.requestId, "now");
    assert.deepEqual(performed, ["logout"]);
  }
});

test("a second answer given while the first one waits for the lock's state is the one that counts", async () => {
  const held = [];
  const { svc, emitted, performed } = await service({ locked: () => new Promise((resolve) => held.push(() => resolve(false))) });
  svc.register(letter("doc-1"));
  const gate = await svc.begin("logout");
  const now = svc.decide(gate.requestId, "now");
  await tick();
  await svc.decide(gate.requestId, "cancel");
  held.forEach((go) => go());
  await assert.rejects(now, { code: "NOT_FOUND" });
  assert.deepEqual(performed, []);
  // Save clicked twice: the windows save once.
  held.length = 0;
  const again = await svc.begin("logout");
  const both = [svc.decide(again.requestId, "save"), svc.decide(again.requestId, "save")];
  await tick();
  held.forEach((go) => go());
  assert.deepEqual((await Promise.allSettled(both)).map((r) => r.reason?.code || "saving"), ["saving", "BUSY"]);
  assert.equal(named(emitted, "session-end:review").length, 1);
});

test("a failed save, or a cancelled file name, cancels the whole log out", async () => {
  const { svc, emitted, performed } = await service();
  svc.register(letter("doc-1")); svc.register(letter("doc-2"));
  const gate = await svc.begin("logout");
  await svc.decide(gate.requestId, "save");
  svc.reviewed(gate.requestId, "doc-1", "asking");
  svc.reviewed(gate.requestId, "doc-1", "cancelled");
  await tick();
  assert.deepEqual(performed, []);
  assert.equal(named(emitted, "session-end:review").length, 1, "the second window is left alone");
  assert.throws(() => svc.reviewed(gate.requestId, "doc-2", "settled"), /no longer open/u);
});

test("a window that does not answer is never skipped: its work is asked about again, without Save", async () => {
  const { svc, emitted, performed } = await service();
  svc.reviewAckMs = 10;
  svc.register(letter("doc-1"));
  const gate = await svc.begin("poweroff");
  await svc.decide(gate.requestId, "save");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(performed, []);
  const confirm = named(emitted, "session-end:confirm")[1];
  assert.equal(confirm.requestId, gate.requestId);
  assert.equal(confirm.reason, "not-saved");
  assert.deepEqual(confirm.groups[0].activities.map((a) => [a.id, a.review]), [["doc-1", false]]);
  assert.equal((await svc.claim(gate.requestId, "desktop")).claimed, true);
});

test("a window that says saved while its work is still unsaved does not end the session", async () => {
  const { svc, emitted, performed } = await service();
  svc.register(letter("doc-1"));
  const gate = await svc.begin("logout");
  await svc.decide(gate.requestId, "save");
  for (let turn = 0; turn < 3; turn += 1) { svc.reviewed(gate.requestId, "doc-1", "settled"); await tick(); }
  assert.deepEqual(performed, []);
  assert.equal(named(emitted, "session-end:confirm").length, 2);
});

test("a window that crashes while saving cancels", async () => {
  const { svc, performed } = await service();
  svc.register(letter("doc-1"), { owner: "win-a" });
  const first = await svc.begin("logout");
  await svc.decide(first.requestId, "save");
  svc.reviewed(first.requestId, "doc-1", "asking", { owner: "win-a" });
  svc.releaseOwner("win-a");
  await tick();
  assert.deepEqual(performed, []);
  await assert.rejects(svc.decide(first.requestId, "now"), { code: "NOT_FOUND" });
});

/** A log out that waits for one window, which has answered `phases`. */
async function waitingFor(...phases) {
  const all = await service();
  all.svc.register(letter("doc-1", { app: "org.appmage.Files" }), { owner: "win-a" });
  const { requestId } = await all.svc.begin("logout");
  await all.svc.decide(requestId, "save");
  const say = (phase) => all.svc.reviewed(requestId, "doc-1", phase, { owner: "win-a" });
  for (const phase of phases) say(phase);
  return { ...all, requestId, say };
}

test("a window that said it closes and is gone doesn't stop the log out", async () => {
  const { svc, performed } = await waitingFor("asking", "leaving");
  assert.deepEqual(performed, []);
  svc.releaseOwner("win-a");
  await tick();
  assert.deepEqual(performed, ["logout"]);
});

test("a window that said it closes, with nothing unsaved in it any more, is not waited for", async () => {
  const before = await waitingFor("asking");
  before.svc.release("doc-1", { owner: "win-a" });
  before.say("leaving");
  const after = await waitingFor("asking", "leaving");
  after.svc.release("doc-1", { owner: "win-a" });
  await tick();
  assert.deepEqual([before.performed, after.performed], [["logout"], ["logout"]]);
});

test("a window that said it closes and stays, or never goes, cancels", async () => {
  const stays = await waitingFor("asking", "leaving", "cancelled");
  await tick();
  const stuck = await waitingFor("asking");
  stuck.svc.reviewLeavingMs = 10;
  stuck.say("leaving");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual([stays.performed, stuck.performed], [[], []]);
  await assert.rejects(stuck.svc.decide(stuck.requestId, "now"), { code: "NOT_FOUND" });
});

test("when a window stops a log out, one sentence says why; not when the person cancelled there", async () => {
  const told = async (...phases) => {
    const { svc, notifications, performed } = await waitingFor(...phases);
    if (phases.at(-1) === "asking") svc.releaseOwner("win-a");
    await tick(); await tick();
    assert.deepEqual(performed, []);
    return notifications.map((note) => [note.title, note.text, note.urgency]);
  };
  assert.deepEqual(await told("asking", "cancelled"), [["Log out", "The log out was stopped: Files still has unsaved work.", "critical"]]);
  assert.deepEqual(await told("asking"), [["Log out", "The log out was stopped: Files closed before its work was saved.", "critical"]]);
  assert.deepEqual(await told("asking", "declined"), []);
  assert.deepEqual(await told("asking", "leaving", "cancelled"), [["Log out", "The log out was stopped: Files still has unsaved work.", "critical"]]);
});

test("why the last end was stopped is said once and goes when a new one begins", async () => {
  const { svc, notifications, requestId, say } = await waitingFor("asking", "cancelled");
  await tick();
  assert.equal(notifications.length, 1);
  assert.throws(() => say("cancelled"), { code: "NOT_FOUND" }, `${requestId} is over`);
  const again = await svc.begin("logout");
  assert.deepEqual(notifications, []);
  await svc.decide(again.requestId, "save");
  svc.reviewed(again.requestId, "doc-1", "cancelled", { owner: "win-a" });
  await tick();
  assert.equal(notifications.length, 1);
});

test("a request older than ten minutes is closed too when its window gives no answer", async () => {
  const { svc, emitted, notifications, performed, requestId } = await waitingFor("asking");
  svc.requests.get(requestId).createdAt -= 11 * 60_000;
  svc.releaseOwner("win-a");
  await tick();
  assert.deepEqual([svc.requests.size, performed], [0, []]);
  assert.deepEqual(named(emitted, "session-end:closed").map((event) => [event.requestId, event.decision]), [[requestId, "cancel"]]);
  assert.equal(notifications.length, 1);
});

test("Cancel in the session's own question says nothing more", async () => {
  const { svc, notifications } = await service();
  svc.register(letter("doc-1"));
  const gate = await svc.begin("reboot");
  await svc.decide(gate.requestId, "cancel");
  await tick();
  assert.deepEqual(notifications, []);
});

test("unsaved work or a program that was not in the question is asked about, not dropped", async () => {
  let running = [program()];
  const { svc, emitted, performed } = await service({ running: () => running });
  svc.register(letter("doc-1"));
  const gate = await svc.begin("reboot");
  await svc.claim(gate.requestId, "desktop");
  svc.register(letter("doc-2"));
  assert.equal((await svc.decide(gate.requestId, "now")).askedAgain, true);
  await svc.claim(gate.requestId, "desktop");
  running = [program(), program("s2", "ssh")];
  assert.equal((await svc.decide(gate.requestId, "now")).askedAgain, true);
  assert.deepEqual(performed, []);
  await svc.claim(gate.requestId, "desktop");
  await svc.decide(gate.requestId, "now");
  assert.deepEqual(performed, ["reboot"]);
  assert.equal(named(emitted, "session-end:confirm").length, 3);
});

test("pressing Restart again is the same question; what is new since then is not taken as agreed", async () => {
  const { svc, performed } = await service();
  svc.register(letter("doc-1"), { owner: "win-a" });
  const one = await svc.begin("reboot");
  await svc.claim(one.requestId, "desktop");
  svc.register(letter("doc-2"));
  const two = await svc.begin("reboot");
  assert.equal(one.requestId, two.requestId);
  assert.equal((await svc.decide(one.requestId, "now")).askedAgain, true);
  svc.release("doc-2");
  await svc.decide(one.requestId, "save");
  assert.throws(() => svc.reviewed(one.requestId, "doc-1", "settled", { owner: "win-b" }), { code: "FORBIDDEN" });
  await assert.rejects(svc.decide(one.requestId, "now"), { code: "BUSY" }, "nothing skips a save that is running");
  assert.equal((await svc.claim(one.requestId, "desktop")).claimed, false);
  const appServer = { getService: async () => svc, jobGrants: { current: () => ({ jobId: "turn:t1" }) } };
  await assert.rejects(new SessionEndRpc(null, appServer).reviewed({ requestId: one.requestId, activityId: "doc-1", phase: "settled" }), /Only the person/u);
  svc.release("doc-1", { owner: "win-a" });
  await tick();
  assert.deepEqual(performed, ["reboot"]);
  const other = await svc.begin("reboot");
  assert.deepEqual(other, { proceed: true });
});

test("a desktop page that goes away gives its question back", async () => {
  const { svc } = await service();
  svc.register(letter("doc-1"));
  const gate = await svc.begin("logout");
  await svc.claim(gate.requestId, "page-1");
  assert.equal((await svc.claim(gate.requestId, "page-2")).claimed, false);
  svc.releaseOwner("page-1");
  assert.equal((await svc.claim(gate.requestId, "page-2")).claimed, true);
});

test("when these finish waits for the program in the terminal, and asks about one started later", async () => {
  let running = [program()];
  const { svc, emitted, performed } = await service({ running: () => running });
  svc.programsPollMs = 5;
  svc.scheduler.preFireMs = 20;
  const gate = await svc.begin("reboot");
  const { schedule } = await svc.decide(gate.requestId, "when-done");
  assert.deepEqual(schedule.waitFor.map((w) => w.label), ["make"]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(svc.getSchedule().state, "waiting", "make is still running");
  running = [program("s2", "vim")];
  // As long as it takes on a slow computer, not a fixed 80 ms.
  for (let i = 0; i < 500 && !named(emitted, "session-end:confirm")[1]; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(performed, []);
  const confirm = named(emitted, "session-end:confirm")[1];
  assert.deepEqual(listed(confirm), ["vim"]);
  await svc.decide(confirm.requestId, "now");
  assert.deepEqual(performed, ["reboot"]);
  assert.equal(svc.list().length, 0);
});

test("the Assistant sees the programs too, and cancelling a schedule stops waiting for them", async () => {
  const { svc } = await service({ running: [program()] });
  const rpc = new SessionEndRpc(null, { getService: async () => svc });
  assert.deepEqual((await rpc.list()).groups.map((g) => [g.app, g.activities[0].program]), [["org.appmage.Terminal", "make"]]);
  assert.deepEqual((await svc.schedule("reboot")).waitFor.map((w) => w.label), ["make"]);
  await svc.cancelSchedule();
  assert.equal(svc.list().length, 0);
});

// ---- virtual machines ----------------------------------------------------------------------

const vm = (name = "windows", more = {}) => ({ name, type: "virtual-machine", status: "Running", ephemeral: false, ...more });

test("a running virtual machine: a restart and a shutdown ask, a log out leaves it running", async () => {
  let machines = [vm(), vm("trial", { ephemeral: true }), vm("old", { status: "Stopped" }), vm("web", { type: "container" })];
  const { svc, performed } = await service({ machines: () => machines });
  assert.deepEqual(await svc.begin("logout"), { proceed: true });
  const gate = await svc.begin("reboot");
  assert.equal(gate.proceed, false);
  assert.deepEqual(gate.groups.map((g) => [g.app, g.activities.map((a) => [a.program, a.kind, a.erased === true])]),
    [["org.appmage.Machines", [["windows", "interrupts", false], ["trial", "interrupts", true]]]]);
  await svc.decide(gate.requestId, "cancel");
  assert.deepEqual(performed, []);
  assert.equal((await svc.begin("poweroff")).proceed, false);
  machines = [];
  assert.deepEqual(await svc.begin("reboot"), { proceed: true });
});

test("a virtual machine started while the question is open is asked about, not cut off", async () => {
  let machines = [vm()];
  const { svc, performed } = await service({ machines: () => machines });
  const gate = await svc.begin("reboot");
  await svc.claim(gate.requestId, "page");
  machines = [vm(), vm("second")];
  assert.equal((await svc.decide(gate.requestId, "now")).askedAgain, true);
  assert.deepEqual(performed, []);
  await svc.claim(gate.requestId, "page");
  await svc.decide(gate.requestId, "now");
  assert.deepEqual(performed, ["reboot"]);
});

test("when these finish waits until the virtual machine is off", async () => {
  let machines = [vm("trial", { ephemeral: true })];
  const { svc, performed } = await service({ machines: () => machines });
  svc.programsPollMs = 5;
  svc.scheduler.preFireMs = 10;
  await svc.schedule("poweroff");
  assert.deepEqual((await svc.busyGroups())[0].activities.map((a) => a.label).slice(0, 1), ["trial"]);
  assert.equal((await svc.begin("poweroff")).groups[0].activities[0].erased, true, "still said while it is waited for");
  await svc.decide([...svc.requests.keys()][0], "when-done");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(performed, []);
  machines = [];
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(performed, ["poweroff"]);
});

test("not knowing which virtual machines run asks; an account that may not use them is not asked", async () => {
  const failing = (error) => service({ machines: () => { throw error; } });
  const { svc } = await failing(new Error("incus is stuck"));
  assert.deepEqual((await svc.begin("reboot")).groups[0].activities.map((a) => [a.label, a.program]), [["A virtual machine", ""]]);
  const denied = await failing(Object.assign(new Error("denied"), { code: "EACCES" }));
  assert.deepEqual(await denied.svc.begin("reboot"), { proceed: true });
  const none = await service({ machines: null });
  assert.deepEqual(await none.svc.begin("reboot"), { proceed: true });
});

test("a schedule does not wait for an open document; it asks when the time comes", async () => {
  const { svc } = await service();
  svc.register(letter("doc-1")); svc.register(busy("copy-1"));
  const schedule = await svc.schedule("reboot", {});
  assert.deepEqual(schedule.waitFor.map((w) => w.id), ["copy-1"]);
  svc.scheduler._clearTimer();
});

test("restarting for an update asks first, and applies the update only after the answer", async () => {
  const { svc, emitted } = await service();
  svc.lastChangesMs = 0;
  const applied = [], told = () => named(emitted, "session-end:preparing").length;
  const updates = Object.assign(Object.create(OSUpdateService.prototype), {
    appServer: { getService: async (name) => name === "Root1ClientService" ? { run: async (args) => { applied.push(args[0]); return { ok: true }; } } : svc },
  });
  assert.deepEqual(await updates.applyNow(), { ok: true });
  assert.deepEqual(applied, ["system-update-apply"], "nothing unsaved: at once");
  assert.equal(told(), 1, "the windows heard it first");
  svc.register(letter("doc-1"));
  const waiting = await updates.applyNow();
  assert.equal(waiting.accepted, false);
  assert.equal(applied.length, 1);
  await svc.decide(waiting.requestId, "save");
  svc.release("doc-1");
  for (let i = 0; i < 200 && applied.length < 2; i += 1) await tick(); // a busy machine takes longer
  assert.deepEqual(applied, ["system-update-apply", "system-update-apply"]);
  assert.equal(told(), 2);
});

test("the Assistant's close goes to the window's own question; the answer is never the Assistant's", async () => {
  const { svc } = await service();
  svc.register(letter("doc-1"));
  const closed = [];
  const appServer = {
    jobGrants: { current: () => ({ jobId: "turn:t1" }) },
    getService: async (name) => {
      if (name === "SessionEndService") return svc;
      if (name === "DesktopAppRegistryService") return { getApps: async () => [{ id: "org.appmage.TextEditor", name: "Text Editor" }] };
      if (name === "DesktopWindowService") return { windowAction: async (p) => { closed.push(p); return { ok: false, code: "NOT_CONFIRMED" }; } };
      throw new Error(name);
    },
  };
  const result = await new DesktopWindowRpc(null, appServer).windowAction({ app: "Text Editor", action: "close" });
  assert.equal(closed.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNSAVED_WORK");
  assert.equal(result.asked, true);
  svc.release("doc-1");
  svc.appUnsaved({ appId: "org.appmage.TextEditor", windowId: "w1", label: "Draft" });
  assert.equal((await new DesktopWindowRpc(null, appServer).windowAction({ app: "Text Editor", action: "close" })).asked, true, "an installed app's window asks too");
  assert.equal(closed.length, 2);
});

test("an installed app's unsaved work is named at a restart, only for itself, and never waited for", async () => {
  const { svc, emitted, performed } = await service();
  const rpc = new SessionEndRpc(null, { getService: async () => svc });
  assert.deepEqual(await rpc.appUnsaved({ appId: "local.me.Notes", windowId: "w1", label: "Shopping" }), { registered: true, renewWithinMs: 600_000 });
  svc.register(busy("copy-1"));
  assert.deepEqual((await svc.schedule("reboot", {})).waitFor.map((w) => w.id), ["copy-1"], "it does not finish by itself");
  await svc.cancelSchedule();
  svc.release("copy-1");
  const gate = await svc.begin("reboot");
  assert.equal(gate.proceed, false);
  assert.deepEqual(gate.groups.map((g) => [g.app, g.activities[0].label, g.activities[0].kind]), [["local.me.Notes", "Shopping", "unsaved"]]);
  assert.equal(emitted.filter(([e]) => e === "session-end:review").length, 0, "the app cannot hold up the restart with its own question");
  assert.equal(emitted.filter(([e]) => e === "session-end:confirm").length, 1);
  await svc.decide(gate.requestId, "cancel");
  assert.deepEqual(performed, []);
  assert.deepEqual(await rpc.appUnsaved({ appId: "local.me.Notes", windowId: "w1" }), { registered: false, released: true });
  assert.deepEqual(await svc.begin("reboot"), { proceed: true }, "saved: nothing to ask");
  for (let i = 0; i < 20; i += 1) await rpc.appUnsaved({ appId: "local.me.Notes", windowId: `n${i}`, label: "x" });
  await assert.rejects(rpc.appUnsaved({ appId: "local.me.Notes", windowId: "one-more", label: "x" }), { code: "LIMIT_EXCEEDED" });
  await rpc.appUnsaved({ appId: "local.me.Notes", windowId: "n0", label: "renewed" });
});

test("the words of an installed app stay one short, plain line in the question", async () => {
  const { svc } = await service();
  const shown = (label) => { svc.appUnsaved({ appId: "local.me.Notes", windowId: "w1", label }); return svc.list().find((a) => a.app === "local.me.Notes").label; };
  assert.equal(shown("List\n\nRestart\u2028now"), "List Restart now");
  assert.equal(shown("a\u202egnp.exe\u2066\u200b"), "agnp.exe");
  assert.equal(shown("க்ஷ \u0915\u094d\u200d\u0937"), "க்ஷ \u0915\u094d\u200d\u0937", "joiners belong to the script");
  const long = shown("😀".repeat(80));
  assert.equal(Array.from(long).length, 60);
  assert.ok(long.endsWith("…") && !long.includes("\ufffd"));
  assert.equal(shown("\u202e\u200b"), "local.me.Notes", "still unsaved work, named by the app");
});

test("an installed app may report only its own unsaved work", () => {
  const gate = new PermissionGate({ file: path.join(os.tmpdir(), "no-such-grants.json") });
  const caller = { userId: "unix:1000", appId: "local.me.Notes", trust: "local", osUser: { home: "/home/someone" } };
  const ask = (method, params) => gate.decide(caller, { metadata: getRpcMethods(SessionEndRpc).get(method) }, params).ok;
  assert.equal(ask("appUnsaved", { appId: "local.me.Notes", windowId: "w1", label: "Mine" }), true);
  assert.equal(ask("appUnsaved", { appId: "local.me.Other", windowId: "w1", label: "Not mine" }), false);
  for (const method of ["register", "reviewed", "decide", "list"]) assert.equal(ask(method, { appId: "local.me.Notes" }), false, method);
});

// ---- first owners --------------------------------------------------------------------------

test("a visible background task (copy, install) is busy work until it ends", async () => {
  const { svc } = await service();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-"));
  const runner = new TaskRunnerService({ io: { emit() {} }, getService: async (name) => (name === "SessionEndService" ? svc : { addNotification: async () => {} }) }, { statePath: path.join(dir, "jobs.json") });
  await runner.initialize();
  const task = runner.createTask("copy", "Copying 2 items...");
  const hidden = runner.createTask("download", "probe", true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(svc.list().map((a) => [a.id, a.app]), [[`task:${task.id}`, "org.appmage.Files"]]);
  assert.equal(svc.list().some((a) => a.id === `task:${hidden.id}`), false);
  task.status = "failed";
  runner.updateTask(task, {});
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(svc.list().length, 0);
});

// Live 2026-12-06: the service starts eagerly with no request, and the first SessionEndRpc
// call failed with "Authenticated OS user context is required".
test("the service starts without a request context and still stores the schedule", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-end-ctx-"));
  const appServer = {
    io: { emit() {} },
    getService: async (name) => {
      if (name === "DesktopWindowService") return { isSessionLocked: async () => false };
      if (name === "OSConfigurationService") return { getCurrentUserConfigDir: (user) => { if (!user) throw new Error("Authenticated OS user context is required."); return dir; }, getSettings: async () => ({}) };
      if (name === "OSNotificationService") return { addNotification: async () => {}, dismissNotification: async () => {} };
      throw new Error(name);
    },
  };
  const svc = new SessionEndService(appServer);
  await svc.initialize();
  svc.inhibitor = new ShutdownInhibitor({ spawn: fakeSpawn().spawn });
  svc._watchPrepare = async () => {};
  svc.register(busy("a"));
  await svc.schedule("reboot");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "session-end-schedule.json"), "utf8")).action, "reboot");
  await svc.cancelSchedule();
  svc.scheduler._clearTimer();
});

// Measured on the dev VM 2026-12-06: taking the inhibitor (spawning systemd-inhibit) cost
// ~1 ms p50 / 2 ms p95 per otherwise-idle Assistant turn. It is now taken after work has been busy
// a moment and kept briefly after, so back-to-back turns spawn it once.
test("the inhibitor is taken after a moment of busy work and lingers, so short turns don't spawn it", async () => {
  const { svc, spawned } = await service();
  svc.inhibitorTiming = { takeAfterMs: 40, lingerMs: 60 };
  svc.register(busy("turn-1"));
  svc.release("turn-1");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(spawned.length, 0, "a turn shorter than the wait spawns nothing");
  svc.register(busy("job"));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(svc.inhibitor.held(), true);
  svc.release("job");
  svc.register(busy("turn-2"));
  svc.release("turn-2");
  assert.equal(svc.inhibitor.held(), true, "kept between back-to-back work");
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(svc.inhibitor.held(), false, "released after the linger");
  assert.equal(spawned.length, 1);
});
