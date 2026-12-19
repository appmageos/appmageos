import test from "node:test";
import assert from "node:assert/strict";
import { uiContractEntries } from "../src/core/agent-contract-entries.js";

test("UI discovery includes static commands, controls and states with app-qualified lookup IDs", () => {
  const shard = { batches: [{ id: "legacy" }], static: [
    { appId: "app-b", commands: [{ id: "save", description: "Save document" }] },
    { appId: "app-a", commands: [{ id: "save" }], controls: [{ id: "name", accessibleName: "Name" }], states: [{ id: "document" }] }
  ] };
  const result = uiContractEntries(shard);
  assert.deepEqual(result.map(item => item.id), ["app-a:commands:save", "app-a:controls:name", "app-a:states:document", "app-b:commands:save", "legacy"]);
  assert.equal(result[0].contract.id, "save", "lookup identity does not replace execution identity");
  assert.equal(result[0].contract.appId, "app-a");
  assert.equal(result[1].description, "Name");
  assert.equal(shard.static[0].commands[0].appId, undefined);
  assert.deepEqual(uiContractEntries({}), []);
});

test("shell feature contracts share UI discovery without inventing app/surface identity", () => {
  const result = uiContractEntries({ shellFeatures: { commands: [
    { id: "desktop.launcher.app.activate", source: "shell/LauncherFeature.js", inputSchema: { type: "object" } }
  ] } });
  assert.equal(result[0].id, "shell:commands:desktop.launcher.app.activate");
  assert.equal(result[0].contract.id, "desktop.launcher.app.activate");
  assert.equal(result[0].contract.surfaceCoverage, "resolve-live");
  assert.equal(result[0].contract.appId, undefined);
});
