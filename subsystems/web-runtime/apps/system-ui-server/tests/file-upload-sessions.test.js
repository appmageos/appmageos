import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, open, readFile, readdir, rename, rm, writeFile, stat, symlink, mkdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import { KEPT_LIST, UploadSessions, UPLOAD_CHUNK_MAX_BYTES, UPLOAD_IDLE_MS } from "../src/server/helpers/upload-sessions.js";
import { writeWholeFile, ONE_WRITE_BYTES } from "../src/client/core/WholeFileWrite.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";

// Content larger than one verified write (8 MB), such as a long Camera recording, is written in ordered pieces
// into a private temporary file and published atomically at the end.
const MiB = 1024 * 1024;
const sha = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const piece = (bytes, index, uploadId) => ({ uploadId, index, contentBase64: bytes.toString("base64"), chunkSha256: sha(bytes) });
const camera = { identity: { appId: "org.appmage.Camera" } };

async function fixture({ free = () => 100 * 1024 * MiB, ...options } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "appmage-upload-"));
  const rpc = Object.create(FileManagerRpc.prototype);
  rpc.getServices = async () => ({ user: { home } });
  rpc.uploadSessions = new UploadSessions({ statfs: async () => ({ bavail: free(), bsize: 1, blocks: Number.MAX_SAFE_INTEGER }), ...options });
  return { home, rpc, done: async () => { await serverEnds(rpc); await rm(home, { recursive: true, force: true }); } };
}

/** The idle time of every open upload passes, and what happens then is done. The clock never decides a test: a test that sleeps
 * past a short idle time fails on a busy computer, where the upload can expire between two of its steps. */
const heldTimers = { later: (run, ms) => ({ run, ms, unref() {} }) };
async function idleTimePasses(rpc) {
  for (const { timer } of [...rpc.uploadSessions.sessions.values()]) {
    assert.equal(timer.ms, UPLOAD_IDLE_MS);
    await timer.run();
  }
}

/** What the end of a session server does to its uploads: no idle timer runs and no file stays open; the parts stay on the disk. */
async function serverEnds(rpc) {
  for (const { timer, handle, places } of rpc.uploadSessions.sessions.values()) { clearTimeout(timer); await handle?.close().catch(() => {}); await places.close(); }
}

test("The upload RPCs are registered for files.readwrite and closed to agents", () => {
  new FileManagerRpc({}, {});
  const methods = getRpcMethods(FileManagerRpc);
  for (const name of ["beginUpload", "appendUpload", "finishUpload", "abortUpload", "recoverUploads"]) {
    assert.equal(methods.get(name)?.permission, "files.readwrite", name);
    assert.equal(methods.get(name)?.agent, false, name);
  }
  const append = methods.get("appendUpload").schema;
  assert.equal(append.safeParse({ ...piece(Buffer.from("x"), 0, "00000000-0000-4000-8000-000000000001") }).success, true);
  assert.equal(append.safeParse({ ...piece(Buffer.from("x"), -1, "00000000-0000-4000-8000-000000000001") }).success, false);
  assert.equal(append.safeParse({ ...piece(Buffer.from("x"), 0, "not-a-uuid") }).success, false);
});

test("Ordered pieces past the 8 MB single-write limit are published atomically, verified, with nothing under the final name before finish", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const filePath = "~/Videos/long.webm";
    const final = path.join(home, "Videos", "long.webm");
    const { uploadId, chunkMaxBytes } = await rpc.beginUpload({ filePath }, camera);
    assert.equal(chunkMaxBytes, UPLOAD_CHUNK_MAX_BYTES);
    const parts = [Buffer.alloc(4 * MiB, 1), Buffer.alloc(4 * MiB, 2), Buffer.alloc(3 * MiB, 3)];
    for (const [index, bytes] of parts.entries()) await rpc.appendUpload(piece(bytes, index, uploadId), camera);
    assert.deepEqual((await readdir(path.join(home, "Videos"))).filter(name => !name.startsWith(".appmage-upload-")), [], "nothing under any final name yet");
    const whole = Buffer.concat(parts);
    const result = await rpc.finishUpload({ uploadId, expectedBytes: whole.length, expectedSha256: sha(whole) }, camera);
    assert.deepEqual(result, { success: true, filePath: final, sha256: sha(whole), bytes: whole.length, atomic: true });
    assert.ok(whole.length > 8 * MiB);
    assert.deepEqual(await readFile(final), whole);
    assert.equal((await stat(final)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(path.join(home, "Videos")), ["long.webm"], "the temporary file is gone");
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("x"), 3, uploadId), camera), { code: "UPLOAD_NOT_FOUND" });
  } finally { await done(); }
});

test("Pieces must be in order, intact, and from the app that opened the upload; abort leaves nothing", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const { uploadId } = await rpc.beginUpload({ filePath: "~/Videos/a.webm" }, camera);
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("b"), 1, uploadId), camera), { code: "OUT_OF_ORDER" });
    await assert.rejects(rpc.appendUpload({ ...piece(Buffer.from("a"), 0, uploadId), chunkSha256: sha(Buffer.from("z")) }, camera), { code: "DIGEST_MISMATCH" });
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("a"), 0, uploadId), { identity: { appId: "org.example.Other" } }), { code: "UPLOAD_NOT_FOUND" });
    await assert.rejects(rpc.finishUpload({ uploadId }, { identity: { appId: "org.example.Other" } }), { code: "UPLOAD_NOT_FOUND" });
    await rpc.appendUpload(piece(Buffer.from("a"), 0, uploadId), camera);
    assert.deepEqual(await rpc.abortUpload({ uploadId }, { identity: { appId: "org.example.Other" } }), { aborted: false });
    assert.deepEqual(await rpc.abortUpload({ uploadId }, camera), { aborted: true });
    assert.deepEqual(await readdir(path.join(home, "Videos")), [], "abort removed the temporary file and published nothing");
  } finally { await done(); }
});

test("The destination is confined to the home folder, through symlinks too", async () => {
  const { home, rpc, done } = await fixture();
  const outside = await mkdtemp(path.join(os.tmpdir(), "appmage-upload-outside-"));
  try {
    await assert.rejects(rpc.beginUpload({ filePath: path.join(outside, "x.webm") }, camera), { code: "PATH_OUTSIDE_HOME" });
    await assert.rejects(rpc.beginUpload({ filePath: "~/../escape.webm" }, camera), { code: "PATH_OUTSIDE_HOME" });
    await assert.rejects(rpc.beginUpload({ filePath: "~" }, camera), { code: "PATH_OUTSIDE_HOME" });
    await symlink(outside, path.join(home, "link"));
    await assert.rejects(rpc.beginUpload({ filePath: "~/link/x.webm" }, camera), { code: "PATH_OUTSIDE_HOME" });
    const { uploadId } = await rpc.beginUpload({ filePath: "~/Videos/x.webm" }, camera);
    await rpc.appendUpload(piece(Buffer.from("x"), 0, uploadId), camera);
    await assert.rejects(rpc.finishUpload({ uploadId, filePath: "~/link/x.webm" }, camera), { code: "PATH_OUTSIDE_HOME" });
    assert.deepEqual(await readdir(outside), [], "nothing was written outside home");
  } finally { await done(); await rm(outside, { recursive: true, force: true }); }
});

test("A create-only upload never replaces an existing file; it stays open to finish under another name", async () => {
  const { home, rpc, done } = await fixture();
  try {
    await mkdir(path.join(home, "Videos"));
    await writeFile(path.join(home, "Videos", "taken.webm"), "precious");
    const { uploadId } = await rpc.beginUpload({ filePath: "~/Videos/taken.webm" }, camera);
    await rpc.appendUpload(piece(Buffer.from("new"), 0, uploadId), camera);
    await assert.rejects(rpc.finishUpload({ uploadId }, camera), { code: "FILE_EXISTS" });
    assert.equal(await readFile(path.join(home, "Videos", "taken.webm"), "utf8"), "precious");
    const saved = await rpc.finishUpload({ uploadId, filePath: "~/Videos/taken-2.webm" }, camera);
    assert.equal(saved.bytes, 3);
    assert.deepEqual((await readdir(path.join(home, "Videos"))).sort(), ["taken-2.webm", "taken.webm"]);
    await assert.rejects(rpc.finishUpload({ uploadId: (await rpc.beginUpload({ filePath: "~/Videos/e.webm" }, camera)).uploadId }, camera), { code: "UPLOAD_EMPTY" });
  } finally { await done(); }
});

test("Short free disk space fails with NO_SPACE, up front or mid-way, and removes the partial file", async () => {
  let free = 10 * MiB;
  const { home, rpc, done } = await fixture({ free: () => free, reserveBytes: 8 * MiB });
  try {
    await assert.rejects(rpc.beginUpload({ filePath: "~/Videos/a.webm", expectedBytes: 4 * MiB }, camera), { code: "NO_SPACE" });
    const { uploadId } = await rpc.beginUpload({ filePath: "~/Videos/a.webm" }, camera);
    await rpc.appendUpload(piece(Buffer.alloc(MiB), 0, uploadId), camera);
    free = 9 * MiB;
    await assert.rejects(rpc.appendUpload(piece(Buffer.alloc(2 * MiB), 1, uploadId), camera), { code: "NO_SPACE" });
    assert.deepEqual(await readdir(path.join(home, "Videos")), [], "the partial upload was removed");
    await assert.rejects(rpc.finishUpload({ uploadId }, camera), { code: "UPLOAD_NOT_FOUND" });
  } finally { await done(); }
});

test("Uploads are bounded in size and count, and an idle one expires", async () => {
  const { home, rpc, done } = await fixture({ maxSessions: 2, ...heldTimers });
  try {
    const small = await rpc.beginUpload({ filePath: "~/a.bin", maxBytes: 4 }, camera);
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("12345"), 0, small.uploadId), camera), { code: "UPLOAD_TOO_LARGE" });
    await rpc.beginUpload({ filePath: "~/b.bin" }, camera);
    await rpc.beginUpload({ filePath: "~/c.bin" }, camera);
    await assert.rejects(rpc.beginUpload({ filePath: "~/d.bin" }, camera), { code: "TOO_MANY_UPLOADS" });
    await idleTimePasses(rpc);
    assert.equal(rpc.uploadSessions.sessions.size, 0, "idle uploads expired");
    assert.deepEqual((await readdir(home)).filter(name => name.startsWith(".appmage-upload-")), [], "and their temporary files are gone");
  } finally { await done(); }
});

test("Replacing a file through an upload keeps its permissions, and a link keeps pointing at the replaced file; a verified write follows a link too", async () => {
  const { home, rpc, done } = await fixture();
  const umask = process.umask(0o077); // as user-session-server@ runs
  try {
    const real = path.join(home, "shared.bin"), linked = path.join(home, "link.bin");
    await writeFile(real, "old");
    await chmod(real, 0o644);
    await symlink(real, linked);
    const bytes = Buffer.from("replaced by an upload");
    const { uploadId } = await rpc.beginUpload({ filePath: linked, createOnly: false }, camera);
    await rpc.appendUpload(piece(bytes, 0, uploadId), camera);
    await rpc.finishUpload({ uploadId, expectedBytes: bytes.length, expectedSha256: sha(bytes) }, camera);
    assert.equal((await lstat(linked)).isSymbolicLink(), true);
    assert.equal(await readFile(real, "utf8"), bytes.toString());
    assert.equal((await stat(real)).mode & 0o777, 0o644);
    const verified = Buffer.from("replaced by a verified write");
    await rpc.writeFileVerified({ filePath: linked, contentBase64: verified.toString("base64"), expectedSha256: sha(verified) });
    assert.equal((await lstat(linked)).isSymbolicLink(), true);
    assert.equal(await readFile(real, "utf8"), verified.toString());
    assert.equal((await stat(real)).mode & 0o777, 0o644);
  } finally { process.umask(umask); await done(); }
});

// A recording can't be made again (Camera usage.md, "A recording is kept").
const recording = (extra = {}) => ({ filePath: "~/Videos/Camera/Video.webm", keepPartial: true, ...extra });
const videos = home => readdir(path.join(home, "Videos", "Camera"));

test("keepPartial: a disk that fills up keeps every piece before it, and the upload can be finished with them", async () => {
  let free = 100 * MiB;
  const { home, rpc, done } = await fixture({ free: () => free, reserveBytes: 8 * MiB });
  try {
    const { uploadId } = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("one"), 0, uploadId), camera);
    free = MiB;
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("two"), 1, uploadId), camera), { code: "NO_SPACE" });
    const saved = await rpc.finishUpload({ uploadId, expectedBytes: 3 }, camera);
    assert.equal(await readFile(saved.filePath, "utf8"), "one");
    assert.deepEqual(await videos(home), ["Video.webm"]);
    assert.deepEqual(await rpc.recoverUploads({}, camera), { files: [] }, "a finished upload is on no list");
  } finally { await done(); }
});

test("a write the disk takes only in part is continued; when it can't be, the file ends before that piece", async () => {
  const { rpc, done } = await fixture();
  try {
    const { uploadId } = await rpc.beginUpload(recording(), camera);
    const session = rpc.uploadSessions.sessions.get(uploadId), write = session.handle.write.bind(session.handle);
    session.handle.write = (bytes, from, length, at) => write(bytes, from, Math.min(2, length), at);
    await rpc.appendUpload(piece(Buffer.from("hello"), 0, uploadId), camera);
    let calls = 0;
    session.handle.write = (bytes, from, length, at) => { if (calls++) throw Object.assign(new Error("full"), { code: "ENOSPC" }); return write(bytes, from, 2, at); };
    await assert.rejects(rpc.appendUpload(piece(Buffer.from("world"), 1, uploadId), camera), { code: "NO_SPACE" });
    assert.equal(await readFile((await rpc.finishUpload({ uploadId }, camera)).filePath, "utf8"), "hello");
  } finally { await done(); }
});

test("keepPartial: a writer that went away leaves its file, beside one of the same name", async () => {
  const { home, rpc, done } = await fixture(heldTimers);
  try {
    const { uploadId } = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("cut off"), 0, uploadId), camera);
    await writeFile(path.join(home, "Videos/Camera/Video.webm"), "older");
    const empty = await rpc.beginUpload(recording({ filePath: "~/Videos/Camera/Empty.webm" }), camera);
    assert.ok(empty.uploadId);
    await idleTimePasses(rpc);
    assert.deepEqual((await videos(home)).sort(), ["Video-2.webm", "Video.webm"]);
    assert.equal(await readFile(path.join(home, "Videos/Camera/Video.webm"), "utf8"), "older");
    assert.deepEqual(await rpc.recoverUploads({}, { identity: { appId: "other" } }), { files: [] }, "another app hears nothing of it");
    const { files } = await rpc.recoverUploads({}, camera);
    assert.deepEqual(files.map(({ filePath, bytes }) => [path.basename(filePath), bytes]), [["Video-2.webm", 7]]);
    assert.deepEqual(await rpc.recoverUploads({}, camera), { files: [] }, "told once");
  } finally { await done(); }
});

test("keepPartial: after the session server ended, the next one publishes the recording; a running one is left alone", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const cut = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("as far as it got"), 0, cut.uploadId), camera);
    assert.deepEqual(await rpc.recoverUploads({}, camera), { files: [] }, "it is still being written");
    await serverEnds(rpc);
    rpc.uploadSessions = new UploadSessions(); // the next session server
    const running = await rpc.beginUpload(recording({ filePath: "~/Videos/Camera/New.webm" }), camera);
    await rpc.uploadSessions.recover({ home });
    assert.deepEqual((await videos(home)).filter(name => !name.startsWith(".")), ["Video.webm"]);
    assert.equal(await readFile(path.join(home, "Videos/Camera/Video.webm"), "utf8"), "as far as it got");
    assert.equal((await rpc.recoverUploads({}, camera)).files.length, 1);
    assert.deepEqual(await rpc.abortUpload({ uploadId: running.uploadId }, camera), { aborted: true });
    assert.deepEqual(await videos(home), ["Video.webm"], "one thrown away on purpose is gone");
    assert.deepEqual(JSON.parse(await readFile(path.join(home, KEPT_LIST), "utf8")), []);
  } finally { await done(); }
});

test("keepPartial: an upload that can't be finished is published on request; without keepPartial it is only removed", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const { uploadId } = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("kept"), 0, uploadId), camera);
    await assert.rejects(rpc.finishUpload({ uploadId, expectedBytes: 99 }, camera), { code: "SIZE_MISMATCH" });
    assert.deepEqual(await rpc.abortUpload({ uploadId, keep: true }, camera), { aborted: true });
    assert.equal(await readFile((await rpc.recoverUploads({}, camera)).files[0].filePath, "utf8"), "kept");
    const plain = await rpc.beginUpload({ filePath: "~/Videos/Camera/plain.webm" }, camera);
    await rpc.appendUpload(piece(Buffer.from("x"), 0, plain.uploadId), camera);
    await rpc.abortUpload({ uploadId: plain.uploadId, keep: true }, camera);
    assert.deepEqual(await videos(home), ["Video.webm"]);
  } finally { await done(); }
});

test("keepPartial: a folder renamed during the recording keeps it, and one that is not there now is waited for", async () => {
  const { home, rpc, done } = await fixture(heldTimers);
  try {
    const folder = path.join(home, "Videos/Camera"), renamed = path.join(home, "Videos/Trip");
    const { uploadId } = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("on the way"), 0, uploadId), camera);
    await rename(folder, renamed);
    await idleTimePasses(rpc);
    const { files } = await rpc.recoverUploads({}, camera);
    assert.deepEqual(files.map(({ filePath }) => filePath), [path.join(renamed, "Video.webm")]);
    assert.equal(await readFile(path.join(renamed, "Video.webm"), "utf8"), "on the way");

    const finished = await rpc.beginUpload(recording(), camera);
    await rpc.appendUpload(piece(Buffer.from("x"), 0, finished.uploadId), camera);
    await rename(folder, path.join(home, "Videos/Later"));
    assert.equal((await rpc.finishUpload({ uploadId: finished.uploadId }, camera)).filePath, path.join(home, "Videos/Later/Video.webm"), "the answer names the folder as it is called now");

    const cut = await rpc.beginUpload(recording({ filePath: "~/Videos/Drive/Video.webm" }), camera);
    await rpc.appendUpload(piece(Buffer.from("on a drive"), 0, cut.uploadId), camera);
    await serverEnds(rpc);
    rpc.uploadSessions = new UploadSessions(); // the next session server
    await rename(path.join(home, "Videos/Drive"), path.join(home, "away"));
    assert.deepEqual(await rpc.recoverUploads({}, camera), { files: [] });
    await rename(path.join(home, "away"), path.join(home, "Videos/Drive"));
    assert.deepEqual((await rpc.recoverUploads({}, camera)).files.map(({ filePath }) => path.basename(filePath)), ["Video.webm"]);
  } finally { await done(); }
});

test("the list of kept uploads can name nothing but an upload's own file, inside the home folder", async () => {
  const { home, rpc, done } = await fixture();
  try {
    await mkdir(path.join(home, ".local/state/appmage"), { recursive: true });
    await writeFile(path.join(home, "secret"), "x");
    const id = "00000000-0000-4000-8000-000000000001";
    await writeFile(path.join(home, KEPT_LIST), JSON.stringify([{ id, appId: "org.appmage.Camera", temporary: path.join(home, "secret"), filePath: path.join(home, "public.webm") },
      { id, appId: "org.appmage.Camera", temporary: `/tmp/.appmage-upload-${id}.part`, filePath: path.join(home, "b.webm") }, null]));
    assert.deepEqual(await rpc.recoverUploads({}, camera), { files: [] });
    assert.deepEqual((await readdir(home)).sort(), [".local", "secret"]);
  } finally { await done(); }
});

test("an app's whole-file save of a picture far above 8 MB reaches the disk through the real service, and replaces the old one", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const target = path.join(home, "large.png"), bytes = Buffer.alloc(ONE_WRITE_BYTES * 3 + 5).map((_, i) => i * 7 + (i >> 11));
    await writeFile(target, "old");
    const call = (method, params) => rpc[method.split(".")[1]](params, { identity: { appId: "org.appmage.Photos" } });
    await writeWholeFile({ rpc: call, filePath: target, bytes });
    assert.ok((await readFile(target)).equals(bytes));
    assert.deepEqual(await readdir(home), ["large.png"]);
  } finally { await done(); }
});

test("the checksum of a file above 32 MB is read when asked for, and refused otherwise", async () => {
  const { home, rpc, done } = await fixture();
  try {
    const bytes = Buffer.alloc(33 * MiB, 7);
    await writeFile(path.join(home, "large.png"), bytes);
    await assert.rejects(rpc.getFileDigest({ filePath: "~/large.png" }), { code: "FILE_DIGEST_UNAVAILABLE" });
    assert.deepEqual(await rpc.getFileDigest({ filePath: "~/large.png", large: true }), { sha256: sha(bytes), size: bytes.length });
  } finally { await done(); }
});

test("Where nobody may change a file's permissions, it is saved all the same and stays the tighter one; another fault still fails the save", async (t) => {
  const { home, rpc, done } = await fixture();
  t.after(done);
  const file = path.join(home, "shared.bin"), umask = process.umask(0o077);
  t.after(() => process.umask(umask));
  await writeFile(file, "old");
  await chmod(file, 0o644);
  const probe = await open(file), handles = Object.getPrototypeOf(probe);
  await probe.close();
  let code = "EPERM";
  t.mock.method(handles, "chmod", async () => { throw Object.assign(new Error("no"), { code }); });
  const verified = (text) => rpc.writeFileVerified({ filePath: file, contentBase64: Buffer.from(text).toString("base64"), expectedSha256: sha(Buffer.from(text)) });
  const upload = async (text) => {
    const bytes = Buffer.from(text), { uploadId } = await rpc.beginUpload({ filePath: file, createOnly: false }, camera);
    await rpc.appendUpload(piece(bytes, 0, uploadId), camera);
    await rpc.finishUpload({ uploadId, expectedBytes: bytes.length, expectedSha256: sha(bytes) }, camera);
  };
  for (const [save, text] of [[verified, "small"], [upload, "large"]]) {
    await chmod(file, 0o644);
    code = "EPERM";
    await save(text);
    assert.deepEqual([await readFile(file, "utf8"), (await stat(file)).mode & 0o777], [text, 0o600]);
    await chmod(file, 0o644);
    code = "EIO";
    await assert.rejects(save("lost"));
    assert.equal(await readFile(file, "utf8"), text);
    assert.deepEqual(await readdir(home), ["shared.bin"], "nothing is left behind");
  }
});
