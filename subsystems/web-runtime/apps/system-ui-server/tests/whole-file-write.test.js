// Finished bytes reach the disk whole, whatever their size, or the file stays as it was.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { askIfChangedOnDisk, writeWholeFile, fileStamp, sameFile, ONE_WRITE_BYTES } from "../src/client/core/WholeFileWrite.js";

const sha = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
function service({ failAt = null, error = Object.assign(new Error("full"), { code: "NO_SPACE" }) } = {}) {
  const calls = [], disk = new Map();
  let upload = null;
  const rpc = async (method, params) => {
    calls.push(method.split(".")[1]);
    if (failAt === calls.at(-1)) throw error;
    switch (calls.at(-1)) {
      case "writeFileVerified": { const b = Buffer.from(params.contentBase64, "base64"); assert.equal(sha(b), params.expectedSha256); disk.set(params.filePath, b); return { success: true, sha256: sha(b), bytes: b.length }; }
      case "beginUpload": upload = { ...params, parts: [] }; return { uploadId: "u", chunkMaxBytes: 4 * 1024 * 1024 };
      case "appendUpload": { const b = Buffer.from(params.contentBase64, "base64"); assert.equal(params.index, upload.parts.length); assert.equal(sha(b), params.chunkSha256); upload.parts.push(b); return {}; }
      case "finishUpload": { const b = Buffer.concat(upload.parts); assert.equal(sha(b), params.expectedSha256); disk.set(upload.filePath, b); return { success: true, sha256: sha(b), bytes: b.length }; }
      default: return {};
    }
  };
  return { rpc, calls, disk };
}

test("a small file goes in one verified write, a large one in pieces; both arrive byte for byte", async () => {
  for (const size of [10, ONE_WRITE_BYTES, ONE_WRITE_BYTES + 1, ONE_WRITE_BYTES * 2 + 12345]) {
    const { rpc, calls, disk } = service();
    const bytes = new Uint8Array(size).map((_, i) => i * 31 + (i >> 9));
    const result = await writeWholeFile({ rpc, filePath: "/f", bytes });
    assert.equal(result.bytes, size);
    assert.equal(Buffer.compare(disk.get("/f"), Buffer.from(bytes)), 0);
    assert.equal(calls.includes("beginUpload"), size > ONE_WRITE_BYTES);
  }
});

for (const failAt of ["appendUpload", "finishUpload"]) test(`a disk that fills up at ${failAt} publishes nothing and cleans up`, async () => {
  const { rpc, calls, disk } = service({ failAt });
  await assert.rejects(writeWholeFile({ rpc, filePath: "/f", bytes: new Uint8Array(ONE_WRITE_BYTES + 1) }), { code: "NO_SPACE" });
  assert.equal(disk.size, 0);
  assert.equal(calls.at(-1), "abortUpload");
});

test("a place that takes no pieces gets 9 MB in one write; more is refused, not cut", async () => {
  const { rpc, disk } = service({ failAt: "beginUpload", error: Object.assign(new Error("outside"), { code: "PATH_OUTSIDE_HOME" }) });
  const usb = async (method, params) => {
    if (method === "FileManagerRpc.writeFile") { disk.set(params.filePath, Buffer.from(params.content, "base64")); return { success: true }; }
    if (method === "FileManagerRpc.getFileDigest") { const b = disk.get(params.filePath); return { sha256: sha(b), size: b.length }; }
    return rpc(method, params);
  };
  await writeWholeFile({ rpc: usb, filePath: "/media/usb/f.png", bytes: new Uint8Array(ONE_WRITE_BYTES + 1000) });
  assert.equal(disk.get("/media/usb/f.png").length, ONE_WRITE_BYTES + 1000);
  disk.clear();
  await assert.rejects(writeWholeFile({ rpc: usb, filePath: "/media/usb/f.png", bytes: new Uint8Array(12 * 1024 * 1024) }), { code: "OUTSIDE_HOME_TOO_LARGE" });
  assert.equal(disk.size, 0);
});

test("an unconfirmed write is a failure", async () => {
  await assert.rejects(writeWholeFile({ rpc: async () => ({ success: true, sha256: "sha256:0", bytes: 1 }), filePath: "/f", bytes: new Uint8Array(1) }), { code: "DURABLE_VERIFY_FAILED" });
});

test("a file another window changed is told apart from one that is gone or unreadable", async () => {
  const a = await fileStamp(async () => ({ sha256: "sha256:a" }), "/f");
  const b = await fileStamp(async () => ({ sha256: "sha256:b" }), "/f");
  const gone = await fileStamp(async () => { throw Object.assign(new Error("no"), { code: "ENOENT" }); }, "/f");
  const unknown = await fileStamp(async () => { throw new Error("too large"); }, "/f");
  assert.deepEqual([sameFile(a, a), sameFile(a, b), sameFile(a, gone), sameFile(a, unknown), sameFile(null, a)], [true, false, true, true, true]);
  assert.deepEqual([gone, unknown], [{ missing: true }, null]);
});

test("a save asks when the file can't be checked, instead of replacing it without a word", async () => {
  const asked = [], sent = [];
  const app = (digest) => ({ t: (text) => text, showDialog: async (_type, words) => { asked.push(words); return "save-as"; }, rpc: async (_method, params) => { sent.push(params); return digest(); } });
  const ask = (digest, more = {}) => askIfChangedOnDisk(app(digest), { filePath: "/f", title: "f", stamp: { sha256: "sha256:a" }, ...more });
  const failing = (code) => () => { throw Object.assign(new Error(code), { code }); };
  assert.equal(await ask(() => ({ sha256: "sha256:a" })), "write");
  assert.equal(sent[0].large, true, "files above 32 MB are checked too");
  assert.equal(await ask(failing("ENOENT")), "write");
  assert.equal(asked.length, 0);
  assert.equal(await ask(failing("FILE_DIGEST_UNAVAILABLE")), "save-as");
  assert.match(asked[0], /could not be checked/u);
  assert.equal(await ask(failing("FILE_CHANGED")), "save-as");
  assert.match(asked[1], /was changed by another window/u);
  for (const code of ["FILE_DIGEST_UNAVAILABLE", "FILE_CHANGED"]) await assert.rejects(ask(failing(code), { interactive: false }), { code: "FILE_CHANGED" });
  assert.equal(await ask(failing("EACCES"), { stamp: null }), "write", "nothing is known of a file that was never opened");
});
