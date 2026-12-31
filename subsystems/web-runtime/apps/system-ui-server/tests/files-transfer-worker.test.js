import { test, expect } from "bun:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, lstat, readlink, symlink, chmod, utimes } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { transferEntries, transferControls } from "../src/server/helpers/background-file-transfer.js";
import { publishEntry, verifyEntries } from "../src/server/helpers/file-entry-publication.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";

const HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
const realPublish = (source, destination, options) => publishEntry(source, destination, { ...options, helperPath: HELPER });
const realVerify = (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath: HELPER });
/** Simulates a second device: a rename of the user's own source reports EXDEV, a staged entry renames normally. */
const crossDevice = (source, destination, options) => (path.basename(source).startsWith(".appmage-transfer-") ? realPublish(source, destination, options) : Promise.reject(Object.assign(new Error("xdev"), { code: "EXDEV" })));

async function area() {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-transfer-"));
  const src = path.join(root, "src"), dst = path.join(root, "dst");
  await mkdir(src); await mkdir(dst);
  return { root, src, dst, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const names = directory => readdir(directory).then(list => list.sort());
const run = (a, options) => transferEntries({ destinationDirectory: a.dst, publish: realPublish, verify: realVerify, ...options });

test("Cancellation after the EOF checkpoint refuses publication and removes complete staging", async () => {
  const a = await area();
  try {
    const source = path.join(a.src, "final.txt"); await writeFile(source, "x");
    let cancelled = false; let checks = 0; let published = 0;
    const controls = transferControls({ isCancelled: () => cancelled });
    const checkpoint = controls.checkpoint.bind(controls);
    controls.checkpoint = async () => { await checkpoint(); if (++checks === 3) cancelled = true; };
    const outcome = await run(a, { sources: [source], controls, publish: async (...args) => { published++; return realPublish(...args); } });
    expect(outcome.results[0].state).toBe("cancelled"); expect(published).toBe(0);
    expect(await names(a.dst)).toEqual([]); expect(await readFile(source, "utf8")).toBe("x");
  } finally { await a.cleanup(); }
});

test("Pause at EOF retains complete private staging until resume before commit", async () => {
  const a = await area(); let paused = false; let pending;
  try {
    const source = path.join(a.src, "final.txt"); await writeFile(source, "x");
    let checks = 0; let published = 0; let reached; const boundary = new Promise(resolve => { reached = resolve; });
    const controls = transferControls({ isPaused: () => paused, pollMs: 1 });
    const checkpoint = controls.checkpoint.bind(controls);
    controls.checkpoint = async () => { checks++; if (checks === 4) reached(true); await checkpoint(); if (checks === 3) paused = true; };
    pending = run(a, { sources: [source], controls, publish: async (...args) => { published++; return realPublish(...args); } });
    expect(await Promise.race([boundary, pending.then(() => false)])).toBe(true);
    expect(published).toBe(0);
    const staging = await names(a.dst); expect(staging.length).toBe(1); expect(staging[0]).toMatch(/^\.appmage-transfer-/);
    expect(await readFile(path.join(a.dst, staging[0]), "utf8")).toBe("x");
    paused = false; expect((await pending).results[0].state).toBe("copied"); expect(published).toBe(1);
  } finally { paused = false; if (pending) await pending; await a.cleanup(); }
});

test("Committing producer does not advertise or admit late pause/cancel, and releases the guard", async () => {
  const a = await area(); let release; let pending;
  const service = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(a.root, "jobs.json") });
  service.schedulePersist = () => {};
  try {
    const source = path.join(a.src, "final.txt"); await writeFile(source, "x");
    let entered; const committing = new Promise(resolve => { entered = resolve; });
    const started = await service.runCopyOrMoveTask([source], a.dst, false, { publish: async (...args) => {
      entered(); await new Promise(resolve => { release = resolve; }); return realPublish(...args);
    } });
    pending = service.transferCompletion(started.taskId); await committing;
    const during = service.listTasks().find(task => task.id === started.taskId);
    expect(during.pausable).toBe(false); expect(during.cancellable).toBe(false);
    await expect(service.pauseTask(started.taskId)).rejects.toMatchObject({ code: "CONTROL_NOT_ACTIONABLE" });
    await expect(service.cancelTask(started.taskId)).rejects.toMatchObject({ code: "CONTROL_NOT_ACTIONABLE" });
    expect(service.getTask(started.taskId).status).toBe("running");
    release(); const finished = await pending;
    expect(finished.status).toBe("completed"); expect(finished.controlBusy).toBe(false);
    expect(await readFile(path.join(a.dst, "final.txt"), "utf8")).toBe("x");
  } finally { release?.(); if (pending) await pending; clearTimeout(service.persistTimer); await a.cleanup(); }
});

test("copy refuses an existing name, leaves it untouched and cleans its staging", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "f.txt"), "new"); await writeFile(path.join(a.dst, "f.txt"), "keep");
    const { results } = await run(a, { sources: [path.join(a.src, "f.txt")] });
    expect(results[0]).toMatchObject({ state: "failed", code: "TARGET_EXISTS" });
    expect(await readFile(path.join(a.dst, "f.txt"), "utf8")).toBe("keep");
    expect(await names(a.dst)).toEqual(["f.txt"]);
    expect(await readFile(path.join(a.src, "f.txt"), "utf8")).toBe("new");
  } finally { await a.cleanup(); }
});

test("copy replaces only with an explicit policy and a non-empty folder is never replaced", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "f.txt"), "new"); await writeFile(path.join(a.dst, "f.txt"), "old");
    expect((await run(a, { sources: [path.join(a.src, "f.txt")], onConflict: "replace" })).results[0].state).toBe("copied");
    expect(await readFile(path.join(a.dst, "f.txt"), "utf8")).toBe("new");
    await mkdir(path.join(a.src, "d")); await writeFile(path.join(a.src, "d", "x"), "x");
    await mkdir(path.join(a.dst, "d")); await writeFile(path.join(a.dst, "d", "keep"), "keep");
    const { results } = await run(a, { sources: [path.join(a.src, "d")], onConflict: "replace" });
    expect(results[0].state).toBe("failed");
    expect(await readFile(path.join(a.dst, "d", "keep"), "utf8")).toBe("keep");
    expect((await names(a.dst)).some(name => name.startsWith(".appmage-transfer-"))).toBe(false);
  } finally { await a.cleanup(); }
});

test("folders copy exactly: content, symlinks stay links, modes and times follow the source", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree");
    await mkdir(path.join(tree, "sub", "deep"), { recursive: true });
    await writeFile(path.join(tree, "a.txt"), "alpha"); await writeFile(path.join(tree, "sub", "b.bin"), Buffer.from([0, 1, 2, 255]));
    await symlink("a.txt", path.join(tree, "link"));
    await symlink("/definitely/not/there", path.join(tree, "dangling"));
    await chmod(path.join(tree, "a.txt"), 0o640);
    const when = new Date("2020-01-02T03:04:05Z");
    await utimes(path.join(tree, "a.txt"), when, when);
    const { results } = await run(a, { sources: [tree] });
    expect(results[0].state).toBe("copied");
    const copy = path.join(a.dst, "tree");
    expect(await readFile(path.join(copy, "a.txt"), "utf8")).toBe("alpha");
    expect([...await readFile(path.join(copy, "sub", "b.bin"))]).toEqual([0, 1, 2, 255]);
    expect((await lstat(path.join(copy, "link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(path.join(copy, "link"))).toBe("a.txt");
    expect(await readlink(path.join(copy, "dangling"))).toBe("/definitely/not/there");
    expect((await stat(path.join(copy, "a.txt"))).mode & 0o777).toBe(0o640);
    expect(Math.round((await stat(path.join(copy, "a.txt"))).mtimeMs / 1000)).toBe(Math.round(when.getTime() / 1000));
    expect(await names(a.src)).toEqual(["tree"]);
  } finally { await a.cleanup(); }
});

test("copying into its own folder claims free (Copy) names and never overwrites", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "note.txt");
    await writeFile(file, "n");
    const first = await transferEntries({ sources: [file], destinationDirectory: a.src, publish: realPublish });
    const second = await transferEntries({ sources: [file], destinationDirectory: a.src, publish: realPublish });
    expect(first.results[0].target).toBe(path.join(a.src, "note (Copy).txt"));
    expect(second.results[0].target).toBe(path.join(a.src, "note (Copy 2).txt"));
    expect(await names(a.src)).toEqual(["note (Copy 2).txt", "note (Copy).txt", "note.txt"]);
  } finally { await a.cleanup(); }
});

test("same-device move is one atomic publication and per-source results are independent", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "one.txt"), "1"); await writeFile(path.join(a.src, "two.txt"), "2");
    await writeFile(path.join(a.dst, "two.txt"), "existing");
    const { results } = await run(a, { sources: [path.join(a.src, "one.txt"), path.join(a.src, "two.txt"), path.join(a.src, "ghost.txt")], move: true });
    expect(results.map(item => [path.basename(item.source), item.state, item.code])).toEqual([["one.txt", "moved", null], ["two.txt", "failed", "TARGET_EXISTS"], ["ghost.txt", "failed", "SOURCE_MISSING"]]);
    expect(await names(a.src)).toEqual(["two.txt"]);
    expect(await readFile(path.join(a.dst, "two.txt"), "utf8")).toBe("existing");
    expect(await readFile(path.join(a.dst, "one.txt"), "utf8")).toBe("1");
  } finally { await a.cleanup(); }
});

test("a folder cannot be copied or moved into itself or its descendants, and the same folder is not a move", async () => {
  const a = await area();
  try {
    const folder = path.join(a.src, "f"); await mkdir(path.join(folder, "inner"), { recursive: true });
    for (const move of [false, true]) {
      const r = await transferEntries({ sources: [folder], destinationDirectory: path.join(folder, "inner"), publish: realPublish, move });
      expect(r.results[0].code).toBe("MOVE_INTO_SELF");
    }
    const same = await transferEntries({ sources: [folder], destinationDirectory: a.src, publish: realPublish, move: true });
    expect(same.results[0].code).toBe("SAME_PATH");
    expect(await names(folder)).toEqual(["inner"]);
  } finally { await a.cleanup(); }
});

test("cross-device folder move stages, publishes, then removes the source entry by entry", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree");
    await mkdir(path.join(tree, "sub"), { recursive: true });
    await writeFile(path.join(tree, "a.txt"), "alpha"); await writeFile(path.join(tree, "sub", "b.txt"), "beta");
    const { results } = await run(a, { sources: [tree], move: true, publish: crossDevice });
    expect(results[0]).toMatchObject({ state: "moved", code: null });
    expect(await readFile(path.join(a.dst, "tree", "sub", "b.txt"), "utf8")).toBe("beta");
    await expect(stat(tree)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await names(a.dst)).some(name => name.startsWith(".appmage-transfer-"))).toBe(false);
  } finally { await a.cleanup(); }
});

test("a source that gains or changes content during a cross-device move is kept, never recursively deleted", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree");
    await mkdir(tree); await writeFile(path.join(tree, "a.txt"), "alpha");
    // another writer adds a file after the copy was published, before the source is removed
    const adding = async (source, destination, options) => {
      const result = await crossDevice(source, destination, options);
      if (path.basename(source).startsWith(".appmage-transfer-")) await writeFile(path.join(tree, "late.txt"), "created after the copy");
      return result;
    };
    const { results } = await run(a, { sources: [tree], move: true, publish: adding });
    expect(results[0].state).toBe("copied-source-kept");
    expect(results[0].code).toBe("SOURCE_CHANGED");
    expect(await readFile(path.join(tree, "late.txt"), "utf8")).toBe("created after the copy");
    expect(await readFile(path.join(a.dst, "tree", "a.txt"), "utf8")).toBe("alpha");
  } finally { await a.cleanup(); }
});

test("cancellation removes the staging copy, publishes nothing and marks the rest cancelled", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "big.bin"), Buffer.alloc(3 * 1024 * 1024, 7));
    await writeFile(path.join(a.src, "next.txt"), "n");
    let cancelled = false;
    const controls = transferControls({ isCancelled: () => cancelled });
    const outcome = await transferEntries({
      sources: [path.join(a.src, "big.bin"), path.join(a.src, "next.txt")], destinationDirectory: a.dst, publish: realPublish, controls,
      onProgress: ({ processed }) => { if (processed > 512 * 1024) cancelled = true; }
    });
    expect(outcome.results.map(item => item.state)).toEqual(["cancelled", "cancelled"]);
    expect(await names(a.dst)).toEqual([]);
    expect(await readFile(path.join(a.src, "next.txt"), "utf8")).toBe("n");
  } finally { await a.cleanup(); }
});

test("pause blocks progress until resume and the transfer then completes", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "p.bin"), Buffer.alloc(1024 * 1024, 3));
    let paused = true;
    const controls = transferControls({ isPaused: () => paused, pollMs: 10 });
    const pending = transferEntries({ sources: [path.join(a.src, "p.bin")], destinationDirectory: a.dst, publish: realPublish, controls });
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(await names(a.dst)).toEqual([], "nothing is published while paused");
    paused = false;
    const { results } = await pending;
    expect(results[0].state).toBe("copied");
    expect((await stat(path.join(a.dst, "p.bin"))).size).toBe(1024 * 1024);
  } finally { await a.cleanup(); }
});

test("a special file refuses its whole source and leaves no partial tree", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree"); await mkdir(tree);
    await writeFile(path.join(tree, "ok.txt"), "ok");
    const { execFile } = await import("node:child_process");
    await new Promise((resolve, reject) => execFile("mkfifo", [path.join(tree, "pipe")], error => (error ? reject(error) : resolve())));
    const { results } = await run(a, { sources: [tree] });
    expect(results[0]).toMatchObject({ state: "failed", code: "UNSUPPORTED_ENTRY" });
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("TaskRunnerService.runCopyOrMoveTask validates before a task exists and publishes per-source results", async () => {
  const a = await area();
  const service = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(a.root, "jobs.json") });
  service.schedulePersist = () => {};
  try {
    await expect(service.runCopyOrMoveTask(["relative"], a.dst)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(service.runCopyOrMoveTask([path.join(a.src, "x")], path.join(a.root, "missing"))).rejects.toMatchObject({ code: "DESTINATION_MISSING" });
    await expect(service.runCopyOrMoveTask([path.join(a.src, "x")], a.dst, false, { onConflict: "merge" })).rejects.toMatchObject({ code: "INVALID_CONFLICT_POLICY" });
    expect(service.listTasks().length).toBe(0);
    await writeFile(path.join(a.src, "a.txt"), "a"); await writeFile(path.join(a.src, "b.txt"), "b"); await writeFile(path.join(a.dst, "b.txt"), "existing");
    const started = await service.runCopyOrMoveTask([path.join(a.src, "a.txt"), path.join(a.src, "b.txt")], a.dst, false, { publish: realPublish });
    expect(started).toMatchObject({ success: true, onConflict: "refuse" });
    const task = await service.transferCompletion(started.taskId);
    expect(task.status).toBe("failed");
    expect(task.error).toContain("1 of 2");
    expect(task.metadata.results.map(item => [item.source, item.state])).toEqual([["a.txt", "copied"], ["b.txt", "failed"]]);
    expect(await readFile(path.join(a.dst, "b.txt"), "utf8")).toBe("existing");
    const ok = await service.runCopyOrMoveTask([path.join(a.src, "a.txt")], a.dst, true, { onConflict: "replace", publish: realPublish });
    expect((await service.transferCompletion(ok.taskId)).status).toBe("completed");
    expect(await names(a.src)).toEqual(["b.txt"]);
  } finally { clearTimeout(service.persistTimer); await a.cleanup(); }
});

// ---- Review: identity, symlink races, change detection, bounded writes, explicit cleanup, partial removal, aliases ----
import fs from "node:fs";

test("a source replaced by another file with the same size and time is detected through device and inode", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "same-size!");
    const when = new Date("2021-05-05T05:05:05Z");
    await utimes(file, when, when);
    let swapped = false;
    const controls = { cancelled: () => false, checkpoint: async () => {
      if (swapped) return;
      swapped = true;
      // a different inode with an identical size and mtime
      await rm(file); await writeFile(file, "other-size!"); await utimes(file, when, when);
    } };
    const { results } = await run(a, { sources: [file], controls });
    expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_CHANGED" });
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a path swapped for a symlink after planning is never followed", async () => {
  const a = await area();
  try {
    const secret = path.join(a.root, "secret.txt");
    await writeFile(secret, "TOP SECRET");
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "public!!!!");
    let swapped = false;
    const controls = { cancelled: () => false, checkpoint: async () => {
      if (swapped) return;
      swapped = true;
      await rm(file); await symlink(secret, file);
    } };
    const { results } = await run(a, { sources: [file], controls });
    expect(results[0].state).toBe("failed");
    expect(["SOURCE_CHANGED", "ELOOP"]).toContain(results[0].code);
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a source that changes after the copy but before publication is refused and nothing is published", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "version one");
    let mutated = false;
    // the last chunk was just copied; the source is rewritten before the publication check
    const onProgress = ({ processed, total }) => { if (!mutated && processed === total) { mutated = true; fs.writeFileSync(file, "version two, longer"); } };
    const { results } = await run(a, { sources: [file], onProgress });
    expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_CHANGED" });
    expect(await names(a.dst)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("version two, longer");
  } finally { await a.cleanup(); }
});

test("a destination that accepts no bytes stops with WRITE_STALLED instead of looping", async () => {
  const a = await area();
  const realOpen = fs.promises.open;
  try {
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "data");
    fs.promises.open = async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      if (typeof target === "string" && path.basename(path.dirname(target)).startsWith(".appmage-transfer-") === false && target.includes(".appmage-transfer-")) {
        const write = handle.write.bind(handle);
        handle.write = async () => ({ bytesWritten: 0, buffer: Buffer.alloc(0) });
        handle._write = write;
      }
      return handle;
    };
    const started = Date.now();
    const { results } = await run(a, { sources: [file] });
    expect(results[0]).toMatchObject({ state: "failed", code: "WRITE_STALLED" });
    expect(Date.now() - started).toBeLessThan(3000);
  } finally { fs.promises.open = realOpen; await a.cleanup(); }
});

test("permission and cleanup failures are reported, never swallowed", async () => {
  const a = await area();
  const realUnlink = fs.promises.unlink;
  const realOpen = fs.promises.open;
  try {
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "data");
    // the rights are set on the open file, and the prepared copy is deleted
    fs.promises.open = async (...args) => { const handle = await realOpen(...args); handle.chmod = async () => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); }; return handle; };
    fs.promises.unlink = async (target) => { if (String(target).includes(".appmage-transfer-")) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return realUnlink(target); };
    const { results } = await run(a, { sources: [file] });
    expect(results[0].state).toBe("failed");
    expect(results[0].code).toBe("EPERM");
    expect(results[0].cleanup).toMatchObject({ ok: false, code: "EBUSY" });
    fs.promises.unlink = realUnlink; fs.promises.open = realOpen;
    for (const name of await names(a.dst)) await rm(path.join(a.dst, name), { recursive: true, force: true });
  } finally { fs.promises.unlink = realUnlink; fs.promises.open = realOpen; await a.cleanup(); }
});

test("extra source entries are found before any removal, and a failure after removal started is reported as partial", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree");
    await mkdir(path.join(tree, "sub"), { recursive: true });
    await writeFile(path.join(tree, "one.txt"), "1"); await writeFile(path.join(tree, "sub", "two.txt"), "2");
    // 1. a new entry added between publication and removal: nothing at all is removed
    const adding = async (source, destination, options) => {
      const result = await crossDevice(source, destination, options);
      if (path.basename(source).startsWith(".appmage-transfer-")) await writeFile(path.join(tree, "late.txt"), "late");
      return result;
    };
    const first = await run(a, { sources: [tree], move: true, publish: adding });
    expect(first.results[0]).toMatchObject({ state: "copied-source-kept", code: "SOURCE_CHANGED", removed: 0 });
    expect(await names(tree)).toEqual(["late.txt", "one.txt", "sub"]);
    expect(await readFile(path.join(tree, "sub", "two.txt"), "utf8")).toBe("2");
    await rm(path.join(a.dst, "tree"), { recursive: true });
    await rm(path.join(tree, "late.txt"));
    // 2. a removal that fails after it started is a partial removal with an honest count
    const realRmdir = fs.promises.rmdir;
    fs.promises.rmdir = async target => { if (String(target).endsWith(`${path.sep}sub`)) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return realRmdir(target); };
    try {
      const second = await run(a, { sources: [tree], move: true, publish: crossDevice });
      expect(second.results[0].state).toBe("copied-source-partially-removed");
      expect(second.results[0].code).toBe("SOURCE_PARTIALLY_REMOVED");
      expect(second.results[0].removed).toBeGreaterThan(0);
    } finally { fs.promises.rmdir = realRmdir; }
  } finally { await a.cleanup(); }
});

test("a symlinked alias of a folder inside the source is recognised as inside it", async () => {
  const a = await area();
  try {
    const folder = path.join(a.src, "f");
    await mkdir(path.join(folder, "inner"), { recursive: true });
    const alias = path.join(a.root, "alias-to-inner");
    await symlink(path.join(folder, "inner"), alias);
    for (const move of [false, true]) {
      const { results } = await transferEntries({ sources: [folder], destinationDirectory: alias, publish: realPublish, move });
      expect(results[0].code).toBe("MOVE_INTO_SELF");
    }
    expect(await names(path.join(folder, "inner"))).toEqual([]);
  } finally { await a.cleanup(); }
});

test("Review: a failed flush fails the copy, cleans its staging and reports the I/O error", async () => {
  const a = await area();
  const realOpen = fs.promises.open;
  try {
    const file = path.join(a.src, "f.txt");
    await writeFile(file, "durable?");
    fs.promises.open = async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      if (typeof target === "string" && target.includes(".appmage-transfer-")) handle.sync = async () => { throw Object.assign(new Error("input/output error"), { code: "EIO" }); };
      return handle;
    };
    const { results } = await run(a, { sources: [file] });
    expect(results[0]).toMatchObject({ state: "failed", code: "EIO" });
    expect(await names(a.dst)).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("durable?");
  } finally { fs.promises.open = realOpen; await a.cleanup(); }
});

test("Review: moving one hard link onto another link of the same inode is never reported as moved", async () => {
  const a = await area();
  try {
    const { link } = await import("node:fs/promises");
    const source = path.join(a.src, "one.txt"), target = path.join(a.dst, "one.txt");
    await writeFile(source, "shared inode");
    await link(source, target);
    for (const onConflict of ["refuse", "replace"]) {
      const { results } = await run(a, { sources: [source], move: true, onConflict });
      expect(results[0].state).toBe("failed");
      expect(["SAME_FILE", "TARGET_EXISTS"]).toContain(results[0].code);
    }
    expect(await readFile(source, "utf8")).toBe("shared inode");
    expect(await readFile(target, "utf8")).toBe("shared inode");
    // a publication that is acknowledged without removing the source is also caught after the fact
    const other = path.join(a.src, "other.txt");
    await writeFile(other, "x");
    const noOp = async () => undefined;
    const { results } = await run(a, { sources: [other], move: true, publish: noOp });
    expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_NOT_REMOVED" });
  } finally { await a.cleanup(); }
});
