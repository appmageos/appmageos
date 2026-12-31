// Copied files are on the system clipboard; what the page remembers is only for drawing.
import test from "node:test";
import assert from "node:assert/strict";
import { copiedFiles, copyFiles, filesForMenu, seenFiles } from "../src/client/core/copiedFiles.js";

const store = new Map();
globalThis.localStorage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };

/** A clipboard that takes a moment to change. */
function clipboard() {
  let held = { ok: true, kind: "files", paths: ["/old"], cut: false };
  return { set: (value) => { held = value; }, rpc: async (method, params) => {
    if (method === "ClipboardRpc.read") return held;
    await new Promise((resolve) => setTimeout(resolve, 20));
    held = { ok: true, kind: "files", paths: params.filePaths, cut: params.cut };
    return { ok: true };
  } };
}

test("a paste right after a copy gets the new files, never those copied before", async () => {
  const { rpc } = clipboard();
  void copyFiles(rpc, ["/new", "/new2"], true);
  assert.deepEqual(seenFiles(), { paths: ["/new", "/new2"], move: true }, "drawn at once");
  assert.deepEqual(await copiedFiles(rpc), { paths: ["/new", "/new2"], move: true });
});

test("a menu shows what another program copied, and does not wait for a clipboard that is slow or fails", async () => {
  const { rpc, set } = clipboard();
  set({ ok: true, kind: "files", paths: ["/from/another"], cut: false });
  assert.deepEqual(await filesForMenu(rpc), { paths: ["/from/another"], move: false });
  assert.deepEqual(await filesForMenu(() => new Promise(() => {})), { paths: ["/from/another"], move: false });
  assert.deepEqual(await filesForMenu(async () => { throw new Error("no"); }), { paths: ["/from/another"], move: false });
  set({ ok: true, kind: "text", paths: [], cut: false });
  assert.equal(await filesForMenu(rpc), null);
  assert.equal(seenFiles(), null);
});
