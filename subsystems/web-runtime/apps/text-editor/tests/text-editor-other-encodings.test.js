// Text Editor usage.md, the file's encoding: any text file can be changed, and a save writes its own encoding back.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "@appmage/app-sdk";
import { editorComponent } from "./helpers/editor-component-fixture.js";

const file = "/home/u/old.txt";

function open(t, bytes, name = file) {
  const writes = [];
  t.mock.method(OsAppShellBase.prototype, "readDocumentFile", async (_path, encoding, { keepBom = false } = {}) => (encoding === "base64"
    ? Buffer.from(bytes).toString("base64") : new TextDecoder("utf-8", { ignoreBOM: keepBom }).decode(bytes)));
  const app = editorComponent();
  t.after(() => app.destroy());
  Object.assign(app, { t: (text, values = {}) => text.replace("{name}", values.name), _renderTabStrip() {}, _updateMenu() {}, scheduleSaveTabsState() {}, flushActiveEditorToTab() {},
    _alert: async () => {}, selectTab(id) { this.activeTabId = id; },
    rpc: async (method, params) => { if (/write/u.test(method)) writes.push(Buffer.from(params.content, params.encoding)); return {}; } });
  app.documentTabs = [];
  return { app, writes, load: () => app.loadFile(name) };
}

const utf16 = (text, mark, swap) => { const body = Buffer.from(text, "utf16le"); return Buffer.concat([Buffer.from(mark), swap ? body.swap16() : body]); };
for (const [name, before, after, label] of [
  ["UTF-8 with a byte order mark", Buffer.from("\uFEFFcafé\r\n"), Buffer.from("\uFEFFcafé!\r\n"), "UTF-8 BOM · CRLF"],
  ["Windows-1252", Buffer.from("caf\xe9 cr\xe8me\n", "latin1"), Buffer.from("caf\xe9! cr\xe8me\n", "latin1"), "Windows-1252"],
  ["UTF-16 LE", utf16("café\n", [0xff, 0xfe]), utf16("café!\n", [0xff, 0xfe]), "UTF-16 LE"],
  ["UTF-16 BE", utf16("café\n", [0xfe, 0xff], true), utf16("café!\n", [0xfe, 0xff], true), "UTF-16 BE"],
]) {
  test(`a ${name} file can be changed, and every other byte stays`, async (t) => {
    const { app, writes, load } = open(t, before);
    const tab = await load();
    assert.equal(app._formatLabel(tab.textFormat), label);
    tab.content = tab.content.replace("café", "café!"); tab.dirty = true;
    assert.equal(await app.saveFile(tab), true);
    assert.deepEqual(writes, [after]);
  });
}

test("a UTF-8 file that holds the replacement character itself can be changed", async (t) => {
  const { app, writes, load } = open(t, Buffer.from("a \uFFFD b", "utf8"));
  const tab = await load();
  tab.content = "changed"; tab.dirty = true;
  assert.equal(await app.saveFile(tab), true);
  assert.deepEqual(writes, [Buffer.from("changed")]);
});

test("a character the file's encoding has no place for is not written until the person agreed to UTF-8", async (t) => {
  const { app, writes, load } = open(t, Buffer.from("caf\xe9", "latin1"));
  const tab = await load();
  tab.content = "café தமிழ்"; tab.dirty = true;
  assert.equal(await app.saveFile(tab, { notifyOnError: false }), false);
  assert.equal(app.lastSaveError.code, "ENCODING_CANNOT_HOLD");
  assert.deepEqual([writes, tab.dirty], [[], true]);
});
