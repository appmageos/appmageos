import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import TaskRunnerService, { probeDownloadBytes } from "../src/server/services/TaskRunnerService.js";

test("one task streams, verifies and closes the actual bytes and owns its controls", async t => {
  const dir = await mkdtemp("/tmp/provider-transfer-");
  const payload = Buffer.alloc(333333, 42);
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url === "/known") res.setHeader("Content-Length", payload.length);
    res.write(payload.subarray(0, 42));
    if (req.url !== "/stall") res.end(payload.subarray(42));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections?.();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const runner = Object.create(TaskRunnerService.prototype);
  const reports = [];
  runner.updateTask = task => reports.push(structuredClone(task.metadata));
  for (const route of ["/known", "/unknown"]) {
    const task = {};
    const transfer = runner.download(task, url + route, dir + route);
    task.onPause();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(task.metadata.downloadedBytes, 0);
    task.onResume();
    assert.equal(await transfer, createHash("sha256").update(payload).digest("hex"));
    assert.deepEqual(await readFile(dir + route), payload);
    assert.equal((await stat(dir + route)).mode & 0o777, 0o600);
    assert.equal(reports.at(-1).downloadedBytes, payload.length);
    assert.equal(task.metadata.totalBytes, route === "/known" ? payload.length : null);
    assert.equal(task.metadata.indeterminate, route === "/unknown");
    assert.equal(task.onCancel, null);
  }
  await assert.rejects(runner.download({}, url + "/unknown", dir + "/short", { expectedBytes: payload.length + 1 }), /Incomplete/);
  const task = {};
  const stalled = runner.download(task, url + "/stall", dir + "/stall");
  task.onPause();
  await once(server, "request");
  task.onCancel();
  await assert.rejects(stalled);
  assert.equal(task.onResume, null);
  assert.equal(requests, 4);
});

import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { BoxAppProvider } from "../src/server/services/app-center/BoxAppProvider.js";

test("provider launch waits on native toplevel identity and clears the same overlay", async () => {
  const windows = Object.create(DesktopWindowService.prototype);
  let snapshots = 0;
  windows.listCompositorWindows = async () => { snapshots++; return []; };
  const events = [];
  const source = new BoxAppProvider({
    readState: async () => ({ apps: { editor: { name: "Example Editor" } } }),
    appServer: {
    io: { emit: (_key, data) => events.push(data) },
    getService: async () => windows
  } });
  Object.defineProperty(source, "definition", { value: { id: "test" } });
  source.collection = "apps";
  source.open = async () => ["Editor.exe"];
  const launched = source.launch("editor", {});
  await new Promise(resolve => setTimeout(resolve, 280));
  windows.observeLaunchWindows([{ appId: "editor", title: "Editor.exe", nativeAppId: "other" }]);
  assert.equal(windows.launchObservers.size, 1);
  windows.observeLaunchWindows([{ nativeAppId: "editor.exe" }]);
  assert.equal((await launched).success, true);
  assert.equal(snapshots, 1);
  assert.deepEqual(events.map(item => item.state), ["starting", "ready"]);
  assert.equal(events[0].id, events[1].id);
  assert.equal(events[0].name, "Example Editor");
  assert.equal(windows.launchObservers.size, 0);
  await assert.rejects(windows.waitForApplicationWindow(["missing"], 10), /Timed out/);
  assert.equal(windows.launchObservers.size, 0);
  windows.listCompositorWindows = async () => [{ nativeAppId: "editor.exe" }];
  await source.launch("editor", {});
  assert.equal(events.length, 2);
  source.open = async () => { throw new Error("runtime unavailable"); };
  await assert.rejects(source.launch("editor", {}), /runtime unavailable/);
  assert.equal(events.at(-1).state, "failed");
});

import AppCenterService from "../src/server/services/AppCenterService.js";

test("Windows and Android share one task from preflight through verified inventory publication", async t => {
  const directory = await mkdtemp("/tmp/provider-lifecycle-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const provider of ["windows", "android"]) {
    const center = Object.create(AppCenterService.prototype);
    center.userEnv = { XDG_CACHE_HOME: directory, XDG_DATA_HOME: directory };
    center.statePath = directory + "/state.json";
    const src = center.providers.get(provider);
    const profile = src.definition.profile;
    const id = "org.example.App";
    const content = "verified fixture";
    const app = { id, name: id, version: "1", versionCode: 1, executablePath: "Editor.exe",
      url: "data:application/octet-stream,verified%20fixture", downloadBytes: content.length,
      sha256: createHash("sha256").update(content).digest("hex") };
    const phases = new Set();
    const tasks = [];
    const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
      createTask(type) { const task = { id: String(tasks.length), type }; tasks.push(task); return task; },
      updateTask(task) { phases.add(task.phase); }, broadcastTasks() {}
    });
    center.appServer = { getService: async () => runner };
    let work;
    center.enqueueOperation = (task, _runner, operation) => { work = operation; };
    const publications = [];
    center.inventoryChanged = async owner => {
      assert.equal(owner, provider);
      publications.push((await center.listInstalled(owner, { visibility: {} })).map(record => record.id));
    };
    center.assertCatalogAllowed = async () => {};
    src.details = async () => app;
    let applies = 0;
    const box = { id: "pinned-id", box: { profile }, name: profile };
    center.boxes = async () => ({
      withCapacity: operation => operation(),
      find: async () => box,
      provider: () => ({ preflight: async options => { assert.equal(options.download, content.length); } }),
      installWindows: async (_app, archive, _args, _prior, save, targetId) => {
        assert.equal(targetId, box.id);
        assert.equal(await readFile(archive, "utf8"), content);
        applies++;
        await save({ boxId: targetId });
      },
      removeWindows: async (_, unpublish) => unpublish(),
      withAndroid: async (operation, _create, targetId, onTransfer) => {
        assert.equal(targetId, box.id);
        if (_create) {
          const task = tasks.at(-1);
          const installer = { ...task.metadata };
          onTransfer({ downloadedBytes: 37, totalBytes: 100 });
          assert.equal(task.phase, "download");
          assert.equal(task.progress, 37);
          assert.equal(task.metadata.runtimeTransfer, true);
          assert.equal(task.metadata.downloadedBytes, 37);
          onTransfer();
          assert.equal(task.phase, "setup");
          assert.deepEqual(task.metadata, installer);
        }
        return operation(box, {
          changePackage: (_, change, apply) => apply(),
          install: async (_box, _id, archive) => {
            assert.equal(await readFile(archive, "utf8"), content);
            applies++;
            return 1;
          },
          remove: async () => {}
        });
      }
    });
    const accepted = await center.install(provider, id, null, box.id);
    assert.equal(accepted.taskId, "0");
    await assert.rejects(center.install(provider, id), /in progress/);
    await work();
    assert.equal(tasks[0].status, "completed", tasks[0].error);
    assert.equal(tasks.length, 1);
    assert.ok(phases.has("download") && phases.has("verify") && phases.has("setup"));
    assert.deepEqual(publications, [[id]]);
    const hidden = { [provider]: [id] };
    assert.deepEqual(await center.listInstalled(provider, { visibility: hidden }), []);
    assert.equal((await center.listInstalled(provider, { visibility: hidden, includeHidden: true }))[0].hidden, true);
    app.sha256 = "0".repeat(64);
    await center.update(provider, id);
    await work();
    assert.equal(tasks[1].status, "failed");
    assert.match(tasks[1].error, /checksum mismatch/);
    assert.equal(applies, 1);
    await center.uninstall(provider, id);
    await work();
    assert.equal(tasks[2].status, "completed", tasks[2].error);
    assert.deepEqual(publications, [[id], []]);
    assert.equal(center.activeInstalls.size, 0);
  }
});

test("managed catalog origins cannot be replaced by a custom remote", async () => {
  const center = Object.create(AppCenterService.prototype);
  center.portalBaseUrl = "https://example.invalid";
  const replacement = { provider: "cli", id: "appmage-agentic-cli", url: "https://other.invalid/tools" };
  center.readState = async () => ({ repositories: [replacement] });
  assert.equal((await center.enabledRepository("cli", replacement.id)).url, center.portalBaseUrl + "/public/app-center/catalogs/cli.json");
  await assert.rejects(center.addRepository(replacement), /Managed catalogs/);
  await assert.rejects(center.addRepository({ ...replacement, id: "custom" }), /does not support/);
  await assert.rejects(center.removeRepository("flatpak", "--help"), /Invalid repository/);
});

test("a missing installer size uses metadata only and bounds a transfer with no declared length", async t => {
  const dir = await mkdtemp("/tmp/box-staging-");
  const methods = [];
  const server = createServer((req, res) => {
    methods.push(req.method);
    if (req.url === "/known") res.setHeader("Content-Length", 1234);
    if (req.url === "/stream") res.write("abcdef");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const root = "http://127.0.0.1:" + server.address().port;
  assert.equal(await probeDownloadBytes(root + "/known"), 1234);
  assert.equal(await probeDownloadBytes(root + "/unknown"), null);
  assert.deepEqual(methods, ["HEAD", "HEAD"]);
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), { updateTask() {} });
  await assert.rejects(runner.download({}, root + "/stream", dir + "/app", { maxBytes: 3 }), /reserved space/);
});

test("Android index reads only the curated metadata from one bounded archive member", async t => {
  const { decodeAndroidIndex } = await import("../src/server/services/app-center/AndroidSource.js");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const dir = await mkdtemp("/tmp/box-index-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = { apps: [{ packageName: "org.moire.opensudoku" }, { packageName: "other" }], packages: { "org.moire.opensudoku": [{}], other: [{}] } };
  await promisify(execFile)("/usr/bin/python3", ["-I", "-c",
    'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("index-v1.json",sys.argv[2]); z.close()',
    dir + "/fixture", JSON.stringify(fixture)]);
  const parsed = JSON.parse(await decodeAndroidIndex(new Response(await readFile(dir + "/fixture")), dir));
  assert.deepEqual(parsed.apps, fixture.apps.slice(0, 1));
  assert.deepEqual(Object.keys(parsed.packages), ["org.moire.opensudoku"]);
  await assert.rejects(decodeAndroidIndex(new Response("invalid"), dir));
});

test("a broken installer transfer resumes only with a matching representation and exact range", async t => {
  const dir = await mkdtemp("/tmp/provider-retry-");
  const requests = new Map();
  const server = createServer((req, res) => {
    const seen = requests.get(req.url) || [];
    requests.set(req.url, seen);
    seen.push([req.headers.range, req.headers["if-range"]]);
    if (req.url === "/busy") return res.writeHead(503).end();
    if (seen.length === 1) {
      res.writeHead(200, { "Content-Length": 8, ETag: req.url === "/weak" ? 'W/"1"' : '"1"' });
      res.write("abcd");
      setTimeout(() => res.destroy(), 75);
      return;
    }
    if (["/replace", "/weak"].includes(req.url)) {
      res.writeHead(200, { "Content-Length": 8, ETag: '"2"' }).end("ABCDEFGH");
      return;
    }
    res.writeHead(206, {
      "Content-Range": req.url === "/offset" ? "bytes 3-7/8" : "bytes 4-7/8",
      "Content-Length": 4, ETag: req.url === "/changed" ? '"2"' : '"1"'
    }).end("efgh");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections?.();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:" + server.address().port;
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), { updateTask() {} });
  for (const route of ["/resume", "/replace", "/weak", "/changed", "/offset"]) {
    const task = {};
    const transfer = runner.download(task, url + route, dir + route, { expectedBytes: 8, maxBytes: 8 });
    if (route === "/changed" || route === "/offset") {
      await assert.rejects(transfer, /Invalid download range/);
    } else {
      const expected = route === "/resume" ? "abcdefgh" : "ABCDEFGH";
      assert.equal(await transfer, createHash("sha256").update(expected).digest("hex"));
      assert.equal(await readFile(dir + route, "utf8"), expected);
      assert.equal(task.metadata.downloadedBytes, 8);
    }
    assert.deepEqual(requests.get(route), [[undefined, undefined],
      route === "/weak" ? [undefined, undefined] : ["bytes=4-", '"1"']]);
    assert.equal(task.metadata.retries, 1);
    assert.equal(task.onCancel, null);
  }
  await assert.rejects(runner.download({}, url + "/busy", dir + "/busy"), /503/);
  assert.equal(requests.get("/busy").length, 3);
  runner.updateTask = task => { if (task.metadata.retries) task.onCancel(); };
  await assert.rejects(runner.download({}, url + "/cancel", dir + "/cancel"));
  assert.equal(requests.get("/cancel").length, 1);
});

test("queued provider cancellation releases the app immediately and never starts its installer", async () => {
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
    tasks: new Map(), broadcastTasks() {}, broadcastTaskProgress() {}, schedulePersist() {}
  });
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    operationQueue: [], runningOperations: 1, maxConcurrentOperations: 1,
    appServer: { getService: async () => runner }
  });
  const source = center.providers.get("android");
  let started = 0;
  for (let i = 0; i < 2; i++) {
    const { taskId } = await source.task("install", "org.example.App", async () => { started++; });
    const task = runner.getTask(taskId);
    assert.equal(task.status, "pending");
    assert.equal(task.toJSON().cancellable, true);
    assert.deepEqual(await runner.cancelTask(taskId), { success: true });
    assert.equal(task.status, "cancelled");
    assert.equal(center.activeInstalls.size, 0);
  }
  center.runningOperations = 0;
  center.drainOperationQueue();
  assert.equal(started, 0);
  assert.equal(center.operationQueue.length, 0);
});

test("a running download can be cancelled until its next step begins", async () => {
  for (const at of ["download", "install"]) {
    const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
      tasks: new Map(), broadcastTasks() {}, broadcastTaskProgress() {}, schedulePersist() {}, updateTask() {}
    });
    const center = Object.assign(Object.create(AppCenterService.prototype), {
      operationQueue: [], runningOperations: 0, maxConcurrentOperations: 1, appServer: { getService: async () => runner }, inventoryChanged: async () => {}
    });
    Object.defineProperty(center, "log", { value: { warn() {}, info() {}, debug() {}, error() {} } });
    const source = center.providers.get("store");
    let reached, installed = false;
    const waiting = new Promise(resolve => { reached = resolve; });
    let go;
    const proceed = new Promise(resolve => { go = resolve; });
    const { taskId } = await source.task("install", "org.example.App", async (task, tasks) => {
      const report = source.transferReporter(task, tasks, "App", "install");
      report("download", 1, 100);
      if (at === "install") report("install");
      reached();
      await proceed;
      if (at === "download") report("download", 100, 100);
      installed = true;
    });
    await waiting;
    const task = runner.getTask(taskId);
    assert.equal(task.toJSON().cancellable, at === "download");
    const answer = runner.cancelTask(taskId);
    go();
    assert.equal((await answer).success, at === "download");
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(task.status, at === "download" ? "cancelled" : "completed");
    assert.equal(installed, at === "install");
    assert.equal(center.activeInstalls.size, 0, "it can be started again");
    assert.equal(task.toJSON().cancellable, false);
  }
});

test("one default Box queues in order across failure and cancellation while another can proceed", async () => {
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
    appServer: { getService: async () => ({ addNotification() {} }) },
    tasks: new Map(), broadcastTasks() {}, broadcastTaskProgress() {}, schedulePersist() {}
  });
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    operationQueue: [], runningOperations: 0, maxConcurrentOperations: 2,
    appServer: { getService: async () => runner }, inventoryChanged: async () => {}
  });
  const started = [];
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const submit = async (source, id) => {
    const { taskId } = await center.providers.get(source).task("install", id, async () => {
      started.push(id);
      if (id === "first") {
        await gate;
        throw new Error("setup failed");
      }
    });
    return runner.getTask(taskId);
  };
  const first = await submit("windows", "first");
  const next = await submit("windows", "next");
  const cancelled = await submit("windows", "cancelled");
  const last = await submit("windows", "last");
  const peer = await submit("android", "peer");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ["first", "peer"]);
  assert.equal(peer.status, "completed");
  assert.equal(next.status, "pending");
  assert.equal(next.phase, "queued");
  assert.equal(next.toJSON().cancellable, true);
  assert.deepEqual(await runner.cancelTask(cancelled.id), { success: true });
  unblock();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ["first", "peer", "next", "last"]);
  assert.equal(first.status, "failed");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(next.status, "completed");
  assert.equal(last.status, "completed");
  assert.equal(center.runningOperations, 0);
  assert.equal(center.runningOperationGroups.size, 0);
  assert.equal(center.activeInstalls.size, 0);
});

test("restart reclaims only settled installer files from the owning provider", async t => {
  const { mkdir, writeFile, readdir } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const home = await mkdtemp("/tmp/provider-recovery-");
  t.after(() => rm(home, { recursive: true, force: true }));
  const tasks = new Map();
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    userEnv: { XDG_DATA_HOME: home },
    appServer: { getService: async () => ({ getTask: id => tasks.get(id) }) }
  });
  const source = center.providers.get("android");
  const dir = source.stagingDirectory;
  await mkdir(dir, { recursive: true });
  const keep = ["notes.apk", randomUUID() + ".apk"];
  for (const [status, providerId] of [["failed","android"], ["cancelled","android"], ["running","android"], ["failed","windows"]]) {
    const id = randomUUID();
    tasks.set(id, { id, status, providerId, type: "app-install" });
    if (status === "running" || providerId === "windows") keep.push(id + ".apk");
    await writeFile(dir + "/" + id + ".apk", "partial");
  }
  for (const name of keep) await writeFile(dir + "/" + name, "keep");
  await source.initialize();
  await source.initialize();
  assert.deepEqual((await readdir(dir)).sort(), keep.sort());
});

test("distribution formats share plans and verified command launch without waking a Box for listing", async () => {
  const box = { id: "73de97e6-c361-4097-9794-f54290250771", name: "demo", box: { profile: "ubuntu" } };
  const digest = "a".repeat(64);
  let launched, work, resolved = 0, indexed = 0;
  const { isPackageUpgrade } = await import("../../machines/src/server/services/machines/boxes/BoxPackages.js");
  const boxes = {
    isPackageUpgrade,
    find: async key => key === box.id || key === box.name ? box : null,
    list: async () => [{ id: box.id, name: box.name, profile: box.box.profile }],
    installedPackages: () => [{ boxId: box.id, boxName: box.name, name: "hello", version: "1", commands: ["/usr/bin/hello"] }],
    searchPackages: async () => { indexed++; return [{ name: "hello", version: "2" }]; },
    async changePackage(id, request) {
      assert.equal(id, box.id);
      assert.equal(request.name, "hello");
      assert.equal(request.profile, box.box.profile);
      resolved++;
      if (request.approved) {
        assert.equal(request.approved, digest);
        request.report("download", 41, 100);
        assert.equal(task.progress, 41);
        assert.equal(task.metadata.downloadedBytes, 41);
        assert.equal(task.metadata.totalBytes, 100);
        assert.equal(task.metadata.indeterminate, false);
        request.report("install");
        assert.equal(task.metadata.indeterminate, true);
        request.report("verify");
        assert.equal(task.phase, "verify");
      }
      return { actions: [], box: { id }, transaction: { digest } };
    }
  };
  const task = { id: "task" };
  const runner = { createTask: () => task, updateTask() {}, broadcastTasks() {} };
  const terminal = { openBoxTab: (...args) => { launched = args; } };
  const center = Object.assign(Object.create(AppCenterService.prototype), {
    boxes: async () => boxes, commandExists: async () => true, getHiddenApps: async () => ({}),
    loadCurationPolicy: async () => ({ entries: [] }),
    enqueueOperation: (_task, _runner, execute) => { work = execute; },
    inventoryChanged: async () => {}, appServer: { getService: async name => name === "PtySessionService" ? terminal : runner }
  });
  for (const profile of ["ubuntu", "arch"]) {
    box.box.profile = profile;
    const before = indexed;
    const [record] = await center.listInstalled(profile);
    assert.equal(indexed, before);
    assert.equal(record.id, "hello@" + box.id);
    assert.equal(record.capabilities.launch, true);
    await center.launch(profile, record.id);
    assert.deepEqual(launched, [box.id, "hello", "hello · demo", center.providers.get(profile)]);
    assert.equal((await center.listUpdates(profile)).apps[0].version, "2");
    await assert.rejects(center.install(profile, "hello", undefined, box.name), /Review/);
    const plan = await center.planInstall(profile, "hello", undefined, box.name);
    assert.equal(plan.transaction.digest, digest);
    await center.install(profile, "hello", undefined, box.id, digest);
    await work();
    assert.equal(task.status, "completed");
  }
  assert.equal(resolved, 4);
});

test("distribution tasks allow cancellation through download and close it before mutation", async () => {
  const { UbuntuSource, ArchSource } = await import("../src/server/services/app-center/PackageSource.js");
  for (const Source of [UbuntuSource, ArchSource]) {
    for (const cancel of [true, false]) {
      const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
        tasks: new Map(), broadcastTasks() {}, broadcastTaskProgress() {}, schedulePersist() {}, _sessionEnd() {}
      });
      let execute, task, reached = false;
      const boxes = {
        find: async () => null,
        async changePackage(key, request) {
          request.onWait("Busy");
          assert.equal(task.toJSON().cancellable, true);
          request.report("download", 1, 10);
          assert.equal(task.toJSON().cancellable, true);
          if (cancel) {
            assert.equal((await runner.cancelTask(task.id)).success, true);
            assert.ok(request.signal.aborted);
            request.report("download", 10, 10);
            assert.equal(task.metadata.downloadedBytes, 1);
          } else {
            request.report("install");
            assert.equal(task.toJSON().cancellable, false);
            assert.equal((await runner.cancelTask(task.id)).success, false);
            assert.equal(request.signal.aborted, false);
          }
          reached = true;
          request.signal.throwIfAborted();
        }
      };
      const source = new Source({
        boxes: async () => boxes, appServer: { getService: async () => runner },
        enqueueOperation: (entry, _, start) => { task = entry; execute = start; },
        inventoryChanged: async () => {}
      });
      await assert.rejects(source.run("install", "hello"), /app plan.*--operation install/);
      await source.run("install", "hello", { approved: "f".repeat(64) });
      await execute();
      assert.ok(reached, task.error);
      assert.equal(task.status, cancel ? "cancelled" : "completed");
      assert.equal(task.toJSON().cancellable, false);
    }
  }
});

test("a graphical package needs a display grant and confirms launch by window identity", async () => {
  const { UbuntuSource } = await import("../src/server/services/app-center/PackageSource.js");
  const item = { boxId: "demo", name: "calc", boxName: "demo", graphical: true, commands: ["/usr/bin/calc"],
    desktop: { executable: "/usr/bin/calc", nativeIds: ["org.calc"] } };
  let observed;
  const boxes = {
    installedPackages: () => [item],
    async launchPackage(id, profile, name) {
      assert.deepEqual([id, profile, name], ["demo", "ubuntu", "calc"]);
      return item.desktop.nativeIds;
    }
  };
  const source = new UbuntuSource({
    boxes: async () => boxes, inferCategories: () => [],
    appServer: { getService: async () => ({ waitForApplicationWindow: ids => { observed = ids; } }) }
  });
  assert.equal((await source.installed())[0].launchable, false);
  await assert.rejects(source.launch("calc@demo"), /No installed/);
  assert.equal((await source.installed())[0].displayRequest, undefined);
  item.boxName = "ubuntu";
  assert.deepEqual((await source.installed())[0].displayRequest, { boxId: "demo", name: "Ubuntu" });
  item.display = true;
  assert.equal((await source.installed())[0].displayRequest, undefined);
  assert.equal((await source.launch("calc@demo")).windowObserved, true);
  assert.deepEqual(observed, ["org.calc"]);
});

test("a pending task list keeps its observed phase and transfer metadata together", () => {
  const runner = Object.assign(Object.create(TaskRunnerService.prototype), {
    tasks: new Map(), broadcastTasks() {}, schedulePersist() {}, _sessionEnd() {}
  });
  const task = runner.createTask("app-install", "Checking", { indeterminate: true });
  task.phase = "verify";
  const [pending] = runner.listTasks();
  task.phase = "completed";
  task.metadata.indeterminate = false;
  assert.equal(pending.phase, "verify");
  assert.equal(pending.metadata.indeterminate, true);
});

test("a ranged HEAD distinguishes archive totals from the requested byte", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.headers.range]);
    res.setHeader("Accept-Ranges", "bytes");
    if (req.headers.range) {
      res.statusCode = 206;
      res.setHeader("Content-Length", "1");
      res.setHeader("Content-Range", req.url === "/valid" ? "bytes 0-0/2800155" : "bytes 2-2/10");
    }
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const root = "http://127.0.0.1:" + server.address().port;
  assert.equal(await probeDownloadBytes(root + "/valid"), 2800155);
  assert.equal(await probeDownloadBytes(root + "/invalid"), null);
  assert.deepEqual(requests, [["HEAD", undefined], ["HEAD", "bytes=0-0"], ["HEAD", undefined], ["HEAD", "bytes=0-0"]]);
});

test("CLI preview counts pinned Linux siblings, never unrelated platform variants or a partial graph", async t => {
  const { CliSource } = await import("../src/server/services/app-center/CliSource.js");
  const source = new CliSource({});
  const boxes = { toolArchive: url => url };
  const record = { id: "demo", package: "@demo/tool", command: "demo", version: "1.0.0", integrity: "sha512-root" };
  const root = { name: record.package, version: record.version,
    dist: { integrity: record.integrity, tarball: "https://registry.npmjs.org/tool.tgz", unpackedSize: 30 } };
  const sibling = { name: "@demo/tool-linux-x64", version: record.version, cpu: ["x64"], os: ["linux"], libc: ["glibc"],
    dist: { integrity: "sha512-sibling", tarball: "https://registry.npmjs.org/linux.tgz", unpackedSize: 300 } };
  const previous = globalThis.fetch;
  const requests = [];
  t.after(() => { globalThis.fetch = previous; });
  globalThis.fetch = async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    if (options.method === "HEAD") return new Response(null, { headers: { "Content-Length": url.endsWith("/linux.tgz") ? "100" : "10" } });
    return Response.json(url.includes("linux-x64") ? sibling : root);
  };
  assert.equal((await source.archive(record, boxes)).downloadBytes, 10);
  root.optionalDependencies = { [sibling.name]: record.version, "@demo/tool-win32-x64": record.version };
  const pair = await source.archive(record, boxes);
  assert.equal(pair.downloadBytes, 110);
  assert.equal(pair.primaryBytes, 10);
  assert.equal(pair.platform.integrity, sibling.dist.integrity);
  assert.equal(pair.stagingBytes, 770);
  assert.ok(!requests.some(url => url.includes("win32")));
  sibling.libc = ["musl"];
  await assert.rejects(source.archive(record, boxes), /Incompatible/);
  root.dependencies = { other: "^2" };
  const partial = await source.archive(record, boxes);
  assert.equal(partial.downloadBytes, null);
  assert.equal(partial.platform, null);
  root.dist.integrity = "sha512-different";
  await assert.rejects(source.archive(record, boxes), /identity/);
});

test("Android readiness checks report measured bytes once and restore the task on interruption", async () => {
  const { AndroidBox } = await import("../../machines/src/server/services/machines/boxes/AndroidBox.js");
  const runner = Object.create(TaskRunnerService.prototype);
  const task = { id:"test", status:"running", phase:"setup", message:"Starting Android", progress:0,
    metadata:{ indeterminate:true, downloadedBytes:100, totalBytes:100 } };
  const trace = [];
  runner.updateTask = current => trace.push([current.id,current.phase,current.progress,current.metadata.downloadedBytes]);
  const transfer = {downloadedBytes:250,totalBytes:1000};
  const report = value => runner.reportRuntimeTransfer(task, value);
  let calls = 0;
  await assert.rejects(AndroidBox.prototype.waitForContainer(async action => {
    assert.equal(action,"check");
    if (calls++) throw Error("bootstrap interrupted");
    return {ready:false,transfer};
  }, value => { report(value); report(value); }), /bootstrap interrupted/);
  assert.deepEqual(trace,[["test","download",25,250],["test","setup",0,100]]);
  assert.equal(task.message,"Starting Android");
  assert.equal(task.metadata.indeterminate,true);
  assert.equal(task.beforeRuntimeTransfer,undefined);
  await AndroidBox.prototype.waitForContainer(async () => ({ready:true}),report);
  assert.equal(trace.length,2);
});

test("desktop reuse verifies the provider and raises a minimized guest without bypassing ownership", async () => {
  const windows = Object.create(DesktopWindowService.prototype);
  const entry = { id: "box-home", name: "Home", nativeAppIds: ["guest.home"] };
  const calls = [];
  windows.appServer = { getService: async name => name === "DesktopWindowService" ? windows :
    { call: async (...args) => calls.push(args) } };
  windows.listCompositorWindows = async () => [{ nativeAppId: "guest.home", appId: entry.id, minimized: true }];
  await assert.rejects(windows.openBoxDesktop(entry, async () => { throw new Error("Not owner"); }), /Not owner/);
  assert.deepEqual(calls, []);
  const result = await windows.openBoxDesktop(entry, async () => calls.push("verify"));
  assert.equal(result.windowObserved, true);
  assert.deepEqual(calls, ["verify", ["appmage/focus-view", { appId: "guest.home" }]]);
});
