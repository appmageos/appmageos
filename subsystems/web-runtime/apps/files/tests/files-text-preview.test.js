// Files showed "No preview available for this file type" for a .log (2026-12-17): the preview decided "text"
// from a hand list of extensions. It now asks the shared type table and its MIME parents (anything that is a kind
// of text/plain), and reads only the first 256 KB, so a large log previews as fast as a note.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { FilePreviewPanel } from "../src/client/components/FilePreviewPanel.js";

const source = fs.readFileSync(new URL("../src/client/components/FilePreviewPanel.js", import.meta.url), "utf8");

test("text-like files preview as text through the shared MIME lineage, not a hand list", () => {
  assert.ok(source.includes("fileTypes.isTextMime(knownType.mime)"));
  assert.ok(!source.includes('["txt", "json", "js", "ts", "css", "xml", "sh"'), "the hand list of text extensions is gone");
});

function fetchOf(bytes, { range = true } = {}) {
  return async (_url, init) => {
    const wanted = range ? Number(/bytes=0-(\d+)/.exec(init?.headers?.Range || "")?.[1]) + 1 : bytes.length;
    const body = bytes.subarray(0, Math.min(bytes.length, wanted));
    return new Response(body, { status: range ? 206 : 200, headers: range ? { "content-range": `bytes 0-${body.length - 1}/${bytes.length}` } : { "content-length": String(bytes.length) } });
  };
}

test("a large log previews only its first 256 KB, with or without range support; binary bytes are refused", async () => {
  const panel = Object.create(FilePreviewPanel.prototype);
  const big = new TextEncoder().encode("line of a log\n".repeat(80_000));   // ~1.1 MB
  const saved = globalThis.fetch;
  try {
    for (const range of [true, false]) {
      globalThis.fetch = fetchOf(big, { range });
      const head = await panel.readTextHead("/home/k/shell-desktop.log", FilePreviewPanel.TEXT_PREVIEW_BYTES);
      assert.equal(head.binary, false);
      assert.equal(head.truncated, true, `range=${range}`);
      assert.ok(head.text.length <= FilePreviewPanel.TEXT_PREVIEW_BYTES && head.text.startsWith("line of a log"));
    }
    globalThis.fetch = fetchOf(new TextEncoder().encode("short\n"));
    assert.deepEqual(await panel.readTextHead("/home/k/a.log", FilePreviewPanel.TEXT_PREVIEW_BYTES), { text: "short\n", binary: false, truncated: false });
    globalThis.fetch = fetchOf(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]));
    assert.equal((await panel.readTextHead("/home/k/a.out", FilePreviewPanel.TEXT_PREVIEW_BYTES)).binary, true);
  } finally {
    globalThis.fetch = saved;
  }
});
