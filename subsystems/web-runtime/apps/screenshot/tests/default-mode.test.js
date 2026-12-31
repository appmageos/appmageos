// The screenshot tool must start on Screen (full screen), not Area. An explicit pick is kept;
// a mode saved only because the Area box was dragged (the old persist saved the mode on every change) is not.
import test from "node:test";
import assert from "node:assert/strict";
import { ScreenshotModel } from "../src/client/ScreenshotModel.js";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

const TARGET = { requestId: "standalone", generation: 1 };

function withWindow(fn) {
  return async () => {
    const previous = globalThis.window;
    globalThis.window = { innerWidth: 1536, innerHeight: 816, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
    try { await fn(); } finally { globalThis.window = previous; }
  };
}

test("a new screenshot tool starts on Screen", () => {
  assert.equal(new ScreenshotModel({}).mode, "screen");
  assert.equal(new ScreenshotModel({}).selection.active, false);
  const tool = createScreenshotTool({});
  assert.equal(tool.mode, "screen");
  assert.equal(tool.model.getState().mode, "screen");
  tool.destroy();
});

test("only an explicit mode pick saves the mode; dragging the area or switching media does not", withWindow(async () => {
  const saved = [];
  const appClient = { rpcClient: { call: async (method, params) => {
    if (method === "CaptureRpc.setSettings") { saved.push(params); return { success: true, settings: params }; }
    return {};
  } } };
  const tool = createScreenshotTool(appClient, {});
  tool.model.active = true;
  tool.model.setRegion({ x: 10, y: 10, width: 200, height: 100, target: TARGET });
  await new Promise(resolve => setTimeout(resolve, 450));
  tool.model.setMedia("screencast", TARGET);
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(saved.length, 2);
  for (const patch of saved) assert.equal("mode" in patch, false, `no mode in ${JSON.stringify(patch)}`);
  tool.model.setMode("window", TARGET);
  tool.model.setRegion({ x: 20, y: 20, width: 200, height: 100, target: TARGET }); // debounced into the same save
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(saved.at(-1).mode, "window");
  const before = saved.length;
  tool.model.setRegion({ x: 20, y: 20, width: 300, height: 100, target: TARGET });
  tool.deactivate();
  assert.deepEqual([saved.length, saved.at(-1).region?.width], [before + 1, 300], "closing the tool doesn't lose the last area");
  await new Promise(resolve => setTimeout(resolve, 450));
  assert.equal(saved.length, before + 1, "sent once");
  tool.destroy();
}));
