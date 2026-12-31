// Dropped files are attached by path, never uploaded. The old code read File.path, which
// WebKitGTK does not have, so a drop inserted only the bare file name.
import test from "node:test";
import assert from "node:assert/strict";
import { droppedFilePaths } from "../../system-ui-server/src/client/core/droppedFilePaths.js";

const transfer = (data) => ({ getData: (type) => data[type] || "", files: [{ name: "report final.pdf" }] });

test("Files app drag: the exact JSON path list wins", () => {
  assert.deepEqual(droppedFilePaths(transfer({
    "application/x-appmage-file-list": JSON.stringify(["/home/k/Docs/report final.pdf", "/home/k/a.txt"]),
    "text/uri-list": "file:///home/k/Docs/report final.pdf",
  })), ["/home/k/Docs/report final.pdf", "/home/k/a.txt"]);
});

test("desktop drag: encoded file:// URIs are decoded to real paths", () => {
  assert.deepEqual(droppedFilePaths(transfer({ "text/uri-list": "file:///home/k/Desktop/my%20notes.md\r\n# comment\r\nhttps://example.com/x" })),
    ["/home/k/Desktop/my notes.md"]);
});

test("a drop with no path (e.g. from a web page) gives nothing to attach", () => {
  assert.deepEqual(droppedFilePaths(transfer({})), []);
});
