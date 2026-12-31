// Every text field has its right-click menu: what the check in the build refuses, and the terminal's own entries.
// The menu itself runs in WebKit: tests/browser/edit-menu/run.sh.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { editMenuProblems, installProblems, shellMenuProblems } from "../../../../../scripts/check-edit-menu.mjs";

const found = (source) => editMenuProblems(source).length;

test("the check refuses what takes the menu away", () => {
  assert.equal(found('window.addEventListener("contextmenu", (e) => e.preventDefault(), true);'), 1);
  assert.equal(found('document.addEventListener("contextmenu", this.onMenu, { capture: true });'), 1);
  assert.equal(found('this.searchInput.addEventListener("contextmenu", (e) => { e.preventDefault(); });'), 1);
  assert.equal(found('field.addEventListener(EDIT_MENU_EVENT, (e) => { e.preventDefault(); });'), 1);
  assert.equal(found('const root = host.attachShadow({ mode: "closed" }); root.innerHTML = `<input type="password">`;'), 1);
  assert.equal(shellMenuProblems("a/other.rs", "\nfn view() {\n  webview.connect_context_menu(|_, _, _| true);\n}").length, 1);
  assert.equal(installProblems("export class ApplicationClient {}").length, 1);
});

test("the check leaves other menus alone", () => {
  assert.equal(found('row.addEventListener("contextmenu", (e) => { e.preventDefault(); this.menu(e); });'), 0);
  assert.equal(found('document.addEventListener("contextmenu", (e) => e.preventDefault());'), 0);
  assert.equal(found('// own-edit-menu: the engine has its own\nfield.addEventListener(EDIT_MENU_EVENT, (e) => { e.preventDefault(); });'), 0);
  assert.equal(found('const root = host.attachShadow({ mode: "closed" }); watchEditMenu(root); root.innerHTML = `<input type="password">`;'), 0);
  assert.equal(found('const root = host.attachShadow({ mode: "closed" }); root.innerHTML = `<input type="checkbox">`;'), 0);
});

test("the page installs the menu before its own listeners", async () => {
  const source = await readFile(new URL("../src/client/core/ApplicationClient.js", import.meta.url), "utf8");
  assert.deepEqual(installProblems(source), []);
  assert.ok(source.indexOf("installEditMenu(window)") < source.indexOf("initializeSocketConnection() {"));
});

test("the terminal's entries are its own copy and its one safe paste", async () => {
  globalThis.window ||= {};
  window.Logger ||= class { info() {} warn() {} error() {} debug() {} };
  const { TerminalSurface } = await import("../src/client/components/terminal/TerminalSurface.js");
  const calls = [], surface = Object.create(TerminalSurface.prototype);
  Object.assign(surface, { terminal: { hasSelection: () => false, selectAll: () => calls.push("all") }, copySelection: async () => calls.push("copy"), pasteClipboard: async () => { calls.push("paste"); return false; } });
  const [copy, paste, , all] = surface.editMenuItems();
  assert.equal(copy.enabled, false, "nothing is selected");
  await copy.run(); assert.notEqual(await paste.run(), false, "refusing the question about several lines is no failure"); all.run();
  assert.deepEqual(calls, ["copy", "paste", "all"]);
});
