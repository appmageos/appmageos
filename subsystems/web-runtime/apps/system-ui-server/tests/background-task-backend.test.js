import { test, expect } from "bun:test";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import path from "node:path";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";
import RootJobService from "../src/server/services/RootJobService.js";
import TaskRunnerRpc from "../src/server/rpc/TaskRunnerRpc.js";
import { backgroundTaskIdentity, backgroundHistorySnapshot, taskControlAvailable, validateBackgroundTasks } from "../src/client/core/BackgroundTaskContract.js";

const rootId = "11111111-1111-4111-8111-111111111111";
const localRecord = (id, status = "completed") => ({ id, status, startTime: 123, systemJob: false });
async function fixture(run) {
  const directory = await mkdtemp("/tmp/appmage-task-backend-");
  const service = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(directory, "jobs.json") });
  service.schedulePersist = () => {};
  try { await run(service, directory); }
  finally { clearTimeout(service.persistTimer); await rm(directory, { recursive: true, force: true }); }
}

test("job identity validation is strict, duplicates fail and root pause is not actionable", async () => {
  expect(() => validateBackgroundTasks([localRecord("a"), localRecord("a")])).toThrow("duplicated");
  expect(() => validateBackgroundTasks([{ ...localRecord("a"), startTime: 0 }])).toThrow("malformed");
  expect(taskControlAvailable({ ...localRecord("a", "running"), pausable: true }, "pause")).toBe(true);
  expect(taskControlAvailable({ ...localRecord("a", "running"), pausable: true, systemJob: true }, "pause")).toBe(false);
  const first = await backgroundHistorySnapshot([localRecord("b"), localRecord("a"), localRecord("c", "running")]);
  const reordered = await backgroundHistorySnapshot([localRecord("c", "running"), localRecord("a"), localRecord("b")]);
  expect(first).toEqual(reordered); expect(first.targets.map(task => task.id)).toEqual(["a", "b"]);
  expect((await backgroundHistorySnapshot([localRecord("a"), localRecord("b", "failed")])).revision).not.toBe(first.revision);
});
test("local restoration rejects corrupt/duplicate/controller-shaped history without erasing or partially publishing it", async () => fixture(async (service, directory) => {
  const statePath = path.join(directory, "jobs.json");
  const good = { ...localRecord("owned"), type: "test", progress: 100, metadata: { fixture: true } };
  const cases = ["{broken", "{}", JSON.stringify([good, good]), JSON.stringify([good, { ...good, id: "bad", startTime: 0 }]), JSON.stringify([{ ...good, pid: 123 }]), JSON.stringify([{ ...good, onCancel: "not-a-callback" }]), JSON.stringify([{ ...good, toJSON: "shadow" }]), JSON.stringify([{ ...good, progress: 101 }])];
  for (const contents of cases) {
    await writeFile(statePath, contents);
    const restored = new TaskRunnerService(service.appServer, { statePath });
    await restored.initialize(); // unrelated read-only services may still acquire it
    expect(restored.tasks.size).toBe(0);
    expect(() => restored.listTasks()).toThrow("Background history is unavailable");
    expect(() => restored.createTask("test", "must not admit")).toThrow("Background history is unavailable");
    expect(() => restored.getTask("owned")).toThrow("Background history is unavailable");
    await expect(restored.persistTasks()).rejects.toThrow("Background history is unavailable");
    await expect(restored.clearHistory([])).rejects.toThrow("Background history is unavailable");
    expect(restored.historyError.code).toBe("STATE_UNAVAILABLE");
    expect(await readFile(statePath, "utf8")).toBe(contents);
  }
}));
test("unavailable local history cannot fall through an empty clear into unrelated Root1 history", async () => fixture(async (service, directory) => {
  await writeFile(path.join(directory, "jobs.json"), "{}"); await service.initialize();
  let rootClears = 0;
  const rpc = new TaskRunnerRpc({}, { getService: async name => name === "TaskRunnerService" ? service : { clearHistory: async () => { rootClears++; return { success: true }; } } });
  await expect(rpc.clearHistory({})).rejects.toThrow("Background history is unavailable");
  await expect(rpc.clearHistory({ targets: [] })).rejects.toThrow("Background history is unavailable");
  expect(rootClears).toBe(0);
  expect(await readFile(path.join(directory, "jobs.json"), "utf8")).toBe("{}");
}));
test("local restore bounds oversized history and read/write failures rather than making an empty writable store", async () => fixture(async (service, directory) => {
  const statePath = path.join(directory, "jobs.json");
  const oversized = `"${"x".repeat(8 * 1024 * 1024)}"`;
  await writeFile(statePath, oversized);
  await service.initialize();
  expect(service.historyError.code).toBe("STATE_UNAVAILABLE");
  expect(await readFile(statePath, "utf8")).toBe(oversized);
  const unreadable = new TaskRunnerService(service.appServer, { statePath: directory });
  await unreadable.initialize(); expect(unreadable.historyError.code).toBe("STATE_UNAVAILABLE");
  const valid = JSON.stringify([{ ...localRecord("valid"), type: "test" }]);
  await writeFile(statePath, valid);
  const writeFailed = new TaskRunnerService(service.appServer, { statePath });
  writeFailed.writeTaskSnapshot = async () => { throw new Error("owned disk failure"); };
  await writeFailed.initialize();
  expect(writeFailed.historyError.code).toBe("STATE_UNAVAILABLE");
  expect(() => writeFailed.listTasks()).toThrow("Background history is unavailable");
  expect(await readFile(statePath, "utf8")).toBe(valid);
}));
test("fresh local stores persist valid history; restart marks interrupted jobs failed without restoring controllers", async () => fixture(async (service, directory) => {
  await service.initialize();
  expect(service.listTasks()).toEqual([]);
  const owned = service.createTask("test", "owned restart fixture");
  owned.status = "running";
  owned.onPause = () => {}; owned.onResume = () => {}; owned.onCancel = () => {};
  await service.persistTasks();
  const restored = new TaskRunnerService(service.appServer, { statePath: path.join(directory, "jobs.json") });
  await restored.initialize();
  const record = restored.listTasks()[0];
  expect(record.id).toBe(owned.id); expect(record.startTime).toBe(owned.startTime);
  expect(record.status).toBe("failed"); expect(record.pausable).toBe(false); expect(record.cancellable).toBe(false);
  expect(restored.getTask(owned.id).pid).toBe(null);
  expect(restored.getTask(owned.id).onCancel).toBe(null);
  expect(JSON.parse(await readFile(restored.statePath, "utf8"))[0].status).toBe("failed");
}));
test("failed pause/resume/cancel mechanisms never publish optimistic model state", async () => fixture(async service => {
  const task = service.createTask("test", "owned"); task.status = "running";
  task.onPause = () => { throw new Error("pause failed"); }; task.onResume = () => {};
  await expect(service.pauseTask(task.id)).rejects.toThrow("pause failed"); expect(task.status).toBe("running");
  task.status = "paused"; task.onResume = async () => { throw new Error("resume failed"); };
  await expect(service.resumeTask(task.id)).rejects.toThrow("resume failed"); expect(task.status).toBe("paused");
  task.onCancel = async () => { throw new Error("cancel failed"); };
  await expect(service.cancelTask(task.id)).rejects.toThrow("cancel failed"); expect(task.status).toBe("paused");
}));
test("unsupported controls fail and successful paired hooks publish capability and state", async () => fixture(async service => {
  const task = service.createTask("test", "owned"); task.status = "running";
  expect(task.toJSON().pausable).toBe(false); expect((await service.pauseTask(task.id)).success).toBe(false);
  expect((await service.cancelTask(task.id)).success).toBe(false);
  const calls=[]; task.onPause=()=>calls.push("pause"); task.onResume=()=>calls.push("resume"); task.onCancel=()=>calls.push("cancel");
  expect(task.toJSON().pausable).toBe(true); expect(task.toJSON().cancellable).toBe(true);
  expect((await service.pauseTask(task.id)).success).toBe(true); expect(task.status).toBe("paused");
  expect((await service.resumeTask(task.id)).success).toBe(true); expect(task.status).toBe("running");
  expect((await service.cancelTask(task.id)).success).toBe(true); expect(task.status).toBe("cancelled");
  expect(calls).toEqual(["pause","resume","cancel"]);
}));
test("a hook completing a task while awaited fails stale without overwriting completion", async () => fixture(async service => {
  const task=service.createTask("test","owned"); task.status="running";
  task.onPause=async()=>{ task.status="completed"; }; task.onResume=()=>{};
  await expect(service.pauseTask(task.id)).rejects.toThrow("changed"); expect(task.status).toBe("completed");
}));
test("confirmed producer cancellation keeps its outcome but replaced/retimed/differently finished tasks remain stale", async () => fixture(async service => {
  const stopped = service.createTask("test", "owned"); stopped.status = "running";
  stopped.onCancel = async () => { stopped.status = "cancelled"; stopped.endTime = 456; stopped.metadata = { results: [{ state: "cancelled", cleanup: { ok: true } }] }; };
  expect(await service.cancelTask(stopped.id)).toEqual({ success: true });
  expect(stopped.endTime).toBe(456); expect(stopped.metadata.results[0].cleanup.ok).toBe(true);
  for (const mode of ["replaced", "retimed", "completed", "failed"]) {
    const task = service.createTask("test", mode); task.status = "running";
    task.onCancel = async () => {
      if (mode === "replaced") { service.createTask("test", "replacement", { id: task.id, startTime: task.startTime + 1 }).status = "cancelled"; }
      else if (mode === "retimed") { task.startTime++; task.status = "cancelled"; }
      else task.status = mode;
    };
    await expect(service.cancelTask(task.id)).rejects.toMatchObject({ code: "STALE_TARGET" });
  }
}));
test("history removes only the explicit terminal snapshot and persists it", async () => fixture(async (service, directory) => {
  const done=service.createTask("test","owned"); done.status="completed";
  const later=service.createTask("test","later"); later.status="failed";
  const active=service.createTask("test","active"); active.status="running";
  const result=await service.clearHistory([backgroundTaskIdentity(done)]);
  expect(result.removedIds).toEqual([done.id]); expect(service.getTask(done.id)).toBeUndefined();
  expect(service.getTask(later.id)).toBe(later); expect(service.getTask(active.id)).toBe(active);
  const records=JSON.parse(await readFile(path.join(directory,"jobs.json"),"utf8"));
  expect(records.map(task=>task.id).sort()).toEqual([later.id,active.id].sort());
}));
test("history persistence failure preserves every cached record and rejects success", async () => fixture(async service => {
  const task=service.createTask("test","owned"); task.status="completed";
  service.writeTaskSnapshot=async()=>{ throw new Error("disk full"); };
  await expect(service.clearHistory([backgroundTaskIdentity(task)])).rejects.toThrow("disk full");
  expect(service.getTask(task.id)).toBe(task);
}));
test("history replacement during write is preserved and reported stale", async () => fixture(async service => {
  const task=service.createTask("test","owned"); task.status="completed"; let writes=0; let replacement;
  service.writeTaskSnapshot=async()=>{ if (++writes===1) replacement=service.createTask("test","replacement",{id:task.id,startTime:task.startTime+1}); };
  await expect(service.clearHistory([backgroundTaskIdentity(task)])).rejects.toThrow("changed");
  expect(service.getTask(task.id)).toBe(replacement); expect(writes).toBe(2);
}));
test("RPC refuses stale, root pause and any active history target before either store changes", async () => fixture(async service => {
  const root={ listTasks:async()=>[], getTask:async()=>({...localRecord(rootId,"running"),systemJob:true}), clearHistory:async()=>{throw new Error("must not mutate");} };
  const rpc=new TaskRunnerRpc({}, {getService:async name=>name==="TaskRunnerService"?service:root});
  const done=service.createTask("test","owned"); done.status="completed";
  const active=service.createTask("test","active"); active.status="running";
  await expect(rpc.pauseTask({id:rootId})).rejects.toThrow("System jobs do not support pause");
  await expect(rpc.removeTask({id:done.id,expected:{...backgroundTaskIdentity(done),startTime:done.startTime+1}})).rejects.toThrow("incarnation");
  await expect(rpc.clearHistory({targets:[backgroundTaskIdentity(done),backgroundTaskIdentity(active)]})).rejects.toThrow("active");
  expect(service.getTask(done.id)).toBe(done);
}));
test("RPC never falls through from a failed local removal to root or masks strict inventory failure", async () => fixture(async service => {
  let rootRemoves=0;
  const root={listTasks:async()=>{throw new Error("Root1 unavailable");}, getTask:async()=>null, removeTask:async()=>{rootRemoves++;return {success:true};}};
  const rpc=new TaskRunnerRpc({}, {getService:async name=>name==="TaskRunnerService"?service:root});
  const active=service.createTask("test","active"); active.status="running";
  expect((await rpc.removeTask({id:active.id})).success).toBe(false); expect(rootRemoves).toBe(0);
  await expect(rpc.listTasks({strict:true})).rejects.toThrow("Root1 unavailable");
  expect((await rpc.listTasks()).length).toBe(1);
}));
test("Root history strict reads fail on malformed durable state instead of replacing it", async () => fixture(async (local,directory) => {
  const statePath=path.join(directory,"dismissed.json"); await writeFile(statePath,'{"not":"a list"}');
  const service=new RootJobService({}, {statePath}); service.invoke=async()=>[];
  await expect(service.listTasks({strict:true})).rejects.toThrow("unavailable");
  await expect(service.clearHistory([])).rejects.toThrow("unavailable");
  expect(await readFile(statePath,"utf8")).toBe('{"not":"a list"}');
}));
test("Root history merges canonical dismissed IDs and failed writes do not publish dismissal", async () => fixture(async (local,directory) => {
  const statePath=path.join(directory,"dismissed.json"); const other="22222222-2222-4222-8222-222222222222";
  const service=new RootJobService({}, {statePath}); await service.dismissedReady;
  await writeFile(statePath,JSON.stringify([other]));
  service.invoke=async()=>[{jobId:rootId,kind:"fixture",state:"succeeded",createdAt:123}];
  expect((await service.clearHistory([{id:rootId,startTime:123,systemJob:true,status:"completed"}])).success).toBe(true);
  expect(JSON.parse(await readFile(statePath,"utf8"))).toEqual([rootId,other].sort());
  const broken=new RootJobService({}, {statePath:path.join(directory,"missing/child.json")}); await broken.dismissedReady;
  // A file blocks the would-be parent; no permission-dependent test assumption.
  await writeFile(path.join(directory,"missing"),"not a directory");
  await expect(broken.addDismissed([rootId])).rejects.toThrow();
  expect(broken.dismissedJobIds.has(rootId)).toBe(false);
}));

test("restore inventory skips unrelated local tasks and scopes the system query", async () => fixture(async (_,directory) => {
  const service = new RootJobService({}, {statePath:path.join(directory,"dismissed.json")});
  const calls = [];
  service.invoke = async args => { calls.push(args); return []; };
  const rpc = new TaskRunnerRpc({}, {getService:async name => {
    expect(name).toBe("RootJobService");
    return service;
  }});
  expect(await rpc.listTasks({restoresOnly:true, strict:true})).toEqual([]);
  expect(await service.listTasks()).toEqual([]);
  expect(calls).toEqual([["job-list","--restores"],["job-list"]]);
}));

test("one task is read by its ID or an 8+ character prefix, so its outcome fits an Assistant read", async () => {
  // Test VM, 2026-12-15: the Assistant could not confirm a completed Box removal, because the only read
  // was the whole history and its result was too large to read.
  const local = [{ id: "7229cca8-1111-4222-8333-444455556666", status: "completed", startTime: 2 }, { id: "9a5f9aa2-1111-4222-8333-444455556666", status: "completed", startTime: 1 }];
  const service = { listTasks: () => local };
  const root = { listTasks: async () => [{ id: "7229ccff-0000-4000-8000-000000000000", status: "running", startTime: 3, systemJob: true }] };
  const rpc = new TaskRunnerRpc({}, { getService: async name => name === "TaskRunnerService" ? service : root });
  expect((await rpc.listTasks({ taskId: "7229cca8" })).map(t => t.id)).toEqual([local[0].id]);
  expect((await rpc.listTasks({ taskId: local[1].id })).map(t => t.id)).toEqual([local[1].id]);
  expect(await rpc.listTasks({ taskId: "00000000" })).toEqual([]);
  expect((await rpc.listTasks({ taskId: "7229cc" }))).toEqual([]);
  expect((await rpc.listTasks()).length).toBe(3);
});
