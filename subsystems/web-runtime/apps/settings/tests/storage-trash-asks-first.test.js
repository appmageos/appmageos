// Settings > Storage: emptying the Trash deletes the person's files for good, so both buttons that do it ask first.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {} });
const { default: StorageAnalyzerPanel } = await import("../src/client/components/panels/StorageAnalyzerPanel.js");

async function build(answer) {
  const cleaned = [], asked = [];
  const shell = countingShell({
    destructiveDialog: async (message) => { asked.push(message); return answer; },
    runPanelOperation: async (_options, operation) => operation(),
    ensureElevated: async () => "admin",
    rpc: async (method, params) => { if (method === "DiskRpc.cleanStorage") cleaned.push(params.targets); return { freedBytes: 1 }; }
  });
  const container = fakeContainer();
  const panel = new StorageAnalyzerPanel();
  panel.render = async () => {};
  await panel.bindEvents(shell, container);
  const press = async (selector, target) => { const button = container.querySelector(selector); button.dataset.target = target; await button.fire("click", { currentTarget: button }); await new Promise(resolve => setTimeout(resolve, 5)); };
  return { cleaned, asked, press };
}

test("Cancel keeps the Trash, from Empty and from Clean Storage Now", async () => {
  const { cleaned, asked, press } = await build(false);
  await press(".btn-clean-target", "trash");
  await press("#btn-clean-all");
  assert.equal(asked.length, 2);
  assert.deepEqual(cleaned, []);
});

test("a yes empties it; caches and logs need no question", async () => {
  const { cleaned, asked, press } = await build(true);
  await press(".btn-clean-target", "caches");
  await press(".btn-clean-target", "logs");
  assert.equal(asked.length, 0);
  await press("#btn-clean-all");
  assert.deepEqual(cleaned, [["caches"], ["logs"], ["caches", "logs", "trash"]]);
});
