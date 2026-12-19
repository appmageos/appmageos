import test from "node:test";
import assert from "node:assert/strict";
import { bytesToBase64, readHttpFile, readNativeFile } from "../src/client/core/DocumentFileReader.js";

test("document reads use the local HTTP file stream without an RPC payload", async () => {
  const calls = [];
  const fetchImpl = async url => {
    calls.push(url);
    return { ok: true, async text() { return "large document"; } };
  };
  assert.equal(await readHttpFile("/home/appmage/shell-desktop.log", "utf8", fetchImpl), "large document");
  assert.deepEqual(calls, ["/api/files/stream?path=%2Fhome%2Fappmage%2Fshell-desktop.log"]);
});

test("native document reads use bounded ranges and always release its handle", async () => {
  const calls = [];
  const nativeFs = {
    async open(filePath, options) {
      calls.push(["open", filePath, options]);
      return { handle: "resource-1", size: 14 };
    },
    async readRange(handle, offset, length) {
      calls.push(["readRange", handle, offset, length]);
      return { bytes: Array.from(new TextEncoder().encode("large document")) };
    },
    async release(handle) { calls.push(["release", handle]); }
  };

  assert.equal(await readNativeFile("/home/appmage/large.txt", "utf8", nativeFs), "large document");
  assert.deepEqual(calls, [
    ["open", "/home/appmage/large.txt", { writable: false }],
    ["readRange", "resource-1", 0, 14],
    ["release", "resource-1"]
  ]);
});

test("binary native reads preserve bytes as base64", async () => {
  const nativeFs = {
    async open() { return { handle: "binary", size: 4 }; },
    async readRange() { return { bytes: [0, 1, 254, 255] }; },
    async release() {}
  };
  assert.equal(await readNativeFile("/home/appmage/image.png", "base64", nativeFs), "AAH+/w==");
  assert.equal(bytesToBase64(Uint8Array.from([65, 66, 67])), "QUJD");
});

test("missing native bridge returns null so callers can use RPC fallback", async () => {
  assert.equal(await readNativeFile("/tmp/a", "utf8", null), null);
});
