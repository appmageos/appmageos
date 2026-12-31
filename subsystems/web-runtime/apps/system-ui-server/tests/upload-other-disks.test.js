// Files above 8 MB reach a USB stick and a place the person chose in the save window, and nothing else outside the home
// folder. Pieces were written in the home folder only, so a large photo could not be saved to a stick at all.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, readlink, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { ChosenFiles } from "../src/server/helpers/chosen-files.js";
import { isPersonalDisk, mountOf, parseMountinfo, personalDisks } from "../src/server/helpers/storage-space.js";
import { UploadSessions } from "../src/server/helpers/upload-sessions.js";
import { writeWholeFile } from "../src/client/core/WholeFileWrite.js";

const MiB = 1024 * 1024;
const sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const photos = { identity: { appId: "org.appmage.Photos" } }, draw = { identity: { appId: "org.appmage.Draw" } };
const SYSTEM = { id: "1", device: "8:2", root: "/", mountPoint: "/", fsType: "ext4", source: "/dev/sda2" };

/** A computer with a home folder, two sticks (folders that a mount table calls disks) and a folder of nobody's. */
async function computer({ free = () => 1e12, row = {}, ...options } = {}) {
  const top = await realpath(await mkdtemp(path.join(os.tmpdir(), "appmage-disks-")));
  const home = path.join(top, "home"), disks = path.join(top, "media"), stick = path.join(disks, "one"), other = path.join(disks, "two"), elsewhere = path.join(top, "elsewhere");
  for (const folder of [home, stick, other, elsewhere]) await mkdir(folder, { recursive: true });
  const rows = [SYSTEM, { id: "2", device: "8:17", root: "/", mountPoint: stick, fsType: "vfat", source: "/dev/sdb1", ...row }, { id: "3", device: "8:33", root: "/", mountPoint: other, fsType: "exfat", source: "/dev/sdc1" }];
  const mount = async (view) => { const at = await readlink(view); return { mount: rows.find((item) => item.mountPoint !== "/" && `${at}/`.startsWith(`${item.mountPoint}/`)) || SYSTEM, mounts: rows }; };
  const chosen = new ChosenFiles(), rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home } });
  rpc.uploadSessions = new UploadSessions({ statfs: async () => ({ bavail: free(), bsize: 1, blocks: 1e15 }), mount, disks, chosen, ...options });
  const call = (identity) => (method, params) => rpc[method.split(".")[1]](params, identity);
  const save = (filePath, bytes, { createOnly = false, app = photos } = {}) => writeWholeFile({ rpc: call(app), filePath, bytes, createOnly });
  return { top, home, stick, other, elsewhere, chosen, rpc, save, done: () => rm(top, { recursive: true, force: true }) };
}
const large = (fill) => Buffer.alloc(12 * MiB, fill);
const piece = (uploadId, bytes, index = 0) => ({ uploadId, index, contentBase64: bytes.toString("base64"), chunkSha256: sha(bytes) });

test("a picture of 12 MB is saved on a stick, new and over the old one", async () => {
  const c = await computer();
  try {
    const file = path.join(c.stick, "photo.png");
    await c.save(file, large(1), { createOnly: true });
    await c.save(file, large(2));
    assert.deepEqual(await readFile(file), large(2));
    assert.deepEqual(await readdir(c.stick), ["photo.png"]);
    await symlink(c.stick, path.join(c.home, "Stick"));
    await c.save("~/Stick/second.png", large(3));
    assert.equal((await stat(path.join(c.stick, "second.png"))).size, 12 * MiB, "the person's own link to the stick works");
  } finally { await c.done(); }
});

test("only a whole disk that was plugged in counts, and no folder is made", async () => {
  for (const [why, row] of Object.entries({
    "a bind mount": { root: "/home/someone" }, "a FUSE file system": { fsType: "fuseblk" }, "a cloud drive": { fsType: "fuse.rclone", source: "drive:" },
    "a network folder": { fsType: "cifs", source: "//server/share" }, "the system's disk again": { device: SYSTEM.device }, "the system's disk under its name": { source: SYSTEM.source },
    "a folder on no disk": { mountPoint: "/nowhere" },
  })) {
    const c = await computer({ row });
    try {
      await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.stick, "photo.png") }, photos), { code: "PATH_OUTSIDE_HOME" }, why);
      assert.deepEqual(await readdir(c.stick), [], why);
    } finally { await c.done(); }
  }
  const c = await computer();
  try {
    await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.elsewhere, "photo.png") }, photos), { code: "PATH_OUTSIDE_HOME" });
    await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.stick, "new/photo.png") }, photos), { code: "FOLDER_MISSING" });
    await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.stick, "film.webm"), keepPartial: true }, photos), { code: "PATH_OUTSIDE_HOME" });
    assert.deepEqual(await readdir(c.stick), []);
  } finally { await c.done(); }
});

test("a link on a stick leads neither into the home folder nor to another disk", async () => {
  const c = await computer();
  try {
    await mkdir(path.join(c.home, ".config"));
    await symlink(path.join(c.home, ".config"), path.join(c.stick, "Photos"));
    await symlink(path.join(c.home, ".config/autostart"), path.join(c.stick, "Later"));
    await symlink(c.other, path.join(c.stick, "More"));
    await symlink(c.elsewhere, path.join(c.stick, "Out"));
    for (const name of ["Photos", "More", "Out"]) await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.stick, name, "a.png") }, photos), { code: "PATH_OUTSIDE_HOME" }, name);
    await assert.rejects(c.rpc.beginUpload({ filePath: path.join(c.stick, "Later", "a.png") }, photos), { code: "PARENT_NOT_DIRECTORY" }, "a link to a folder that is not there yet");
    assert.deepEqual(await readdir(path.join(c.home, ".config")), [], "nothing was written and no folder was made");
    assert.deepEqual(await readdir(c.other), []);
  } finally { await c.done(); }
});

/** The desktop's own window service with one open save window. */
function saveWindow(chosenFiles, appId, props = { kind: "file", mode: "save-file" }) {
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, { config: { chosenFiles }, transientGeneration: 0, activeTransientByLane: new Map(), transientModalQueue: [], transientTarget: () => ({ emit() {} }), resolveTransientAnchor: async () => ({}), overlayPlace: async () => null, isSessionLocked: async () => false });
  service.appServer = { io: { emit() {} }, getService: async () => service };
  return async (action, payload) => {
    const { requestId, generation } = await service.openTransientSurface({ component: "resource_picker", lane: "modal", placement: "center", props }, { requester: { appId } });
    return service.triggerTransientAction({ requestId, generation, action, payload });
  };
}

test("the save window's choice opens exactly that file, for that app and for the session", async () => {
  const c = await computer();
  try {
    const file = path.join(c.elsewhere, "photo.png");
    await c.rpc.validatePickerSelection({ mode: "save-file", paths: [file] });
    await assert.rejects(c.rpc.beginUpload({ filePath: file }, photos), { code: "PATH_OUTSIDE_HOME" }, "asking about a path is no choice");
    await saveWindow(c.chosen, "org.appmage.Photos")("cancel", { path: file });
    await saveWindow(c.chosen, "org.appmage.Photos", { kind: "file", mode: "open-file" })("confirm", { path: file });
    await assert.rejects(c.save(file, large(1)), { code: "OUTSIDE_HOME_TOO_LARGE" }, "cancelled, or only opened");

    await saveWindow(c.chosen, "org.appmage.Photos")("confirm", { path: file, paths: [file] });
    await assert.rejects(c.save(file, large(1), { app: draw }), { code: "OUTSIDE_HOME_TOO_LARGE" }, "another app");
    await assert.rejects(c.save(path.join(c.elsewhere, "other.png"), large(1)), { code: "OUTSIDE_HOME_TOO_LARGE" }, "another file beside it");
    await c.save(file, large(1));
    await c.save(file, large(2));
    assert.deepEqual(await readFile(file), large(2), "saving again asks nothing");
    await writeFile(path.join(c.elsewhere, "target"), "theirs");
    await unlink(file); await symlink(path.join(c.elsewhere, "target"), file);
    await assert.rejects(c.save(file, large(3)), { code: "OUTSIDE_HOME_TOO_LARGE" }, "the name leads somewhere else now");
    assert.equal(await readFile(path.join(c.elsewhere, "target"), "utf8"), "theirs");
  } finally { await c.done(); }
});

test("a choice ends, their number is limited, and the system's own places never count", async () => {
  let now = 0;
  const chosen = new ChosenFiles({ now: () => now });
  for (const file of ["/proc/self/x", "/dev/shm/x", "/run/user/1000/x", "/var/lib/appmage/x", "/etc/x"]) { await chosen.note("app", file); assert.equal(chosen.has("app", file), false, file); }
  await chosen.note("", "/srv/a"); assert.equal(chosen.has("", "/srv/a"), false, "an app without a name");
  await chosen.note("app", "/srv/a");
  now += 11 * 3_600_000; assert.equal(chosen.has("app", "/srv/a"), true);
  now += 11 * 3_600_000; assert.equal(chosen.has("app", "/srv/a"), true, "counted from its last use");
  now += 13 * 3_600_000; assert.equal(chosen.has("app", "/srv/a"), false);
  for (let n = 0; n < 70; n += 1) await chosen.note("app", `/srv/${n}`);
  assert.deepEqual([chosen.has("app", "/srv/0"), chosen.has("app", "/srv/69"), chosen.files.size], [false, true, 64]);
});

test("an upload begun on one disk can't be finished on another; it stays open for a name on its own", async () => {
  const c = await computer();
  try {
    const { uploadId } = await c.rpc.beginUpload({ filePath: path.join(c.stick, "a.png") }, photos);
    await c.rpc.appendUpload(piece(uploadId, Buffer.from("bytes")), photos);
    for (const wrong of [path.join(c.other, "a.png"), "~/a.png"]) await assert.rejects(c.rpc.finishUpload({ uploadId, filePath: wrong }, photos), { code: "OTHER_DISK" });
    await assert.rejects(c.rpc.finishUpload({ uploadId, filePath: path.join(c.elsewhere, "a.png") }, photos), { code: "PATH_OUTSIDE_HOME" });
    await c.rpc.finishUpload({ uploadId, filePath: path.join(c.stick, "b.png") }, photos);
    assert.equal(await readFile(path.join(c.stick, "b.png"), "utf8"), "bytes");
    assert.deepEqual([await readdir(c.other), await readdir(c.home)], [[], []]);
  } finally { await c.done(); }
});

test("a stick may be filled to the end; a full one keeps the old file and nothing else", async () => {
  let free = 13 * MiB;
  const c = await computer({ free: () => free });
  try {
    const file = path.join(c.stick, "photo.png");
    await c.save(file, large(1));
    free = 11 * MiB;
    await assert.rejects(c.save(file, large(2)), { code: "NO_SPACE" });
    assert.deepEqual(await readFile(file), large(1));
    assert.deepEqual(await readdir(c.stick), ["photo.png"]);
    free = 13 * MiB;
    await assert.rejects(c.save("~/photo.png", large(1)), { code: "NO_SPACE" }, "the home folder keeps its reserve");
    const file2 = path.join(c.elsewhere, "photo.png");
    await c.chosen.note(photos.identity.appId, file2);
    await assert.rejects(c.save(file2, large(1)), { code: "NO_SPACE" }, "and so does a chosen place that is no plugged-in disk");
  } finally { await c.done(); }
});

test("a file that another program changes while its new pieces arrive is not replaced", async () => {
  const c = await computer();
  try {
    for (const file of [path.join(c.home, "photo.png"), path.join(c.stick, "photo.png")]) {
      await writeFile(file, "old");
      const { uploadId } = await c.rpc.beginUpload({ filePath: file, createOnly: false }, photos);
      await c.rpc.appendUpload(piece(uploadId, Buffer.from("mine")), photos);
      await writeFile(file, "theirs");
      await assert.rejects(c.rpc.finishUpload({ uploadId }, photos), { code: "FILE_CHANGED" });
      assert.equal(await readFile(file, "utf8"), "theirs");
      const beside = path.join(path.dirname(file), "copy.png");
      await c.rpc.finishUpload({ uploadId, filePath: beside }, photos);
      assert.equal(await readFile(beside, "utf8"), "mine", "it can still be kept under another name");
    }
  } finally { await c.done(); }
});

test("the mount is read from the open folder, and a person's disks are those under their own number", async () => {
  const { open } = await import("node:fs/promises");
  const folder = await realpath(os.tmpdir()), handle = await open(folder);
  try {
    const { mount } = await mountOf(`/proc/self/fd/${handle.fd}`);
    assert.ok(mount && `${folder}/`.startsWith(mount.mountPoint === "/" ? "/" : `${mount.mountPoint}/`), JSON.stringify(mount));
  } finally { await handle.close(); }
  const rows = parseMountinfo("22 1 8:2 / / rw - ext4 /dev/sda2 rw\n90 22 8:17 / /run/media/appmage/1000/ab\\040c rw - vfat /dev/sdb1 rw\n91 22 8:18 /sub /run/media/appmage/1000/d rw - ext4 /dev/sdb2 rw");
  assert.deepEqual(rows.map((row) => isPersonalDisk(row, rows, personalDisks(1000))), [false, true, false]);
  assert.equal(isPersonalDisk(rows[1], rows, personalDisks(1001)), false, "another person's stick");
  assert.equal(isPersonalDisk(rows[1], rows, personalDisks(100)), false);
});
