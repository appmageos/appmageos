// Busy work at logout / restart / shutdown. One registry of activities, one dialog,
// "when these finish", and a logind delay inhibitor for shutdowns from elsewhere.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ActivityRegistry, EndScheduler, ShutdownInhibitor } from "../src/server/desktop/SessionEnd.js";
import SessionEndService from "../src/server/services/SessionEndService.js";
import DesktopSessionService from "../src/server/services/DesktopSessionService.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";
import SessionEndRpc from "../src/server/rpc/SessionEndRpc.js.transpiled.mjs";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";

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

async function service({ performed = [], configDir } = {}) {
  const dir = configDir || fs.mkdtempSync(path.join(os.tmpdir(), "session-end-"));
  const emitted = [];
  const notifications = [];
  const appServer = {
    io: { emit: (event, data) => emitted.push([event, data]) },
    getService: async (name) => {
      if (name === "OSConfigurationService") return { getCurrentUserConfigDir: () => dir, getSettings: async () => ({ language: "en" }) };
      if (name === "DesktopSessionService") return { performAction: async (action) => { performed.push(action); return { accepted: true }; } };
      if (name === "DesktopAppRegistryService") return { getApps: async () => [{ id: "org.appmage.Files", name: "Files" }] };
      if (name === "OSNotificationService") return { addNotification: async (n) => notifications.push(n), dismissNotification: async () => {}, removeNotification: async () => {} };
      throw new Error(`no ${name}`);
    },
  };
  const svc = new SessionEndService(appServer);
  await svc.initialize();
  const { spawn, spawned } = fakeSpawn();
  svc.inhibitor = new ShutdownInhibitor({ spawn });
  svc.inhibitorTiming = { takeAfterMs: 0, lingerMs: 0 };
  svc._watchPrepare = async () => {};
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
  const appServer = { getService: async (name) => (name === "SessionEndService" ? sessionEnd.svc : null) };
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
