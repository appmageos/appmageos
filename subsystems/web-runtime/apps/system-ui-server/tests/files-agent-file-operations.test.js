import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile, stat, symlink, mkdir, chmod } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";

test("Files create RPCs accept one bounded basename but reject traversal and option-independent path separators", () => {
  new FileManagerRpc({}, {});
  const methods = getRpcMethods(FileManagerRpc);
  for (const method of ["createDirectory", "createFile"]) {
    const schema = methods.get(method).schema;
    for (const name of ["notes", ".hidden", "équipe.txt"]) {
      assert.equal(schema.safeParse({ parentPath: "/home/user", name }).success, true);
    }
    for (const name of ["", ".", "..", "../escape", "sub/file", "/etc/passwd", "line\nname", "é".repeat(130)]) {
      assert.equal(schema.safeParse({ parentPath: "/home/user", name }).success, false, `${method} admitted ${JSON.stringify(name)}`);
    }
  }
});

test("Files creation never overwrites an existing entry and verified file write has separate digest readback", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-files-agent-"));
  try {
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home: directory }, fileManager: { findArchiveSegment: () => null } });
    const existing = path.join(directory, "existing.txt");
    await writeFile(existing, "keep me");
    await assert.rejects(rpc.createFile({ parentPath: directory, name: "existing.txt" }), /already exists/);
    assert.equal(await readFile(existing, "utf8"), "keep me");
    const created = await rpc.createDirectory({ parentPath: directory, name: "project" });
    assert.equal(created.path, path.join(directory, "project"));
    await assert.rejects(rpc.createDirectory({ parentPath: directory, name: "project" }), /already exists/);
    assert.equal((await stat(created.path)).isDirectory(), true);
    const filePath = path.join(created.path, "draft.txt");
    const empty = await rpc.createFile({ parentPath: created.path, name: "draft.txt" });
    assert.equal(empty.path, filePath);
    assert.equal((await stat(filePath)).size, 0);
    assert.deepEqual((await rpc.listDirectory({ directoryPath: created.path })).files.map(item => item.name), ["draft.txt"]);
    const bytes = Buffer.from("Agent-owned project draft\n");
    const expectedSha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    await assert.rejects(rpc.writeFileVerified({ filePath, contentBase64: bytes.toString("base64"), expectedSha256: `sha256:${"0".repeat(64)}` }), { code: "DIGEST_MISMATCH" });
    assert.equal((await readFile(filePath)).length, 0, "a failed digest request did not alter the file");
    const saved = await rpc.writeFileVerified({ filePath, contentBase64: bytes.toString("base64"), expectedSha256 });
    assert.equal(saved.sha256, expectedSha256);
    assert.deepEqual(await rpc.getFileDigest({ filePath }), { sha256: expectedSha256, size: bytes.length });
    assert.deepEqual(await readFile(filePath), bytes);
    const listing = await rpc.listDirectory({ directoryPath: created.path });
    assert.deepEqual(listing.files.map(item => item.name), ["draft.txt"]);
    assert.deepEqual((await readdir(directory)).sort(), ["existing.txt", "project"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verified create-only publication never replaces a competing destination", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-create-only-"));
  try {
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home: directory } });
    const filePath = path.join(directory, "photo.jpg");
    const request = value => {
      const bytes = Buffer.from(value);
      return { filePath, contentBase64: bytes.toString("base64"), expectedSha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, createOnly: true };
    };
    const results = await Promise.allSettled([rpc.writeFileVerified(request("first")), rpc.writeFileVerified(request("second"))]);
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.find(result => result.status === "rejected").reason.code, "FILE_EXISTS");
    const original = await readFile(filePath, "utf8");
    assert.ok(["first", "second"].includes(original));
    await assert.rejects(rpc.writeFileVerified(request("replacement")), { code: "FILE_EXISTS" });
    assert.equal(await readFile(filePath, "utf8"), original);
    assert.deepEqual(await readdir(directory), ["photo.jpg"], "no staged bytes left after success or rejection");
    const alias = path.join(directory, "alias.jpg");
    await symlink(filePath, alias);
    await assert.rejects(rpc.writeFileVerified({ ...request("replacement"), filePath: alias }), { code: "FILE_EXISTS" });
    assert.equal(await readFile(filePath, "utf8"), original, "an existing symlink cannot redirect a create-only write");
    new FileManagerRpc({}, {});
    const schema = getRpcMethods(FileManagerRpc).get("writeFileVerified").schema;
    assert.equal(schema.safeParse(request("schema")).success, true);
    assert.equal(schema.safeParse({ ...request("schema"), createOnly: "true" }).success, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("an empty file is written when the caller's digest says it is empty, and never by mistake", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-empty-file-"));
  try {
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home: directory } });
    const filePath = path.join(directory, "notes"), digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    const schema = (new FileManagerRpc({}, {}), getRpcMethods(FileManagerRpc).get("writeFileVerified").schema);
    const request = { filePath, contentBase64: "", expectedSha256: digest(""), createOnly: true };
    assert.equal(schema.safeParse(request).success, true);
    assert.equal((await rpc.writeFileVerified(request)).bytes, 0);
    assert.equal(await readFile(filePath, "utf8"), "");
    await assert.rejects(rpc.writeFileVerified(request), { code: "FILE_EXISTS" });
    await writeFile(filePath, "kept");
    await assert.rejects(rpc.writeFileVerified({ filePath, contentBase64: "", expectedSha256: digest("content that got lost") }), { code: "DIGEST_MISMATCH" });
    assert.equal(await readFile(filePath, "utf8"), "kept");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Create-only stage failures carry their own typed code, no path, and leave the tree unchanged (late-stage faults are not injected here)", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "appmage-stage-codes-"));
  try {
    const rpc = Object.create(FileManagerRpc.prototype);
    rpc.getServices = async () => ({ user: { home: directory } });
    const bytes = Buffer.from("content");
    const request = filePath => ({ filePath, contentBase64: bytes.toString("base64"), expectedSha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, createOnly: true });
    const safe = (code, publishedFlag = false) => error => error.code === code && (error.published === true) === publishedFlag
      && !error.message.includes(directory) && !/\.appmage-create-/u.test(error.message);
    await writeFile(path.join(directory, "blocker"), "i am a file");
    // a parent-chain component that is a FILE is PARENT_NOT_DIRECTORY, never a destination collision
    await assert.rejects(rpc.writeFileVerified(request(path.join(directory, "blocker", "x.txt"))), safe("PARENT_NOT_DIRECTORY"));
    await assert.rejects(rpc.writeFileVerified(request(path.join(directory, "blocker", "deeper", "x.txt"))), safe("PARENT_NOT_DIRECTORY"));
    // an over-long name is NAME_TOO_LONG with no temporary path in the message
    await assert.rejects(rpc.writeFileVerified(request(path.join(directory, `${"n".repeat(300)}.txt`))), safe("NAME_TOO_LONG"));
    // an existing file / dangling symlink at the destination is FILE_EXISTS
    await symlink(path.join(directory, "nowhere"), path.join(directory, "dangling.txt"));
    await assert.rejects(rpc.writeFileVerified(request(path.join(directory, "dangling.txt"))), safe("FILE_EXISTS"));
    await assert.rejects(rpc.writeFileVerified(request(path.join(directory, "blocker"))), safe("FILE_EXISTS"));
    assert.equal(await readFile(path.join(directory, "blocker"), "utf8"), "i am a file");
    assert.deepEqual((await readdir(directory)).sort(), ["blocker", "dangling.txt"], "failures leave no staged or implicit entry");
    // success is unchanged: 0600 file, an implicit parent is created 0700 and the result shape has no extra flags
    const ok = await rpc.writeFileVerified(request(path.join(directory, "made", "ok.txt")));
    assert.deepEqual(Object.keys(ok).sort(), ["atomic", "bytes", "sha256", "success"]);
    assert.equal((await stat(path.join(directory, "made", "ok.txt"))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(directory, "made"))).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(path.join(directory, "made")), ["ok.txt"]);
    if (process.getuid?.() !== 0) {
      await mkdir(path.join(directory, "ro"));
      await chmod(path.join(directory, "ro"), 0o500);
      await assert.rejects(rpc.writeFileVerified(request(path.join(directory, "ro", "x.txt"))), safe("PARENT_NOT_WRITABLE"));
      await chmod(path.join(directory, "ro"), 0o700);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
