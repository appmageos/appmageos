// A new file on a disk without hard links (FAT, exFAT), and what has to be on the disk before "saved" or "moved" is said.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import * as real from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));

const originals = { ...real }, originalOpen = fs.promises.open, originalLink = fs.promises.link;
const synced = [];
let onSync = () => {};
const noLinks = async () => { throw Object.assign(new Error("operation not permitted, link"), { code: "EPERM" }); };
const watchedOpen = async (place, ...rest) => {
  const handle = await originals.open(place, ...rest), sync = handle.sync.bind(handle);
  handle.sync = async () => { await onSync(await originals.realpath(`/proc/self/fd/${handle.fd}`)); synced.push(`${await originals.realpath(`/proc/self/fd/${handle.fd}`)}`); return sync(); };
  return handle;
};
mock.module("node:fs/promises", () => ({ ...originals, default: originals.default, link: noLinks, open: watchedOpen }));
fs.promises.open = watchedOpen;
fs.promises.link = noLinks;
afterAll(() => { mock.module("node:fs/promises", () => originals); fs.promises.open = originalOpen; fs.promises.link = originalLink; });

const { default: FileManagerRpc } = await import("../src/server/rpc/FileManagerRpc.js");
const { UploadSessions } = await import("../src/server/helpers/upload-sessions.js");
const { moveEntry } = await import("../src/server/services/FileManagerService.js");
const { writeAtomic } = await import("../../user-session-server/src/runtime-kit/index.js");
const { transferEntries } = await import("../src/server/helpers/background-file-transfer.js");
const { publishEntry, verifyEntries } = await import("../src/server/helpers/file-entry-publication.js");
const helperPath = process.env.APPMAGE_TEST_FILE_ENTRY_HELPER;

let folder;
beforeEach(async () => { folder = await originals.realpath(await originals.mkdtemp(path.join(os.tmpdir(), "publish-new-"))); synced.length = 0; onSync = () => {}; });
const names = async (at = folder) => (await originals.readdir(at)).sort();
/** the last two syncs: the entry under its final name, then its folder */
const lastSyncs = (target) => expect(synced.slice(-2)).toEqual([target, path.dirname(target)]);

test("a new file is saved on a disk without hard links, and a taken name is still refused", async () => {
  const at = path.join(folder, "new.txt");
  const save = (text) => FileManagerRpc.prototype.publishNewVerifiedFile.call({}, at, Buffer.from(text));
  await save("first");
  lastSyncs(at);
  await expect(save("second")).rejects.toMatchObject({ code: "FILE_EXISTS" });
  expect(await originals.readFile(at, "utf8")).toBe("first");
  expect(await names()).toEqual(["new.txt"]);
  await originals.symlink("nowhere", path.join(folder, "link"));
  await expect(FileManagerRpc.prototype.publishNewVerifiedFile.call({}, path.join(folder, "link"), Buffer.from("x"))).rejects.toMatchObject({ code: "FILE_EXISTS" });
  expect(await names()).toEqual(["link", "new.txt"]);
});

test("a large upload is published on a disk without hard links, and a taken name is still refused", async () => {
  const uploads = new UploadSessions({ freeSpace: async () => ({ availableBytes: 1e12 }) });
  const upload = async () => {
    const at = path.join(folder, "film.webm");
    const { uploadId } = await uploads.begin({ home: folder, resolved: at, createOnly: true });
    await uploads.append({ uploadId, index: 0, contentBase64: Buffer.from("film").toString("base64"), chunkSha256: `sha256:${createHash("sha256").update("film").digest("hex")}` });
    return uploads.finish({ uploadId }).catch(async (error) => { await uploads.abort({ uploadId }); throw error; });
  };
  expect(await upload()).toMatchObject({ success: true, bytes: 4 });
  lastSyncs(path.join(folder, "film.webm"));
  await expect(upload()).rejects.toMatchObject({ code: "FILE_EXISTS" });
  expect(await names()).toEqual(["film.webm"]);
});

const exdev = async () => 18;
test("a file moved to another disk is on it before the source is given up", async () => {
  const source = path.join(folder, "a.txt"), target = path.join(folder, "b.txt");
  await originals.writeFile(source, "a");
  expect(await moveEntry(source, target, { renameNoReplace: exdev })).toMatchObject({ moved: true, crossDevice: true });
  lastSyncs(target);
  expect(await names()).toEqual(["b.txt"]);
  await originals.writeFile(source, "other");
  await expect(moveEntry(source, target, { renameNoReplace: exdev })).rejects.toMatchObject({ code: "TARGET_EXISTS" });
  expect(await originals.readFile(source, "utf8")).toBe("other");
  expect(await names()).toEqual(["a.txt", "b.txt"]);
});

test("a move keeps its source when the disk does not confirm the copy", async () => {
  const source = path.join(folder, "a.txt"), target = path.join(folder, "b.txt");
  await originals.writeFile(source, "a");
  const push = synced.push;
  synced.push = (place) => { if (place === target) throw Object.assign(new Error("i/o error"), { code: "EIO" }); return push.call(synced, place); };
  try { await expect(moveEntry(source, target, { renameNoReplace: exdev })).rejects.toMatchObject({ code: "SOURCE_KEPT", cause: "EIO" }); }
  finally { delete synced.push; }
  expect(await originals.readFile(source, "utf8")).toBe("a");
});

test("a copied folder is synced under its final name, then its folder", async () => {
  const tree = path.join(folder, "tree"), into = path.join(folder, "into");
  await originals.mkdir(tree); await originals.mkdir(into); await originals.writeFile(path.join(tree, "x"), "x");
  const { results } = await transferEntries({ sources: [tree], destinationDirectory: into,
    publish: (a, b, options) => publishEntry(a, b, { ...options, helperPath }), verify: (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath }) });
  expect(results[0]).toMatchObject({ state: "copied" });
  lastSyncs(path.join(into, "tree"));
});

test("a replaced file on FAT, exFAT or an unknown disk is synced once more; a state file at home is not", async () => {
  const at = path.join(folder, "note.txt"), statfs = fs.promises.statfs;
  const saved = async (type) => { fs.promises.statfs = async () => ({ type }); synced.length = 0; await writeAtomic(at, "note"); return synced.map(place => path.basename(place)); };
  try {
    for (const type of [0x4d44, 0x2011BAB0, 0x65735546]) { expect(await saved(type)).toHaveLength(3); lastSyncs(at); }
    for (const type of [0xEF53, 0x9123683E]) { const done = await saved(type); expect(done).toHaveLength(2); expect(done).not.toContain("note.txt"); }
  } finally { fs.promises.statfs = statfs; }
});

const transfer = (sources, into, move) => transferEntries({ sources, destinationDirectory: into, move,
  publish: (a, b, options) => publishEntry(a, b, { ...options, helperPath }), verify: (root, digests, options) => verifyEntries(root, digests, { ...options, helperPath }) });
const failsFor = (place, code) => { onSync = (at) => { if (at === place) throw Object.assign(new Error("sync"), { code }); }; };

test("a finished copy or move into a folder that cannot be synced is not told as failed", async () => {
  const into = path.join(folder, "into"), file = path.join(folder, "a");
  await originals.mkdir(into); await originals.writeFile(file, "a");
  for (const code of ["EINVAL", "EOPNOTSUPP"]) {
    failsFor(into, code);
    expect((await transfer([file], into, false)).results[0].state).toBe("copied");
    await originals.rm(path.join(into, "a"));
  }
  onSync = () => {};
  if (process.getuid() === 0) return;
  await originals.chmod(into, 0o300); // may be written to, not listed
  try { expect((await transfer([file], into, true)).results[0]).toMatchObject({ state: "moved", code: null }); }
  finally { await originals.chmod(into, 0o700); }
  expect(await names(into)).toEqual(["a"]);
});

test("a disk error after the item is in place says so: not failed, and not done", async () => {
  const into = path.join(folder, "into"), file = path.join(folder, "a");
  await originals.mkdir(into); await originals.writeFile(file, "a");
  failsFor(into, "EIO");
  expect((await transfer([file], into, false)).results[0]).toMatchObject({ state: "copied-not-confirmed", code: "PUBLISHED_NOT_DURABLE", target: path.join(into, "a") });
  await originals.rm(path.join(into, "a"));
  expect((await transfer([file], into, true)).results[0]).toMatchObject({ state: "moved-not-confirmed", code: "PUBLISHED_NOT_DURABLE" });
  expect(await names(into)).toEqual(["a"]);
});

test("many items moved on one disk are confirmed with one sync of their folder", async () => {
  const into = path.join(folder, "into"); await originals.mkdir(into);
  const sources = Array.from({ length: 30 }, (_, i) => path.join(folder, `f${i}`));
  for (const source of sources) await originals.writeFile(source, "x");
  synced.length = 0;
  const { results } = await transfer(sources, into, true);
  expect(results.every(result => result.state === "moved")).toBe(true);
  expect(synced).toEqual([into]);
});

test("where a folder entry holds the size, the whole disk is written out once, and its error counts", async () => {
  const { syncRenamed } = await import("../src/server/helpers/publish-new.js");
  await syncRenamed(folder, { wholeDisk: true }); // the real program
  const calls = [];
  const run = (code) => (program, args) => { calls.push([program, ...args]); return { once(name, done) { if (name === "close") setTimeout(done, 0, code); return this; } }; };
  await syncRenamed(folder, { wholeDisk: true, run: run(0) });
  await expect(syncRenamed(folder, { wholeDisk: true, run: run(1) })).rejects.toMatchObject({ code: "EIO" });
  expect(calls).toEqual(Array(2).fill(["sync", "--file-system", "/proc/self/fd/3"]));
});

test("a save the disk did not keep is an error; a folder that cannot be synced is not", async () => {
  const at = path.join(folder, "note.txt");
  failsFor(folder, "EIO");
  await expect(writeAtomic(at, "note")).rejects.toMatchObject({ code: "EIO" });
  failsFor(folder, "EINVAL");
  await writeAtomic(at, "note");
  expect(await originals.readFile(at, "utf8")).toBe("note");
});

test("a source is given up only when the whole disk was written out, where its new folder cannot be synced", async () => {
  const { syncPublished } = await import("../src/server/helpers/publish-new.js");
  const target = path.join(folder, "b.txt"), calls = [];
  await originals.writeFile(target, "b");
  const run = (code) => (...args) => { calls.push(args[0]); return { once(name, done) { if (name === "close") setTimeout(done, 0, code); return this; } }; };
  await syncPublished(target, { sure: true, run: run(0) });
  expect(calls).toEqual([]); // the folder said yes
  failsFor(folder, "EINVAL");
  await syncPublished(target, { run: run(1) }); // a copy: the source stays anyway
  expect(calls).toEqual([]);
  await syncPublished(target, { sure: true, run: run(0) });
  await expect(syncPublished(target, { sure: true, run: run(1) })).rejects.toMatchObject({ code: "EIO" });
  expect(calls).toEqual(["sync", "sync"]);
  const source = path.join(folder, "a.txt"), moved = path.join(folder, "c.txt");
  await originals.writeFile(source, "a");
  expect(await moveEntry(source, moved, { renameNoReplace: exdev })).toMatchObject({ moved: true }); // the real program
  expect(await names()).toEqual(["b.txt", "c.txt"]);
});

test("items in place that the disk did not confirm are counted as in place, under a title of their own", async () => {
  const { default: TaskRunnerService } = await import("../src/server/services/TaskRunnerService.js");
  const settle = (...states) => { const task = {}; TaskRunnerService.prototype.settleFileTask(task, "move", states.map((state, i) => ({ source: `f${i}`, state, code: state === "failed" ? "EACCES" : state === "moved" ? null : state === "copied-source-kept" ? "SOURCE_KEPT" : "PUBLISHED_NOT_DURABLE" })), (key, v = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => v[name])); return task; };
  expect(settle("moved", "moved-not-confirmed")).toMatchObject({ status: "failed", title: "The disk did not confirm every item", message: expect.stringMatching(/^2 of 2 items were moved\. "f1": it is in place/) });
  expect(settle("copied-source-kept")).toMatchObject({ title: "The disk did not confirm every item", message: expect.stringMatching(/^0 of 1 items were moved\. "f0": the copy is there.*the original was kept/) });
  expect(settle("moved-not-confirmed", "failed")).toMatchObject({ title: "Some items were not moved", message: expect.stringMatching(/^1 of 2 items were moved\. "f1": you do not/) });
});

// Real second file system: /dev/shm. What the disk answers for the folder is a stand-in; the rest is real.
test("a move to another disk that cannot confirm the new name keeps both, and says so", async () => {
  const away = await originals.realpath(await originals.mkdtemp("/dev/shm/publish-new-"));
  const { statfs } = originals, source = path.join(folder, "trip");
  try {
    await originals.mkdir(source); await originals.writeFile(path.join(source, "x"), "x");
    for (const [code, type] of [["EIO", null], ["EINVAL", 0xFF534D42]]) { // a disk error; a network disk that refuses the sync of a folder
      failsFor(away, code);
      mock.module("node:fs/promises", () => ({ ...originals, link: noLinks, open: watchedOpen, statfs: type ? async () => ({ type }) : statfs }));
      const { results: [result] } = await transfer([source], away, true);
      expect(result).toMatchObject({ state: "copied-source-kept", code: "SOURCE_KEPT" });
      expect([await names(source), await names(path.join(away, "trip"))]).toEqual([["x"], ["x"]]);
      await originals.rm(path.join(away, "trip"), { recursive: true });
    }
    // refused on a disk of this computer: the whole disk is written out, and then the source goes
    mock.module("node:fs/promises", () => ({ ...originals, link: noLinks, open: watchedOpen }));
    failsFor(away, "EINVAL");
    expect((await transfer([source], away, true)).results[0]).toMatchObject({ state: "moved", code: null });
    expect(await names()).toEqual([]);
  } finally { await originals.rm(away, { recursive: true, force: true }); }
});
