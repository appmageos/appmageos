import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
function fixture() {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0"; owner.installedWidgetTypes = new Set(["clock", "notes"]);
  owner.layout = { widgets: [], widgetFavorites: ["unknown-preserved", "notes"] };
  owner.element = { querySelector: () => null }; owner.saveLayout = () => {};
  let saved = structuredClone(owner.layout); owner.flushLayout = async () => { saved = structuredClone(owner.layout); }; owner.rpc = async () => saved;
  owner.initializeCapabilities();
  return { owner, contract: owner.applicationContract, target: { type: "clock", workspace: "0,0", value: true } };
}
test("favorite sets are explicit/idempotent and verify persisted membership without disturbing unknown favorites", async () => {
  const f = fixture();
  try {
    const result = await f.contract.execute("desktop.widget.favorite.set", f.target); assert.equal(result.verification.passed, true);
    assert.deepEqual(f.owner.layout.widgetFavorites, ["unknown-preserved", "notes", "clock"]);
    await f.contract.execute("desktop.widget.favorite.set", f.target);
    assert.deepEqual(f.owner.layout.widgetFavorites, ["unknown-preserved", "notes", "clock"]);
    await f.contract.execute("desktop.widget.favorite.set", { ...f.target, value: false });
    assert.deepEqual(f.owner.layout.widgetFavorites, ["unknown-preserved", "notes"]);
  } finally { f.contract.destroy(); }
});
test("favorite rejects unavailable, duplicate, malformed and stale inputs before writes", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", { ...f.target, type: "world" }), { code: "CONTROL_NOT_ACTIONABLE" });
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", { ...f.target, value: "true" }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", { ...f.target, workspace: "stale" }), { code: "STALE_TARGET" });
    assert.deepEqual(f.owner.layout.widgetFavorites, ["unknown-preserved", "notes"]);
    f.owner.layout.widgetFavorites.push("clock", "clock");
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", f.target), { code: "AMBIGUOUS_TARGET" });
  } finally { f.contract.destroy(); }
});
test("favorite never replaces another composer or reopens a gallery dismissed during save", async () => {
  const f = fixture(), other = { isConnected: true, querySelector: () => null };
  try {
    f.owner.element.querySelector = () => other;
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", f.target), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.deepEqual(f.owner.layout.widgetFavorites, ["unknown-preserved", "notes"]);
    const gallery = { isConnected: true, querySelector: () => ({}) }; let reopened = 0;
    f.owner.element.querySelector = () => gallery;
    f.owner.showComposer = () => { reopened++; };
    f.owner.flushLayout = async () => { gallery.isConnected = false; f.owner.element.querySelector = () => null; };
    await assert.rejects(f.contract.execute("desktop.widget.favorite.set", f.target), { code: "STALE_TARGET" });
    assert.equal(reopened, 0);
  } finally { f.contract.destroy(); }
});
test("unchanged saved membership cannot count as favorite success", async () => {
  const f = fixture(); f.owner.flushLayout = async () => {};
  try { await assert.rejects(f.contract.execute("desktop.widget.favorite.set", f.target), { code: "VERIFICATION_FAILED" }); }
  finally { f.contract.destroy(); }
});
