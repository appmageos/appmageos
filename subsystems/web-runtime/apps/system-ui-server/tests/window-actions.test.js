// An app's window is acted on by naming the app, and the result is confirmed.
// 2026-12-05 baseline: "minimize the files window" ran ui arrange, nothing changed, and the
// Assistant said "I've minimized the files window for you."
import test from "node:test";
import assert from "node:assert/strict";
import { findAppWindow, windowAction } from "../src/server/desktop/WindowActions.js";

const files = { id: "w1", appId: "org.appmage.Files", title: "Files", active: true, minimized: false, maximized: false };
const editor = { id: "w2", appId: "org.appmage.TextEditor", title: "Text Editor", active: false, minimized: false, maximized: false };

function fakeCompositor(windows, { ignore = false } = {}) {
  const calls = [];
  return {
    calls,
    listWindows: async () => windows.map((w) => ({ ...w })),
    performWindowAction: async ({ id, action }) => {
      calls.push(action);
      if (ignore) return { ok: true };
      const w = windows.find((x) => x.id === id);
      if (action === "minimize") w.minimized = true;
      if (action === "unminimize") w.minimized = false;
      if (action === "maximize") w.maximized = true;
      if (action === "unmaximize") w.maximized = false;
      if (action === "activate") { for (const x of windows) x.active = false; w.active = true; w.minimized = false; }
      if (action === "close") windows.splice(windows.indexOf(w), 1);
      return { ok: true };
    },
  };
}
const fast = { settleMs: 300, pollMs: 50, sleep: async () => {} };

test("the window is found from what a person calls the app", () => {
  const all = [files, editor];
  assert.equal(findAppWindow(all, "files").id, "w1");
  assert.equal(findAppWindow(all, "Text Editor").id, "w2");
  assert.equal(findAppWindow(all, "texteditor").id, "w2");
  assert.equal(findAppWindow(all, "org.appmage.Files").id, "w1");
  assert.equal(findAppWindow(all, "calculator"), null);
});

test("each action is confirmed against the windows afterwards", async () => {
  for (const [action, check] of [
    ["minimize", (o) => o.minimized === true],
    ["maximize", (o) => o.maximized === true],
    ["close", (o) => o.open === false],
  ]) {
    const out = await windowAction(fakeCompositor([{ ...files }, { ...editor }]), { app: "files", action }, fast);
    assert.equal(out.verified, true, action);
    assert.ok(check(out.observed), action);
  }
  const focus = await windowAction(fakeCompositor([{ ...files }, { ...editor }]), { app: "text editor", action: "focus" }, fast);
  assert.equal(focus.observed.active, true);
  const restore = await windowAction(fakeCompositor([{ ...files, minimized: true, maximized: true }]), { app: "files", action: "restore" }, fast);
  assert.deepEqual([restore.verified, restore.observed.minimized, restore.observed.maximized], [true, false, false]);
});

test("when nothing changes, it says so: not verified, never ok", async () => {
  const out = await windowAction(fakeCompositor([{ ...files }], { ignore: true }), { app: "files", action: "minimize" }, fast);
  assert.equal(out.ok, false);
  assert.equal(out.verified, false);
  assert.equal(out.code, "NOT_CONFIRMED");
});

test("no window for the app, or an unknown action: a clear error", async () => {
  assert.equal((await windowAction(fakeCompositor([{ ...files }]), { app: "calculator", action: "close" }, fast)).code, "NO_WINDOW");
  assert.equal((await windowAction(fakeCompositor([{ ...files }]), { app: "files", action: "explode" }, fast)).code, "UNKNOWN_ACTION");
});

test("already in that state: verified without acting", async () => {
  const compositor = fakeCompositor([{ ...files, maximized: true }]);
  const out = await windowAction(compositor, { app: "files", action: "maximize" }, fast);
  assert.deepEqual([out.verified, out.changed, compositor.calls.length], [true, false, 0]);
});

test("The action is locked to the native window that was found, and a replaced window is refused", async () => {
  const sent = [];
  const compositor = {
    listWindows: async () => [{ ...files, nativeIncarnation: "inc-1", minimized: sent.length > 0 }],
    performWindowAction: async (request) => { sent.push(request); return { ok: true }; },
  };
  const out = await windowAction(compositor, { app: "files", action: "minimize" }, fast);
  assert.equal(out.verified, true);
  assert.deepEqual(sent, [{ id: "w1", action: "minimize", expectedIncarnation: "inc-1" }]);

  const stale = {
    listWindows: async () => [{ ...files, nativeIncarnation: "inc-old" }],
    performWindowAction: async () => { throw Object.assign(new Error("Compositor action failed: STALE_TARGET"), { code: "STALE_TARGET" }); },
  };
  const refused = await windowAction(stale, { app: "files", action: "close" }, fast);
  assert.deepEqual([refused.ok, refused.verified, refused.code], [false, false, "STALE_TARGET"]);
});
