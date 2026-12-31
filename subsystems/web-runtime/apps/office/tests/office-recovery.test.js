import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { OfficeRecovery } from "../src/client/core/OfficeRecovery.js";
import { OsOfficeApp } from "../src/client/components/OsOfficeApp.js";
import { createOfficeFixture } from "./office-fixture.mjs";

// Which recovery copies are made, kept and dropped. The storage is a stand-in; tests/browser/editors/recovery.mjs uses the real one.

const memory = entries => { const map = new Map(entries.map(entry => [entry.id, entry])); return { map, put: async entry => void map.set(entry.id, structuredClone(entry)), delete: async id => void map.delete(id), get: async id => map.get(id), replace: async (id, entry) => { map.delete(id); map.set(entry.id, structuredClone(entry)); }, all: async () => [...map.values()] }; };
const locks = held => ({ request: async (_name, ...rest) => rest.at(-1)(), query: async () => ({ held: held.map(name => ({ name })) }) });

function setup(entries = [], held = [], files = {}) {
  const store = memory(entries);
  const editor = { textFile: null, canSave: extension => extension === ".docx", exportBytes: async () => new TextEncoder().encode("the document") };
  const tab = { id: "tab-1", path: "/home/a/letter.docx", title: "letter.docx", docType: "writer", dirty: true };
  const app = { documentTabs: [tab], tabAdapters: new Map([[tab.id, editor]]), _diskBaseline: new Map([[tab.path, btoa("on disk")]]), log: { warn() {} }, _queueForTab: (_tab, action) => action(),
    rpc: async (_method, { filePath }) => files[filePath] };
  return { store, app, tab, editor, recovery: new OfficeRecovery(app, { store, locks: locks(held) }) };
}

test("a copy holds the whole document, and goes when the work is saved", async () => {
  const { store, tab, recovery } = setup();
  await recovery.keep(tab);
  const copy = store.map.get(tab.id);
  assert.equal(new TextDecoder().decode(copy.bytes), "the document");
  assert.match(copy.baseline, /^sha256:/u);
  tab.dirty = false;
  await recovery.forget(tab);
  assert.equal(store.map.size, 0);
  await recovery.keep(tab);
  assert.equal(store.map.size, 0, "nothing unsaved, nothing kept");
});

test("a document saved while its copy was being made leaves no copy", async () => {
  const { store, tab, editor, recovery } = setup();
  editor.exportBytes = async () => { tab.dirty = false; return new Uint8Array([1]); };
  await recovery.keep(tab);
  assert.equal(store.map.size, 0);
});

test("only copies of windows that are gone are taken, each by its own tab", async () => {
  const copy = (id, owner, path, title = "x") => ({ id, owner, path, title, docType: "writer", extension: ".docx", bytes: new Uint8Array([1]) });
  const { store, recovery } = setup([copy("a", "gone", "/a.docx"), copy("b", "open", "/b.docx"), copy("c", "gone", null, "Untitled Document.docx")], ["appmage-office-window:open"]);
  await recovery.start();
  assert.equal(recovery.take({ id: "t1", path: "/b.docx" }), null);
  assert.equal(recovery.take({ id: "t2", path: "/a.docx" }).path, "/a.docx");
  assert.equal(recovery.take({ id: "t3", path: null, title: "Untitled Spreadsheet.xlsx" }), null);
  assert.ok(recovery.take({ id: "t4", path: null, title: "Untitled Document.docx" }));
  await recovery._settled;
  assert.deepEqual([...store.map.keys()].sort(), ["b", "t2", "t4"]);
  assert.equal(store.map.get("b").owner, "open");
});

test("old content is offered only for a file that is empty now", async () => {
  const { recovery } = setup([], [], { "/empty.docx": { size: 0 }, "/full.docx": { size: 9 } });
  await recovery.start([{ path: "/empty.docx", title: "empty.docx", originalContent: btoa("before") }, { path: "/full.docx", title: "full.docx", originalContent: btoa("before") }, { path: "/gone.docx", originalContent: btoa("x") }, { path: null, originalContent: "x" }]);
  assert.deepEqual(recovery.found.map(entry => [entry.path, entry.reason, new TextDecoder().decode(entry.bytes)]), [["/empty.docx", "emptied", "before"]]);
});

/** A window with these documents, all with unsaved changes and a copy; its copies are where a crash leaves them. */
async function openWindow(t, names) {
  const app = createOfficeFixture(t), store = memory([]);
  app._recovery = new OfficeRecovery(app, { store, locks: locks([]) });
  t.after(() => app._recovery.stop());
  Object.assign(app, { t: (text, values = {}) => text.replace(/\{(\w+)\}/gu, (_, key) => values[key] ?? ""), persistTabsState() {}, scheduleSaveTabsState() {}, _renderTabStrip() {}, _updateMenu() {}, selectTab() {}, newUntitledTab() {} });
  app.documentTabs = []; app.tabs = app.documentTabs;
  const add = name => {
    const tab = { id: `tab-${name}`, path: `/home/a/${name}`, title: name, docType: name.endsWith(".xlsx") ? "sheets" : "writer", dirty: true };
    app.documentTabs.push(tab); app.activeTabId = tab.id;
    app.tabAdapters.set(tab.id, { canSave: extension => name.endsWith(extension), exportBytes: async () => new TextEncoder().encode(`in ${name}`), destroy() {} });
    return tab;
  };
  for (const tab of names.map(add)) await app.recovery.keep(tab);
  /** What the next window finds after a crash now. */
  const afterCrash = async () => {
    const next = new OfficeRecovery(app, { store: memory(structuredClone([...store.map.values()])), locks: locks([]) });
    await next.start();
    return next.found.map(({ title, bytes }) => `${title}: ${new TextDecoder().decode(bytes)}`).sort();
  };
  return { app, store, add, afterCrash };
}

for (const name of ["letter.docx", "budget.xlsx"]) {
  for (const last of ["another document", "a running program"]) test(`${name}: Don't Save, then the window stays because of ${last}: a crash loses nothing`, async t => {
    const { app, add, afterCrash } = await openWindow(t, [name]);
    let asked = 0, looked = 0, during = null;
    app.showDialog = async () => {
      if (asked++) { during = await afterCrash(); return "cancel"; }
      if (last === "another document") add("new.docx");
      return "discard";
    };
    if (last === "a running program") Object.assign(app, { terminalPanels: () => [{}], runningPrograms: async () => (looked++ ? [{ sessionId: "1", program: "make" }] : []), askRunning: async () => { during = await afterCrash(); return "cancel"; } });
    assert.equal(await app.unsavedGuard.confirmClose(), false);
    await wait(30);
    assert.ok((await afterCrash()).includes(`${name}: in ${name}`), "it is on screen, so it is kept");
    assert.deepEqual(during, [], "given up while the next question is open");
  });

  test(`${name}: work that was given up does not come back when the window has gone`, async t => {
    const { app, afterCrash } = await openWindow(t, [name]);
    app.showDialog = async () => "discard";
    assert.equal(await app.unsavedGuard.confirmClose(), true);
    await wait(30);
    assert.deepEqual(await afterCrash(), []);
  });

  test(`${name}: closing one tab without saving takes only its copy, and only when it goes`, async t => {
    const two = await openWindow(t, [name, "other.docx"]);
    two.app.showDialog = async () => "cancel";
    await two.app.closeTab(`tab-${name}`);
    assert.equal((await two.afterCrash()).length, 2, "Cancel keeps the tab and its copy");
    two.app.showDialog = async () => "discard";
    await two.app.closeTab(`tab-${name}`);
    await wait(30);
    assert.deepEqual(await two.afterCrash(), ["other.docx: in other.docx"], "only the closed tab's copy goes");
    assert.equal(two.app.recovery.givenUp?.size || 0, 0, "and nothing of it is remembered");
  });

  test(`${name}: a tab that stays although its closing had begun keeps its copy`, async t => {
    const { app, afterCrash } = await openWindow(t, [name]);
    app.showDialog = async () => "discard";
    app.flushActiveEditorToTab = () => { throw new Error("the editor is busy"); };
    await assert.rejects(app.closeTab(`tab-${name}`));
    delete app.flushActiveEditorToTab;
    await wait(30);
    assert.deepEqual([app.documentTabs.length, await afterCrash()], [1, [`${name}: in ${name}`]]);
  });
}

test("a recovered document that was not opened yet is put back too, and a copy that is just being made does not undo Don't Save", async t => {
  const { app, store, afterCrash } = await openWindow(t, ["letter.docx"]), [tab] = app.documentTabs, editor = app.tabAdapters.get(tab.id);
  app.tabAdapters.delete(tab.id);
  await app.recovery.giveUp([tab]);
  assert.equal(store.map.size, 0);
  await app.recovery.keepAgain();
  await wait(20);
  assert.deepEqual(await afterCrash(), ["letter.docx: in letter.docx"]);
  for (const slow of ["exportBytes", "losses"]) {
    const gate = Promise.withResolvers();
    app.tabAdapters.set(tab.id, { ...editor, ...(slow === "losses" ? { losses: gate.promise } : { exportBytes: () => gate.promise }) });
    app.recovery.givenUp.clear();
    const copying = app.recovery.keep(tab);
    await wait(5);
    await app.recovery.giveUp([tab]);
    gate.resolve(slow === "losses" ? null : new Uint8Array([1]));
    await copying;
    assert.equal(store.map.size, 0, slow);
  }
});

test("unsaved work that cannot be opened is kept and said, until the person gives it up", async () => {
  const { store, app, tab, recovery } = setup([{ id: "old", owner: "gone", path: "/home/a/letter.docx", title: "letter.docx", docType: "writer", extension: ".docx", bytes: new Uint8Array([1, 2]) }]);
  await recovery.start();
  tab.recovery = recovery.take(tab);
  let bar = null;
  const office = Object.create(OsOfficeApp.prototype), own = { ...app, _recovery: recovery, currentTab: tab, t: (text, values) => text.replace("{name}", values?.name), mountEditor() {}, _renderTabStrip() {},
    confirmDialog: async () => true, changeBar: { show: (message, actions) => { bar = { message, run: Object.fromEntries(actions.map(action => [action.id, action.run])) }; }, hide() { bar = null; } } };
  for (const [name, value] of Object.entries(own)) Object.defineProperty(office, name, { value, writable: true });
  office._openWithoutCopy(tab);
  await wait(20);
  assert.equal(tab.dirty, false);
  assert.match(bar.message, /could not open your unsaved changes to “letter.docx”. They are kept/u);
  const [kept] = structuredClone([...store.map.values()]);
  assert.deepEqual([store.map.size, [...kept.bytes], kept.id === tab.id], [1, [1, 2], false], "work in this tab does not replace it");
  const next = new OfficeRecovery(app, { store, locks: locks([]) });
  await next.start();
  assert.ok(next.take({ id: "again", path: tab.path }), "the next start tries again");
  await next._settled;
  store.map.clear(); await store.put(kept);
  await bar.run.discard();
  assert.deepEqual([store.map.size, bar], [0, null]);
});

test("what is typed while an unopened copy is set aside is copied too, and takes nothing's place", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turn = () => new Promise(resolve => { setImmediate(resolve); });
  const { store, app, tab, recovery } = setup([{ id: "old", owner: "gone", path: "/home/a/letter.docx", title: "letter.docx", docType: "writer", extension: ".docx", bytes: new Uint8Array([1, 2]) }]);
  await recovery.start();
  const { replace, put } = store, gate = Promise.withResolvers();
  const office = Object.create(OsOfficeApp.prototype);
  for (const [name, value] of Object.entries({ ...app, _recovery: recovery, currentTab: null, t: text => text, _renderTabStrip() {}, _refreshChangeBar() {} })) Object.defineProperty(office, name, { value, writable: true });
  tab.recovery = recovery.take(tab);
  await turn();
  store.replace = async (...args) => { await gate.promise; return replace(...args); };
  store.put = async entry => { if (entry.id !== tab.id) await gate.promise; return put(entry); };
  const editor = app.tabAdapters.get(tab.id);
  office._openWithoutCopy(tab);
  app.tabAdapters.set(tab.id, editor);   // the file itself is open now
  tab.dirty = true;
  recovery.changed(tab);
  gate.resolve();
  await turn();
  t.mock.timers.tick(60_000);
  await turn(); await turn();
  assert.deepEqual([...store.map.values()].map(({ id, bytes }) => [id === tab.id, bytes.length]).sort(), [[false, 2], [true, "the document".length]]);
});
