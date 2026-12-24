// The whole way of an answer to "Save changes?": the button in the overlay's dialog
// (OsUnifiedDialog), the session's result event, the page's AppMageDialog script (bridge.rs) and the
// window's guard. The script turns Cancel and Escape alike into null, and a page that compared with
// "cancel" closed the window and lost the text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dialog } from "./helpers/dialog-fixture.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";

const rust = await readFile(new URL("../../../shell/src/bridge.rs", import.meta.url), "utf8");
const SCRIPT = rust.slice(rust.indexOf("window.AppMageDialog = window.AppMageDialog ||")).split('"#')[0];

/** A page with one unsaved tab and the real dialog script; `press(dialog, send)` plays the person. */
async function closing(t, press, { write = async () => {} } = {}) {
  const old = Object.fromEntries(["window", "document", "location"].map((key) => [key, globalThis[key]]));
  t.after(() => Object.assign(globalThis, old));
  const listeners = new Set();
  const opened = [];
  const send = (result) => { for (const listener of [...listeners]) listener(result); };
  const socket = { on: (_topic, fn) => listeners.add(fn), off: (_topic, fn) => listeners.delete(fn) };
  const page = { webkit: { messageHandlers: { appmageDialog: { postMessage() {} } } }, __appmageHostsManagedDialogs: true,
    translationManager: { t: (key) => key }, matchMedia: () => ({ matches: false }), getComputedStyle: () => ({ getPropertyValue: () => "", colorScheme: "dark" }) };
  const doc = { documentElement: { dataset: {}, dir: "ltr", classList: { contains: () => false }, getAttribute: () => null }, body: {}, dir: "ltr", querySelector: () => null, getElementById: () => null };
  page.appClient = { rpcClient: { socket, call: async (_method, request) => {
    opened.push(request);
    setImmediate(() => {
      const view = dialog(t, request.props);
      const answer = (extra) => send({ requestId: request.requestId, generation: 1, reason: "action", ...extra });
      press({ view, request, send: answer, raw: send, finish: () => answer(view.finished.at(-1)) });
    });
    return { generation: 1 };
  } } };
  // The timers of the script (5 minutes) must not hold the test open.
  const later = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref(); return timer; };
  new Function("window", "document", "location", "getComputedStyle", "setTimeout", SCRIPT)(page, doc, { search: "" }, page.getComputedStyle, later);
  globalThis.window = page;
  const tab = { id: "a", title: "notes.txt", path: "/h/notes.txt", content: "unsaved text", originalContent: "", dirty: true };
  const app = Object.assign(Object.create(OsAppShellBase.prototype), {
    config: { documentMode: true, title: "Text Editor" }, documentTabs: [tab], tabs: [], activeTabId: "a", _renderingTabId: "a", t: (key, vars) => String(key).replace(/\{(\w+)\}/g, (_m, name) => vars?.[name] ?? ""),
    _log: { error() {}, warn() {}, info() {}, debug() {} }, emit() {}, setTabs() {}, setWindowTitle() {}, scheduleSaveTabsState() {}, flushActiveEditorToTab() {}, _renderTabStrip() {}, _alert: async () => {},
    rpc: async (method) => (method === "FileManagerRpc.writeFile" ? write() : {}),
  });
  const mayClose = await app.handleAppRequestClose();
  return { mayClose, tab, opened };
}

const KEEP = {
  "Cancel": ({ view, finish }) => { view.byAction("cancel").click(); finish(); },
  "Escape": ({ view, finish }) => { view.key("Escape"); finish(); },
  "a dialog closed without an answer": ({ send }) => send({ reason: "dismissed" }),
  "an empty answer": ({ send }) => send({ action: "" }),
  "an answer nobody knows": ({ send }) => send({ action: "confirm", payload: null }),
  "a late answer to an older question": ({ raw, send }) => { raw({ requestId: "dialog-old", generation: 1, reason: "action", action: "discard", payload: { value: "discard" } }); send({ action: "cancel" }); },
};
for (const [name, press] of Object.entries(KEEP)) test(`${name}: the window and its text stay`, async (t) => {
  const { mayClose, tab, opened } = await closing(t, press);
  assert.equal(opened.length, 1, "the person was asked");
  assert.equal(mayClose, false);
  assert.deepEqual([tab.dirty, tab.content], [true, "unsaved text"]);
});

test("Don't Save closes, Save closes once it is written, and a Save that fails keeps the window", async (t) => {
  const press = (id) => ({ view, finish }) => { view.byAction(id).click(); finish(); };
  assert.equal((await closing(t, press("discard"))).mayClose, true);
  const saved = await closing(t, press("save"));
  assert.deepEqual([saved.mayClose, saved.tab.dirty], [true, false]);
  const failed = await closing(t, press("save"), { write: async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } });
  assert.deepEqual([failed.mayClose, failed.tab.dirty, failed.tab.content], [false, true, "unsaved text"]);
});
