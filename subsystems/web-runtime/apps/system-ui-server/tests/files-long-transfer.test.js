// FILES-4: a copy or move of any length is honest: real progress, cancel, partial results, no half file under the final name,
// and the source of a move is only removed for a copy that was read back from the disk.
import { test, expect } from "bun:test";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { transferEntries, transferControls, stageName } from "../src/server/helpers/background-file-transfer.js";
import { publishEntry, verifyEntries } from "../src/server/helpers/file-entry-publication.js";
import { TransferStages } from "../src/server/helpers/transfer-stages.js";
import TaskRunnerService from "../src/server/services/TaskRunnerService.js";

const HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));
const publish = (source, destination, options) => publishEntry(source, destination, { ...options, helperPath: HELPER });
const verify = (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath: HELPER });
const isStage = name => path.basename(name).startsWith(".appmage-transfer-");
/** The source is on another disk: renaming it reports EXDEV, the finished copy is renamed for real. */
const otherDisk = (source, destination, options) => (isStage(source) ? publish(source, destination, options) : Promise.reject(Object.assign(new Error("xdev"), { code: "EXDEV" })));
const MB = 1024 * 1024;

async function area() {
  const root = await mkdtemp(path.join(os.tmpdir(), "appmage-long-"));
  const src = path.join(root, "src"), dst = path.join(root, "dst");
  await mkdir(src); await mkdir(dst);
  return { root, src, dst, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const names = directory => readdir(directory).then(list => list.sort());

function runner(root, notes = []) {
  const service = new TaskRunnerService({ io: { emit() {} }, getService: async name => (name === "OSNotificationService" ? { addNotification: async note => { notes.push(note); } } : null) }, { statePath: path.join(root, "jobs.json") });
  service.schedulePersist = () => {};
  return service;
}

/** Wraps files opened below a staging name, like a disk with its own behaviour. */
async function withStageDisk(change, work) {
  const open = fs.promises.open;
  fs.promises.open = async (target, flags, mode) => {
    const handle = await open(target, flags, mode);
    if (typeof target === "string" && target.includes(".appmage-transfer-") && flags === "wx") change(handle, target);
    return handle;
  };
  try { return await work(); } finally { fs.promises.open = open; }
}

test("progress counts only bytes the disk has accepted, and a cancel is heard in the middle of a big file", async () => {
  const a = await area();
  try {
    await writeFile(path.join(a.src, "big.bin"), Buffer.alloc(24 * MB, 7));
    let written = 0, flushed = 0, cancelled = false;
    const seen = [];
    await withStageDisk(handle => {
      const write = handle.write.bind(handle), datasync = handle.datasync.bind(handle), sync = handle.sync.bind(handle);
      handle.write = async (...args) => { const result = await write(...args); written += result.bytesWritten; return result; };
      handle.datasync = async () => { await new Promise(resolve => setTimeout(resolve, 30)); await datasync(); flushed = written; };
      handle.sync = async () => { await sync(); flushed = written; };
    }, async () => {
      const outcome = await transferEntries({
        sources: [path.join(a.src, "big.bin")], destinationDirectory: a.dst, publish, verify, controls: transferControls({ isCancelled: () => cancelled }),
        onProgress: ({ processed }) => { expect(processed).toBeLessThanOrEqual(flushed); seen.push(processed); if (processed >= 4 * MB) cancelled = true; }
      });
      expect(outcome.results[0].state).toBe("cancelled");
    });
    expect(seen.length).toBeGreaterThan(1);
    expect(written).toBeLessThan(24 * MB);
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a move to another disk keeps the source when the copy on the disk is not identical, and publishes nothing", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "album"); await mkdir(tree);
    await writeFile(path.join(tree, "one.jpg"), "picture one"); await writeFile(path.join(tree, "two.jpg"), "picture two");
    // a failing stick: the write is acknowledged, other bytes end up on it
    const damaged = async (root, digests, options) => { await writeFile(path.join(root, "two.jpg"), "picture XXX"); return verify(root, digests, options); };
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, move: true, publish: otherDisk, verify: damaged });
    expect(results[0]).toMatchObject({ state: "failed", code: "CONTENT_MISMATCH" });
    expect(await names(a.dst)).toEqual([]);
    expect(await readFile(path.join(tree, "two.jpg"), "utf8")).toBe("picture two");
    const good = await transferEntries({ sources: [tree], destinationDirectory: a.dst, move: true, publish: otherDisk, verify });
    expect(good.results[0].state).toBe("moved");
    expect(await names(a.src)).toEqual([]);
    expect(await names(path.join(a.dst, "album"))).toEqual(["one.jpg", "two.jpg"]);
  } finally { await a.cleanup(); }
});

test("a move whose copy cannot be checked at all keeps the source", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "f.txt"); await writeFile(file, "keep me");
    const { results } = await transferEntries({ sources: [file], destinationDirectory: a.dst, move: true, publish: otherDisk, verify: (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath: "/nonexistent.py" }) });
    expect(results[0]).toMatchObject({ state: "failed", code: "VERIFICATION_UNAVAILABLE" });
    expect(await readFile(file, "utf8")).toBe("keep me");
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a disk that fills up in the middle: the item fails, the earlier one stays, no half file, and a move keeps its source", async () => {
  const a = await area();
  const service = runner(a.root);
  try {
    await writeFile(path.join(a.src, "small.txt"), "fits"); await writeFile(path.join(a.src, "large.bin"), Buffer.alloc(3 * MB, 1)); await writeFile(path.join(a.src, "tiny.txt"), "fits too");
    await withStageDisk((handle) => {
      const write = handle.write.bind(handle); let total = 0;
      handle.write = async (...args) => { const result = await write(...args); total += result.bytesWritten; if (total > MB) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" }); return result; };
    }, async () => {
      const started = await service.runCopyOrMoveTask(["small.txt", "large.bin", "tiny.txt"].map(name => path.join(a.src, name)), a.dst, true, { publish: otherDisk, verify });
      const task = await service.transferCompletion(started.taskId);
      expect(task.status).toBe("failed");
      expect(task.metadata.outcome).toMatchObject({ total: 3, done: 2, failed: 1, cancelled: 0, first: { name: "large.bin", code: "ENOSPC" } });
      expect(task.error).toBe("2 of 3 items were moved. \"large.bin\": there is not enough free space.");
    });
    expect(await names(a.dst)).toEqual(["small.txt", "tiny.txt"]);
    expect(await names(a.src)).toEqual(["large.bin"]);
  } finally { clearTimeout(service.persistTimer); await a.cleanup(); }
});

test("cancelling part-way is a cancellation with its counts, never a failure notice", async () => {
  const a = await area();
  const notes = [];
  const service = runner(a.root, notes);
  try {
    for (const name of ["1.txt", "2.txt", "3.txt"]) await writeFile(path.join(a.src, name), name);
    let id;
    let copied = 0;
    const cancelAfterOne = async (...args) => { const done = await publish(...args); if (++copied === 1) queueMicrotask(() => { const task = service.getTask(id); task.onCancel(); }); return done; };
    const started = await service.runCopyOrMoveTask(["1.txt", "2.txt", "3.txt"].map(name => path.join(a.src, name)), a.dst, false, { publish: cancelAfterOne });
    id = started.taskId;
    const task = await service.transferCompletion(id);
    expect(task.status).toBe("cancelled");
    expect(task.message).toBe("Cancelled. 1 of 3 items were copied.");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(notes).toEqual([]);
    expect(await names(a.dst)).toEqual(["1.txt"]);
  } finally { clearTimeout(service.persistTimer); await a.cleanup(); }
});

test("a failed copy is reported in the name of Files, with no raw error text", async () => {
  const a = await area();
  const notes = [];
  const service = runner(a.root, notes);
  try {
    await writeFile(path.join(a.src, "x.txt"), "new"); await writeFile(path.join(a.dst, "x.txt"), "old");
    const started = await service.runCopyOrMoveTask([path.join(a.src, "x.txt")], a.dst, false, { publish });
    await service.transferCompletion(started.taskId);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(notes).toEqual([{ title: "Some items were not copied", text: "0 of 1 items were copied. \"x.txt\": an item with this name already exists there.", appName: "Files", appId: "org.appmage.Files", data: { taskId: String(started.taskId) } }]);
  } finally { clearTimeout(service.persistTimer); await a.cleanup(); }
});

test("only the items a person was asked about may replace something", async () => {
  const a = await area();
  try {
    for (const name of ["asked.txt", "not-asked.txt"]) { await writeFile(path.join(a.src, name), "new"); await writeFile(path.join(a.dst, name), "old"); }
    const sources = ["asked.txt", "not-asked.txt"].map(name => path.join(a.src, name));
    const { results } = await transferEntries({ sources, destinationDirectory: a.dst, replacePaths: [sources[0]], publish, verify });
    expect(results.map(item => item.code)).toEqual([null, "TARGET_EXISTS"]);
    expect(await readFile(path.join(a.dst, "asked.txt"), "utf8")).toBe("new");
    expect(await readFile(path.join(a.dst, "not-asked.txt"), "utf8")).toBe("old");
  } finally { await a.cleanup(); }
});

/** statfs answers of a FAT stick for the given folder. */
async function withFat(folder, extra, work) {
  const { statfs, chmod: realChmod, lstat, open } = fs.promises;
  let ino = 1000;
  const FD = /^\/proc\/self\/fd\/\d+/u; // the source is reached through open folders
  const on = target => String(target).replace(FD, handle => fs.readlinkSync(handle)).startsWith(folder);
  const shifting = info => Object.defineProperty(info, "ino", { value: ++ino });
  fs.promises.statfs = async (target, ...rest) => { const answer = await statfs(target, ...rest); return on(target) ? Object.assign(answer, { type: 0x4d44 }, extra) : answer; };
  fs.promises.chmod = async (target, mode) => { if (on(target)) throw Object.assign(new Error("not permitted"), { code: "EPERM" }); return realChmod(target, mode); };
  fs.promises.lstat = async (target, ...rest) => { const info = await lstat(target, ...rest); return on(target) ? shifting(info) : info; };
  fs.promises.open = async (target, flags, mode) => {
    const handle = await open(target, flags, mode);
    if (on(target)) { const stat = handle.stat.bind(handle); handle.stat = async () => shifting(await stat()); }
    return handle;
  };
  try { return await work(); } finally { Object.assign(fs.promises, { statfs, chmod: realChmod, lstat, open }); }
}

test("a FAT stick keeps no permissions: a private file copies to it", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "private.txt"); await writeFile(file, "p"); await chmod(file, 0o600);
    await withFat(a.dst, {}, async () => {
      const { results } = await transferEntries({ sources: [file], destinationDirectory: a.dst, publish, verify });
      expect(results[0]).toMatchObject({ state: "copied", code: null });
    });
    expect(await names(a.dst)).toEqual(["private.txt"]);
  } finally { await a.cleanup(); }
});

test("a FAT stick makes up inode numbers: moving from it is not mistaken for a changed source", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "dcim"); await mkdir(tree); await writeFile(path.join(tree, "1.jpg"), "one");
    await withFat(a.src, {}, async () => {
      const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, move: true, publish: otherDisk, verify });
      expect(results[0]).toMatchObject({ state: "moved", code: null });
    });
    expect(await names(a.src)).toEqual([]);
    expect(await readFile(path.join(a.dst, "dcim", "1.jpg"), "utf8")).toBe("one");
  } finally { await a.cleanup(); }
});

test("what the stick can never hold is said before anything is written", async () => {
  const a = await area();
  try {
    const huge = path.join(a.src, "film.mkv");
    const handle = await fs.promises.open(huge, "w"); await handle.truncate(5 * 1024 ** 3); await handle.close();
    await writeFile(path.join(a.src, "two.bin"), Buffer.alloc(2 * MB));
    await withFat(a.dst, {}, async () => {
      const { results } = await transferEntries({ sources: [huge], destinationDirectory: a.dst, publish, verify });
      expect(results[0]).toMatchObject({ state: "failed", code: "FILE_TOO_LARGE" });
    });
    await withFat(a.dst, { bavail: 1, blocks: 100, bsize: 4096 }, async () => {
      const { results } = await transferEntries({ sources: [path.join(a.src, "two.bin")], destinationDirectory: a.dst, publish, verify });
      expect(results[0]).toMatchObject({ state: "failed", code: "ENOSPC" });
    });
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("two windows copy the same name at once: one wins, the other is refused, nothing is mixed or left behind", async () => {
  const a = await area();
  try {
    const other = path.join(a.root, "other"); await mkdir(other);
    await writeFile(path.join(a.src, "same.bin"), Buffer.alloc(2 * MB, 1)); await writeFile(path.join(other, "same.bin"), Buffer.alloc(2 * MB, 2));
    const both = await Promise.all([a.src, other].map(folder => transferEntries({ sources: [path.join(folder, "same.bin")], destinationDirectory: a.dst, publish, verify })));
    expect(both.map(item => item.results[0].state).sort()).toEqual(["copied", "failed"]);
    expect(both.map(item => item.results[0].code).filter(Boolean)).toEqual(["TARGET_EXISTS"]);
    const content = await readFile(path.join(a.dst, "same.bin"));
    expect(new Set(content).size).toBe(1);
    expect(await names(a.dst)).toEqual(["same.bin"]);
  } finally { await a.cleanup(); }
});

test("a copy cut off by a restart is cleaned up at the next start; a file someone else put there is not touched", async () => {
  const a = await area();
  try {
    const tag = "11111111-1111-4111-8111-111111111111", live = "22222222-2222-4222-8222-222222222222";
    const before = new TransferStages(path.join(a.root, "file-transfers.json"));
    await before.begin(a.dst, tag); // ... and the session ends here
    await mkdir(path.join(a.dst, stageName(tag, 0), "deep"), { recursive: true });
    await writeFile(path.join(a.dst, stageName(tag, 0), "deep", "half"), "ha"); await chmod(path.join(a.dst, stageName(tag, 0), "deep"), 0o500);
    await writeFile(path.join(a.dst, ".appmage-transfer-mine.part"), "a person's own file");
    const after = new TransferStages(path.join(a.root, "file-transfers.json"));
    await after.begin(a.dst, live); await writeFile(path.join(a.dst, stageName(live, 0)), "being written");
    expect(await after.clean()).toBe(1);
    expect(await names(a.dst)).toEqual([".appmage-transfer-mine.part", stageName(live, 0)].sort());
    await after.end(live);
    expect(JSON.parse(await readFile(path.join(a.root, "file-transfers.json"), "utf8"))).toEqual([]);
  } finally { await a.cleanup(); }
});

// ---- the source changes under a running transfer: what was not planned is neither copied nor deleted ----

/** A folder "tree/sub" with one file, and an outside folder with a file of the same name, size and time. */
async function swappable(a) {
  const tree = path.join(a.src, "tree"), sub = path.join(tree, "sub"), outside = path.join(a.root, "outside"), when = new Date("2021-05-05T05:05:05Z");
  await mkdir(sub, { recursive: true }); await mkdir(outside);
  await writeFile(path.join(sub, "f.txt"), "inside!"); await writeFile(path.join(outside, "f.txt"), "outside");
  for (const folder of [sub, outside]) await fs.promises.utimes(path.join(folder, "f.txt"), when, when);
  const away = path.join(a.root, "moved-away");
  return { tree, outside, swap: () => { fs.renameSync(sub, away); fs.symlinkSync(outside, sub); }, swapBack: () => { fs.unlinkSync(sub); fs.renameSync(away, sub); } };
}

test("a folder swapped for a link after the plan is not followed: the outside file is not copied", async () => {
  const a = await area();
  try {
    // The outside file is a hard link of the planned one, so only the way to it tells them apart. The folder is back in its
    // place before the last check of the source, so only the opening itself can notice.
    const { tree, outside, swap, swapBack } = await swappable(a); let step = 0;
    fs.unlinkSync(path.join(outside, "f.txt")); fs.linkSync(path.join(tree, "sub", "f.txt"), path.join(outside, "f.txt"));
    const staged = () => fs.readdirSync(a.dst, { recursive: true }).some(name => String(name).endsWith("f.txt"));
    const checkpoint = async () => { if (step === 0) { step = 1; swap(); } else if (step === 1 && staged()) { step = 2; swapBack(); } };
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, publish, verify, controls: { ...transferControls(), checkpoint } });
    expect(step).toBe(1); // refused before a single byte was staged
    expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_CHANGED" });
    expect(await names(a.dst)).toEqual([]);
  } finally { await a.cleanup(); }
});

test("a folder swapped for a link between the last check and the first delete: the outside file is not deleted", async () => {
  const a = await area(); const realUnlink = fs.promises.unlink;
  try {
    const { tree, outside, swap } = await swappable(a); let done = false;
    fs.promises.unlink = async target => { if (!done) { done = true; swap(); } return realUnlink(target); };
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, move: true, publish: otherDisk, verify });
    expect(done).toBe(true); expect(await readFile(path.join(outside, "f.txt"), "utf8")).toBe("outside");
    expect(results[0].state).toBe("copied-source-partially-removed"); // the folder's place is taken by a link that was never copied
    expect(await readFile(path.join(a.dst, "tree", "sub", "f.txt"), "utf8")).toBe("inside!");
  } finally { fs.promises.unlink = realUnlink; await a.cleanup(); }
});

test("a file rewritten after the whole source was checked is kept", async () => {
  const a = await area(); const realUnlink = fs.promises.unlink;
  try {
    const tree = path.join(a.src, "tree"); await mkdir(tree); for (const name of ["1", "2"]) await writeFile(path.join(tree, name), "old");
    let kept = null;
    fs.promises.unlink = async target => { if (!kept) { kept = path.basename(String(target)) === "1" ? "2" : "1"; fs.writeFileSync(path.join(tree, kept), "newer text"); } return realUnlink(target); };
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, move: true, publish: otherDisk, verify });
    expect(results[0]).toMatchObject({ state: "copied-source-partially-removed", removed: 1 });
    expect(await readFile(path.join(tree, kept), "utf8")).toBe("newer text");
  } finally { fs.promises.unlink = realUnlink; await a.cleanup(); }
});

test("a copied program is not setuid or setgid", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "tool"); await writeFile(file, "x"); await chmod(file, 0o6755);
    expect((await fs.promises.stat(file)).mode & 0o7777).toBe(0o6755);
    await transferEntries({ sources: [file], destinationDirectory: a.dst, publish, verify });
    expect((await fs.promises.stat(path.join(a.dst, "tool"))).mode & 0o7777).toBe(0o755);
  } finally { await a.cleanup(); }
});

test("a file swapped for a pipe ends the copy instead of holding it", async () => {
  const a = await area();
  try {
    const file = path.join(a.src, "f"); await writeFile(file, "data"); let done = false;
    // the pipe comes right before the copy opens the file
    const controls = { ...transferControls(), checkpoint: async () => { if (!done) { done = true; fs.unlinkSync(file); expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0); } } };
    const { results } = await transferEntries({ sources: [file], destinationDirectory: a.dst, publish, verify, controls });
    expect(results[0]).toMatchObject({ state: "failed", code: "SOURCE_CHANGED" });
  } finally { await a.cleanup(); }
}, 5000);

test("a rename whose answer never came keeps its files; the next clean-up takes what is left", async () => {
  const a = await area();
  try {
    const tree = path.join(a.src, "tree"); await mkdir(tree); await writeFile(path.join(tree, "f"), "data"); let stage;
    const late = async source => { stage = source; throw Object.assign(new Error("no answer"), { code: "OUTCOME_UNKNOWN" }); };
    const { results } = await transferEntries({ sources: [tree], destinationDirectory: a.dst, publish: late, verify });
    expect(results[0]).toMatchObject({ state: "failed", code: "OUTCOME_UNKNOWN", cleanup: { ok: false } });
    fs.renameSync(path.join(a.dst, path.basename(stage)), path.join(a.dst, "tree")); // the rename that was still going on
    expect(await readFile(path.join(a.dst, "tree", "f"), "utf8")).toBe("data"); expect(await readFile(path.join(tree, "f"), "utf8")).toBe("data");
  } finally { await a.cleanup(); }
});
