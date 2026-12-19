import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
function fixture() {
  const owner = createCanvasFixture();
  owner.layout = { groups: [{ id: "kept", name: "Kept", items: ["private-file"], workspace: "0,0" }] };
  owner.currentWorkspaceKey = "0,0"; owner.isOnCurrentWorkspace = item => item.workspace === owner.currentWorkspaceKey;
  owner.desktopGroupsMounted = () => true;
  owner.saveLayout = () => {}; owner.rerender = async () => {};
  let saved = structuredClone(owner.layout); owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async () => saved;
  owner.initializeCapabilities();
  return { owner, contract: owner.applicationContract, target: { groupId: "owned", workspace: "0,0" } };
}
test("existing group lifecycle verifies durable fields and preserves unrelated groups/files", async () => {
  const f = fixture(), original = structuredClone(f.owner.layout.groups[0]);
  try {
    const created = await f.contract.execute("desktop.group.create", { ...f.target, name: " Owned <literal> " });
    assert.equal(created.verification.passed, true); assert.equal(created.result.name, "Owned <literal>");
    const renamed = await f.contract.execute("desktop.group.rename", { ...f.target, name: "Changed", expectedName: created.result.name });
    assert.equal(renamed.verification.passed, true);
    assert.deepEqual(f.owner.readDesktopGroup(f.target), { ...f.target, name: "Changed", itemCount: 0 });
    const removed = await f.contract.execute("desktop.group.remove", f.target); assert.equal(removed.verification.passed, true);
    assert.deepEqual(f.owner.layout.groups, [original]);
    assert.ok(!JSON.stringify(f.contract.read("desktop.groups.state")).includes("private-file"));
  } finally { f.contract.destroy(); }
});
test("invalid names, collisions, stale workspace/inspected name and ambiguous groups refuse before writes", async () => {
  const f = fixture();
  try {
    for (const name of ["", " ", "x".repeat(41), "line\nname", 7]) {
      await assert.rejects(f.contract.execute("desktop.group.create", { ...f.target, name }), { code: "INVALID_COMMAND_INPUT" });
      assert.equal(f.owner.layout.groups.length, 1);
    }
    await assert.rejects(f.contract.execute("desktop.group.create", { ...f.target, name: "Owned", workspace: "stale" }), { code: "STALE_TARGET" });
    await f.contract.execute("desktop.group.create", { ...f.target, name: "Owned" });
    await assert.rejects(f.contract.execute("desktop.group.create", { ...f.target, name: "Another" }), { code: "TARGET_ALREADY_EXISTS" });
    await assert.rejects(f.contract.execute("desktop.group.rename", { ...f.target, name: "Changed", expectedName: "old" }), { code: "STALE_TARGET" });
    f.owner.layout.groups.push(structuredClone(f.owner.layout.groups[1]));
    await assert.rejects(f.contract.execute("desktop.group.remove", f.target), { code: "AMBIGUOUS_TARGET" });
  } finally { f.contract.destroy(); }
});
test("failed persistence and record replacement cannot become verified group success", async () => {
  const f = fixture();
  try {
    await f.contract.execute("desktop.group.create", { ...f.target, name: "Owned" });
    f.owner.flushLayout = async () => {};
    await assert.rejects(f.contract.execute("desktop.group.rename", { ...f.target, name: "Changed" }), { code: "VERIFICATION_FAILED" });
    f.owner.rerender = async () => { f.owner.layout.groups[1] = structuredClone(f.owner.layout.groups[1]); };
    await assert.rejects(f.contract.execute("desktop.group.rename", { ...f.target, name: "Replaced" }), { code: "STALE_TARGET" });
  } finally { f.contract.destroy(); }
});

test("dormant unmounted groups are disabled rather than advertised as operable desktop UI", async () => {
  const f = fixture(); f.owner.desktopGroupsMounted = () => false;
  try {
    assert.equal(f.contract.read("desktop.groups.state").value.coverage, "not-mounted");
    await assert.rejects(f.contract.execute("desktop.group.create", { ...f.target, name: "Not mounted" }), { code: "CONTROL_NOT_ACTIONABLE" });
    assert.equal(f.owner.layout.groups.length, 1);
  } finally { f.contract.destroy(); }
});
