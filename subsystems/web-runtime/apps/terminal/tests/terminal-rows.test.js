import test from "node:test";
import assert from "node:assert/strict";
import { TerminalSurface } from "../../system-ui-server/src/client/components/terminal/TerminalSurface.js";

// Spec: ../docs/usage.md, "Expected behaviour": the rows fill the window down to its last line.

test("The rows are counted again when the drawing changes, whose cells have another size", async () => {
  let fits = 0, lost;
  const item = Object.assign(Object.create(TerminalSurface.prototype), {
    terminal: { loadAddon() {} }, log: { info() {} }, scheduleFit() { fits += 1; },
    loadWebglModule: async () => ({ WebglAddon: class { onContextLoss(run) { lost = run; } dispose() {} } })
  });
  await item.tryWebgl();
  assert.equal(item.activeRenderer, "webgl");
  assert.equal(fits, 1);
  lost();
  assert.equal(item.activeRenderer, "dom");
  assert.equal(fits, 2);
});
