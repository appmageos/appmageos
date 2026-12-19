import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

function fixture() {
  const owner = createCanvasFixture();
  const widget = { id: "owned", type: "notes", workspace: "0,0", w: 237, h: 191, text: "preserved", custom: { keep: true } };
  owner.layout = { widgets: [widget, { id: "unrelated", type: "clock", x: 5 }], custom: { keep: true } };
  owner.currentWorkspaceKey = "0,0"; owner.isOnCurrentWorkspace = item => item.workspace === "0,0";
  owner.rerender = async () => {};
  owner.saveLayout = () => {};
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => saved;
  const contract = owner.initializeCapabilities();
  return { owner, widget, contract, target: { widgetId: "owned", workspace: "0,0" } };
}

test("shared presentation keeps custom size/unrelated data, verifies durable fields, rejects bad/stale/ambiguous/no-save", async () => {
  const f = fixture();
  try {
    const before = structuredClone(f.owner.layout);
    const opacity = await f.contract.execute("desktop.widget.presentation.set", { ...f.target, value: { opacity: 0.6 } });
    assert.equal(opacity.verification.passed, true);
    assert.equal(opacity.verification.evidence.scope, "persisted-preferences-not-rendered-pixels");
    assert.equal(f.widget.w, 237); assert.equal(f.widget.h, 191);
    assert.equal(f.owner.readWidgetPresentation(f.target).size, "custom");
    for (const value of [{}, { size: "bad" }, { opacity: 2 }, { size: "large", opacity: 0.1 }, { unknown: true }]) {
      const snapshot = structuredClone(f.owner.layout);
      await assert.rejects(f.contract.execute("desktop.widget.presentation.set", { ...f.target, value }), { code: "INVALID_COMMAND_INPUT" });
      assert.deepEqual(f.owner.layout, snapshot);
    }
    const size = await f.contract.execute("desktop.widget.presentation.set", { ...f.target, value: { size: "large", opacity: 0.75 } });
    assert.equal(size.verification.passed, true);
    assert.deepEqual(f.owner.layout.widgets[1], before.widgets[1]);
    assert.deepEqual(f.widget.custom, before.widgets[0].custom); assert.equal(f.widget.text, "preserved");
    await assert.rejects(f.contract.execute("desktop.widget.presentation.set", { ...f.target, workspace: "stale", value: { opacity: 0.5 } }), { code: "STALE_TARGET" });
    f.owner.layout.widgets.push(structuredClone(f.widget));
    await assert.rejects(f.contract.execute("desktop.widget.presentation.set", { ...f.target, value: { opacity: 0.5 } }), { code: "AMBIGUOUS_TARGET" });
    f.owner.layout.widgets.pop(); f.owner.flushLayout = async () => {};
    await assert.rejects(f.contract.execute("desktop.widget.presentation.set", { ...f.target, value: { opacity: 0.5 } }), { code: "VERIFICATION_FAILED" });
  } finally { f.contract.destroy(); }
});

test("the actual configuration form uses the same presentation mutator", () => {
  const f = fixture(); const previous = globalThis.FormData;
  const handlers = new Map(); let saves = 0, renders = 0, calls = 0;
  const dialog = { setAttribute() {}, remove() {}, querySelector: selector => ({ addEventListener: (event, callback) => handlers.set(`${selector}:${event}`, callback) }), querySelectorAll: () => [] };
  f.owner.el = () => dialog; f.owner.element = { querySelector: () => null, appendChild() {} };
  f.owner.widgetTitle = () => "Notes"; f.owner.t = value => value;
  f.owner.saveLayout = () => saves++; f.owner.rerender = () => renders++;
  const commit = f.owner.commitWidgetPresentation.bind(f.owner);
  f.owner.commitWidgetPresentation = (widget, value) => { calls++; return commit(widget, value); };
  globalThis.FormData = class { get(key) { return ({ size: "compact", opacity: "0.55" })[key]; } };
  try {
    f.owner.showWidgetConfiguration(f.widget);
    handlers.get("form:submit")({ preventDefault() {}, currentTarget: {} });
    assert.equal(calls, 1); assert.equal(saves, 1); assert.equal(renders, 1);
    assert.equal(f.widget.opacity, 0.55); assert.equal(f.owner.readWidgetPresentation(f.target).size, "compact");
  } finally { globalThis.FormData = previous; f.contract.destroy(); }
});
