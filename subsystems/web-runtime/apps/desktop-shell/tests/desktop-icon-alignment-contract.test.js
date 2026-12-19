import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

function fixture() {
  const icon = dataset => ({ dataset, isConnected: true, offsetWidth: 82, offsetHeight: 82,
    style: { left: "700px", top: "700px" }, classList: { contains: name => name === "desktop-system-icon" && Boolean(dataset.systemIcon) } });
  const icons = [icon({ systemIcon: "home" }), icon({ appId: "org.appmage.Calculator" }), icon({ path: "/owned/Desktop/item" })];
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  owner.element = { isConnected: true, querySelectorAll: selector => selector === ".desktop-icon" ? icons : [] };
  owner.layout = { positions: { unrelated: { x: 9, y: 11 } }, widgets: [{ id: "untouched" }] };
  owner.getDesktopWorkArea = () => ({ left: 0, top: 0, right: 1000, bottom: 1000 });
  owner.saveLayout = () => {};
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => structuredClone(saved);
  const contract = owner.initializeCapabilities();
  return { owner, icons, contract, target: { workspace: "0,0" } };
}

test("existing alignment includes app shortcuts and preserves unrelated positions and widgets", async () => {
  const f = fixture();
  try {
    const result = await f.contract.execute("desktop.icons.align", f.target);
    assert.equal(result.verification.passed, true);
    assert.equal(result.result.count, 3);
    assert.deepEqual(f.owner.layout.positions["app:org.appmage.Calculator"], { x: 24, y: 116 });
    assert.deepEqual(f.owner.layout.positions.unrelated, { x: 9, y: 11 });
    assert.deepEqual(f.owner.layout.widgets, [{ id: "untouched" }]);
  } finally { f.contract.destroy(); }
});

test("duplicate identities and unavailable placement refuse the whole plan without writes", async () => {
  const f = fixture(), original = structuredClone(f.owner.layout);
  try {
    f.icons.push({ ...f.icons[0] });
    await assert.rejects(f.contract.execute("desktop.icons.align", f.target), { code: "AMBIGUOUS_TARGET" });
    assert.deepEqual(f.owner.layout, original);
    f.icons.pop(); f.owner.getDesktopWorkArea = () => ({ left: 0, top: 0, right: 30, bottom: 30 });
    await assert.rejects(f.contract.execute("desktop.icons.align", f.target), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.deepEqual(f.owner.layout, original);
  } finally { f.contract.destroy(); }
});

test("stale workspace and replaced icon set cannot verify another incarnation", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.contract.execute("desktop.icons.align", { workspace: "1,0" }), { code: "STALE_TARGET" });
    f.owner.flushLayout = async () => { f.icons[0] = { ...f.icons[0] }; };
    await assert.rejects(f.contract.execute("desktop.icons.align", f.target), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});

test("dispatch without independent saved coordinates is not alignment success", async () => {
  const f = fixture(); f.owner.flushLayout = async () => {};
  try { await assert.rejects(f.contract.execute("desktop.icons.align", f.target), { code: "VERIFICATION_FAILED" }); }
  finally { f.contract.destroy(); }
});

test("existing human align entry dispatches through the same semantic executor", async () => {
  const f = fixture();
  try { assert.equal((await f.owner.alignIcons()).verification.passed, true); }
  finally { f.contract.destroy(); }
});
