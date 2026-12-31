import test from "node:test";
import assert from "node:assert/strict";
import { checkAppSource, checkLateSaves, checkShellSources, checkRepository } from "../check-close-guard.mjs";

const bad = [
  ["window.__appRequestClose = async () => true;", /close hook/u],
  ["x = { action: () => window.close() };", /window\.close/u],
  ["await window.AppMageWindow?.close();", /closeWindow/u],
  ["  async handleAppRequestClose() { return true; }", /replaces the close question/u],
  ["  confirmClose() {\n    return true;\n  }", /replaces the close question/u],
  ["window.AppMageWindow?.control?.(\"close\", { confirmed: true });", /confirmed/u],
  ["OsWindowManager.destroyWindow(id);", /destroys/u],
  ["  unsavedWork() { return []; }", /come together/u],
  ["  async confirmContentClose() { return true; }", /for the Browser/u],
];
for (const [source, why] of bad) test(`refused: ${source.trim().slice(0, 60)}`, () => { assert.match(checkAppSource("notes/src/client/NotesApp.js", source).join("\n"), why); });

test("allowed: the shell's own ways", () => {
  const source = `// window.close() is what a web page calls
    class A extends OsAppShellBase {
      unsavedWork() { return this.draft ? [{ id: "d", title: "Draft" }] : []; }
      async saveUnsavedWork(item) { return this.save(item); }
      close() { return this.closeWindow(); }
      menu() { return { action: () => window.AppMageWindow?.control("close") }; }
    }`;
  assert.deepEqual(checkAppSource("notes/src/client/NotesApp.js", source), []);
});

test("a native window that closes without asking is refused", () => {
  const problems = checkShellSources({ "supervisor.rs": "window.connect_close_request(move |win| { win.destroy(); });", "desktop.rs": "\"destroy_window\" => { win.destroy(); }", "browser.rs": "window.connect_close_request(move |win| {});" });
  assert.equal(problems.length, 5, problems.join("\n"));
});

test("this repository passes", async () => { assert.deepEqual(await checkRepository(), []); });

test("a save that only a timer sends is refused, a timer that saves nothing is not", () => {
  const late = (source) => checkLateSaves("notes/src/client/NotesApp.js", source).length;
  assert.equal(late("this.timer = setTimeout(() => this.saveTabs(), 400);"), 1);
  assert.equal(late("setTimeout(async () => { await this.rpc(1); void this.persistState(); }, 400);"), 1, "the whole body is read");
  assert.equal(late("setTimeout(() => {\n const a = \")\"; const b = this.pick(1);\n this.rpc(\"NotesRpc.setOptions\", { a, b });\n}, 400);"), 1);
  assert.equal(late("setTimeout(this.save, 400); setInterval(this.persistAll.bind(this), 4000);"), 2);
  assert.equal(late("setTimeout(() => this.tick(), 400); this.save();"), 0, "what stands after the timer isn't in it");
  assert.equal(late("setTimeout(() => { void this._flush(); }, 400);"), 1);
  assert.equal(late("setTimeout(() => this.restoreFocus(), 0); setTimeout(() => { this.saved = false; }, 9);"), 0);
  assert.deepEqual(checkLateSaves("studio/src/client/components/OsStudioApp.js", "setTimeout(() => this.saveTabs(), 400);"), []);
});
