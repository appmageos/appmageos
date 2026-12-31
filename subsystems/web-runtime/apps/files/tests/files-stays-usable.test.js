// Spec: app-spec.md "A failure never covers a working window".
import test from "node:test";
import assert from "node:assert/strict";
import { filesComponent } from "./helpers/files-component-fixture.js";

function page() {
  const listeners = new Map();
  return { listeners, innerWidth: 1200, addEventListener: (type, run) => listeners.set(type, run), removeEventListener: (type, run) => { if (listeners.get(type) === run) listeners.delete(type); } };
}

test("Files that works is not covered by an unhandled error or rejection", () => {
  const ownerWindow = page(), covered = [];
  const files = filesComponent({ ownerWindow });
  files.rpc = async () => ({});
  files.showCrashScreen = (message) => covered.push(message);
  files._started = true;
  ownerWindow.listeners.get("unhandledrejection")({ reason: new Error("refused") });
  ownerWindow.listeners.get("error")({ message: "a late error" });
  assert.deepEqual(covered, []);
  files._started = false;
  Object.defineProperty(files.model, "ready", { configurable: true, value: true });   // its parts exist, no folder is listed yet
  ownerWindow.listeners.get("unhandledrejection")({ reason: new Error("did not start") });
  assert.equal(covered.length, 1);
  files.destroy();
});

test("a start that fails is shown in the window", async () => {
  const files = filesComponent();
  let covered = 0;
  Object.assign(files, { showCrashScreen: () => { covered += 1; }, createShell() { throw new Error("no shell"); }, log: { error() {}, warn() {}, info() {}, debug() {} } });
  await assert.rejects(files.initialize(), /no shell/u);
  assert.equal(covered, 1);
  assert.notEqual(files._started, true);
  files.destroy();
});

test("a folder that can't be listed says so in the person's language, without the raw error", async () => {
  const files = filesComponent();
  const shown = [];
  Object.assign(files, { t: (text) => `[${text}]`, log: { error() {}, warn() {}, info() {}, debug() {} }, breadcrumbs: { setPath() {} }, sidebar: { setActivePath() {} }, statusBar: { setStats() {} },
    browser: { renderError: (text) => shown.push(text) }, handleSelectionChanged() {}, rpc: async () => { throw new Error("EACCES: permission denied, scandir '/root'"); } });
  assert.equal((await files.updateWorkspace()).phase, "failed");
  assert.deepEqual(shown, ["[The folder could not be opened.]"]);
  Object.assign(files, { breadcrumbs: null, sidebar: null, statusBar: null, browser: null });
  files.destroy();
});

test("what a person chose in Files and that failed is told to them; a cancelled or overtaken one is not", async () => {
  const files = filesComponent();
  const told = [];
  Object.assign(files, { t: (text) => text, log: { error() {}, warn() {}, info() {}, debug() {} }, appClient: { notifier: { toast: (text, { type }) => told.push([type, text]) } } });
  const failing = (code) => { files.execute = async () => { throw Object.assign(new Error("raw words"), { code }); }; };
  for (const code of ["CANCELLED", "STALE_TARGET"]) { failing(code); assert.equal(await files.run("files.refresh"), null); }
  assert.deepEqual(told, []);
  failing("TARGET_NOT_FOUND");
  await files.run("files.navigate", { path: "/gone" });
  await files.run("files.sort.set", { by: "name" });
  assert.deepEqual(told, [["error", "The folder could not be opened."], ["error", "The operation failed"]]);
  told.length = 0;
  files.navigateHistory(-1);
  await new Promise(setImmediate);
  assert.deepEqual(told, [], "nothing to go back to is no failure");
  files.destroy();
});

test("nothing is above the top folder: Up is off there and Backspace does nothing", async () => {
  const files = filesComponent();
  const ran = [], keys = new Map();
  Object.assign(files, { t: (text) => text, log: { error() {}, warn() {}, info() {}, debug() {} }, breadcrumbs: { setPath() {} }, sidebar: { setActivePath() {} }, statusBar: { setStats() {} }, upBtn: { disabled: false },
    browser: { setItems() {}, restoreSelection() {} }, handleSelectionChanged() {}, refreshSpace() {}, rpc: async () => ({ files: [] }), run: async (id, input) => { ran.push([id, input]); },
    registerHotkey: (id, _keys, _label, run) => keys.set(id, run) });
  files.registerHotkeys();
  files.currentPath = "/";
  await files.updateWorkspace();
  assert.equal(files.upBtn.disabled, true);
  keys.get("go-parent")();
  assert.deepEqual(ran, []);
  files.currentPath = "/home";
  await files.updateWorkspace();
  assert.equal(files.upBtn.disabled, false);
  keys.get("go-parent")();
  assert.deepEqual(ran, [["files.history.go", { direction: "up" }]]);
  Object.assign(files, { breadcrumbs: null, sidebar: null, statusBar: null, browser: null });
  files.destroy();
});
