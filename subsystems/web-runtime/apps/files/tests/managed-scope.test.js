import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { filesComponent } from "./helpers/files-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

function controllerFixture() {
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "files-owned-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  return controller;
}
function prepare(component, controller) {
  component.uiController = controller;
  component.rpc = async () => ({});
  component.initializeCapabilities();
  return component;
}

test("Real Files scopes register once, gate readiness, reject ambiguous owners and dispose independently", async () => {
  const controller = controllerFixture();
  const component = prepare(filesComponent(), controller);
  assert.equal(component.initializeCapabilities(), component.applicationContract);
  const state = { kind: "command", id: "app.state.read", value: { id: "files.state" } };
  await assert.rejects(controller.executeSemantic(state), { code: "TARGET_NOT_READY" });
  component.markCapabilitiesReady();
  assert.equal((await controller.executeSemantic(state)).result.stateId, "files.state");
  const ownId = component._componentCapabilityInstanceId;
  const sibling = prepare(filesComponent(), controller); sibling.markCapabilitiesReady();
  await assert.rejects(controller.executeSemantic(state), { code: "AMBIGUOUS_TARGET" });
  assert.equal((await controller.executeSemantic({ ...state, componentInstanceId: ownId })).result.stateId, "files.state");
  component.destroy();
  await assert.rejects(controller.executeSemantic({ ...state, componentInstanceId: ownId }), { code: "COMMAND_NOT_FOUND" });
  assert.equal((await controller.executeSemantic(state)).result.stateId, "files.state");
  sibling.destroy();
  assert.equal(controller.commands.size, 0);
});

test("All Files helper schemas are source-derived and identical to actual runtime validation", async () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const packageRoot = fileURLToPath(new URL("../src/client/", import.meta.url));
  const source = fileURLToPath(new URL("../src/client/components/OsFileManagerApp.js", import.meta.url));
  const extracted = await extractComponentCapabilities(source, root, { packageRoot });
  assert.deepEqual(extracted.gaps, []);
  const component = prepare(filesComponent(), controllerFixture());
  try {
    const actual = component.applicationContract.describe();
    for (const kind of ["commands", "states"]) {
      assert.deepEqual(extracted[kind].map(item => item.id).sort(), actual[kind].map(item => item.id).sort());
      for (const metadata of extracted[kind]) {
        assert.equal(metadata.schemaCoverage, "source-derived", metadata.id);
        assert.deepEqual(metadata.inputSchema, actual[kind].find(item => item.id === metadata.id).inputSchema, metadata.id);
      }
    }
    assert.equal(extracted.commands.length, 25); assert.equal(extracted.states.length, 4);
  } finally { component.destroy(); }
});

test("Files destroy removes both global crash handlers rather than retaining closed windows", () => {
  const listeners = new Map();
  const ownerWindow = { innerWidth: 1200,
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type, handler) { if (listeners.get(type) === handler) listeners.delete(type); } };
  const component = filesComponent({ ownerWindow });
  component.rpc = async () => ({});
  assert.ok(listeners.has("error") && listeners.has("unhandledrejection"));
  component._onWindowPointerDownForSearchFilter = () => {};
  ownerWindow.addEventListener("pointerdown", component._onWindowPointerDownForSearchFilter);
  component.destroy();
  assert.equal(listeners.size, 0);
});
