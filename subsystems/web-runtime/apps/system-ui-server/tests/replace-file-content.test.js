// A failed save leaves the old file whole (FileManagerRpc.writeFile).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { replaceFileContent } from "../src/server/helpers/replace-file-content.js";
import FileManagerRpc from "../src/server/rpc/FileManagerRpc.js.transpiled.mjs";

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "replace-"));
const read = (file) => fs.readFileSync(file, "utf8");

test("the file is replaced whole, with its mode, and nothing is left beside it", async () => {
  const d = dir(); const file = path.join(d, "a.txt");
  fs.writeFileSync(file, "old"); fs.chmodSync(file, 0o640);
  const inode = fs.statSync(file).ino;
  await replaceFileContent(file, "new ñ");
  assert.equal(read(file), "new ñ");
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.notEqual(fs.statSync(file).ino, inode, "written beside it, then swapped in");
  assert.deepEqual(fs.readdirSync(d), ["a.txt"]);
});

test("FileManagerRpc.writeFile keeps the old file when the write fails part way", async () => {
  const d = dir(); const file = path.join(d, "a.txt");
  fs.writeFileSync(file, "the old text");
  const rpc = Object.assign(Object.create(FileManagerRpc.prototype), { getServices: async () => ({ user: {} }), resolvePathSecurely: (_u, p) => p });
  // The file size limit stands in for a full disk: the kernel refuses the write part way.
  const script = `process.on("SIGXFSZ", () => {});
    const { replaceFileContent } = await import(${JSON.stringify(new URL("../src/server/helpers/replace-file-content.js", import.meta.url).href)});
    try { await replaceFileContent(${JSON.stringify(file)}, "x".repeat(4 << 20)); process.exit(3); } catch (error) { process.exit(error.code ? 0 : 4); }`;
  execFileSync("bash", ["-c", `ulimit -f 1024; exec "$0" --import ./tests/test-env.js --input-type=module -e "$1"`, process.execPath, script], { cwd: new URL("..", import.meta.url).pathname, stdio: "pipe" });
  assert.equal(read(file), "the old text");
  assert.deepEqual(fs.readdirSync(d), ["a.txt"]);
  const inode = fs.statSync(file).ino;
  await rpc.writeFile({ filePath: file, content: "saved" });
  assert.equal(read(file), "saved");
  assert.notEqual(fs.statSync(file).ino, inode, "the RPC goes through the same replacement");
});

test("links are followed, hard links stay one file, a new file gets the usual mode, a missing folder is an error", async () => {
  const d = dir();
  fs.writeFileSync(path.join(d, "real"), "old"); fs.symlinkSync("real", path.join(d, "link"));
  await replaceFileContent(path.join(d, "link"), "via link");
  assert.equal(read(path.join(d, "real")), "via link");
  assert.ok(fs.lstatSync(path.join(d, "link")).isSymbolicLink());
  fs.linkSync(path.join(d, "real"), path.join(d, "hard"));
  await replaceFileContent(path.join(d, "hard"), "both");
  assert.equal(read(path.join(d, "real")), "both");
  await replaceFileContent(path.join(d, "fresh"), "AAH+", "base64");
  assert.deepEqual([...fs.readFileSync(path.join(d, "fresh"))], [0, 1, 254]);
  assert.equal(fs.statSync(path.join(d, "fresh")).mode & 0o777, 0o666 & ~process.umask());
  await assert.rejects(replaceFileContent(path.join(d, "gone/x"), "x"), { code: "ENOENT" });
  assert.equal(fs.existsSync(path.join(d, "gone")), false);
});

test("a read-only file is refused; a writable file in a folder that takes no new files is still saved", { skip: process.getuid() === 0 }, async () => {
  const d = dir(); const file = path.join(d, "a.txt");
  fs.writeFileSync(file, "old"); fs.chmodSync(file, 0o444);
  await assert.rejects(replaceFileContent(file, "new"), { code: "EACCES" });
  assert.equal(read(file), "old");
  fs.chmodSync(file, 0o644); fs.chmodSync(d, 0o555);
  try { await replaceFileContent(file, "new"); assert.equal(read(file), "new"); } finally { fs.chmodSync(d, 0o755); }
});
