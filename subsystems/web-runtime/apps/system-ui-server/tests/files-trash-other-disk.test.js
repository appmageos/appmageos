// Moving things to the Trash from another disk (a USB stick), and back: a checked copy as a background task, never a refusal
// for a folder and never "done" before it is. The other disk is tmpfs under /dev/shm, a real second file system.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.APPMAGE_TEST_ENV = "1";
const helperPath = process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
const { default: FileManagerRpc } = await import("../src/server/rpc/FileManagerRpc.js");
const { default: TaskRunnerService } = await import("../src/server/services/TaskRunnerService.js");
const { moveToTrash } = await import("../src/server/helpers/trash.js");
const { publishEntry, verifyEntries } = await import("../src/server/helpers/file-entry-publication.js");
const publish = (source, target, options) => publishEntry(source, target, { ...options, helperPath });
const verify = (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath });

let home, stick, rpc, tasks, transfer;
beforeEach(async () => {
  home = await mkdtemp(path.join(os.homedir(), ".trash-test-"));
  stick = await mkdtemp("/dev/shm/trash-stick-");
  expect((await stat(home)).dev).not.toBe((await stat(stick)).dev);
  tasks = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(home, "jobs.json") });
  tasks.schedulePersist = () => {};
  const run = tasks.runCopyOrMoveTask.bind(tasks);
  transfer = { publish, verify };
  tasks.runCopyOrMoveTask = (sources, folder, move, options) => run(sources, folder, move, { ...options, ...transfer });
  rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home }, taskRunner: tasks, fileManager: { userDirs: {} } });
  rpc.refuseProtectedRemoval = () => {};
  await mkdir(path.join(stick, "trip", "day1"), { recursive: true });
  await writeFile(path.join(stick, "trip", "day1", "a.jpg"), "picture");
});
afterEach(async () => { await chmod(stick, 0o700); await rm(home, { recursive: true, force: true }); await rm(stick, { recursive: true, force: true }); });

const inTrash = async (kind = "files") => (await readdir(path.join(home, ".local/share/Trash", kind)).catch(() => [])).sort();
/** The task when it has ended; a short one has ended before the call that started it answers. */
const ended = async (id) => await tasks.transferCompletion(id) || tasks.tasks.get(id);
const there = (file) => lstat(file).then(() => true, () => false);

test("a folder on another disk goes to the Trash as a task, and back to that disk", async () => {
  const trip = path.join(stick, "trip");
  const answer = await rpc.trashPaths({ paths: [trip] }), { taskId } = answer; // Bun 1.4.5 puts the matcher into the answer
  expect(answer).toMatchObject({ success: true, taskId: expect.any(String), results: [{ trashed: false, pending: true }] });
  const task = await ended(taskId);
  expect(task).toMatchObject({ status: "completed", results: [{ state: "moved" }] });
  expect(await there(trip)).toBe(false);
  expect(await readFile(path.join(home, ".local/share/Trash/files/trip/day1/a.jpg"), "utf8")).toBe("picture");
  expect(await inTrash("info")).toEqual(["trip.trashinfo"]);

  const back = await rpc.restorePaths({ paths: [path.join(home, ".local/share/Trash/files/trip")] });
  expect(back).toMatchObject({ success: true, results: [{ restored: false, pending: true, restoredTo: trip }] });
  expect((await ended(back.results[0].taskId)).status).toBe("completed");
  expect(await readFile(path.join(trip, "day1/a.jpg"), "utf8")).toBe("picture");
  expect([await inTrash(), await inTrash("info")]).toEqual([[], []]);
});

test("a name that is taken in the Trash gets another one; what is on the home's disk still goes at once", async () => {
  await mkdir(path.join(home, "trip"));
  expect(await rpc.trashPaths({ paths: [path.join(home, "trip")] })).toMatchObject({ results: [{ trashed: true, trashName: "trip" }] });
  const { taskId, results } = await rpc.trashPaths({ paths: [path.join(stick, "trip"), path.join(stick, "none")] });
  expect(results).toMatchObject([{ pending: true, trashName: "trip.1" }, { trashed: false, code: "SOURCE_MISSING" }]);
  await ended(taskId);
  expect(await inTrash()).toEqual(["trip", "trip.1"]);
});

test("cancelled, damaged or not enough space: the original stays, and nothing is left in the Trash", async () => {
  const cases = [
    [{ verify: async () => { throw Object.assign(new Error("differs"), { code: "CONTENT_MISMATCH" }); } }, "failed"],
    [{ publish: async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } }, "failed"],
    [{ verify: async () => { throw Object.assign(new Error("stop"), { code: "CANCELLED" }); } }, "cancelled"],
  ];
  for (const [broken, status] of cases) {
    transfer = { publish, verify, ...broken };
    const { taskId } = await rpc.trashPaths({ paths: [path.join(stick, "trip")] });
    expect((await ended(taskId)).status).toBe(status);
    expect(await readFile(path.join(stick, "trip/day1/a.jpg"), "utf8")).toBe("picture");
    expect([await inTrash(), await inTrash("info")]).toEqual([[], []]);
  }
});

test("a disk that cannot be written is refused before anything is copied", async () => {
  if (process.getuid() === 0) return;
  await chmod(stick, 0o500);
  expect(await rpc.trashPaths({ paths: [path.join(stick, "trip")] })).toMatchObject({ success: false, results: [{ trashed: false, code: "EACCES" }] });
  expect([await inTrash(), await inTrash("info")]).toEqual([[], []]);
});

test("a creation's folder on another disk: a complete copy stays restorable when the original cannot be removed (TASK-809)", async () => {
  if (process.getuid() === 0) return;
  await chmod(stick, 0o500);
  const kept = await moveToTrash(home, path.join(stick, "trip"), { copyAcrossDevices: true, renameNoReplace: async () => 18, transfer: { publish, verify } });
  expect(kept.trashed).toBe(false);
  expect(await there(path.join(stick, "trip"))).toBe(true);
  expect((await inTrash("info")).length).toBe((await inTrash()).length); // never a copy without its note, or a note without its copy
  await chmod(stick, 0o700);
  expect(await moveToTrash(home, path.join(stick, "trip"), { copyAcrossDevices: true, transfer: { publish, verify } })).toMatchObject({ trashed: true });
  expect(await there(path.join(stick, "trip"))).toBe(false);
});

test("an error in the step after the copy: what is in the Trash keeps its note, and the step runs once", async () => {
  tasks.settleFileTask = () => { throw new Error("the end of the task broke"); };
  const { taskId } = await rpc.trashPaths({ paths: [path.join(stick, "trip")] });
  await ended(taskId);
  expect([await inTrash(), await inTrash("info")]).toEqual([["trip"], ["trip.trashinfo"]]);
  delete tasks.settleFileTask;

  let calls = 0;
  const back = await tasks.runCopyOrMoveTask([path.join(home, ".local/share/Trash/files/trip")], stick, false, { onResults: (results) => { calls += 1; expect(results).toMatchObject([{ state: "copied" }]); throw new Error("the step broke"); } });
  expect(await ended(back.taskId)).toMatchObject({ status: "completed" });
  expect(calls).toBe(1);
});

test("a later item that fails takes back the notes already written for the others", async () => {
  const trip = path.join(stick, "trip");
  // The name is one that a note cannot have: too long with ".trashinfo".
  const long = path.join(stick, "n".repeat(250));
  await writeFile(long, "x");
  await expect(rpc.trashPaths({ paths: [trip, long] })).rejects.toMatchObject({ code: "ENAMETOOLONG" });
  expect([await inTrash(), await inTrash("info")]).toEqual([[], []]);
  expect(await there(trip)).toBe(true);
});

test("after a power cut the next start removes the notes whose item never came, and only those", async () => {
  const files = path.join(home, ".local/share/Trash/files"), infos = path.join(home, ".local/share/Trash/info");
  await mkdir(files, { recursive: true }); await mkdir(infos, { recursive: true });
  for (const name of ["came", "missing", "other-app"]) await writeFile(path.join(infos, `${name}.trashinfo`), "[Trash Info]\n");
  await writeFile(path.join(files, "came"), "x");
  const { TransferStages } = await import("../src/server/helpers/transfer-stages.js");
  const file = path.join(home, "file-transfers.json");
  await new TransferStages(file).begin(files, "00000000-0000-4000-8000-000000000001", { own: true, notes: ["came", "missing", "../info/other-app"] });
  await new TransferStages(file).clean();
  expect(await inTrash("info")).toEqual(["came.trashinfo", "other-app.trashinfo"]);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
});

test("a name that a running copy has just claimed again keeps its new note", async () => {
  const { TransferStages } = await import("../src/server/helpers/transfer-stages.js");
  const trash = path.join(home, ".local/share/Trash"), file = path.join(home, "stages.json"), files = path.join(trash, "files");
  await mkdir(files, { recursive: true }); await mkdir(path.join(trash, "info"));
  await new TransferStages(file).begin(files, "00000000-0000-4000-8000-000000000001", { own: true, notes: ["trip", "gone"] }); // cut off long ago
  const stages = new TransferStages(file);
  await stages.begin(files, "00000000-0000-4000-8000-000000000002", { own: true, notes: ["trip"] }); // running; its item comes later
  for (const name of ["trip", "gone"]) await writeFile(path.join(trash, "info", `${name}.trashinfo`), "[Trash Info]\n");
  await stages.clean();
  expect(await inTrash("info")).toEqual(["trip.trashinfo"]);
});
