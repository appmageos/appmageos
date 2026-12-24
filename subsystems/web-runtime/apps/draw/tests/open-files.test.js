// Draw usage.md: a file Draw can't show whole is refused and stays as it was.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppShellBase } from "@appmage/app-sdk";
import { drawComponent } from "./helpers/draw-component-fixture.js";

const file = "/home/u/plan.json";
const own = JSON.stringify({ elements: [{ id: "a", type: "rect", x: 1, y: 2, w: 3, h: 4 }] });
const others = {
  "a file made by Excalidraw": '{"type":"excalidraw","version":2,"elements":[{"id":"a","type":"rectangle","x":0,"y":0}]}',
  "an unrelated JSON file": '{"name":"my-app","version":"1.0.0"}',
  "JSON with other elements": '{"elements":[{"type":"button"}]}',
  "a list": "[1,2]",
  "a damaged file": '{"elements":[{"type":"rect"',
  "more shapes than Draw shows": JSON.stringify({ elements: Array.from({ length: 1001 }, () => ({ type: "rect", x: 0, y: 0, w: 1, h: 1 })) }),
};

function draw(t, content) {
  const alerts = [], writes = [];
  t.mock.method(OsAppShellBase.prototype, "readDocumentFile", async () => content);
  const app = drawComponent();
  t.after(() => app.destroy());
  Object.assign(app, { redraw() {}, _renderTabStrip() {}, _updateMenu() {}, scheduleSaveTabsState() {}, t: (text, values = {}) => text.replace("{name}", values.name),
    _alert: async (text) => { alerts.push(text); }, selectTab(id) { this.activeTabId = id; this._mountEditor(this.documentTabs.find((tab) => tab.id === id)); },
    rpc: async (method, params) => { if (method === "FileManagerRpc.writeFile") writes.push(params); return {}; } });
  app.documentTabs = [];
  return { app, alerts, writes };
}

for (const [what, content] of Object.entries(others)) {
  test(`${what} is refused with a message, gets no tab and is never written`, async (t) => {
    const { app, alerts, writes } = draw(t, content);
    await app.loadFile(file);
    assert.deepEqual(app.documentTabs, []);
    assert.match(alerts[0], /“plan\.json” is not a drawing Draw can read\. The file was not changed\./u);
    await assert.rejects(app.loadFile(file, { interactive: false }), { code: "DOCUMENT_READ_FAILED" });
    assert.deepEqual(writes, []);
  });
}

test("Draw's own drawing and an empty file open in place", async (t) => {
  const { app, alerts } = draw(t, own);
  const tab = await app.loadFile(file);
  assert.equal(tab.path, file); assert.equal(tab.dirty, false); assert.equal(app.model.elements.length, 1);
  t.mock.method(OsAppShellBase.prototype, "readDocumentFile", async () => "\n");
  assert.equal((await app.loadFile("/home/u/new.json")).path, "/home/u/new.json");
  assert.deepEqual(alerts, []);
});
