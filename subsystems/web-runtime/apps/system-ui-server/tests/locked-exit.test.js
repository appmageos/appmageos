// Ending the session at a locked screen (session-end.md, "On a locked screen"): only when nothing can be lost, whoever asks.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import DesktopSessionService from "../src/server/services/DesktopSessionService.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { SessionLock, sessionLocked } from "../src/server/desktop/SessionLock.js";
import { LoginScreenStore } from "../src/server/helpers/login-screen.js";
import SessionEndService from "../src/server/services/SessionEndService.js";
import { LOCKED_EXIT_SENTENCE, LOCKED_EXITS, lockedExitQuestions, lockedExitRefusal } from "../src/server/desktop/LockedExit.js";

const MACHINES = "org.appmage.Machines::MachinesService";

/** Services of a session with nothing open and nothing running. */
const quiet = () => ({
  SessionEndService: { list: () => [], begin: async () => ({ proceed: true }) },
  DesktopWindowService: { isSessionLocked: async () => true, listOpenWindows: async () => [] },
  RootJobService: { listTasks: async () => [] },
  TaskRunnerService: { listTasks: () => [] },
  RemovableMediaService: { writeOut: async () => {} },
  OSUpdateService: { getStatus: async () => ({ state: "IDLE" }) },
  VoipService: { listCalls: () => [] },
  PowerService: { countRemoteSessions: async () => 0, suspendGate: async ({ confirmed }) => ({ proceed: confirmed }) },
  [MACHINES]: { runningNow: async () => [] },
  OSConfigurationService: { getSettings: async () => ({ language: "en" }), loginScreen: { readSettings: async () => ({}) } },
});
const quietLogin = { ListSessions: async () => [["1", 1000, "a", "seat0", "/1"], ["2", 1000, "a", "", "/manager"], ["c1", 953, "greeter", "seat0", "/2"]], ListInhibitors: async () => [["shutdown", "a", "b", "delay", 1000, 5]] };
const refusal = (action, services, login = quietLogin) => {
  const all = { DesktopSessionService: { installRunning: async () => false }, ...services };
  return lockedExitRefusal(lockedExitQuestions(action, { uid: 1000, login: async () => login, sessionClass: async (path) => (path === "/manager" ? "manager" : "user"), service: async (name) => all[name] || Promise.reject(new Error(name)) }), { timeoutMs: 60 });
};

function session(services) {
  const performed = [];
  const service = Object.create(DesktopSessionService.prototype);
  Object.assign(service, {
    log: { info() {}, warn() {}, error() {} },
    appServer: { getService: async (name) => { if (name === "DesktopSessionService") return service; if (!services[name]) throw new Error(`no ${name}`); return services[name]; } },
    performAction: async (action) => { performed.push(action); return { accepted: true, action }; },
  });
  return { service, performed };
}

test("with nothing unsaved and nothing running each action may be done", async () => {
  for (const action of LOCKED_EXITS) assert.equal(await refusal(action, quiet()), null, action);
});

test("every service that is asked exists under that name and has that method", async () => {
  // A wrong name would refuse for ever, without a word about it.
  const read = (file) => readFile(new URL(file, import.meta.url), "utf8");
  const backends = await read("../src/server/application-backends.generated.js");
  const services = { ...quiet(), DesktopSessionService: { installRunning: 1 } };
  delete services.OSConfigurationService;
  for (const [name, methods] of Object.entries(services)) {
    const [app, inner] = name.split("::");
    const text = inner ? await read("../../machines/src/server/services/MachinesService.js") : await read(`../src/server/services/${name}.js`);
    if (inner) assert.ok(backends.includes(`"${app}"`) && backends.includes(`"name": "${inner}"`), name);
    for (const method of Object.keys(methods)) assert.match(text, new RegExp(`^  (async )?${method}\\(`, "m"), `${name}.${method}`);
  }
});

test("a plugged-in disk that can't be asked to take its last data refuses", async () => {
  const services = { ...quiet(), RemovableMediaService: { writeOut: async () => { throw new Error("x"); } } };
  for (const action of LOCKED_EXITS) assert.equal(await refusal(action, services), "disk: no answer");
});

test("each kind of work refuses", async () => {
  const work = {
    activity: { SessionEndService: { list: () => [{ id: "a" }] } },
    window: { DesktopWindowService: { listOpenWindows: async () => [{ nativeAppId: "org.appmage.Files" }, { nativeAppId: "gimp" }] } },
    job: { RootJobService: { listTasks: async () => [{ status: "running" }] } },
    task: { TaskRunnerService: { listTasks: () => [{ status: "running" }] } },
    update: { OSUpdateService: { getStatus: async () => ({ state: "TRANSFERRING_ROOT" }) } },
    install: { DesktopSessionService: { installRunning: async () => true } },
    call: { VoipService: { listCalls: () => [{ state: "RINGING" }] } },
    remote: { PowerService: { countRemoteSessions: async () => 1 } },
    machine: { [MACHINES]: { runningNow: async () => ["box"] } },
  };
  for (const [name, changed] of Object.entries(work)) for (const action of LOCKED_EXITS) assert.equal(await refusal(action, { ...quiet(), ...changed }), name, `${name}, ${action}`);
});

test("a window without a known app counts as unsaved, our own viewers don't", async () => {
  const windows = (nativeAppId) => ({ ...quiet(), DesktopWindowService: { listOpenWindows: async () => [{ nativeAppId }] } });
  assert.equal(await refusal("logout", windows(undefined)), "window");
  assert.equal(await refusal("logout", windows("org.appmage.Draw")), "window");
  assert.equal(await refusal("logout", windows("org.appmage.Calculator")), null);
});

test("our own apps are known by what the shell wrote behind the title, as the compositor names the shell for all of them", async () => {
  // The records as the server really makes them from the compositor's list.
  const apps = ["org.appmage.Files", "org.appmage.Settings", "org.appmage.Draw"].map((id) => ({ id, name: id.split(".").pop() }));
  const windows = Object.assign(Object.create(DesktopWindowService.prototype), { appHostWindowMap: new Map(), getExecutableName: () => "" });
  const open = (app_id, title, id = title, incarnation = title) => windows.normalizeCompositorWindow({ id, app_id, title, incarnation }, apps);
  const answer = (...list) => refusal("logout", { ...quiet(), DesktopWindowService: { listOpenWindows: async () => list } });
  const shell = "com.appmage.shell.desktop";
  const files = open(shell, "Files | shared-org.appmage.Files - AppMageOS - org.appmage.Files");
  assert.equal(files.nativeAppId, shell);
  assert.equal(await answer(files, open(shell, "Settings | singleton-org.appmage.Settings - AppMageOS - org.appmage.Settings")), null);
  assert.equal(await answer(files, open(shell, "Plan | 3f2a - AppMageOS - org.appmage.Draw")), "window", "an editor");
  assert.equal(await answer(open(shell, "x | y - AppMageOS - org.appmage.Files | 3f2a - AppMageOS - org.appmage.Draw")), "window", "a document's name is not the app");
  assert.equal(await answer(open(shell, "Files")), "window", "a window of the shell that carries no app");
  assert.equal(await answer(open(shell, "Files | - AppMageOS - org.appmage.Files")), "window", "no instance");
  assert.equal(await answer(open("gimp", "Files | 1 - AppMageOS - org.appmage.Files")), "window", "another program with our title");
  // The compositor uses the id of a closed window again, here without a list in between.
  open(shell, "Files | 1 - AppMageOS - org.appmage.Files", 5, "a");
  const next = open(shell, "Plan | 3f2a - AppMageOS - org.appmage.Draw", 5, "b");
  assert.equal(await answer(next), "window", "an editor with the id of the closed Files window");
  assert.equal(next.appId, "org.appmage.Draw", "the dock shows it as what it is");
});

test("another signed-in person and a program that holds the shutdown stop a restart, not a sign-out", async () => {
  const other = { ...quietLogin, ListSessions: async () => [["2", 1001, "b", "seat0", "/3"]] };
  for (const [id, uid] of [["homed's own number", 60001], ["the same person over SSH", 1000]]) {
    const login = { ...quietLogin, ListSessions: async () => [["1", 1000, "a", "seat0", "/1"], ["2", uid, "b", "", "/3"]] };
    assert.equal(await refusal("poweroff", quiet(), login), "people", id);
  }
  const weak = { ...quietLogin, ListInhibitors: async () => [["shutdown", "a", "b", "block-weak", 1000, 5]] };
  assert.equal(await refusal("reboot", quiet(), weak), "held");
  const held = { ...quietLogin, ListInhibitors: async () => [["idle:shutdown", "a", "b", "block", 1000, 5]] };
  assert.deepEqual([await refusal("reboot", quiet(), other), await refusal("poweroff", quiet(), held), await refusal("logout", quiet(), other)], ["people", "held", null]);
});

test("a question that fails or never answers refuses", async () => {
  for (const name of ["SessionEndService", "DesktopWindowService", "RootJobService", "TaskRunnerService", "OSUpdateService", "VoipService", "PowerService", MACHINES]) {
    assert.match(await refusal("logout", { ...quiet(), [name]: null }), /no answer/, name);
  }
  assert.equal(await refusal("logout", { ...quiet(), [MACHINES]: { runningNow: () => new Promise(() => {}) } }), "machine: no answer");
  assert.equal(await refusal("logout", { ...quiet(), OSUpdateService: { getStatus: async () => ({}) } }), "update");
});

test("every way to end a locked session gets the same refusal, and nothing is done", async () => {
  for (const action of ["logout", "reboot", "poweroff", "shutdown"]) {
    const { service, performed } = session({ ...quiet(), DesktopWindowService: { isSessionLocked: async () => true, listOpenWindows: async () => [{ nativeAppId: "gimp" }] } });
    for (const context of [{}, { origin: "assistant" }, { atLockScreen: true }]) {
      const { action: _, ...answer } = await service.requestAction(action, context);
      assert.deepEqual(answer, { accepted: false, code: "LOCKED_WITH_WORK", error: LOCKED_EXIT_SENTENCE }, action);
    }
    assert.deepEqual(performed, []);
  }
});

test("the lock page is asked strictly also while the server doesn't know of the lock", async () => {
  const { service, performed } = session({ ...quiet(), DesktopWindowService: { isSessionLocked: async () => false, listOpenWindows: async () => [{ nativeAppId: "gimp" }] } });
  assert.equal((await service.requestAction("logout", { atLockScreen: true })).code, "LOCKED_WITH_WORK");
  assert.equal((await service.requestAction("logout", {})).accepted, true);
  assert.deepEqual(performed, ["logout"]);
});

test("the administrator's switch refuses the three actions and leaves suspend", async () => {
  const { service, performed } = session({ ...quiet(), OSConfigurationService: { getSettings: async () => ({}), loginScreen: { readSettings: async () => ({ lockScreenActions: false }) } } });
  assert.equal((await service.requestAction("logout", { atLockScreen: true })).accepted, false);
  assert.equal((await service.requestAction("suspend", { atLockScreen: true })).accepted, true);
  assert.deepEqual(performed, ["suspend"]);
});

test("only a really locked screen skips the question before suspending", async () => {
  const { service, performed } = session({ ...quiet(), DesktopWindowService: { isSessionLocked: async () => false } });
  assert.equal((await service.requestAction("suspend", { atLockScreen: true })).accepted, false);
  assert.deepEqual(performed, []);
});

test("a switch that can't be read, or a lock state nobody can tell, refuses", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "greeter-"));
  const loginScreen = new LoginScreenStore({ own: true, dir: folder });
  assert.deepEqual(await loginScreen.readSettings(), {});
  const damaged = session({ ...quiet(), OSConfigurationService: { getSettings: async () => ({}), loginScreen } });
  await writeFile(path.join(folder, "greeter.json"), "{");
  assert.equal((await damaged.service.requestAction("logout", {})).accepted, false);
  const unknown = session({ ...quiet(), DesktopWindowService: null });
  assert.equal((await unknown.service.requestAction("logout", {})).code, "LOCKED_WITH_WORK");
  assert.deepEqual([...damaged.performed, ...unknown.performed], []);
  await rm(folder, { recursive: true });
});

// No other person holds a lock (logind is asked before a restart or shutdown).
const NOBODY_ELSE = { ListInhibitors: async () => [] };

test("no new schedule while locked; cancelling one works", async () => {
  const service = Object.create(SessionEndService.prototype);
  const set = [];
  let locked = true;
  Object.assign(service, { appServer: { getService: async () => ({ isSessionLocked: async () => locked }) }, scheduler: { set: async (action) => set.push(action), cancel: async () => true }, login: NOBODY_ELSE });
  await assert.rejects(service.schedule("reboot"), { code: "SESSION_LOCKED" });
  await service.cancelSchedule();
  assert.deepEqual(set, []);
  locked = false;
  await service.schedule("reboot");
  assert.deepEqual(set, ["reboot"]);
});

test("until the lock's state was read, no schedule and no exit is taken; the login screen has no lock", async () => {
  const windows = Object.create(DesktopWindowService.prototype);
  const source = { lockKnown: false, start: async () => {} };
  windows.sessionLock = new SessionLock({ createSource: () => source });
  const appServer = { getService: async () => windows };
  const service = Object.assign(Object.create(SessionEndService.prototype), { appServer, scheduler: { set: async () => "set" }, login: NOBODY_ELSE });
  await assert.rejects(service.schedule("reboot"), { code: "SESSION_LOCKED" });
  assert.equal(await sessionLocked(appServer, { onLoginScreen: () => true }), false);
  source.lockKnown = true;
  assert.equal(await service.schedule("reboot"), "set");
  windows.sessionLock = undefined;
  assert.equal(await sessionLocked(appServer), null);
});

test("a question left open under the lock is answered after unlocking", async () => {
  let locked = true;
  const service = Object.create(SessionEndService.prototype);
  Object.assign(service, { appServer: { getService: async () => ({ isSessionLocked: async () => locked }) }, _request: () => ({ requestId: "r", action: "logout" }), requests: new Map() });
  await assert.rejects(service.decide("r", "now"), { code: "SESSION_LOCKED" });
  locked = false;
  // Whatever the stand-in lacks after the gate, the lock no longer refuses it.
  assert.notEqual(await service.decide("r", "now").then(() => null, (error) => error.code), "SESSION_LOCKED");
});
