import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import PtySessionService from "../src/server/services/PtySessionService.js";

function harness(home) {
  const service = Object.create(PtySessionService.prototype);
  Object.assign(service, {
    sessions: new Map(), restoreLayout: new Map(), streamTokens: new Map(), disconnectTimers: new Map(),
    log: { info() {}, warn() {}, error() {} },
    identity: { resolveUserByName: username => ({ username, uid: username === "bob" ? 1001 : 1000, gid: 1000, home }) },
    assertUser() {},
    getSettings: async () => ({ closeBehavior: "keep-until-logout" }),
    profileFor: async () => ({ shell: "/bin/sh" }),
    resolveShell: async () => "/bin/sh",
    resolveCwd: async (_user, requested) => requested || home,
    buildEnvironment: () => ({}),
    spawnPtyHelper: () => ({ onData() {}, onExit() {}, write() {}, kill() {} }),
    attachSocket: () => ({ streamToken: "token" }),
    ownerKey: user => `unix:${user.uid}`,
    handleOutput() {}, handleExit() {}, pendingRestore: null
  });
  return service;
}
const USER = { username: "alice", uid: 1000, gid: 1000, home: "" };
const stateFile = home => path.join(home, ".local/state/appmage/apps/org.appmage.Terminal/profiles/default/session.json");
const read = home => JSON.parse(fs.readFileSync(stateFile(home), "utf8"));

async function withHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-pty-restore-"));
  USER.home = home;
  try { await run(home, harness(home)); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

test("each session has a stable restore identity that is not its access id and is saved with the order and active flag", async () => withHome(async (home, service) => {
  const a = await service.createSession({ ...USER }, "s", { title: "a" });
  const b = await service.createSession({ ...USER }, "s", { title: "b" });
  assert.match(a.restoreKey, /^[0-9a-f-]{36}$/u);
  assert.notEqual(a.restoreKey, a.id);
  assert.notEqual(a.restoreKey, b.restoreKey);
  const saved = await service.saveRestoreOrder({ ...USER }, { sessionIds: [b.id, a.id], activeSessionId: a.id });
  assert.deepEqual(saved, { success: true, sessionIds: [b.id, a.id], activeSessionId: a.id });
  const file = read(home);
  assert.deepEqual(file.sessions.map(item => item.restoreKey), [b.restoreKey, a.restoreKey]);
  assert.deepEqual(file.sessions.map(item => item.active), [false, true]);
  assert.equal(file.activeRestoreKey, a.restoreKey);
  assert.equal(JSON.stringify(file).includes(a.id), true, "the legacy activeSessionId stays for older readers");
  assert.deepEqual(service.listSessions({ ...USER }).map(item => item.id), [b.id, a.id], "the live list follows the saved order");
}));

test("a later rename, create or close keeps the saved order and the selected tab", async () => withHome(async (home, service) => {
  const [a, b, c] = [];
  for (const title of ["a", "b", "c"]) (service._made ||= []).push(await service.createSession({ ...USER }, "s", { title }));
  const [first, second, third] = service._made;
  await service.saveRestoreOrder({ ...USER }, { sessionIds: [third.id, first.id, second.id], activeSessionId: second.id });
  await service.setSessionTitle({ ...USER }, first.id, { title: "renamed", locked: true });
  const file = read(home);
  assert.deepEqual(file.sessions.map(item => item.title), ["c", "renamed", "b"], "rename did not reset the order to creation order");
  assert.equal(file.sessions.find(item => item.active).title, "b");
  const fourth = await service.createSession({ ...USER }, "s", { title: "d" });
  assert.deepEqual(read(home).sessions.map(item => item.title), ["c", "renamed", "b", "d"], "a new tab goes last");
  assert.equal(read(home).sessions.find(item => item.active).title, "b");
  await service.closeSession({ ...USER }, second.id);
  assert.equal(read(home).sessions.filter(item => item.active).length, 1, "when the selected tab closes exactly one tab is selected");
  void [a, b, c, fourth];
}));

test("unknown, foreign, duplicate and stale ids and a selection outside the list are rejected, not dropped", async () => withHome(async (home, service) => {
  const a = await service.createSession({ ...USER }, "s", { title: "a" });
  const other = await service.createSession({ username: "bob", uid: 1001, gid: 1001, home }, "s", { title: "bobs" }).catch(() => null);
  await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: [a.id, "00000000-0000-4000-8000-000000000000"], activeSessionId: a.id }), { code: "UNKNOWN_SESSION" });
  await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: [a.id, a.id], activeSessionId: a.id }), { code: "DUPLICATE_SESSION" });
  await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: [a.id], activeSessionId: "00000000-0000-4000-8000-000000000000" }), { code: "INVALID_ACTIVE" });
  if (other) await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: [other.id], activeSessionId: null }), { code: "UNKNOWN_SESSION" });
  const before = fs.existsSync(stateFile(home)) ? read(home) : null;
  await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: ["bad"], activeSessionId: null }), { code: "UNKNOWN_SESSION" });
  assert.deepEqual(fs.existsSync(stateFile(home)) ? read(home) : null, before, "a rejected save never changes the saved state");
}));

test("restore replays saved descriptors in order and each session gets back its own identity and the selected tab", async () => withHome(async (home, service) => {
  const a = await service.createSession({ ...USER }, "s", { title: "alpha", titleLocked: true });
  const b = await service.createSession({ ...USER }, "s", { title: "alpha", titleLocked: true }); // identical descriptor fields
  const c = await service.createSession({ ...USER }, "s", { title: "gamma", titleLocked: true });
  await service.saveRestoreOrder({ ...USER }, { sessionIds: [c.id, a.id, b.id], activeSessionId: b.id });
  const saved = await service.getRestoreState({ ...USER });
  assert.equal(saved.activeRestoreKey, b.restoreKey);
  // a restart: a fresh service with no live sessions replays the saved descriptors exactly as the client does
  const restarted = harness(home);
  const restored = [];
  const untouched = fs.readFileSync(stateFile(home), "utf8");
  for (const descriptor of saved.sessions) {
    restored.push(await restarted.createFromRestore({ ...USER }, "s", descriptor));
    if (restored.length < saved.sessions.length) assert.equal(fs.readFileSync(stateFile(home), "utf8"), untouched, "the saved file is not shrunk while descriptors are still being replayed");
  }
  assert.deepEqual(restored.map(item => item.restoreKey), [c.restoreKey, a.restoreKey, b.restoreKey], "identical descriptors still get distinct, stable identities in order");
  const after = read(home);
  assert.deepEqual(after.sessions.map(item => [item.restoreKey, item.active]), [[c.restoreKey, false], [a.restoreKey, false], [b.restoreKey, true]], "the finished restore keeps the order, identities and selected tab");
  const active = restored.find(item => item.restoreKey === saved.activeRestoreKey);
  assert.equal(restored.indexOf(active), 2);
  assert.notEqual(restored[0].id, c.id, "access ids are fresh after a restart");
}));

test("Review: a failed write leaves the backend order and the file untouched, and competing saves are serialized", async () => withHome(async (home, service) => {
  const a = await service.createSession({ ...USER }, "s", { title: "a" });
  const b = await service.createSession({ ...USER }, "s", { title: "b" });
  const c = await service.createSession({ ...USER }, "s", { title: "c" });
  await service.saveRestoreOrder({ ...USER }, { sessionIds: [a.id, b.id, c.id], activeSessionId: a.id });
  const good = fs.readFileSync(stateFile(home), "utf8");
  const orderBefore = service.orderedSessions({ ...USER }).map(item => item.id);
  const realWrite = service.atomicJsonWrite.bind(service);
  service.atomicJsonWrite = async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
  await assert.rejects(service.saveRestoreOrder({ ...USER }, { sessionIds: [c.id, b.id, a.id], activeSessionId: c.id }), { code: "PERSISTENCE_FAILED" });
  assert.deepEqual(service.orderedSessions({ ...USER }).map(item => item.id), orderBefore, "the backend order is not reordered by a failed save");
  assert.equal(service.restoreLayout.get("unix:1000").active, a.id);
  assert.equal(fs.readFileSync(stateFile(home), "utf8"), good, "the saved file is untouched");
  service.atomicJsonWrite = realWrite;
  // competing saves are applied one after another: the last one issued wins everywhere, file and live order agree
  const starts = [];
  service.atomicJsonWrite = async (...args) => { starts.push(args[1].sessions.map(item => item.title).join("")); await new Promise(resolve => setTimeout(resolve, 15)); return realWrite(...args); };
  const results = await Promise.all([
    service.saveRestoreOrder({ ...USER }, { sessionIds: [c.id, a.id, b.id], activeSessionId: c.id }),
    service.saveRestoreOrder({ ...USER }, { sessionIds: [b.id, c.id, a.id], activeSessionId: b.id }),
    service.saveRestoreOrder({ ...USER }, { sessionIds: [a.id, c.id, b.id], activeSessionId: a.id })
  ]);
  assert.deepEqual(starts, ["cab", "bca", "acb"], "writes started strictly in call order, never overlapping");
  assert.deepEqual(results.map(item => item.sessionIds), [[c.id, a.id, b.id], [b.id, c.id, a.id], [a.id, c.id, b.id]]);
  const file = read(home);
  assert.deepEqual(file.sessions.map(item => item.title), ["a", "c", "b"]);
  assert.deepEqual(service.orderedSessions({ ...USER }).map(item => item.title), ["a", "c", "b"], "the live order equals the file");
  assert.equal(file.sessions.find(item => item.active).title, "a");
}));

test("Box sessions use a server-resolved argument vector and never restore as a local shell", () => withHome(async (home, service) => {
  const box = { id: "4df64823-c28b-4296-a770-c8569a052c05" };
  const argv = ["--remote=false", "exec", "-it", "container", "/bin/bash", "-l"];
  service.appServer = { getService: async name => {
    assert.equal(name, "org.appmage.Machines::MachinesService");
    return { boxManager: { find: async () => ({ name: "tools" }), terminalArgs: async id => { assert.equal(id, box.id); return argv; } } };
  } };
  service.requireExecutable = async file => file;
  const spawn = service.spawnPtyHelper;
  service.buildEnvironment = () => ({ CONTAINERS_STORAGE_CONF: "/wrong/storage.conf" });
  service.spawnPtyHelper = config => {
    assert.equal(config.env.CONTAINERS_STORAGE_CONF, undefined);
    assert.equal(config.shell, "/usr/bin/podman");
    // the one addition is the mark that finds this terminal's programs (terminal-running-programs.test.js)
    assert.match(config.argv[2], /^--env=APPMAGE_TERMINAL=[0-9a-f-]{36}$/u);
    assert.deepEqual(config.argv.toSpliced(2, 1), argv);
    return spawn(config);
  };
  assert.equal((await service.createSession(USER, "s", { box })).boxId, box.id);
  assert.deepEqual(read(home).sessions, []);
  await assert.rejects(service.createSession(USER, "s", { box, command: "pwd" }), /cannot override/);
  service.appServer.getService = async () => { throw new Error("provider offline"); };
  await assert.rejects(service.createSession(USER, "s", { box }), /provider offline/);
}));

test("Terminal must attach the requested Box tab exactly once before reporting launch", () => withHome(async (_home, service) => {
  const id = "4df64823-c28b-4296-a770-c8569a052c05";
  let box;
  const registry = { launchApp: async (app, params) => {
    assert.equal(app, "org.appmage.Terminal");
    box = JSON.parse(params.tab).box;
  } };
  service.appServer = { getService: async name => name === "DesktopAppRegistryService" ? registry :
    { providers: new Map([["cli", { cliArguments: async () => ["--remote=false", "exec", "-it", "guest", "tool"] }]]) } };
  service.requireExecutable = async file => file;
  const pending = service.openBoxTab(id, "tool");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(box.id, id);
  await assert.rejects(service.createSession(USER, "s", { box: { ...box, tool: "other" } }), /mismatched/);
  const created = await service.createSession(USER, "s", { box });
  assert.deepEqual(await pending, { success: true, terminalAttached: true, sessionId: created.id });
  await assert.rejects(service.createSession(USER, "s", { box }), /Expired/);
  assert.equal(service.sessions.size, 1);
  assert.equal(service.boxLaunches.size, 0);
  registry.launchApp = async () => { throw new Error("window unavailable"); };
  await assert.rejects(service.openBoxTab(id), /window unavailable/);
  assert.equal(service.boxLaunches.size, 0);
}));

test("the text size of each profile is saved beside the other settings, also when two windows save at once", async () => withHome(async (home, service) => {
  delete service.getSettings;
  const user = { ...USER };
  assert.deepEqual((await service.getSettings(user)).textZoom, {});
  await Promise.all([
    service.saveSettings(user, { textZoom: { profile: "default", steps: 3 } }),
    service.saveSettings(user, { textZoom: { profile: "work", steps: -2 } }),
    service.saveSettings(user, { renderer: "dom" })
  ]);
  const settings = await service.getSettings(user);
  assert.deepEqual([settings.textZoom, settings.renderer, settings.fontSize], [{ default: 3, work: -2 }, "dom", 13]);
  await service.saveSettings(user, { textZoom: { profile: "default", steps: 0 } });
  assert.deepEqual((await service.getSettings(user)).textZoom, { work: -2 }, "the normal size needs no entry");
  await fs.promises.writeFile(service.settingsPath(user), JSON.stringify({ textZoom: { a: "x", b: 1000, c: 1 }, renderer: "dom" }));
  assert.deepEqual((await service.getSettings(user)).textZoom, { c: 1 });
}));
