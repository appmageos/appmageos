// docs/usage.md: what a person or the Assistant agreed to lose is the drawing as it was then. One that was changed,
// renamed, closed or left meanwhile keeps its shapes.
import test from "node:test";
import assert from "node:assert/strict";
import { drawnApp } from "./helpers/draw-screen.js";
import { DrawModel } from "../src/client/DrawModel.js";

const RECT = { type: "rect", x: 10, y: 10, w: 40, h: 30 };
async function open(options) {
  const screen = await drawnApp(options), { app } = screen;
  if (!app.currentTab) app.newUntitledTab();
  app.model.addElement(RECT);
  return Object.assign(screen, { run: (id, input) => app.applicationContract.execute(id, input), doc: () => app.applicationContract.read("draw.tabs").value.tabs.find((tab) => tab.id === String(app.activeTabId)).document });
}

test("Clear is for the drawing the question was asked about", async () => {
  let during = null;
  const { app, alerts } = await open({ answer: () => { during?.(); return true; } }), tab = app.currentTab;
  during = () => app.model.addElement({ ...RECT, x: 90 });
  await app.clearCanvas();
  assert.equal(app.model.elementCount, 2);
  assert.match(alerts[0], /was changed or closed while the question was open/u);
  during = () => app.newUntitledTab();
  await app.clearCanvas();
  assert.equal(app.currentTab === tab, false);
  assert.equal(JSON.parse(tab.content).elements.length, 2, "the drawing that was left");
  app.selectTab(tab.id);
  during = null;
  await app.clearCanvas();
  assert.equal(app.model.elementCount, 0);
});

for (const [id, input] of [["draw.canvas.clear", (document) => ({ document })], ["draw.tab.close", (document) => ({ tabId: document.tabId, discardChanges: true, document })]])
  test(`${id} does nothing to a drawing that is another one by then`, async () => {
    const { app, run, doc } = await open(), tab = app.currentTab, before = doc();
    assert.deepEqual(doc(), before, "reading changes nothing");
    app.model.addElement({ ...RECT, x: 90 });
    await assert.rejects(run(id, input(before)), { code: "STALE_TARGET" }, "changed");
    const changed = doc(), { title } = tab;
    tab.title = "other";
    await assert.rejects(run(id, input(changed)), { code: "STALE_TARGET" }, "renamed");
    tab.title = title;
    const here = doc();
    app.newUntitledTab();
    if (id === "draw.canvas.clear") await assert.rejects(run(id, input(here)), { code: "STALE_TARGET" }, "another one in front");
    assert.deepEqual([app.documentTabs.includes(tab), tab.dirty], [true, true]);
    app.selectTab(tab.id);
    assert.equal(app.model.elementCount, 2);
    await run(id, input(doc()));
  });

test("a tab that can't be closed stays unsaved", async () => {
  const { app, run, doc } = await open(), tab = app.currentTab;
  app.closeTabDirect = async () => { throw new Error("no"); };
  await assert.rejects(run("draw.tab.close", { tabId: String(tab.id), discardChanges: true, document: doc() }));
  assert.equal(tab.dirty, true);
});

test("a shape without a size is refused, and one with a colour that is none can be copied", () => {
  const model = new DrawModel();
  for (const shape of [{ type: "rect", x: 1, y: 1, w: 0, h: 0 }, { type: "image", x: 1, y: 1, w: 10, h: 0, src: "data:image/png;base64,AAAA" }, { type: "line", x1: 3, y1: 3, x2: 3, y2: 3 }, { type: "arrow", x1: 3, y1: 3, x2: 3, y2: 3 }])
    assert.throws(() => model.addElement(shape), { code: "INVALID_COMMAND_INPUT" }, shape.type);
  assert.equal(model.addElement({ type: "rect", x: 1, y: 1, w: 0, h: 9 }).added, true, "an upright stroke is seen");
  model.load({ elements: [{ ...RECT, id: "old", color: "rainbow", fill: "no" }] });
  const { element } = model.duplicateElement({ elementId: "old" });
  assert.deepEqual([element.color, element.fill], [model.strokeColor, "transparent"]);
});
