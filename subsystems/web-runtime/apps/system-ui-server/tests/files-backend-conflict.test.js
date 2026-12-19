import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat, symlink, lstat, readlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import { moveEntry } from "../src/server/services/FileManagerService.js";
import { fileURLToPath } from "node:url";

// host tests run the repository copy of the atomic publication helper
process.env.APPMAGE_TEST_ENV = "1";
process.env.APPMAGE_TEST_FILE_ENTRY_HELPER = fileURLToPath(new URL("../../../../../mkosi.extra/usr/lib/appmage/appmage-file-entry.py", import.meta.url));

async function home() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-files-conflict-"));
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.log = { error() {}, info() {}, warn() {} };
  rpc.getServices = async () => ({ user: { home: directory }, fileManager: {}, taskRunner: {} });
  return { directory, rpc, cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test("rename refuses an existing file and leaves both files untouched, replace is explicit", async () => {
  const f = await home();
  try {
    const a = path.join(f.directory, "a.txt"), b = path.join(f.directory, "b.txt");
    await writeFile(a, "source"); await writeFile(b, "keep me");
    await assert.rejects(f.rpc.renameOrMove({ sourcePath: a, targetPath: b }), { code: "TARGET_EXISTS" });
    assert.equal(await readFile(a, "utf8"), "source");
    assert.equal(await readFile(b, "utf8"), "keep me");
    assert.deepEqual((await f.rpc.renameOrMove({ sourcePath: a, targetPath: b, onConflict: "replace" })).success, true);
    assert.equal(await readFile(b, "utf8"), "source");
    await assert.rejects(stat(a), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("rename refuses an existing directory (even an empty one) and replaces only when asked", async () => {
  const f = await home();
  try {
    const src = path.join(f.directory, "src"), dst = path.join(f.directory, "dst");
    await mkdir(src); await writeFile(path.join(src, "inner.txt"), "i");
    await mkdir(dst);
    await assert.rejects(f.rpc.renameOrMove({ sourcePath: src, targetPath: dst }), { code: "TARGET_EXISTS" });
    assert.deepEqual(await readdir(dst), [], "the existing empty folder is untouched");
    assert.equal((await stat(path.join(src, "inner.txt"))).isFile(), true);
    // a free name moves with its content, and no claim folder is left behind on a refused move
    const free = path.join(f.directory, "free");
    await f.rpc.renameOrMove({ sourcePath: src, targetPath: free });
    assert.equal(await readFile(path.join(free, "inner.txt"), "utf8"), "i");
    assert.deepEqual((await readdir(f.directory)).sort(), ["dst", "free"]);
  } finally { await f.cleanup(); }
});

test("two writers racing for one destination name: exactly one wins and nothing is overwritten", async () => {
  const f = await home();
  try {
    const dst = path.join(f.directory, "target.txt");
    const sources = [];
    for (let i = 0; i < 8; i += 1) { const s = path.join(f.directory, `s${i}.txt`); await writeFile(s, `content-${i}`); sources.push(s); }
    const outcomes = await Promise.allSettled(sources.map(source => f.rpc.renameOrMove({ sourcePath: source, targetPath: dst })));
    const won = outcomes.filter(item => item.status === "fulfilled");
    assert.equal(won.length, 1);
    for (const item of outcomes.filter(entry => entry.status === "rejected")) assert.equal(item.reason.code, "TARGET_EXISTS");
    const winnerIndex = outcomes.findIndex(item => item.status === "fulfilled");
    assert.equal(await readFile(dst, "utf8"), `content-${winnerIndex}`);
    // every loser still has its own file with its own content
    for (let i = 0; i < 8; i += 1) if (i !== winnerIndex) assert.equal(await readFile(sources[i], "utf8"), `content-${i}`);
  } finally { await f.cleanup(); }
});

test("eight folders racing for one name: exactly one wins and no other folder is touched", async () => {
  const f = await home();
  try {
    const dst = path.join(f.directory, "claimed");
    const sources = [];
    for (let i = 0; i < 8; i += 1) { const s = path.join(f.directory, `dir${i}`); await mkdir(s); await writeFile(path.join(s, "who"), `dir-${i}`); sources.push(s); }
    const outcomes = await Promise.allSettled(sources.map(source => moveEntry(source, dst)));
    assert.equal(outcomes.filter(item => item.status === "fulfilled").length, 1);
    const winner = outcomes.findIndex(item => item.status === "fulfilled");
    assert.equal(await readFile(path.join(dst, "who"), "utf8"), `dir-${winner}`);
    for (let i = 0; i < 8; i += 1) if (i !== winner) assert.equal(await readFile(path.join(sources[i], "who"), "utf8"), `dir-${i}`);
    // an existing EMPTY folder is also never replaced: there is no claim step that could be swapped
    const empty = path.join(f.directory, "empty-target");
    await mkdir(empty);
    const lone = path.join(f.directory, "lone"); await mkdir(lone);
    await assert.rejects(moveEntry(lone, empty), { code: "TARGET_EXISTS" });
    assert.equal((await stat(lone)).isDirectory(), true);
  } finally { await f.cleanup(); }
});

test("cross-device file moves keep the exact name, never replace, and keep a source that changed", async () => {
  const f = await home();
  try {
    const exdev = () => 18;
    const a = path.join(f.directory, "orig.bin"), b = path.join(f.directory, "renamed-exactly.bin");
    await writeFile(a, "payload");
    await moveEntry(a, b, { renameNoReplace: exdev });
    assert.equal(await readFile(b, "utf8"), "payload");
    await assert.rejects(stat(a), { code: "ENOENT" });
    assert.deepEqual((await readdir(f.directory)).sort(), ["renamed-exactly.bin"], "no temporary part file is left");
    const c = path.join(f.directory, "c.bin"), d = path.join(f.directory, "d.bin");
    await writeFile(c, "c"); await writeFile(d, "d");
    await assert.rejects(moveEntry(c, d, { renameNoReplace: exdev }), { code: "TARGET_EXISTS" });
    assert.equal(await readFile(d, "utf8"), "d");
    assert.equal(await readFile(c, "utf8"), "c");
    assert.deepEqual((await readdir(f.directory)).sort(), ["c.bin", "d.bin", "renamed-exactly.bin"]);
    // a source modified while it was copied is not deleted
    const e = path.join(f.directory, "e.bin"), g = path.join(f.directory, "g.bin");
    await writeFile(e, "before");
    const realCopy = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to, mode) => { await realCopy(from, to, mode); await writeFile(from, "changed while copying, longer"); };
    try {
      await assert.rejects(moveEntry(e, g, { renameNoReplace: exdev }), { code: "SOURCE_CHANGED" });
    } finally { fs.promises.copyFile = realCopy; }
    assert.equal(await readFile(e, "utf8"), "changed while copying, longer", "the changed source is kept");
  } finally { await f.cleanup(); }
});

test("cross-device symlinks stay symlinks, folders are refused, and replace publishes atomically", async () => {
  const f = await home();
  try {
    const exdev = () => 18;
    const target = path.join(f.directory, "real.txt"), link = path.join(f.directory, "link"), moved = path.join(f.directory, "moved");
    await writeFile(target, "real");
    await symlink("real.txt", link);
    await moveEntry(link, moved, { renameNoReplace: exdev });
    assert.equal((await lstat(moved)).isSymbolicLink(), true, "not dereferenced");
    assert.equal(await readlink(moved), "real.txt");
    const folder = path.join(f.directory, "folder"), other = path.join(f.directory, "other");
    await mkdir(folder);
    await assert.rejects(moveEntry(folder, other, { renameNoReplace: exdev }), { code: "CROSS_DEVICE_DIRECTORY" });
    assert.equal((await stat(folder)).isDirectory(), true);
    // replace across devices: rename() reports EXDEV, the temp copy is renamed over the target, the source is removed
    const src = path.join(f.directory, "src.txt"), dst = path.join(f.directory, "dst.txt");
    await writeFile(src, "new"); await writeFile(dst, "old");
    const realRename = fs.promises.rename;
    let first = true;
    fs.promises.rename = async (from, to) => { if (first && from === src) { first = false; throw Object.assign(new Error("xdev"), { code: "EXDEV" }); } return realRename(from, to); };
    try {
      await moveEntry(src, dst, { onConflict: "replace" });
    } finally { fs.promises.rename = realRename; }
    assert.equal(await readFile(dst, "utf8"), "new");
    await assert.rejects(stat(src), { code: "ENOENT" });
    assert.equal((await readdir(f.directory)).some(name => name.endsWith(".part")), false);
  } finally { await f.cleanup(); }
});

test("without the atomic primitive files still never replace and folders fail closed", async () => {
  const f = await home();
  try {
    const a = path.join(f.directory, "a"), b = path.join(f.directory, "b");
    await writeFile(a, "a"); await writeFile(b, "b");
    await assert.rejects(moveEntry(a, b, { renameNoReplace: null }), { code: "TARGET_EXISTS" });
    await moveEntry(a, path.join(f.directory, "c"), { renameNoReplace: null });
    assert.equal(await readFile(path.join(f.directory, "c"), "utf8"), "a");
    const folder = path.join(f.directory, "folder");
    await mkdir(folder);
    await assert.rejects(moveEntry(folder, path.join(f.directory, "folder2"), { renameNoReplace: null }), { code: "ATOMIC_MOVE_UNAVAILABLE" });
    assert.equal((await stat(folder)).isDirectory(), true);
  } finally { await f.cleanup(); }
});

test("symlinks are moved as links, never followed, and a folder cannot move into itself", async () => {
  const f = await home();
  try {
    const target = path.join(f.directory, "real.txt"), link = path.join(f.directory, "link"), moved = path.join(f.directory, "moved-link");
    await writeFile(target, "real");
    await symlink(target, link);
    await moveEntry(link, moved);
    assert.equal((await lstat(moved)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "real");
    const folder = path.join(f.directory, "folder");
    await mkdir(folder);
    await assert.rejects(moveEntry(folder, path.join(folder, "inside")), { code: "MOVE_INTO_SELF" });
    await assert.rejects(moveEntry(path.join(f.directory, "missing"), path.join(f.directory, "x")), { code: "SOURCE_MISSING" });
    await assert.rejects(moveEntry(target, path.join(f.directory, "no-such-parent", "x")), { code: "DESTINATION_PARENT_MISSING" });
  } finally { await f.cleanup(); }
});

test("trash claims unique names atomically, encodes the original path and reports each path", async () => {
  const f = await home();
  try {
    const first = path.join(f.directory, "doc 1.txt");
    await writeFile(first, "one");
    const t1 = await f.rpc.trashPaths({ paths: [first, path.join(f.directory, "ghost.txt")] });
    assert.equal(t1.success, false);
    assert.deepEqual(t1.results.map(item => [item.trashed, item.code || null]), [[true, null], [false, "SOURCE_MISSING"]]);
    // a same-named file trashed again gets its own name, and the first record is untouched
    await writeFile(first, "two");
    const t2 = await f.rpc.trashPaths({ paths: [first] });
    assert.equal(t2.results[0].trashName, "doc 1.1.txt");
    const files = path.join(f.directory, ".local/share/Trash/files"), info = path.join(f.directory, ".local/share/Trash/info");
    assert.equal(await readFile(path.join(files, "doc 1.txt"), "utf8"), "one");
    assert.equal(await readFile(path.join(files, "doc 1.1.txt"), "utf8"), "two");
    const raw = await readFile(path.join(info, "doc 1.txt.trashinfo"), "utf8");
    assert.match(raw, /^Path=.*doc%201\.txt$/mu, "the original path is percent-encoded per the Trash specification");
    // items already in the Trash are not trashed again
    const again = await f.rpc.trashPaths({ paths: [path.join(files, "doc 1.txt")] });
    assert.equal(again.results[0].code, "ALREADY_IN_TRASH");
  } finally { await f.cleanup(); }
});

test("restore refuses to replace, reports per path, and ignores look-alike folders", async () => {
  const f = await home();
  try {
    const original = path.join(f.directory, "keep.txt");
    await writeFile(original, "trashed content");
    await f.rpc.trashPaths({ paths: [original] });
    await writeFile(original, "a newer file at the original path");
    const files = path.join(f.directory, ".local/share/Trash/files");
    const refused = await f.rpc.restorePaths({ paths: [path.join(files, "keep.txt")] });
    assert.equal(refused.success, false);
    assert.equal(refused.results[0].code, "TARGET_EXISTS");
    assert.equal(await readFile(original, "utf8"), "a newer file at the original path");
    assert.equal(await readFile(path.join(files, "keep.txt"), "utf8"), "trashed content", "the trashed item is still there");
    // a look-alike sibling of the Trash folder is not the Trash
    const lookalike = path.join(f.directory, ".local/share/Trash/files-evil");
    await mkdir(lookalike, { recursive: true });
    await writeFile(path.join(lookalike, "x.txt"), "x");
    const bad = await f.rpc.restorePaths({ paths: [path.join(lookalike, "x.txt"), path.join(f.directory, "nowhere.txt")] });
    assert.deepEqual(bad.results.map(item => item.code), ["NOT_IN_TRASH", "NOT_IN_TRASH"]);
    // explicit replace restores over the existing file and removes the metadata
    const replaced = await f.rpc.restorePaths({ paths: [path.join(files, "keep.txt")], onConflict: "replace" });
    assert.equal(replaced.success, true);
    assert.equal(await readFile(original, "utf8"), "trashed content");
    await assert.rejects(stat(path.join(f.directory, ".local/share/Trash/info/keep.txt.trashinfo")), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("restore with unreadable or relative metadata fails closed instead of choosing another destination", async () => {
  const f = await home();
  try {
    const files = path.join(f.directory, ".local/share/Trash/files"), info = path.join(f.directory, ".local/share/Trash/info");
    await mkdir(files, { recursive: true }); await mkdir(info, { recursive: true });
    await writeFile(path.join(files, "odd.txt"), "odd");
    await writeFile(path.join(info, "odd.txt.trashinfo"), "[Trash Info]\nPath=relative/odd.txt\n");
    const result = await f.rpc.restorePaths({ paths: [path.join(files, "odd.txt")] });
    assert.equal(result.results[0].code, "TRASH_METADATA_INVALID");
    assert.equal(await readFile(path.join(files, "odd.txt"), "utf8"), "odd");
  } finally { await f.cleanup(); }
});
