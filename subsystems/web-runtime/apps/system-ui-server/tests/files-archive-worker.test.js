import { test, expect } from "bun:test";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, chmod } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";
import { runOwnedTool, measureTree } from "../src/server/services/FileManagerService.js";
import { OpenPlaces } from "../src/server/helpers/open-places.js";

// the repository copy of the atomic publication helper (host tests only)
process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));

async function area() {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-archive-"));
  const home = path.join(root, "home"); await mkdir(home);
  // the REAL task runner: cancellation goes through TaskRunnerService.cancelTask, not a direct hook call
  const taskRunner = new TaskRunnerService({ io: { emit() {} }, getService: async () => ({ addNotification: async () => {} }) }, { statePath: path.join(root, "jobs.json") });
  taskRunner.schedulePersist = () => {};
  taskRunner.transferCompletions = new Map();
  const records = { get: id => taskRunner.getTask(id) };
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.log = { info() {}, warn() {}, error() {} };
  rpc.archiveTool = "tar";   // GNU tar accepts the same flags as the bsdtar invocation
  rpc.getServices = async () => ({ user: { home, username: "tester" }, taskRunner, fileManager: {} });
  const settle = async result => (await taskRunner.transferCompletions.get(result.taskId));
  return { root, home, records, taskRunner, rpc, settle, cleanup: async () => { clearTimeout(taskRunner.persistTimer); await rm(root, { recursive: true, force: true }).catch(async () => { await execFileSync("chmod", ["-R", "u+rwx", root]); await rm(root, { recursive: true, force: true }); }); } };
}
const names = directory => readdir(directory).then(list => list.sort());
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function slowTool(a, { trapTerm = false, seconds = 30 } = {}) {
  const script = path.join(a.root, "slow-tool.sh");
  const pidFile = path.join(a.root, "tool.pid");
  await writeFile(script, `#!/bin/sh\n${trapTerm ? "trap '' TERM\n" : ""}echo $$ > '${pidFile}'\n# the tool keeps running until it is stopped\nwhile :; do sleep 0.1; done\n`, { mode: 0o755 });
  return { script, pidFile, pid: async () => { for (let i = 0; i < 100; i += 1) { try { const text = await readFile(pidFile, "utf8"); if (text.trim()) return Number(text); } catch { /* not written yet */ } await new Promise(r => setTimeout(r, 20)); } throw new Error("tool did not start"); }, seconds };
}

test("the task completes only when the tool really exits, never on a launch acknowledgement", async () => {
  const a = await area();
  try {
    const script = path.join(a.root, "delayed-tool.sh");
    await writeFile(script, `#!/bin/sh\nsleep 0.5\nexec tar "$@"\n`, { mode: 0o755 });
    a.rpc.archiveTool = script;
    const file = path.join(a.home, "f.txt"); await writeFile(file, "data");
    const started = await a.rpc.compressPaths({ paths: [file], archivePath: path.join(a.home, "f.tar.gz"), format: "tar.gz" });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(a.records.get(started.taskId).status).toBe("running");
    await expect(stat(path.join(a.home, "f.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
    const task = await a.settle(started);
    expect(task.status).toBe("completed");
    expect((await stat(path.join(a.home, "f.tar.gz"))).size).toBeGreaterThan(0);
  } finally { await a.cleanup(); }
});

test("cancel stops the exact tool before it resolves, and nothing is staged or published afterwards", async () => {
  const a = await area();
  try {
    const tool = await slowTool(a);
    a.rpc.archiveTool = tool.script;
    const seed = path.join(a.root, "seed"); await mkdir(seed); await writeFile(path.join(seed, "a.txt"), "a");
    const archive = path.join(a.home, "x.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", seed, "--", "a.txt"]);
    const target = path.join(a.home, "out"); await mkdir(target);
    const started = await a.rpc.extractArchive({ archivePath: archive, targetPath: target });
    const pid = await tool.pid();
    expect(alive(pid)).toBe(true);
    const outcome = await a.taskRunner.cancelTask(started.taskId);   // the real service path, not the hook called directly
    expect(outcome).toMatchObject({ success: true });
    expect(alive(pid)).toBe(false);            // the hook resolved only after the real exit
    const settled = await a.settle(started);
    expect(settled.status).toBe("cancelled");
    expect(settled.metadata.results[0]).toMatchObject({ state: "cancelled", code: "CANCELLED" });
    expect(await names(target)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a tool that ignores SIGTERM is killed within the bound and the cancel is still confirmed", async () => {
  const a = await area();
  try {
    const tool = await slowTool(a, { trapTerm: true });
    a.rpc.archiveTool = tool.script;
    a.rpc.archiveTermWaitMs = 300;
    const file = path.join(a.home, "f.txt"); await writeFile(file, "x");
    const started = await a.rpc.compressPaths({ paths: [file], archivePath: path.join(a.home, "f.tar.gz"), format: "tar.gz" });
    const pid = await tool.pid();
    const t0 = Date.now();
    expect(await a.taskRunner.cancelTask(started.taskId)).toMatchObject({ success: true });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(alive(pid)).toBe(false);
    const settled = await a.settle(started);
    expect(settled.status).toBe("cancelled");
    expect((await names(a.home)).filter(name => name.includes(".part"))).toEqual([]);
    await expect(stat(path.join(a.home, "f.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await a.cleanup(); }
});

test("an exceeded deadline stops the tool and fails the task explicitly", async () => {
  const a = await area();
  try {
    const tool = await slowTool(a);
    a.rpc.archiveTool = tool.script;
    a.rpc.archiveDeadlineMs = 300;
    const file = path.join(a.home, "f.txt"); await writeFile(file, "x");
    const started = await a.rpc.compressPaths({ paths: [file], archivePath: path.join(a.home, "f.tar.gz"), format: "tar.gz" });
    const pid = await tool.pid();
    const settled = await a.settle(started);
    expect(settled.status).toBe("failed");
    expect(settled.metadata.results[0].code).toBe("DEADLINE_EXCEEDED");
    expect(alive(pid)).toBe(false);
  } finally { await a.cleanup(); }
});

test("option-shaped, spaced, quoted and newline member names round-trip and nothing is executed", async () => {
  const a = await area();
  try {
    const dir = path.join(a.home, "src"); await mkdir(dir);
    const hostile = ["--version", "-rf", "-", "$(touch PWNED)", "a b", "it's", "x\ny", "`id`", ";echo"];
    for (const name of hostile) await writeFile(path.join(dir, name), `content of ${JSON.stringify(name)}`);
    const archive = path.join(a.home, "h.tar.gz");
    const created = await a.settle(await a.rpc.compressPaths({ paths: hostile.map(name => path.join(dir, name)), archivePath: archive, format: "tar.gz" }));
    expect(created.status).toBe("completed");
    const target = path.join(a.home, "unpacked"); await mkdir(target);
    const extracted = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target }));
    expect(extracted.status).toBe("completed");
    expect(await names(target)).toEqual([...hostile].sort());
    for (const name of hostile) expect(await readFile(path.join(target, name), "utf8")).toBe(`content of ${JSON.stringify(name)}`);
    await expect(stat(path.join(a.home, "PWNED"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(dir, "PWNED"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await a.cleanup(); }
});

test("collisions are refused per entry, replace is explicit, and more than 256 top-level entries fail instead of being truncated", async () => {
  const a = await area();
  try {
    const dir = path.join(a.home, "src"); await mkdir(dir);
    await writeFile(path.join(dir, "keep.txt"), "from archive"); await writeFile(path.join(dir, "new.txt"), "new");
    const archive = path.join(a.home, "c.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "keep.txt", "new.txt"]);
    const target = path.join(a.home, "t"); await mkdir(target);
    await writeFile(path.join(target, "keep.txt"), "mine");
    const refused = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target }));
    expect(refused.status).toBe("failed");
    expect(refused.metadata.results.map(item => [item.path, item.state])).toEqual([["keep.txt", "failed"], ["new.txt", "extracted"]]);
    expect(await readFile(path.join(target, "keep.txt"), "utf8")).toBe("mine");
    expect((await names(target)).filter(name => name.startsWith("."))).toEqual([]);
    const replaced = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target, onConflict: "replace" }));
    expect(replaced.status).toBe("completed");
    expect(await readFile(path.join(target, "keep.txt"), "utf8")).toBe("from archive");
    // keep both: the new one gets a number; skip: what is there stays, and neither is a failure
    await writeFile(path.join(target, "keep.txt"), "mine"); await rm(path.join(target, "new.txt"));
    const both = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target, onConflict: "keep-both" }));
    expect([both.status, both.metadata.results.map(item => item.as || item.path)]).toEqual(["completed", ["keep (2).txt", "new.txt"]]);
    expect([await readFile(path.join(target, "keep.txt"), "utf8"), await readFile(path.join(target, "keep (2).txt"), "utf8")]).toEqual(["mine", "from archive"]);
    await rm(path.join(target, "new.txt"));
    const skipped = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target, onConflict: "skip" }));
    expect([skipped.status, skipped.message, skipped.metadata.results.map(item => item.state)]).toEqual(["completed", "Items extracted: 1", ["skipped", "extracted"]]);
    expect(await names(target)).toEqual(["keep (2).txt", "keep.txt", "new.txt"]);
    // the number goes before the whole ending, and after a folder's name
    const odd = path.join(a.home, "odd"); await mkdir(path.join(odd, "v1.2"), { recursive: true }); await writeFile(path.join(odd, "b.tar.gz"), "x"); await writeFile(path.join(odd, ".rc"), "x");
    const oddArchive = path.join(a.home, "odd.tar"); execFileSync("tar", ["-cf", oddArchive, "-C", odd, "v1.2", "b.tar.gz", ".rc"]);
    const numbered = await a.settle(await a.rpc.extractArchive({ archivePath: oddArchive, targetPath: odd, onConflict: "keep-both" }));
    expect(numbered.metadata.results.map(item => item.as)).toEqual([".rc (2)", "b (2).tar.gz", "v1.2 (2)"]);
    // too many top-level entries
    const many = path.join(a.home, "many"); await mkdir(many);
    for (let i = 0; i < 300; i += 1) await writeFile(path.join(many, `f${String(i).padStart(3, "0")}.txt`), "x");
    const big = path.join(a.home, "many.tar.gz");
    execFileSync("tar", ["-czf", big, "-C", many, "."]);   // one "." top level
    const flat = path.join(a.home, "flat.tar.gz");
    execFileSync("sh", ["-c", `cd ${JSON.stringify(many)} && tar -czf ${JSON.stringify(flat)} f*.txt`]);
    const out = path.join(a.home, "flat-out"); await mkdir(out);
    const tooMany = await a.settle(await a.rpc.extractArchive({ archivePath: flat, targetPath: out }));
    expect(tooMany.status).toBe("failed");
    expect(tooMany.metadata.results[0].code).toBe("TOO_MANY_ENTRIES");
    expect(await names(out)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a staging folder that cannot be removed is reported, never swallowed", async () => {
  const a = await area(), realRmdir = fs.promises.rmdir;
  try {
    const dir = path.join(a.home, "src");
    await mkdir(path.join(dir, "locked"), { recursive: true });
    await writeFile(path.join(dir, "locked", "inner.txt"), "x");
    await chmod(path.join(dir, "locked"), 0o500);
    const archive = path.join(a.home, "l.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "locked"]);
    await chmod(path.join(dir, "locked"), 0o700);
    const target = path.join(a.home, "t"); await mkdir(target);
    await mkdir(path.join(target, "locked"));   // collision: the entry stays in staging, read-only
    const extract = async () => { const settled = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target })); expect(settled.status).toBe("failed"); return settled.metadata.results.at(-1); };
    expect((await extract()).cleanup).toBeUndefined(); // a read-only folder is no obstacle
    expect(await names(target)).toEqual(["locked"]);
    fs.promises.rmdir = async (at) => { if (path.basename(at) === "locked") throw Object.assign(new Error("busy"), { code: "EBUSY" }); return realRmdir(at); };
    expect((await extract()).cleanup).toMatchObject({ ok: false });
  } finally { fs.promises.rmdir = realRmdir; await a.cleanup(); }
});

test("the monitor fails closed, never overlaps, and a fast tool is caught by the final check", async () => {
  const a = await area();
  try {
    // 1. a monitor that throws stops the tool with MONITOR_FAILED instead of letting it run unbounded
    const slow = await slowTool(a);
    let calls = 0;
    const throwing = runOwnedTool({ command: slow.script, args: [], monitorMs: 20, monitor: async () => { calls += 1; throw new Error("cannot measure"); }, termWaitMs: 500 });
    const failed = await throwing.done;
    expect(failed.stopReason).toBe("MONITOR_FAILED");
    expect(calls).toBe(1);
    // 2. a slow monitor never runs two passes at once
    let running = 0, overlapped = false, passes = 0;
    const second = runOwnedTool({ command: slow.script, args: [], monitorMs: 10, termWaitMs: 500, monitor: async () => {
      running += 1; if (running > 1) overlapped = true; passes += 1;
      await new Promise(resolve => setTimeout(resolve, 60));
      running -= 1; return passes >= 4 ? "TOO_LARGE" : null;
    } });
    expect((await second.done).stopReason).toBe("TOO_LARGE");
    expect(overlapped).toBe(false);
    // 3. a tool that finishes between monitor passes is still caught by the final check before anything is published
    const fast = path.join(a.root, "fast-tool.sh");
    await writeFile(fast, `#!/bin/sh\nexec tar "$@"\n`, { mode: 0o755 });
    a.rpc.archiveTool = fast;
    a.rpc.archiveLimits = { maxEntries: 10, maxBytes: 1024 };
    const dir = path.join(a.home, "src"); await mkdir(dir);
    for (let i = 0; i < 20; i += 1) await writeFile(path.join(dir, `f${i}`), "x");
    const archive = path.join(a.home, "many.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "--", ...Array.from({ length: 20 }, (_, i) => `f${i}`)]);
    const out = path.join(a.home, "out"); await mkdir(out);
    const settled = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: out }));
    expect(settled.status).toBe("failed");
    expect(settled.metadata.results[0].code).toBe("TOO_MANY_ENTRIES");
    expect(await names(out)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("measureTree reports I/O failures, bounds a huge folder before listing it whole, and counts exactly", async () => {
  const a = await area();
  try {
    const dir = path.join(a.root, "tree"); await mkdir(path.join(dir, "sub"), { recursive: true });
    await writeFile(path.join(dir, "a"), "12345"); await writeFile(path.join(dir, "sub", "b"), "123");
    expect(await measureTree(dir)).toMatchObject({ entries: 4, bytes: 8, exceeded: null });
    // the entry cap is enforced while reading names
    const huge = path.join(a.root, "huge"); await mkdir(huge);
    for (let i = 0; i < 60; i += 1) await writeFile(path.join(huge, `f${i}`), "");
    const capped = await measureTree(huge, { maxEntries: 20 });
    expect(capped.exceeded).toBe("TOO_MANY_ENTRIES");
    expect(await measureTree(huge, { maxEntries: 20, maxBytes: 1 })).toMatchObject({ exceeded: "TOO_MANY_ENTRIES" });
    // an unreadable folder is an error, not a smaller tree
    const locked = path.join(a.root, "locked"); await mkdir(locked); await writeFile(path.join(locked, "x"), "x");
    await chmod(locked, 0o000);
    await expect(measureTree(locked)).rejects.toMatchObject({ code: "EACCES" });
    await chmod(locked, 0o700);
    await expect(measureTree(path.join(a.root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await a.cleanup(); }
});

test("an error event on a started child is not exit proof: completion waits for the real close", async () => {
  const a = await area();
  try {
    const script = path.join(a.root, "late-exit.sh");
    await writeFile(script, "#!/bin/sh\nsleep 0.4\nexit 0\n", { mode: 0o755 });
    const tool = runOwnedTool({ command: script, args: [] });
    // a stray 'error' on the live child (for example from a failed kill) must not settle it early
    tool.child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" }));
    const t0 = Date.now();
    const outcome = await tool.done;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(300);
    expect(outcome.code).toBe(0);
  } finally { await a.cleanup(); }
});

test("commit boundary (compress): a cancel admitted before it prevents publication, a later cancel is not actionable and never a false success", async () => {
  const a = await area();
  try {
    const file = path.join(a.home, "f.txt"); await writeFile(file, "data");
    // A. cancel while the final checks are still awaited: the latch wins, nothing is published
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    a.rpc.archiveBeforeCommit = async () => { await gate; };
    const early = await a.rpc.compressPaths({ paths: [file], archivePath: path.join(a.home, "early.tar.gz"), format: "tar.gz" });
    await new Promise(resolve => setTimeout(resolve, 200));          // the tool has exited and the commit hook is waiting
    const cancelling = a.taskRunner.cancelTask(early.taskId);
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    expect(await cancelling).toMatchObject({ success: true });
    const earlyTask = await a.settle(early);
    expect(earlyTask.status).toBe("cancelled");
    await expect(stat(path.join(a.home, "early.tar.gz"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await names(a.home)).filter(name => name.includes(".part"))).toEqual([]);
    // B. cancel while the publication itself is in flight: the hook is already retired, the cancel is refused, the archive lands
    a.rpc.archiveBeforeCommit = null;
    let inFlight; const started = new Promise(resolve => { inFlight = resolve; });
    const realPublish = (await import("../src/server/helpers/file-entry-publication.js")).publishEntry;
    a.rpc.archivePublish = async (source, destination, options) => { inFlight(); await new Promise(resolve => setTimeout(resolve, 300)); return realPublish(source, destination, options); };
    const late = await a.rpc.compressPaths({ paths: [file], archivePath: path.join(a.home, "late.tar.gz"), format: "tar.gz" });
    await started;
    const refused = await a.taskRunner.cancelTask(late.taskId);
    expect(refused.success).toBe(false);
    expect(a.records.get(late.taskId).toJSON().cancellable).toBe(false);
    const lateTask = await a.settle(late);
    expect(lateTask.status).toBe("completed");
    expect((await stat(path.join(a.home, "late.tar.gz"))).size).toBeGreaterThan(0);
  } finally { await a.cleanup(); }
});

test("commit boundary (extract): cancel before the first publication publishes nothing, cancel during publication is refused and all entries land", async () => {
  const a = await area();
  try {
    const dir = path.join(a.home, "src"); await mkdir(dir);
    for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(path.join(dir, name), name);
    const archive = path.join(a.home, "e.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", dir, "a.txt", "b.txt", "c.txt"]);
    const first = path.join(a.home, "one"); await mkdir(first);
    let release; const gate = new Promise(resolve => { release = resolve; });
    a.rpc.archiveBeforeCommit = async () => { await gate; };
    const early = await a.rpc.extractArchive({ archivePath: archive, targetPath: first });
    await new Promise(resolve => setTimeout(resolve, 250));
    const cancelling = a.taskRunner.cancelTask(early.taskId);
    await new Promise(resolve => setTimeout(resolve, 50));
    release();
    expect(await cancelling).toMatchObject({ success: true });
    expect((await a.settle(early)).status).toBe("cancelled");
    expect(await names(first)).toEqual([]);
    // during the commit phase
    a.rpc.archiveBeforeCommit = null;
    const second = path.join(a.home, "two"); await mkdir(second);
    const realPublish = (await import("../src/server/helpers/file-entry-publication.js")).publishEntry;
    let published = 0; let inFlight; const started = new Promise(resolve => { inFlight = resolve; });
    a.rpc.archivePublish = async (source, destination, options) => { published += 1; inFlight(); await new Promise(resolve => setTimeout(resolve, 120)); return realPublish(source, destination, options); };
    const late = await a.rpc.extractArchive({ archivePath: archive, targetPath: second });
    await started;
    expect((await a.taskRunner.cancelTask(late.taskId)).success).toBe(false);
    const lateTask = await a.settle(late);
    expect(lateTask.status).toBe("completed");
    expect(published).toBe(3);
    expect(await names(second)).toEqual(["a.txt", "b.txt", "c.txt"]);
  } finally { await a.cleanup(); }
});

test("measureTree tolerates a runtime whose finished Dir.close returns no promise, and still throws real close failures", async () => {
  const a = await area();
  try {
    const dir = path.join(a.root, "closing"); await mkdir(dir); await writeFile(path.join(dir, "f"), "x");
    const wrap = close => async target => {
      const real = await (await import("node:fs")).promises.opendir(target);
      return { [Symbol.asyncIterator]: () => real[Symbol.asyncIterator](), close };
    };
    // installed Bun: close() after the completed iteration returns undefined instead of a promise
    expect(await measureTree(dir, { opendir: wrap(() => undefined) })).toMatchObject({ entries: 2, exceeded: null });
    // the documented already-closed rejection is expected
    expect(await measureTree(dir, { opendir: wrap(async () => { throw Object.assign(new Error("closed"), { code: "ERR_DIR_CLOSED" }); }) })).toMatchObject({ entries: 2 });
    // a real I/O failure on close is never swallowed
    await expect(measureTree(dir, { opendir: wrap(async () => { throw Object.assign(new Error("io"), { code: "EIO" }); }) })).rejects.toMatchObject({ code: "EIO" });
  } finally { await a.cleanup(); }
});

test("an archive task shows its end only together with its results, also while it still tidies up", async () => {
  const a = await area(), realClose = OpenPlaces.prototype.close;
  let tidying, release;
  // holds the last step of every archive task until release()
  const hold = () => { const held = new Promise(resolve => { release = resolve; }); tidying = new Promise(resolve => { OpenPlaces.prototype.close = async function () { resolve(); await held; return realClose.call(this); }; }); };
  const run = async (start, expected) => {
    hold();
    const started = await start();
    await tidying;
    expect(a.records.get(started.taskId).metadata.results).toBeUndefined();
    expect(a.records.get(started.taskId).status).toBe("running");
    release();
    const task = await a.settle(started);
    expect(task.status).toBe(expected);
    expect(task.metadata.results.length).toBeGreaterThan(0);
    return task;
  };
  try {
    const file = path.join(a.home, "f.txt"); await writeFile(file, "x");
    const archive = path.join(a.home, "f.tar.gz");
    const compress = () => a.rpc.compressPaths({ paths: [file], archivePath: archive, format: "tar.gz" });
    const target = path.join(a.home, "out"); await mkdir(target);
    const extract = () => a.rpc.extractArchive({ archivePath: archive, targetPath: target });
    expect(await run(compress, "completed")).toMatchObject({ progress: 100, message: "The archive was created." });
    expect((await run(compress, "failed")).message).toBe("The archive was not created. The reason: an item with this name already exists there."); // it is there already
    expect(await run(extract, "completed")).toMatchObject({ progress: 100, message: "Items extracted: 1" });
    expect((await run(extract, "failed")).message).toMatch(/^0 of 1 items were extracted\. ".+": an item with this name already exists there\.$/u);
    // a failed task that tidies up can't be cancelled any more: it ends as failed
    a.rpc.archiveTool = "/bin/false"; hold();
    const failing = await extract(); await tidying;
    expect((await a.taskRunner.cancelTask(failing.taskId)).success).toBe(false);
    release();
    expect((await a.settle(failing)).status).toBe("failed");
  } finally { release?.(); OpenPlaces.prototype.close = realClose; await a.cleanup(); }
});

test("a finished archive task stays finished when its temporary folder can't be removed", async () => {
  const a = await area(), realRmdir = fs.promises.rmdir;
  try {
    const file = path.join(a.home, "f.txt"); await writeFile(file, "x");
    const archive = path.join(a.home, "f.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", a.home, "f.txt"]);
    const target = path.join(a.home, "out"); await mkdir(target);
    let refused = 0;
    fs.promises.rmdir = async () => { refused += 1; throw Object.assign(new Error("busy"), { code: "EBUSY" }); };
    const task = await a.settle(await a.rpc.extractArchive({ archivePath: archive, targetPath: target }));
    expect(refused).toBeGreaterThan(0);
    expect(task.status).toBe("completed");
    expect(await readFile(path.join(target, "f.txt"), "utf8")).toBe("x");
  } finally { fs.promises.rmdir = realRmdir; await a.cleanup(); }
});
