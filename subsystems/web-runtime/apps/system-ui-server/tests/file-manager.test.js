import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import FileManagerService from "../src/server/services/FileManagerService.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";

function createContextManager(initialStore = {}) {
  const store = { ...initialStore };
  return {
    getStore() {
      return store;
    },
    get(key) {
      return store[key];
    },
    set(key, value) {
      store[key] = value;
    }
  };
}

function createAppServer(contextManager) {
  const services = new Map();
  const appServer = {
    log: {
      info() {},
      warn() {},
      error() {},
      debug() {}
    },
    getContextManager() {
      return contextManager;
    },
    getFrameworkCodeRoot() {
      return "/home/alex/Projects/AppBuilder/framework/src";
    },
    getAppCodeRoot() {
      return "/home/alex/Projects/AppMageOS/subsystems/web-runtime/apps/core/src";
    },
    getEventManager() {
      return {
        on() {},
        emit() {},
        fireLocal() {}
      };
    },
    getCommandManager() {
      return {
        registerCommand() {},
        unregisterCommand() {}
      };
    },
    getFileServer() {
      return {
        registerHandler() {}
      };
    },
    async getService(name) {
      if (services.has(name)) return services.get(name);
      if (name === "OSIdentityService") {
        return {
          requireCurrentUser() {
            return contextManager.get("osUser") || { username: "appmage", home: "/home/appmage" };
          }
        };
      }
      if (name === "OSConfigurationService") {
        return {
          getSettings() { return {}; },
          saveSettings() { return { success: true }; }
        };
      }
      if (name === "OSProcessService") {
        return {
          shellQuote(val) { return `'${String(val).replace(/'/g, "'\\''")}'`; }
        };
      }
      throw new Error(`Unknown service: ${name}`);
    }
  };
  return appServer;
}

test("FileManagerService getUserDirectories resolves standard folders correctly", async () => {
  const contextManager = createContextManager({
    osUser: {
      username: "testuser",
      home: "/home/testuser"
    }
  });
  const appServer = createAppServer(contextManager);
  const service = new FileManagerService(appServer, {});
  await service.initialize();

  const dirs = service.getUserDirectories();
  assert.equal(dirs.home, "/home/testuser");
  assert.equal(dirs.documents, "/home/testuser/Documents");
  assert.equal(dirs.downloads, "/home/testuser/Downloads");
  assert.equal(dirs.pictures, "/home/testuser/Pictures");
  assert.equal(dirs.music, "/home/testuser/Music");
});

test("FileManagerService findArchiveSegment detects archive path segments", async () => {
  const contextManager = createContextManager();
  const appServer = createAppServer(contextManager);
  const service = new FileManagerService(appServer, {});
  await service.initialize();

  // Create temporary files to test segment detection
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-test-"));
  const zipFile = path.join(tempDir, "my-archive.zip");
  fs.writeFileSync(zipFile, "mock zip data");

  const fullPathWithInner = path.join(zipFile, "some/inner/folder/file.txt");
  const segment = await service.findArchiveSegment(fullPathWithInner);

  assert.ok(segment);
  assert.equal(segment.archivePath, zipFile);
  assert.equal(segment.virtualPath, "some/inner/folder/file.txt");

  // Non-archive path
  const regularFile = path.join(tempDir, "notes.txt");
  fs.writeFileSync(regularFile, "hello");
  assert.equal(await service.findArchiveSegment(regularFile), null);

  // Clean up
  fs.unlinkSync(zipFile);
  fs.unlinkSync(regularFile);
  fs.rmdirSync(tempDir);
});

test("TaskRunnerService executes, registers and controls background task processes", async () => {
  const contextManager = createContextManager();
  const appServer = createAppServer(contextManager);
  
  const emittedEvents = [];
  appServer.io = {
    emit(event, data) {
      emittedEvents.push({ event, data });
    }
  };

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-task-runner-test-"));
  const service = new TaskRunnerService(appServer, { statePath: path.join(tempDir, "jobs.json") });
  await service.initialize();

  const task = service.createTask("copy", "Copying files");
  assert.ok(task.id);
  assert.equal(task.type, "copy");
  assert.equal(task.status, "pending");

  // Update progress
  service.updateTask(task, { progress: 50, message: "Halfway done", status: "running" });
  assert.equal(task.progress, 50);
  assert.equal(task.message, "Halfway done");

  // A task with no pause mechanism cannot be paused, and says so instead of claiming it
  const refused = await service.pauseTask(task.id);
  assert.equal(refused.success, false);
  assert.equal(task.status, "running");

  // Pause and resume run the task's own handlers, then change state
  const calls = [];
  task.onPause = async () => { calls.push("pause"); };
  task.onResume = async () => { calls.push("resume"); };
  await service.pauseTask(task.id);
  assert.equal(task.status, "paused");

  // Resume
  await service.resumeTask(task.id);
  assert.equal(task.status, "running");
  assert.deepEqual(calls, ["pause", "resume"]);

  // Complete
  service.updateTask(task, { status: "completed", progress: 100 });
  assert.equal(task.status, "completed");
  assert.equal(task.progress, 100);

  const list = service.listTasks();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, task.id);
  if (service.persistTimer) clearTimeout(service.persistTimer);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("Files refresh explicitly invalidates a containing Cloud Drive cache", () => {
  const app = fs.readFileSync(new URL("../../files/src/client/components/OsFileManagerApp.js", import.meta.url), "utf8");
  const rpc = fs.readFileSync(new URL("../src/server/rpc/FileManagerRpc.js", import.meta.url), "utf8");
  const storage = fs.readFileSync(new URL("../src/server/services/StorageAccountService.js", import.meta.url), "utf8");
  assert.match(app, /updateWorkspace\(\{ refreshCloudDrive: true \}\)/);
  assert.match(rpc, /refreshCloudDrive[\s\S]*refreshDriveForPath/);
  assert.match(storage, /Object\.values\(item\.mountPaths[\s\S]*normalized === path/);
  assert.match(storage, /storage-drive-refresh/);
});

test("A task that only has a PID is never signalled, is not advertised as controllable, and says why", async () => {
  const contextManager = createContextManager();
  const appServer = createAppServer(contextManager);
  appServer.io = { emit() {} };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "appmage-task-runner-pid-"));
  const service = new TaskRunnerService(appServer, { statePath: path.join(tempDir, "jobs.json") });
  await service.initialize();
  const realKill = process.kill;
  const signals = [];
  process.kill = (pid, signal) => { signals.push([pid, signal]); return true; };
  try {
    const task = service.createTask("shell", "legacy pid task");
    task.status = "running";
    task.pid = 424242;
    assert.equal(task.toJSON().pausable, false);
    assert.equal(task.toJSON().cancellable, false);
    await assert.rejects(service.pauseTask(task.id), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    assert.equal(task.status, "running");
    task.status = "paused";
    await assert.rejects(service.resumeTask(task.id), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    task.status = "running";
    await assert.rejects(service.cancelTask(task.id), { code: "PROCESS_IDENTITY_UNAVAILABLE" });
    assert.deepEqual(signals, [], "no signal was sent to the bare PID");
    // cooperative hooks keep working and win over a PID
    const calls = [];
    task.status = "running";
    task.onPause = async () => { calls.push("pause"); }; task.onResume = async () => { calls.push("resume"); }; task.onCancel = async () => { calls.push("cancel"); };
    assert.equal(task.toJSON().pausable, true);
    assert.equal(task.toJSON().cancellable, true);
    await service.pauseTask(task.id);
    await service.resumeTask(task.id);
    await service.cancelTask(task.id);
    assert.deepEqual(calls, ["pause", "resume", "cancel"]);
    assert.deepEqual(signals, []);
  } finally {
    process.kill = realKill;
    clearTimeout(service.persistTimer);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
