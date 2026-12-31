// Emptying the Trash and reading a file's details, on a real folder made for the test.
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";

async function home(run) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "appmage-files-trash-"));
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home: folder, uid: process.getuid() }, fileManager: { findArchiveSegment: async () => null } });
  try { await run(folder, rpc); } finally { await rm(folder, { recursive: true, force: true }); }
}

test("emptying the Trash removes what lies in it and its notes, and nothing a link in it points to", () => home(async (folder, rpc) => {
  const trash = path.join(folder, ".local/share/Trash"), kept = path.join(folder, "Letters");
  await mkdir(kept); await writeFile(path.join(kept, "letter.txt"), "kept");
  for (const part of ["files/Old", "info"]) await mkdir(path.join(trash, part), { recursive: true });
  await writeFile(path.join(trash, "files/Old/a.txt"), "a");
  await writeFile(path.join(trash, "info/Old.trashinfo"), "[Trash Info]\n");
  await symlink(kept, path.join(trash, "files/link"));
  assert.deepEqual(await rpc.emptyTrash(), { success: true });
  assert.deepEqual([await readdir(path.join(trash, "files")), await readdir(path.join(trash, "info"))], [[], []]);
  assert.equal(await readFile(path.join(kept, "letter.txt"), "utf8"), "kept");
}));

test("an empty Trash that was never used is no error", () => home(async (_folder, rpc) => {
  assert.deepEqual(await rpc.emptyTrash(), { success: true });
}));

test("the Trash of a new account opens empty, and can be watched", () => home(async (folder, rpc) => {
  const files = path.join(folder, ".local/share/Trash/files"), watched = [];
  assert.deepEqual(await rpc.listDirectory({ directoryPath: files, showHidden: true }), { files: [], readOnly: false });
  await rm(path.join(folder, ".local"), { recursive: true });
  rpc.setupDisconnectListener = () => {};
  const services = await rpc.getServices();
  services.fileManager.watchDirectory = async (_id, at) => { await readdir(at); watched.push(at); };
  rpc.getServices = async () => services;
  await rpc.watchDirectory({ directoryPath: files });
  assert.deepEqual(watched, [files]);
  await assert.rejects(rpc.listDirectory({ directoryPath: path.join(folder, "Nowhere") }), { code: "ENOENT" });
}));

test("the marker file older accounts have in the Trash is not listed; one that was deleted there is", () => home(async (folder, rpc) => {
  const trash = path.join(folder, ".local/share/Trash"), names = async (at) => (await rpc.listDirectory({ directoryPath: at, showHidden: true })).files.map((file) => file.name).sort();
  for (const part of ["files", "info"]) { await mkdir(path.join(trash, part), { recursive: true }); await writeFile(path.join(trash, part, ".gitkeep"), "# Keep directory\n"); }
  await writeFile(path.join(trash, "files/old.txt"), "old");
  assert.deepEqual(await names(path.join(trash, "files")), ["old.txt"]);
  await writeFile(path.join(folder, ".gitkeep"), "");
  assert.ok((await names(folder)).includes(".gitkeep"), "only the Trash leaves it out");
  await writeFile(path.join(trash, "info/.gitkeep.trashinfo"), "[Trash Info]\nPath=/x/.gitkeep\n");
  assert.deepEqual(await names(path.join(trash, "files")), [".gitkeep", "old.txt"]);
}));

test("the image gives a new account no files in the Trash", async () => {
  const skeleton = new URL("../../../../../mkosi.extra/etc/skel/.local/share/Trash", import.meta.url);
  await assert.rejects(readdir(skeleton), { code: "ENOENT" });
});

test("a file's details are its size, rights and owner; a missing file is an error", () => home(async (folder, rpc) => {
  const note = path.join(folder, "note.txt");
  await writeFile(note, "12345"); await chmod(note, 0o640);
  const details = await rpc.getFileMetadata({ filePath: note });
  assert.equal(details.size, 5);
  assert.match(JSON.stringify(details), /640|rw-r-----/u);
  assert.ok(details.owner);
  await assert.rejects(rpc.getFileMetadata({ filePath: path.join(folder, "gone.txt") }));
}));
