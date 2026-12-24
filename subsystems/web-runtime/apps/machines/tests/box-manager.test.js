import { test, expect } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import MachinesService from "../src/server/services/MachinesService.js";

test("Boxes own their workload lifecycle, even after a service restart", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "boxes-store-"));
  const events = [];
  let installed = true;
  const server = {
    io: { emit: (event, data) => events.push([event, data]) },
    getService: () => ({ releaseBoxSecrets: (id, remove) => events.push(["keyring", id, remove]), boxApps: () => installed ? [{}] : [] })
  };
  const runtime = { preflight() {}, create() {}, start: () => "b".repeat(64), stop() {} };
  try {
    const service = new MachinesService(server, { baseDir });
    const boxes = service.boxManager;
    boxes.runtime = runtime;
    const create = () => boxes.action("create", { profile: "ubuntu", name: "tools" });
    const results = await Promise.allSettled([create(), create()]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const [box] = await boxes.list();
    expect(box.profile).toBe("ubuntu");
    expect(box.status).toBe("stopped");
    await boxes.action("start", box);
    expect((await boxes.list())[0].status).toBe("running");
    expect(boxes.processGroups().get("b".repeat(64)).id).toBe("box:" + box.id);
    await expect(boxes.action("delete", box)).rejects.toThrow("Remove installed apps");
    const restarted = new MachinesService(server, { baseDir });
    restarted.boxManager.runtime = runtime;
    await restarted._loadMetadataSnapshot();
    runtime.run = async () => ({ stdout: JSON.stringify([{ Id: "c".repeat(64), State: "running",
      Names: ["am-box-" + box.id], Labels: { "io.appmage.box": box.id } }]) });
    await restarted.boxManager.restoreHealth();
    expect(restarted.boxManager.processGroups().get("c".repeat(64)).name).toBe("tools");
    await expect(restarted.componentManager.deleteComponent(box.id)).rejects.toThrow("Box controls");
    await expect(restarted.workloadManager.deleteWorkload(box.workloadId)).rejects.toThrow("Delete Boxes");
    installed = false;
    await restarted.boxManager.action("delete", box);
    expect(await restarted.boxManager.list()).toEqual([]);
    expect(restarted.boxManager.processGroups().size).toBe(0);
    expect(events).toContainEqual(["keyring", box.id, true]);
    expect(events.at(-1)).toEqual(["boxes-changed", { id: box.id, health: "removed" }]);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("project grants reject traversal, symlinks and replacement folders", async () => {
  const { mkdir, rename, symlink, writeFile } = await import("node:fs/promises");
  const { guestFolder, projectGrant, windowsDocument } = await import("../src/server/services/machines/boxes/BoxProject.js");
  const dataRoot = await mkdtemp(path.join(tmpdir(), "box-grant-"));
  const projectRoot = path.join(dataRoot, "demo");
  const server = { getService: () => ({
    store: { dataRoot }, listWorkspaces: () => ({ projects: [{ kind: "managed", id: "demo", projectRoot }] })
  }) };
  try {
    await mkdir(path.join(projectRoot, "docs"), { recursive: true });
    const grant = await projectGrant(server, "demo");
    expect(await guestFolder(grant, path.join(projectRoot, "docs"))).toBe("/project/docs");
    await expect(guestFolder(undefined, projectRoot)).rejects.toThrow("No project");
    await expect(projectGrant(server, "../demo")).rejects.toThrow("Invalid");
    const file = path.join(projectRoot, "docs", "my notes.txt");
    await writeFile(file, "sample");
    expect(await windowsDocument(grant, file)).toBe("P:\\docs\\my notes.txt");
    await expect(windowsDocument(null, file)).rejects.toThrow("No project");
    await expect(windowsDocument(grant, projectRoot)).rejects.toThrow("Unsupported");
    await symlink(dataRoot, path.join(projectRoot, "escape"));
    await expect(guestFolder(grant, path.join(projectRoot, "escape"))).rejects.toThrow("outside");
    await rename(projectRoot, projectRoot + "-old");
    await mkdir(projectRoot);
    await expect(projectGrant(server, "demo", grant.fingerprint)).rejects.toThrow("changed");
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("Android ownership is checked before use, with no guest shell or implicit launch provisioning", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "android-box-"));
  const actions = [];
  const server = {
    getService(name) {
      if (name === "Root1ClientService") return { run: async ([verb, action, id, display]) => {
        expect(verb).toBe("android-box");
        expect(display).toBe("wayland-2");
        actions.push(action);
        if (action.startsWith("folders:")) return { folders: 1 };
        return action === "theme-light" ? { theme: "light" } : { owned: true };
      } };
      if (name === "FileManagerService") return { refreshUserDirectories: () => ({ home: baseDir, desktop: path.join(baseDir, "Desktop") }) };
      if (name === "OSProcessService") return { buildUserEnvironment: () => ({ WAYLAND_DISPLAY: "wayland-2" }) };
      if (name === "AppCenterService") return { assertDesktopBoxAllowed: async () => {}, readState: async () => ({}), boxApps: () => [] };
      if (name === "OSConfigurationService") return {
        getSettings: async () => ({ theme: "light" }), onSettingsSaved: () => () => {}, runAsSessionOwner: fn => fn()
      };
      throw new Error(name);
    }
  };
  try {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.android.preflight = async () => {};
    boxes.android.ensureSession = async (_, control) => control("start");
    await expect(boxes.withAndroid(box => box.id)).rejects.toThrow("not found");
    const id = await boxes.withAndroid(box => box.id, true);
    expect(actions).toEqual(["claim", "start-vanilla", "verify", "theme-light"]);
    clearInterval(boxes.android.timer);
    expect((await boxes.list({ details: true }))[0].access.clipboard).toBe(true);
    expect((await boxes.list())[0].id).toBe(id);
    const folders = [{ id: "Example", mode: "ro" }];
    await mkdir(path.join(baseDir, "Example"));
    await expect(boxes.action("configure", { name: id, folders })).rejects.toThrow("Stop Android");
    boxes.android.active = null;
    expect((await boxes.action("configure", { name: id, folders })).folders).toEqual(folders);
    expect(actions.at(-1)).toBe("release");
    expect((await boxes.list({ details: true }))[0].access.folderRoot).toBe("/storage/emulated/0");
    await boxes.withAndroid(box => box.id);
    const payload = actions.find(a => a.startsWith("folders:"));
    expect(JSON.parse(payload.slice(8))).toEqual([{ ...folders[0], device: expect.stringMatching(/^\d+$/), inode: expect.stringMatching(/^\d+$/) }]);
    await rename(path.join(baseDir, "Example"), path.join(baseDir, "Old"));
    await mkdir(path.join(baseDir, "Example"));
    await expect(boxes.withAndroid(box => box.id)).rejects.toThrow("changed");
    boxes.android.active = null;
    expect((await boxes.action("configure", { name: id, folders: [] })).folders).toEqual([]);
    await boxes.action("configure", { name: id, lifecycle: "always" });
    expect((await boxes.list())[0].lifecycle).toBe("always");
    await expect(boxes.action("configure", { name: id, lifecycle: "invalid" })).rejects.toThrow("Unsupported");
    await expect(boxes.terminalArgs(id)).rejects.toThrow("Incompatible");
    await expect(boxes.action("create", { profile: "android", name: "other" })).rejects.toThrow("default");
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("Android saves into the home: standard folders for new Boxes, a one-time move for older ones", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "android-home-"));
  const actions = [];
  const server = {
    getService(name) {
      if (name === "Root1ClientService") return { run: async ([, action]) => {
        actions.push(action);
        if (action.startsWith("move-folders:")) return { moved: 3, kept: 0 };
        if (action.startsWith("folders:")) return { folders: JSON.parse(action.slice(8)).length };
        return action === "theme-light" ? { theme: "light" } : { owned: true };
      } };
      if (name === "FileManagerService") return { refreshUserDirectories: () => Object.fromEntries([["home", baseDir],
        ...["Desktop", "Downloads", "Documents", "Pictures", "Music", "Videos"].map(id => [id.toLowerCase(), path.join(baseDir, id)])]) };
      if (name === "OSProcessService") return { buildUserEnvironment: () => ({ WAYLAND_DISPLAY: "wayland-2" }) };
      if (name === "AppCenterService") return { assertDesktopBoxAllowed: async () => {}, readState: async () => ({}), boxApps: () => [] };
      if (name === "OSConfigurationService") return {
        getSettings: async () => ({ theme: "light" }), onSettingsSaved: () => () => {}, runAsSessionOwner: fn => fn()
      };
      throw new Error(name);
    }
  };
  try {
    for (const id of ["Downloads", "Documents", "Pictures", "Music", "Videos", "Example"]) await mkdir(path.join(baseDir, id));
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.android.preflight = async () => {};
    boxes.android.ensureSession = async (_, control) => control("start");
    const id = await boxes.withAndroid(box => box.id, true);
    clearInterval(boxes.android.timer);
    const [created] = await boxes.list({ details: true });
    expect(created.androidFiles).toBe("home");
    expect(created.folders.map(f => f.id)).toEqual(["Downloads", "Documents", "Pictures", "Music", "Videos"]);
    expect(created.access.folderRoot).toBe("/storage/emulated/0");
    const shared = JSON.parse(actions.find(a => a.startsWith("folders:")).slice(8));
    expect(shared.every(grant => grant.standard === true && grant.mode === "rw")).toBe(true);
    expect(actions.some(a => a.startsWith("move-folders:"))).toBe(false);

    // A Box from before 0.3: Android's folders are its own, grants under AppMage.
    const record = await boxes.find(id);
    await boxes.saveBox(record, { androidFiles: undefined, folders: [] });
    boxes.android.active = null;
    await boxes.action("configure", { name: id, folders: [{ id: "Example", mode: "ro" }] });
    expect((await boxes.list({ details: true }))[0].sections).toContain("android-files");
    await boxes.action("configure", { name: id, androidFiles: "home" });
    const moving = (await boxes.list())[0];
    expect(moving.androidMove).toBe(true);
    expect(moving.folders.map(f => f.id).sort()).toEqual(["Documents", "Downloads", "Example", "Music", "Pictures", "Videos"]);
    actions.length = 0;
    await boxes.withAndroid(box => box.id);
    const move = actions.findIndex(a => a.startsWith("move-folders:"));
    const share = actions.findIndex(a => a.startsWith("folders:"));
    expect(move).toBeGreaterThan(-1);
    expect(share).toBeGreaterThan(move);
    expect(JSON.parse(actions[move].slice(13)).map(g => g.id).sort()).toEqual(["Documents", "Downloads", "Music", "Pictures", "Videos"]);
    expect(JSON.parse(actions[share].slice(8)).find(g => g.id === "Example").standard).toBeUndefined();
    const [moved] = await boxes.list({ details: true });
    expect(moved.androidMove).toBeUndefined();
    expect(moved.sections).not.toContain("android-files");
    clearInterval(boxes.android.timer);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("a failed Wine download releases the default name without touching a home or runtime", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "wine-transfer-"));
  const server = { getService: () => ({ boxApps: () => [], releaseBoxSecrets() {} }) };
  const calls = [];
  try {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.wine = {
      image: "localhost/appmage-wine:test", preflight() {},
      prepare(id) { calls.push(id); if (calls.length === 1) throw Error("bad checksum"); return "verified"; },
      create(box, options) { calls.push(options.prepared); },
      start: () => "b".repeat(64), install: box => box.id
    };
    const install = id => boxes.installWindows({}, "file", [], null, () => {}, undefined, undefined, id);
    await expect(install("first")).rejects.toThrow("bad checksum");
    expect(await boxes.find("wine")).toBeUndefined();
    const created = await install("retry");
    expect((await boxes.find("wine")).id).toBe(created);
    expect(calls).toEqual(["first", "retry", "verified"]);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("Wine installs provision once and route only to the user's matching Box", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "boxes-wine-"));
  const server = { getService: () => ({ boxApps: () => [], releaseBoxSecrets() {} }) };
  const calls = [];
  try {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.wine = {
      image: "localhost/appmage-wine:test",
      preflight: () => calls.push("check"),
      create: () => calls.push("create"),
      start: () => "b".repeat(64),
      install: box => { calls.push("install"); return box.id; },
      launch: box => calls.push(box.id),
      stop: () => calls.push("stop")
    };
    const id = await boxes.installWindows({}, "file", [], null, () => {});
    const record = { boxId: id };
    await boxes.installWindows({}, "file", [], record, () => {});
    await boxes.launchWindows(record, []);
    await expect(boxes.terminalArgs(id)).rejects.toThrow("Incompatible");
    await expect(boxes.action("create", { profile: "wine", name: "second" })).rejects.toThrow("default");
    await expect(boxes.action("configure", { name: id, lifecycle: "always" })).rejects.toThrow("Unsupported");
    await boxes.action("delete", { name: id });
    await expect(boxes.launchWindows(record, [])).rejects.toThrow("not found");
    expect(calls).toEqual(["check", "create", "install", "install", id, "stop"]);
    const replacement = await boxes.action("create", { name: "wine", profile: "wine" });
    expect(replacement.id).not.toBe(id);
    await expect(boxes.installWindows({}, "file", [], null, () => {}, id)).rejects.toThrow("not found");
    expect(calls.filter(call => call === "install")).toHaveLength(2);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("partial create and delete survive restart and require explicit cleanup by ID", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-incomplete-"));
  const server = { getService: () => ({ boxApps: () => [], releaseBoxSecrets() {} }) };
  const runtime = {
    preflight() {}, create() { throw new Error("lost reply"); },
    start() { throw new Error("should never reach start"); },
    stop() { throw new Error("runtime offline"); }
  };
  function restart() {
    const manager = new MachinesService(server, { baseDir }).boxManager;
    manager.runtime = runtime;
    return manager;
  }
  try {
    await expect(restart().action("create", { profile: "arch", name: "work", operationId: "job1" })).rejects.toThrow("lost reply");
    const boxes = restart();
    const [record] = await boxes.list();
    expect(record.pending).toEqual({ action: "create", operationId: "job1" });
    expect(record.status).toBe("cleanup");
    await expect(boxes.terminalArgs(record.id)).rejects.toMatchObject({ code: "BOX_NEEDS_CLEANUP" });
    await expect(boxes.preflightTool(await boxes.find("work"))).rejects.toMatchObject({ code: "BOX_NEEDS_CLEANUP" });
    await expect(boxes.action("delete", { name: "work" })).rejects.toThrow("ID");
    await expect(boxes.action("delete", { name: record.id, operationId: "job2" })).rejects.toThrow("offline");
    const after = restart();
    expect((await after.list())[0].pending).toEqual({ action: "delete", operationId: "job2" });
    runtime.stop = (box, remove) => { expect(box.id).toBe(record.id); expect(remove).toBe(true); };
    await after.action("delete", { name: record.id });
    expect(await restart().list()).toEqual([]);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("duplicate requests share a TaskRunner job until settlement", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-jobs-"));
  let finish;
  const wait = new Promise(resolve => { finish = resolve; });
  const tasks = [];
  const taskRunner = {
    createTask(type) {
      const task = { id: String(tasks.length + 1), type };
      tasks.push(task);
      return task;
    },
    updateTask: (task, fields) => Object.assign(task, fields),
    broadcastTasks() {}
  };
  try {
    const boxes = new MachinesService({ getService: () => taskRunner }, { baseDir }).boxManager;
    boxes.machines.taskRunner = taskRunner;
    boxes.action = async () => wait;
    const submit = () => boxes.queue("start", { name: "work" });
    expect(await Promise.all([submit(), submit()])).toEqual([{ taskId: "1" }, { taskId: "1" }]);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(tasks[0].status).toBe("completed");
    expect(await submit()).toEqual({ taskId: "2" });
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("a busy Box blocks its own stop by ID but leaves another terminal usable", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-queues-"));
  let settings = { GTK_THEME: "Adwaita:dark", LANGUAGE: "ta", DBUS_SESSION_BUS_ADDRESS: "secret", HOME: "/private" };
  const server = { getService: () => ({ readState: () => ({}), nativePreferences: () => settings }) };
  const boxes = new MachinesService(server, { baseDir }).boxManager;
  let stopped = false;
  let release;
  let entered;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  boxes.runtime = {
    preflight() {}, create() {},
    async start(box) {
      if (box.name === "busy") { entered(); await wait; }
      return "a".repeat(64);
    },
    stop() { stopped = true; }
  };
  try {
    const busy = await boxes.action("create", { profile: "ubuntu", name: "busy" });
    const other = await boxes.action("create", { profile: "arch", name: "other" });
    const startup = boxes.action("start", { name: "busy" });
    await started;
    const stop = boxes.action("stop", { name: busy.id });
    const args = await boxes.terminalArgs(other.id);
    expect(args).toContain("box-shell");
    expect(args).toContain("GTK_THEME=Adwaita:dark");
    expect(args).toContain("LANGUAGE=ta");
    expect(args.join(" ")).not.toContain("secret");
    expect(args.join(" ")).not.toContain("/private");
    settings = { GTK_THEME: "Adwaita", LANGUAGE: "es" };
    const next = await boxes.terminalArgs(other.id);
    expect(next).toContain("LANGUAGE=es");
    expect(next).toContain("GTK_THEME=Adwaita");
    settings = { GTK_THEME: "/tmp/untrusted", LANGUAGE: "en\nHOME=/tmp" };
    expect(await boxes.launchPreferences()).toEqual([]);
    expect(stopped).toBe(false);
    release();
    await Promise.all([startup, stop]);
    expect(stopped).toBe(true);
  } finally {
    release();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("a named Ubuntu Box never implicitly becomes the default destination", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-named-"));
  const boxes = new MachinesService({ getService: () => ({}) }, { baseDir }).boxManager;
  boxes.runtime = { preflight() {}, create() {} };
  try {
    await expect(boxes.action("create", { profile: "ubuntu", name: "default" })).rejects.toThrow("reserved");
    const named = await boxes.action("create", { profile: "ubuntu", name: "demo" });
    expect(await boxes.list()).toMatchObject([{ id: named.id, isDefault: false }]);
    const target = await boxes.find("ubuntu");
    expect(target).toBeUndefined();
    expect((await boxes.installationPlan(target, "ubuntu")).box).toMatchObject({ name: "ubuntu", create: true, isDefault: true });
    expect((await boxes.installationPlan(await boxes.find(named.id), "ubuntu")).box)
      .toMatchObject({ id: named.id, create: false, isDefault: false });
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("Box details read only matching published applications without starting a guest", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-details-"));
  const catalog = {};
  let reads = 0;
  const boxes = new MachinesService({ getService: () => ({
    readState() { reads++; return catalog; },
    boxApps(id, data) { return Object.values(data.boxTools).filter(app => app.boxId === id).map(({ id, command }) => ({ id, command })); }
  }) }, { baseDir }).boxManager;
  boxes.displaySocket = async () => "/fixture/wayland-0";
  boxes.runtime = { preflight() {}, create(target) { expect(target.socket).toBe("/fixture/wayland-0"); }, start() { throw Error("unexpected start"); } };
  try {
    const record = await boxes.action("create", { profile: "ubuntu" });
    catalog.boxTools = {
      editor: { id: "editor", command: "edit", boxId: record.id, integrity: "excluded" },
      sibling: { id: "sibling", boxId: "other" }
    };
    await boxes.list();
    expect(reads).toBe(0);
    const [details] = await boxes.list({ details: true });
    expect(reads).toBe(1);
    expect(details.isDefault).toBe(true);
    expect(details.apps).toEqual([{ id: "editor", command: "edit", name: undefined, version: undefined }]);
    expect(details.access).toEqual({ network: true, terminal: true, display: true, project: null });
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("changing project access is stopped-only and interruption blocks startup until an ID-bound retry", async () => {
  const { mkdir } = await import("node:fs/promises");
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-configure-"));
  const projectRoot = path.join(baseDir, "demo");
  let running = true;
  let interrupted = true;
  const server = { getService: () => ({
    store: { dataRoot: baseDir }, listWorkspaces: () => ({ projects: [{ kind: "managed", id: "demo", projectRoot }] })
  }) };
  const runtime = {
    preflight() {}, create() {}, inspect: () => ({ running }),
    replaceStopped(target) {
      if (interrupted) throw new Error("lost reply");
      if (target.grant) expect(target.grant.root).toBe(projectRoot);
    }
  };
  try {
    await mkdir(projectRoot);
    const manager = () => Object.assign(new MachinesService(server, { baseDir }).boxManager, { runtime });
    const boxes = manager();
    const box = await boxes.action("create", { name: "tools", profile: "ubuntu", network: "off" });
    expect(box.network).toBe(false);
    await expect(boxes.action("configure", { name: box.id, network: "on" })).rejects.toThrow("Stop this Box");
    const change = { name: box.id, project: "demo" };
    await expect(boxes.action("configure", change)).rejects.toThrow("Stop this Box");
    running = false;
    await expect(boxes.action("configure", change)).rejects.toThrow("lost reply");
    const restarted = manager();
    await expect(restarted.action("start", { name: box.id })).rejects.toMatchObject({ code: "BOX_NEEDS_CLEANUP" });
    await expect(restarted.action("configure", { ...change, name: "tools" })).rejects.toThrow("ID");
    interrupted = false;
    expect((await restarted.action("configure", change)).project).toBe("demo");
    await expect(restarted.action("configure", { ...change, display: "off" })).rejects.toThrow("one setting");
    await expect(restarted.action("configure", { name: box.id, display: "bad" })).rejects.toThrow("Unsupported");
    const disabled = await restarted.action("configure", { name: box.id, display: "off" });
    expect(disabled.project).toBe("demo");
    expect(disabled.display).toBe(false);
    expect(disabled.network).toBe(false);
    await expect(restarted.action("configure", { name: box.id, network: "host" })).rejects.toThrow("Unsupported");
    const connected = await restarted.action("configure", { name: box.id, network: "on" });
    expect(connected.network).toBe(true);
    expect(connected.project).toBe("demo");
    await restarted.action("configure", { name: box.id, project: null });
    const [item] = await manager().list();
    expect(item.project).toBeUndefined();
    expect(item.pending).toBeUndefined();
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("an unrelated Box can finish while a first-use runtime is downloading", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "boxes-parallel-"));
  const boxes = new MachinesService({ getService: () => ({}) }, { baseDir }).boxManager;
  let release, entered, timer;
  const waiting = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  boxes.runtime = {
    preflight() {},
    async create(box) {
      if (box.name === "slow") { entered(); await blocked; }
    }
  };
  const slow = boxes.action("create", { profile: "ubuntu", name: "slow" });
  try {
    await waiting;
    const fast = await Promise.race([
      boxes.action("create", { profile: "arch", name: "fast" }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("global creation lock")), 2000); })
    ]);
    release();
    expect((await slow).workloadId).toBe(fast.workloadId);
    expect((await boxes.list()).length).toBe(2);
  } finally {
    clearTimeout(timer);
    release();
    await slow;
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("session recovery adopts only verified Android guests without thawing or starting them", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "android-recovery-"));
  const server = { getService: () => ({}) };
  const service = new MachinesService(server, { baseDir });
  const boxes = service.boxManager;
  const calls = [];
  boxes.android.followAppearance = async () => calls.push("follow");
  boxes.android.probeSession = async () => { calls.push("probe"); return true; };
  boxes.android.preflight = async () => {};
  try {
    const { id } = await boxes.action("create", { profile: "android", name: "android", variant: "vanilla" });
    const recover = async stdout => {
      service.stateStore.updateComponentLive(id, { health: "unknown" });
      boxes.android.status = async () => ({ stdout });
      await boxes.restoreHealth();
      return (await boxes.list())[0].status;
    };
    boxes.android.request = async () => { throw Error("Different owner"); };
    expect(await recover("Session: STOPPED")).toBe("stopped");
    expect(await recover("Session: RUNNING\nContainer: RUNNING")).toBe("unknown");
    expect(boxes.android.active).toBeUndefined();
    boxes.android.request = async (_, action) => calls.push(action);
    expect(await recover("Session: RUNNING\nContainer: FROZEN")).toBe("paused");
    expect(boxes.android.active.id).toBe(id);
    expect(boxes.android.androidLastActivityAt).toBe(0);
    const timer = boxes.android.timer;
    expect(await recover("Session: RUNNING\nContainer: RUNNING")).toBe("running");
    expect(boxes.android.timer).toBe(timer);
    expect(boxes.android.androidLastActivityAt).toBeGreaterThan(0);
    expect(calls).toEqual(["verify", "verify", "probe", "follow"]);
    boxes.android.probeSession = async () => false;
    expect(await recover("Session: RUNNING\nContainer: RUNNING")).toBe("error");
    boxes.action = async (action, params) => calls.push([action, params.name]);
    await boxes.shutdown();
    expect(calls.at(-1)).toEqual(["stop", id]);
    expect(boxes.android.timer).toBeNull();
  } finally {
    clearInterval(boxes.android.timer);
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("startup repairs interrupted exports from provider inventory without waking a stopped Box", async () => {
  const { randomUUID } = await import("node:crypto");
  const baseDir = await mkdtemp(path.join(tmpdir(), "tool-recovery-"));
  const state = { boxTools: {} };
  const calls = [];
  let running = false;
  const runtime = {
    preflight() {}, create() {},
    clearInstaller(box) { calls.push(["clean", box.id]); },
    inspect() { return { running, id: "a".repeat(64) }; },
    async run(args) { calls.push(args); return { stdout: "[]" }; },
    start() { throw Error("recovery must not wake a Box"); }
  };
  const server = { getService: () => ({ readState: () => state }) };
  const createManager = () => {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.runtime = runtime;
    return boxes;
  };
  try {
    const original = createManager();
    original.displaySocket = async () => "/fixture/wayland-0";
    const box = await original.action("create", { profile: "ubuntu" });
    const change = { id: "demo", previous: randomUUID(), next: randomUUID() };
    await original.saveBox(await original.find(box.id), { appChange: change });
    const boxes = createManager();
    await boxes.machines._loadMetadataSnapshot();
    state.boxTools.demo = { boxId: box.id, generation: change.previous };
    await boxes.restoreHealth();
    expect(calls).toContainEqual(["clean", box.id]);
    expect(calls.some(row => row[0] === "exec")).toBe(false);
    expect((await boxes.find(box.id)).box.appChange).toEqual(change);
    running = true;
    await boxes.restoreHealth();
    const switched = calls.find(row => row.includes("switch-tool"));
    expect(switched.at(-3)).toContain(change.previous);
    expect(calls.some(row => row.includes("/bin/rm") && row.at(-1).endsWith(change.next))).toBe(true);
    expect((await boxes.find(box.id)).box.appChange).toBeUndefined();
    const intent = await boxes.saveBox(await boxes.find(box.id), { appChange: change });
    state.boxTools.demo.generation = randomUUID();
    const before = calls.length;
    await expect(boxes.recoverApp({ ...box, container: "a".repeat(64) }, intent)).rejects.toThrow("reconcile");
    expect(calls.length).toBe(before);
    expect((await boxes.find(box.id)).box.appChange).toEqual(change);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("home export refuses live or pending Boxes and never exports a mismatched volume", async () => {
  const { serveBoxBackups } = await import("../src/server/services/machines/boxes/BoxBackup.js");
  const { createConnection } = await import("node:net");
  const { once } = await import("node:events");
  const { spawn } = await import("node:child_process");
  const { createHash } = await import("node:crypto");
  const baseDir = await mkdtemp("/tmp/box-export-");
  const service = new MachinesService({}, { baseDir });
  const boxes = service.boxManager;
  const id = crypto.randomUUID();
  const record = { id, name: "work", box: { profile: "wine" } };
  boxes.inventory = async () => [record];
  let running = true, mismatch = false, exports = 0;
  boxes.runtime.inspect = async () => ({ running });
  boxes.runtime.run = async ([command, action, name]) => {
    expect([command, action]).toEqual(["volume", "inspect"]);
    return { stdout: JSON.stringify([{ Name: name, Driver: "local", Labels: { "io.appmage.home": mismatch ? "another" : id } }]) };
  };
  boxes.runtime.exportVolume = volume => {
    expect(volume).toBe("am-box-" + id + "-home");
    exports++;
    return spawn("/usr/bin/head", ["-c", "2048", "/dev/zero"]);
  };
  const close = await serveBoxBackups(boxes, baseDir);
  const read = async key => {
    const socket = createConnection(baseDir + "/box-backup/home.sock");
    await once(socket, "connect");
    socket.write(key + "\n");
    const chunks = [];
    for await (const data of socket) chunks.push(data);
    return Buffer.concat(chunks);
  };
  try {
    expect((await read(id)).toString()).toBe("busy\n");
    running = false;
    record.box.pending = { action: "delete" };
    expect((await read(id)).toString()).toBe("busy\n");
    delete record.box.pending;
    mismatch = true;
    expect((await read(id)).length).toBe(0);
    mismatch = false;
    expect(exports).toBe(0);
    const data = await read(id);
    expect(exports).toBe(1);
    expect(data.subarray(0,13).toString()).toBe("home-v1 wine\n");
    expect(data.subarray(13,-32)).toEqual(Buffer.alloc(2048));
    expect(data.subarray(-32)).toEqual(createHash("sha256").update(Buffer.alloc(2048)).digest());
  } finally {
    close();
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("Box recovery rejects altered archives and unsafe tar entries before provisioning", async () => {
  const { BoxRecovery } = await import("../src/server/services/machines/boxes/BoxBackup.js");
  const { createHash, randomUUID } = await import("node:crypto");
  const { mkdir, readFile } = await import("node:fs/promises");
  const root = await mkdtemp(path.join(tmpdir(), "box-recovery-"));
  const id = randomUUID(), boxId = randomUUID();
  const home = { profile: "ubuntu", boxId };
  const job = { type: "storage.backup.restore-stage", status: "completed", id,
    metadata: { securityState: "clean", boxHomes: [home] } };
  const jobs = { getTask: async () => job, listTasks: async () => [job] };
  const recovery = new BoxRecovery({ supportsHomeExport: () => true,
    machines: { appServer: { getService: () => jobs } } }, root, process.getuid());
  const file = path.join(root, String(process.getuid()), id, "ubuntu." + boxId + ".tar");
  const resolve = () => recovery.resolve(id + "/" + boxId, "ubuntu");
  try {
    await mkdir(path.dirname(file), { recursive: true });
    for (const kind of ["safe", "traversal", "link", "special", "setuid"]) {
      const child = Bun.spawn(["python3", "-I", "-c", `
import sys, tarfile
import os
os.umask(0o077)
path, kind = sys.argv[1:]
with tarfile.open(path, "w") as archive:
    if kind == "link":
        link = tarfile.TarInfo("folder")
        link.type = tarfile.SYMTYPE
        link.linkname = "/tmp"
        archive.addfile(link)
    entry = tarfile.TarInfo("../escape" if kind == "traversal" else "folder/file")
    if kind == "special": entry.type = tarfile.FIFOTYPE
    if kind == "setuid": entry.mode = 0o4755
    archive.addfile(entry)
`, file, kind]);
      expect(await child.exited).toBe(0);
      const bytes = await readFile(file);
      home.size = bytes.length;
      home.sha256 = createHash("sha256").update(bytes).digest("hex");
      if (kind === "safe") {
        expect((await resolve()).path).toBe(file);
        home.sha256 = "0".repeat(64);
      }
      await expect(resolve()).rejects.toThrow("integrity or file safety");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Wine restart keeps the published generation and never wakes a stopped Box for cleanup", async () => {
  const { randomUUID } = await import("node:crypto");
  const baseDir = await mkdtemp(path.join(tmpdir(), "wine-recovery-"));
  const state = { windowsApps: {} };
  const discarded = [];
  let running = false;
  const server = { getService: () => ({ readState: () => state }) };
  const createManager = () => {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.runtime = { inspect: () => ({ running, id: "b".repeat(64) }), run: () => ({stdout:"[]"}) };
    Object.assign(boxes.wine, {
      preflight() {}, prepare() {}, create() {}, start() { throw Error("must not start"); },
      discard: (_, generation) => discarded.push(generation)
    });
    return boxes;
  };
  try {
    const first = createManager();
    const box = await first.action("create", { profile:"wine" });
    const change = { id:"editor", previous:randomUUID(), next:randomUUID() };
    await first.saveBox(await first.find(box.id), {appChange:change});
    state.windowsApps.editor = {boxId:box.id, installationId:change.next};
    const boxes = createManager();
    await boxes.machines._loadMetadataSnapshot();
    await boxes.restoreHealth();
    expect(discarded).toEqual([]);
    expect((await boxes.find(box.id)).box.appChange).toEqual(change);
    running = true;
    await boxes.restoreHealth();
    await boxes.restoreHealth();
    expect(discarded).toEqual([change.previous]);
    expect((await boxes.find(box.id)).box.appChange).toBeUndefined();
    const removal = {id:"editor",previous:change.next};
    const intent = await boxes.saveBox(await boxes.find(box.id), {appChange:removal});
    state.windowsApps.editor.boxId = randomUUID();
    await expect(boxes.recoverApp(box,intent)).rejects.toThrow("reconcile");
    expect(discarded).toEqual([change.previous]);
    delete state.windowsApps.editor;
    await boxes.restoreHealth();
    expect(discarded).toEqual([change.previous, change.next]);
    expect((await boxes.find(box.id)).box.appChange).toBeUndefined();
  } finally { await rm(baseDir, { recursive:true, force:true }); }
});

test("Android recovery reconciles a committed guest change after a session restart without waking suspended guests", async () => {
  const { default: AppCenterService } = await import("../../system-ui-server/src/server/services/AppCenterService.js");
  const baseDir = await mkdtemp(path.join(tmpdir(), "android-package-"));
  const center = Object.create(AppCenterService.prototype);
  center.statePath = path.join(baseDir, "test-apps.json");
  const publications = [];
  center.inventoryChanged = async provider => publications.push([provider, Object.keys((await center.readState()).androidApps || {})]);
  const server = { getService: name => {
    if (name === "AppCenterService") return center;
    throw Error("Unexpected service " + name);
  } };
  const source = center.providers.get("android");
  const app = { id:"org.example.Calculator", name:"Calculator", version:"1", versionCode:11, repository:"fdroid" };
  const versions = {};
  const calls = [];
  const instances = [];
  const restart = async () => {
    const service = new MachinesService(server, { baseDir });
    const boxes = service.boxManager;
    instances.push(boxes);
    await service._loadMetadataSnapshot();
    center.boxes = () => boxes;
    boxes.android.preflight = async () => {};
    boxes.android.start = async box => box.id;
    boxes.android.followAppearance = async () => {};
    boxes.android.request = async (_, action) => {
      calls.push(action);
      if (action === "versions") return {versions};
      if (action !== "verify") throw Error("Unexpected request " + action);
    };
    boxes.android.probeSession = async () => true;
    boxes.android.status = async () => ({stdout:"Session: RUNNING\nContainer: RUNNING"});
    return boxes;
  };
  try {
    const first = await restart();
    const box = await first.action("create", {profile:"android", variant:"vanilla"});
    first.android.install = async () => {
      versions[app.id] = app.versionCode;
      throw Error("lost session after guest install");
    };
    await expect(source.apply(app, "fixture", null, () => {}, box.id)).rejects.toThrow("lost session");
    expect((await center.readState()).androidApps).toBeUndefined();
    const second = await restart();
    calls.length = 0;
    second.android.status = async () => ({stdout:"Session: RUNNING\nContainer: FROZEN"});
    await second.restoreHealth();
    expect(calls).toEqual(["verify"]);
    expect((await second.find(box.id)).box.androidChange.next.name).toBe(app.name);
    await second.withAndroid(() => {});
    expect((await center.readState()).androidApps[app.id].boxId).toBe(box.id);
    expect((await second.find(box.id)).box.androidChange).toBeUndefined();
    expect(publications).toEqual([["android",[app.id]]]);
    second.android.install = async () => { throw Error("guest rejected update"); };
    await expect(source.apply({...app, version:"2", versionCode:12}, "fixture",
      (await center.readState()).androidApps[app.id], () => {})).rejects.toThrow("guest rejected");
    const third = await restart();
    await third.restoreHealth();
    expect((await center.readState()).androidApps[app.id].versionCode).toBe(11);
    expect((await third.find(box.id)).box.androidChange).toBeUndefined();
    third.android.remove = async () => {
      delete versions[app.id];
      throw Error("lost session after guest removal");
    };
    await expect(source.remove((await center.readState()).androidApps[app.id])).rejects.toThrow("lost session");
    const fourth = await restart();
    versions[app.id] = 13;
    await expect(fourth.withAndroid(() => {})).rejects.toThrow("version changed");
    expect((await fourth.find(box.id)).box.androidChange.previous).toBe(11);
    delete versions[app.id];
    await fourth.withAndroid(() => {});
    expect((await center.readState()).androidApps).toEqual({});
    expect(publications.at(-1)).toEqual(["android",[]]);
    expect((await fourth.find(box.id)).box.androidChange).toBeUndefined();
  } finally {
    for (const boxes of instances) clearInterval(boxes.android.timer);
    await rm(baseDir, {recursive:true,force:true});
  }
});

test("idle checks never act on uncertain process state or stale work", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-idle-"));
  const events = [];
  let active = false;
  const service = new MachinesService({ getService: () => ({hasLiveBoxSession:()=>active,boxApps:()=>[],releaseBoxSecrets() {}}),
    io:{emit:(event,data)=>{if(event==="boxes-changed")events.push(data.health);}} }, {baseDir});
  const boxes = service.boxManager;
  let stops = 0;
  boxes.runtime = {
    preflight() {}, create() {}, start: () => "a".repeat(64),
    inspect: async () => ({ running:true, id:"a".repeat(64) }),
    isIdle: async () => { throw Error("inspection failed"); },
    stop: () => { stops++; }
  };
  try {
    boxes.displaySocket = async () => "/fixture/wayland-0";
    const box = await boxes.action("create",{profile:"ubuntu"});
    const idle = () => boxes.checkIdle(box.id,box.name,boxes.idleChecks.get(box.id));
    await boxes.action("start",{name:box.id});
    await expect(idle()).rejects.toThrow("inspection failed");
    expect(boxes.idleChecks.size).toBe(1);
    boxes.runtime.isIdle = async () => { active = true; return true; };
    await idle();
    expect(stops).toBe(0);
    active = false;
    boxes.runtime.isIdle = async () => true;
    const stale = boxes.idleChecks.get(box.id);
    await boxes.withRunning(box.id, () => {});
    await boxes.checkIdle(box.id,box.name,stale);
    expect(stops).toBe(0);
    await idle();
    expect(stops).toBe(1);
    expect(events.slice(-2)).toEqual(["stopping","stopped"]);
    expect(boxes.idleChecks.size).toBe(0);
    await boxes.action("start",{name:box.id});
    await boxes.shutdown();
    expect(boxes.idleChecks.size).toBe(0);
  } finally { await rm(baseDir,{recursive:true,force:true}); }
});

test("default changes wait outside the lock and stop only the empty runtime", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-wait-"));
  let busy = true, locked = false, stopped = 0;
  const boxes = new MachinesService({ getService: () => ({ hasLiveBoxSession: () => busy }) }, { baseDir }).boxManager;
  boxes.runtime = {
    inspect: async () => ({ running: true, id: "container" }),
    isIdle: async () => true,
    stop: async (_target, _remove, id) => { expect(id).toBe("container"); stopped++; }
  };
  boxes.publish = () => {};
  boxes.exclusive = async (_, operation) => {
    locked = true;
    try { return await operation(); } finally { locked = false; }
  };
  const record = { name: "arch", box: { profile: "arch" }, id: "uuid" };
  try {
    await expect(boxes.prepareChange({ ...record, name: "custom" }, "manual stop")).rejects.toThrow("manual stop");
    await boxes.withMaintenance(record.id, message => {
      expect(locked).toBe(false);
      expect(stopped).toBe(0);
      expect(message).toContain("Terminal");
      busy = false;
    }, () => boxes.prepareChange(record));
    expect(stopped).toBe(1);
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});

test("default Linux setup plans match grants, named Boxes and revoked defaults stay restricted", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "box-defaults-"));
  const manager = new MachinesService({ getService: () => ({}) }, { baseDir }).boxManager;
  manager.displaySocket = async () => "/fixture/wayland-0";
  const created = [];
  manager.runtime = {
    preflight: async () => ({ additional: 123, volumes: [] }),
    create: async box => created.push(box),
    inspect: async () => ({ running: false }),
    replaceStopped: async target => { expect(target.socket).toBeUndefined(); }
  };
  try {
    for (const profile of ["ubuntu", "arch"]) {
      const plan = await manager.catalogSetup(profile);
      expect(plan.box.access.display).toBe(true);
      expect(plan.runtimeBytes).toBe(profile === "ubuntu" ? 29793821 : 134422487);
      expect(await manager.find(profile)).toBeUndefined();
      const box = await manager.action("create", { profile });
      expect(created.at(-1).socket).toBe("/fixture/wayland-0");
      expect(box.display).toBe(true);
      await manager.action("configure", { name: box.id, display: "off" });
      expect((await manager.installationPlan(await manager.find(box.id), profile, {})).box.access.display).toBe(false);
      const named = await manager.action("create", { profile, name: "private-" + profile });
      expect(named.display).toBe(false);
      expect(created.at(-1).socket).toBeUndefined();
    }
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("folder choices persist, replacement blocks launch, and revocation preserves other grants", async () => {
  const { mkdir, rename, symlink } = await import("node:fs/promises");
  const home = await mkdtemp(path.join(tmpdir(), "box-grants-"));
  const downloads = path.join(home, "Downloads");
  const projects = path.join(home, "Projects");
  const dirs = { home, desktop: path.join(home, "Desktop"), downloads, documents: path.join(home, ".ssh") };
  const service = new MachinesService({ getService: () => ({ refreshUserDirectories: () => dirs }) }, { baseDir: home });
  const manager = service.boxManager;
  manager.displaySocket = async () => "/fixture/wayland-0";
  let starts = 0;
  let target;
  manager.runtime = { preflight() {}, inspect() {}, create(box) { target = box; }, replaceStopped(box) { target = box; }, start() { starts++; } };
  try {
    await mkdir(downloads);
    await mkdir(projects);
    await mkdir(dirs.documents);
    await symlink(dirs.documents, path.join(home, "Other"));
    const preview = await manager.installationPlan(null, "ubuntu");
    expect(preview.box.access.folders).toEqual([{ id: "Downloads", mode: "rw" }, { id: "Projects", mode: "rw" }]);
    const box = await manager.action("create", { profile: "ubuntu" });
    expect(box.folders).toEqual(preview.box.access.folders);
    expect(target.shares.map(item => item.root)).toEqual([downloads, projects]);
    expect(JSON.stringify((await manager.find(box.id)).box)).not.toContain(home);
    const set = folders => manager.action("configure", { name: box.id, folders });
    for (const id of ["", ".", ".ssh", "Downloads/../.ssh", "Other", "Desktop", "/etc", "a,b", "a:rw"]) {
      await expect(set([{ id, mode: "rw" }])).rejects.toThrow();
    }
    await expect(set([{ id: "Downloads", mode: "ro" }, { id: "Downloads/sub", mode: "rw" }])).rejects.toThrow();
    await rename(downloads, downloads + "-old");
    await mkdir(downloads);
    await expect(manager.action("start", { name: box.id })).rejects.toThrow("Folder changed");
    expect(starts).toBe(0);
    await set([{ id: "Projects", mode: "ro" }]);
    expect(target.shares.map(item => item.mode)).toEqual(["ro"]);
    await set([]);
    expect(target.shares).toEqual([]);
    expect((await manager.find(box.id)).box.folders).toEqual([]);
    expect((await manager.action("create", { profile: "arch", name: "custom" })).folders).toEqual([]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("only provisioned, eligible Boxes expose desktops and launch with a verified lease", async () => {
  const baseDir = await mkdtemp(path.join(tmpdir(), "boxes-home-"));
  const calls = [];
  const server = {
    getService(name) {
      if (name === "DesktopAppRegistryService") return { refresh: async options => calls.push(options) };
      if (name === "DesktopWindowService") return { openBoxDesktop: async (entry, open) => {
        expect(entry.name).toBe("Android");
        await open();
        return { windowObserved: true };
      } };
      if (name === "OSProcessService") return { runUserCommand: async cmd => { calls.push(cmd); return { success: true }; } };
      if (name === "AppCenterService") return { boxApps: () => [] };
      throw new Error(name);
    }
  };
  try {
    const boxes = new MachinesService(server, { baseDir }).boxManager;
    boxes.android.preflight = async () => {};
    boxes.android.start = async box => { calls.push("start"); return box.id; };
    boxes.android.stop = async () => {};
    boxes.android.request = async (box, action) => calls.push(action);
    expect(boxes.desktopEntries()).toEqual([]);
    await expect(boxes.action("desktop", { name: "android" })).rejects.toThrow("does not provide");
    for (const profile of ["ubuntu", "arch", "wine"]) expect(boxes.desktopEntry({ box: { profile } })).toBeNull();
    const box = await boxes.action("create", { profile: "android", variant: "vanilla" });
    const [entry] = boxes.desktopEntries();
    expect(entry.boxId).toBe(box.id);
    expect(entry.category).toBe("Desktops");
    expect(entry.nativeAppIds).toEqual(["Waydroid"]);
    expect((await boxes.list())[0].desktop).toBe(true);
    expect((await boxes.action("desktop", { name: box.id })).windowObserved).toBe(true);
    expect(calls).toEqual([{ desktopsOnly: true }, "start", "verify", ["waydroid", "show-full-ui"]]);
    const submissions = [];
    boxes.machines.taskRunner = {
      createTask: (type, title, metadata) => {
        const task = { id: "t1", type, title, metadata };
        submissions.push(task);
        return task;
      },
      updateTask: (task, change) => Object.assign(task, change), broadcastTasks() {}
    };
    let proceed;
    const hold = new Promise(resolve => { proceed = resolve; });
    boxes.android.start = async () => { await hold; return box.id; };
    const byName = boxes.queue("desktop", { name: box.name });
    const byId = boxes.queue("desktop", { name: box.id });
    expect(await Promise.all([byName, byId])).toEqual([{ taskId: "t1" }, { taskId: "t1" }]);
    expect(submissions.length).toBe(1);
    expect(submissions[0].metadata.launchTargetId).toBe(entry.id);
    expect(submissions[0].title).toBe("Box desktop · Android");
    proceed();
    for (let n = 0; n < 100 && boxes.admissions.size; n++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(submissions[0].status).toBe("completed");
    await boxes.action("delete", { name: box.id });
    expect(calls.at(-1)).toEqual({ desktopsOnly: true });
    expect(boxes.desktopEntries()).toEqual([]);
  } finally { await rm(baseDir, { recursive: true, force: true }); }
});

test("Android tracks the saved appearance once per active session and ignores stale callbacks", async () => {
  const { AndroidBox } = await import("../src/server/services/machines/boxes/AndroidBox.js");
  let theme = "light", listener, inflight, resolve;
  const settings = {
    getSettings: async () => ({ theme }),
    runAsSessionOwner: fn => fn(),
    onSettingsSaved: fn => {
      expect(listener).toBeUndefined();
      listener = fn;
      return () => { listener = undefined; };
    }
  };
  const actions = [], queue = [];
  const android = new AndroidBox({
    machines: { log: { warn: () => {} }, appServer: { getService: () => settings } },
    exclusive: async (key, fn) => { expect(key).toBe("android"); queue.push(fn); }
  });
  const box = android.active = { id: "test" };
  android.request = async (target, op) => {
    expect(target).toBe(box);
    actions.push(op);
    if (inflight) await inflight;
    return { theme: op.slice(6) };
  };
  await android.followAppearance(box);
  await android.followAppearance(box);
  listener("locale", {});
  listener("appearance", { theme });
  expect(queue).toHaveLength(0);
  expect(actions).toEqual(["theme-light"]);
  const change = value => listener("appearance", { theme: theme = value });
  inflight = new Promise(done => { resolve = done; });
  change("dark");
  const first = queue.shift()();
  await Promise.resolve();
  change("light");
  resolve();
  await first;
  await queue.shift()();
  expect(actions).toEqual(["theme-light", "theme-dark", "theme-light"]);
  change("invalid");
  await queue.shift()();
  change("dark");
  const stale = listener;
  android.detachAppearance();
  expect(listener).toBeUndefined();
  await queue.shift()();
  stale("appearance", { theme });
  expect(queue).toHaveLength(0);
  expect(actions).toHaveLength(3);
  await android.followAppearance(box);
  expect(actions.at(-1)).toBe("theme-dark");
  android.detachAppearance();
});

test("Android startup preserves a live session if readiness fails on reuse or resume", async () => {
  const { AndroidBox } = await import("../src/server/services/machines/boxes/AndroidBox.js");
  const dir = await mkdtemp(path.join(tmpdir(), "android-warm-"));
  try {
    await mkdir(path.join(dir, "wayland-1"));
    const actions = [];
    const process = {
      identity: { requireCurrentUser: () => ({}) },
      buildUserEnvironment: () => ({ WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: dir, XDG_DATA_HOME: dir }),
      runUserCommand: async command => { throw Error("Unexpected " + command); }
    };
    let busy = false;
    const runtime = new AndroidBox({
      preflightDesktop: async (profile, options) => {
        expect(profile).toBe("android");
        expect(options).toEqual({ resume: true, data: dir });
        actions.push("capacity");
        if (busy) throw Object.assign(new Error("Close other apps"), { code: "BOX_RAM_BUSY" });
      },
      machines: { appServer: { getService: name =>
        name === "OSProcessService" ? process : { assertDesktopBoxAllowed: async () => {} } } }
    });
    runtime.request = async (_, action) => { actions.push(action); return { fresh: false }; };
    runtime.probeSession = async () => false;
    const wait = runtime.waitForSession.bind(runtime);
    runtime.waitForSession = (box, env, control, _, initial) => wait(box, env, control, 0, initial);
    const box = { id: "android-1" };
    for (const state of ["RUNNING", "FROZEN"]) {
      let reads = 0;
      runtime.status = async () => ({ stdout: "Session: RUNNING\nContainer: " + (reads++ ? "RUNNING" : state) });
      await expect(runtime.start(box)).rejects.toThrow("did not become ready");
      expect(actions.splice(0)).toEqual(state === "RUNNING" ? ["claim", "verify"] : ["claim", "verify", "capacity", "unfreeze", "verify"]);
    }
    busy = true;
    runtime.status = async () => ({ stdout: "Session: RUNNING\nContainer: FROZEN" });
    await expect(runtime.start(box)).rejects.toMatchObject({ code: "BOX_RAM_BUSY" });
    expect(actions).toEqual(["claim", "verify", "capacity"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Only fresh Android boots retry a pending data mount before the first guest probe", async () => {
  const { AndroidBox } = await import("../src/server/services/machines/boxes/AndroidBox.js");
  const android = new AndroidBox({ machines: {} });
  const calls = [];
  const running = { stdout: "Session: RUNNING\nContainer: RUNNING" };
  android.probeSession = async () => { calls.push("probe"); return true; };
  const start = (control, fresh = true) => android.waitForSession({}, {}, control, 0, running, fresh);
  await start(async action => { calls.push(action); return { ready: calls.length === 2 }; });
  expect(calls.splice(0)).toEqual(["check-data", "check-data", "probe"]);
  await expect(start(async action => { calls.push(action); return { ready: false }; })).rejects.toThrow("data mount");
  expect(calls.splice(0)).toEqual(Array(4).fill("check-data"));
  await expect(start(async action => { calls.push(action); return { ready: "true" }; })).rejects.toThrow("data mount");
  expect(calls.splice(0)).toEqual(["check-data"]);
  for (const fresh of [true, false]) {
    await expect(start(async action => { calls.push(action); throw Error("wrong owner"); }, fresh)).rejects.toThrow("wrong owner");
    expect(calls.splice(0)).toEqual([fresh ? "check-data" : "verify"]);
  }
});
