import test from "node:test";
import assert from "node:assert/strict";
import { editorComponent } from "./helpers/editor-component-fixture.js";
import { OsTextEditorApp } from "../src/client/components/OsTextEditorApp.js";
import { FORMATS } from "../src/client/TextEditorModel.js";
import { slashParagraphCount, assertOwnedManagedTransient } from "../../../../../scripts/test/text-editor-live-contract.mjs";

test("managed picker proof requires exact source and transient incarnation", () => {
  const source = { appId: "org.appmage.TextEditor", windowInstanceId: "owned-editor" };
  const request = { component: "resource_picker", requestId: "owned-request", generation: 3, source, props: { kind: "file", mode: "save-file" } };
  const handle = assertOwnedManagedTransient(request, source);
  assert.deepEqual(handle, { component: "resource_picker", requestId: "owned-request", generation: 3 });
  assert.deepEqual(assertOwnedManagedTransient(request, source, handle), handle);
  for (const replacement of [{ generation: 4 }, { requestId: "other" }, { component: "dialog" }]) {
    assert.throws(() => assertOwnedManagedTransient({ ...request, ...replacement }, source, handle), /STALE_TARGET/u);
  }
  for (const foreign of [{ ...source, appId: "org.appmage.Wallet" }, { ...source, windowInstanceId: "user-editor" }, {}, null]) {
    assert.throws(() => assertOwnedManagedTransient({ ...request, source: foreign }, source), /FOREIGN_TRANSIENT/u);
  }
  assert.throws(() => assertOwnedManagedTransient(request, {}), /FOREIGN_TRANSIENT/u);
});

test("managed picker proof never adopts secret, invalid or unrelated native UI", () => {
  const source = { appId: "org.appmage.TextEditor", windowInstanceId: "owned-editor" };
  const request = { component: "dialog", requestId: "dialog-1", generation: 1, source, props: { type: "choice" } };
  for (const props of [{ password: true }, { sensitive: true }, { type: "prompt-password" }]) {
    assert.throws(() => assertOwnedManagedTransient({ ...request, props }, source), /PROTECTED_DIALOG/u);
  }
  for (const generation of [0, -1, 1.5, "1", null, Number.NaN]) {
    assert.throws(() => assertOwnedManagedTransient({ ...request, generation }, source), /INVALID_TRANSIENT_IDENTITY/u);
  }
  assert.throws(() => assertOwnedManagedTransient({ ...request, requestId: "" }, source), /INVALID_TRANSIENT_IDENTITY/u);
  assert.throws(() => assertOwnedManagedTransient({ ...request, component: "quick" }, source), /MANAGED_SURFACE_REQUIRED/u);
  assert.throws(() => assertOwnedManagedTransient(null, source), /MANAGED_SURFACE_REQUIRED/u);
});

// Ctrl+N and the rich slash palette run through the shared executor (text-editor.document.new and
// text-editor.format.toggle). Real OsTextEditorApp methods on a harness; nothing here edits a document.

test("live slash proof counts only the consumed current paragraph, preserving content restored by Undo", () => {
  const before = "<p>seed line</p><p>/</p><p>/</p>";
  const after = "<p>seed line</p><p>/</p><ul><li><p><br></p></li></ul>";
  assert.equal(slashParagraphCount(before), 2);
  assert.equal(slashParagraphCount(after), slashParagraphCount(before) - 1);
  assert.notEqual(slashParagraphCount(before), slashParagraphCount(before) - 1, "a no-op cannot satisfy consumption");
});

function hotkeyHarness({ documentMode = true } = {}) {
  const calls = [];
  const app = Object.create(OsTextEditorApp.prototype);
  Object.assign(app, {
    config: { documentMode }, t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, key) => values[key] ?? all),
    unregisterHotkey(name) { calls.push(["unregister", name]); },
    registerHotkey(name, shortcut, description, callback) { calls.push(["register", name, shortcut, description]); app.callback = callback; },
    runCommand(id, input) { calls.push(["runCommand", id, input]); return Promise.resolve({}); },
    newUntitledTab() { calls.push(["newUntitledTab"]); }
  });
  return { app, calls };
}

test("Ctrl+N: the scoped oas-new identity is replaced once by a callback that runs text-editor.document.new", async () => {
  const { app, calls } = hotkeyHarness();
  app._bindNewTabHotkey();
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [["unregister", "oas-new"], ["register", "oas-new"]], "unregister then register, same scoped name");
  assert.deepEqual(calls[1][2], { key: "n", ctrlKey: true });
  await app.callback();
  assert.deepEqual(calls.at(-1), ["runCommand", "text-editor.document.new", undefined]);
  assert.ok(!calls.some(call => call[0] === "newUntitledTab"), "the hotkey never calls newUntitledTab directly");
});

test("Ctrl+N: nothing is bound when document mode is off, as in the base", () => {
  const { app, calls } = hotkeyHarness({ documentMode: false });
  app._bindNewTabHotkey();
  assert.deepEqual(calls, []);
});

test("Ctrl+N: initialize binds it as its last step, after the base initialize, and newUntitledTab is not overridden", async () => {
  const fs = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsTextEditorApp.js", import.meta.url)), "utf8");
  assert.ok(/await super\.initialize\(\);\s*this\._bindNewTabHotkey\(\);\s*\}/u.test(source), "bound after super.initialize");
  assert.ok(!/^\s{2}(async )?newUntitledTab\(/mu.test(source), "no newUntitledTab override: bootstrap and document.new cannot recurse");
});

function slashHarness({ outcome = {}, onCommand } = {}) {
  const log = [];
  const makeChain = () => {
    const chain = {
      focus() { log.push("focus"); return chain; },
      deleteRange(range) { log.push(["deleteRange", range]); return chain; },
      insertContentAt(position, text) { log.push(["insertContentAt", position, text]); return chain; },
      run() { return true; }
    };
    for (const name of ["toggleHeading", "toggleBulletList", "toggleOrderedList", "toggleCodeBlock", "toggleBlockquote", "setHorizontalRule"]) chain[name] = () => { log.push(["DIRECT", name]); return chain; };
    return chain;
  };
  // an immutable document stand-in: eq is identity, like an unchanged ProseMirror node
  const makeDoc = () => { const doc = { textBetween: (a, b) => (a === 6 && b === 7 ? "/" : "?"), eq(other) { return other === doc; } }; return doc; };
  const makeEditor = () => ({ state: { selection: { from: 7, $from: { start: () => 6 } }, doc: makeDoc() }, chain: makeChain, isDestroyed: false });
  const app = Object.create(OsTextEditorApp.prototype);
  const tab = { id: "tab-1" };
  Object.assign(app, {
    t: text => text, destroyed: false, _slashEl: { remove() { log.push("palette-removed"); } }, _slashIdx: 0, ttEditor: makeEditor(),
    runCommand(id, input) {
      log.push(["runCommand", id, input]);
      if (onCommand) onCommand(app);
      return Promise.resolve(outcome.value === undefined ? { ok: true } : outcome.value);
    }
  });
  Object.defineProperty(app, "currentTab", { configurable: true, get: () => app.tabNow ?? tab });
  return { app, log, makeEditor, tab };
}

test("slash palette: the eight items name formats, and every one runs one format.toggle after deleting the typed slash", async () => {
  const items = OsTextEditorApp.prototype._slashCommands.call({ t: text => `<${text}>` });
  assert.ok(items.every(item => /^<.+>$/u.test(item.label)), "every label is in the person's language");
  assert.deepEqual(items.map(item => item.format), ["h1", "h2", "h3", "bulletList", "orderedList", "codeBlock", "blockquote", "hr"]);
  assert.ok(items.every(item => FORMATS.includes(item.format)), "every id is a format the command accepts");
  assert.ok(items.every(item => typeof item.run === "undefined"), "no private chain closure is left");
  for (let index = 0; index < items.length; index += 1) {
    const { app, log } = slashHarness();
    app._slashIdx = index;
    await app._slashApply();
    assert.deepEqual(log.filter(entry => Array.isArray(entry)), [["deleteRange", { from: 6, to: 7 }], ["runCommand", "text-editor.format.toggle", { format: items[index].format, tabId: "tab-1" }]], items[index].label);
    assert.ok(!log.some(entry => entry[0] === "DIRECT"), "no toggle chain is called directly");
    assert.ok(log.indexOf("palette-removed") < log.findIndex(entry => Array.isArray(entry) && entry[0] === "deleteRange"), "palette first, then the slash is removed");
  }
});

test("slash palette: a refused or unverified command restores the typed slash instead of losing it", async () => {
  const { app, log } = slashHarness({ outcome: { value: null } });
  app._slashIdx = 1;
  await app._slashApply();
  assert.deepEqual(log.filter(entry => Array.isArray(entry)).map(entry => entry[0]), ["deleteRange", "runCommand", "insertContentAt"]);
  assert.deepEqual(log.find(entry => entry[0] === "insertContentAt"), ["insertContentAt", 6, "/"]);
  const ok = slashHarness();
  await ok.app._slashApply();
  assert.ok(!ok.log.some(entry => entry[0] === "insertContentAt"), "a successful command restores nothing");
});

test("slash palette: the restore never goes to another tab, a replaced editor or over an edit made while the command ran", async () => {
  const restored = log => log.some(entry => entry[0] === "insertContentAt");
  // the person switched tabs while the command ran
  const switched = slashHarness({ outcome: { value: null }, onCommand: app => { app.tabNow = { id: "tab-2" }; } });
  switched.app._slashIdx = 1;
  await switched.app._slashApply();
  assert.equal(restored(switched.log), false, "switched tab");
  // the editor was replaced (a remount)
  const replaced = slashHarness({ outcome: { value: null } });
  replaced.app._slashIdx = 1;
  const fresh = replaced.makeEditor();
  replaced.app.runCommand = (id, input) => { replaced.log.push(["runCommand", id, input]); replaced.app.ttEditor = fresh; return Promise.resolve(null); };
  await replaced.app._slashApply();
  assert.equal(restored(replaced.log), false, "replaced editor");
  // an edit was made after the deletion: the document is no longer the one the deletion produced
  const edited = slashHarness({ outcome: { value: null }, onCommand: app => { app.ttEditor.state.doc = { eq: () => false, textBetween: () => "" }; } });
  edited.app._slashIdx = 1;
  await edited.app._slashApply();
  assert.equal(restored(edited.log), false, "intervening edit");
  // a destroyed editor or window
  const gone = slashHarness({ outcome: { value: null }, onCommand: app => { app.ttEditor.isDestroyed = true; } });
  await gone.app._slashApply();
  assert.equal(restored(gone.log), false, "destroyed editor");
  // and the unchanged case still restores
  const same = slashHarness({ outcome: { value: null } });
  await same.app._slashApply();
  assert.equal(restored(same.log), true);
});

test("a command a person gave that failed is told to them; a cancelled, overtaken or already explained one is not", async () => {
  const app = editorComponent();
  const told = [];
  Object.assign(app, { t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (all, key) => values[key] ?? all), log: { error() {}, warn() {}, info() {}, debug() {} }, appClient: { notifier: { toast: (text, { type }) => told.push([type, text]) } } });
  const failing = code => { app.applicationContract = { execute: async () => { throw Object.assign(new Error("raw words"), { code }); }, destroy() {} }; };
  for (const code of ["CANCELLED", "STALE_TARGET", "RICH_WOULD_LOSE_CONTENT"]) { failing(code); assert.equal(await app.runCommand("text-editor.tab.rename"), null); }
  failing("EDIT_FAILED");
  assert.equal(await app.runCommand("document.save", {}, { quiet: true }), null);
  assert.deepEqual(told, []);
  await app.runCommand("text-editor.tab.rename");
  assert.deepEqual(told, [["error", "The operation failed"]]);
});
