import test from "node:test";
import assert from "node:assert/strict";
import { OsPhotosApp } from "../src/client/components/OsPhotosApp.js";
import { PhotosModel, DEFAULT_ADJUSTMENTS, ADJUSTMENT_LIMITS } from "../src/client/PhotosModel.js";
import { photosComponent, photoContract } from "./helpers/photos-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { documentReference } from "@appmage/app-sdk";
import fs from "node:fs";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

/** One open tab, and what a command that loses its work asks for. */
function oneTab(app) {
  const tab = { id: "one", title: "one.png" };
  Object.assign(app, { documentTabs: [tab], activeTabId: tab.id });
  return documentReference(app, tab);
}

test("the generated Photos schemas match the actual component", () => {
  const app = photosComponent();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const generated = agentSourceSync("apps");
  const baked = generated.apps.find(item => item.id === "org.appmage.Photos");
  assert.equal(baked.package.name, "photos");
  for (const kind of ["commands", "states"]) for (const live of app.applicationContract.describe()[kind]) {
    const item = baked[kind].find(item => item.id === live.id);
    assert.equal(item?.schemaCoverage, "source-derived", live.id);
    assert.deepEqual(item.inputSchema, JSON.parse(JSON.stringify(live.inputSchema)), live.id);
  }
  app.destroy();
});

test("Real shared lifecycle registers once and disposes exact Photos capabilities", () => {
  const app = photosComponent();
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map();
  controller.controls = new Map();
  app.uiController = controller;
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const registered = [...controller.commands.keys()];
  assert.equal(registered.length, 35);
  app.initializeCapabilities();
  assert.deepEqual([...controller.commands.keys()], registered, "managed initialization is idempotent");
  assert.throws(() => controller.registerCommand(controller.commands.get(registered[0])), /Duplicate agent command id/u);
  assert.deepEqual([...controller.commands.keys()], registered, "duplicate rejection preserves existing registration");
  const model = app.model;
  assert.equal(model.listeners.size, 4);
  app.destroy();
  assert.equal(model.listeners.size, 0);
  assert.equal(controller.commands.size, 0);
  assert.throws(() => app.changeWorkspace({ workspace: "edit" }), error => error.code === "CONTRACT_CLOSED");
  const source = fs.readFileSync(new URL("../src/client/components/OsPhotosApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /installAgentCommands|proxyController|attachApplicationContract|PhotosCommandRegistry/);
});

function createPhotosApp() {
  const app = photosComponent();
  app.model.destroy();
  app.model = new PhotosModel({
    workspace: "view",
    tool: "brush",
    primaryColor: "#2563eb",
    secondaryColor: "#ffffff",
    strokeWidth: 8,
    adjustments: { ...DEFAULT_ADJUSTMENTS },
    zoomMode: "fit",
    zoom: 1,
    pan: { x: 0, y: 0 },
    rotation: 0,
    flipX: false,
    flipY: false,
    dimensions: { width: 800, height: 600 },
    hasImage: true
  });
  app.commands = photoContract(app.model, app);
  app.applicationContract = app.commands;
  app.requestRender = () => {};
  app.resizeViewport = () => {};
  app.saveActiveFile = async () => {};
  app.exportCopy = async () => {};
  app.markActiveTabDirty = () => {};
  app._alert = async () => {};
  app._agentCommandCleanups = [];
  app._commandBindings = new Map();
  app._agentControlCleanups = new Map();
  app._agentControlElements = new Map();
  app.root = {
    querySelectorAll: () => [],
    querySelector: () => null
  };
  app.side = {
    innerHTML: "",
    appendChild: () => {},
    contains: () => true
  };
  app.stage = {
    dataset: {},
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  return app;
}

// -----------------------------------------------------------------------------
// 1. Capability Inventory & Schema Verification
// -----------------------------------------------------------------------------
test("Actual component describes all 33 commands and 6 states with strict schemas", () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);
  const description = registry.describe();

  assert.equal(description.schemaVersion, 1);
  const commandIds = description.commands.map(c => c.id).sort();
  assert.deepEqual(commandIds, [
    "photos.adjustment.set",
    "photos.adjustments.reset",
    "photos.background.set",
    "photos.brush.set",
    "photos.color.pick",
    "photos.copy",
    "photos.crop.apply",
    "photos.crop.select",
    "photos.export",
    "photos.folder.close",
    "photos.folder.open",
    "photos.folder.select",
    "photos.folder.show",
    "photos.folder.trash",
    "photos.open",
    "photos.original.show",
    "photos.paint.add",
    "photos.paint.clear",
    "photos.picture.step",
    "photos.print",
    "photos.redo",
    "photos.save",
    "photos.selection.cancel",
    "photos.show-in-files",
    "photos.slideshow.set",
    "photos.tab.close",
    "photos.tool.set",
    "photos.transform",
    "photos.trash",
    "photos.trash.restore",
    "photos.undo",
    "photos.workspace.set",
    "photos.zoom.set"
  ]);

  const stateIds = description.states.map(s => s.id).sort();
  assert.deepEqual(stateIds, [
    "photos.adjustments",
    "photos.folder",
    "photos.history",
    "photos.slideshow",
    "photos.state",
    "photos.tabs"
  ]);

  // Workspace schema
  const wsCmd = description.commands.find(c => c.id === "photos.workspace.set");
  assert.equal(wsCmd.inputSchema.type, "object");
  assert.deepEqual(wsCmd.inputSchema.properties.workspace.enum, ["view", "edit", "paint"]);
  assert.equal(wsCmd.inputSchema.additionalProperties, false);
  assert.equal(wsCmd.verification, true);

  // Zoom schema
  const zoomCmd = description.commands.find(c => c.id === "photos.zoom.set");
  assert.equal(zoomCmd.inputSchema.type, "object");
  assert.deepEqual(zoomCmd.inputSchema.properties.mode.enum, ["fit", "fill", "actual", "custom"]);
  assert.equal(zoomCmd.inputSchema.properties.factor.minimum, 0.05);
  assert.equal(zoomCmd.inputSchema.properties.factor.maximum, 32);

  // Transform schema
  const transCmd = description.commands.find(c => c.id === "photos.transform");
  assert.deepEqual(transCmd.inputSchema.properties.kind.enum, ["rotation", "flipX", "flipY"]);
  assert.deepEqual(transCmd.inputSchema.properties.amount.enum, [-270, -180, -90, 90, 180, 270]);

  // Adjustment schema
  const adjCmd = description.commands.find(c => c.id === "photos.adjustment.set");
  assert.deepEqual(adjCmd.inputSchema.properties.property.enum, [
    "brightness", "contrast", "saturation", "grayscale", "sepia", "blur", "hue"
  ]);
  assert.equal(adjCmd.inputSchema.properties.value.minimum, -180);
  assert.equal(adjCmd.inputSchema.properties.value.maximum, 200);

  // Tool schema
  const toolCmd = description.commands.find(c => c.id === "photos.tool.set");
  assert.deepEqual(toolCmd.inputSchema.properties.tool.enum, [
    "select", "pencil", "brush", "eraser", "fill", "eyedropper", "line", "rectangle", "ellipse", "text"
  ]);

  // Brush schema
  const brushCmd = description.commands.find(c => c.id === "photos.brush.set");
  assert.equal(brushCmd.inputSchema.properties.strokeWidth.minimum, 1);
  assert.equal(brushCmd.inputSchema.properties.strokeWidth.maximum, 80);
});

// -----------------------------------------------------------------------------
// 2. Synchronous State Reading & Notification
// -----------------------------------------------------------------------------
test("Photos states read synchronously and notify subscribers on changes", async () => {
  const domain = new PhotosModel({
    dimensions: { width: 1920, height: 1080 },
    hasImage: true
  });
  const registry = photoContract(domain);

  let notified = 0;
  registry.subscribe(() => { notified++; });

  const stateOutcome = registry.read("photos.state");
  assert.equal(stateOutcome.value.workspace, "view");
  assert.equal(stateOutcome.value.tool, "brush");
  assert.equal(stateOutcome.value.hasImage, true);
  assert.deepEqual(stateOutcome.value.dimensions, { width: 1920, height: 1080 });

  const adjOutcome = registry.read("photos.adjustments");
  assert.equal(adjOutcome.value.brightness, 100);
  assert.equal(adjOutcome.value.blur, 0);

  const histOutcome = registry.read("photos.history");
  assert.equal(histOutcome.value.canUndo, false);
  assert.equal(histOutcome.value.canRedo, false);

  // Execute a command and observe state change & notifications
  await registry.execute("photos.workspace.set", { workspace: "edit" });
  assert.equal(registry.read("photos.state").value.workspace, "edit");
  assert.ok(notified > 0);
});

// -----------------------------------------------------------------------------
// 3. Workspace Switching & Tool Selection
// -----------------------------------------------------------------------------
test("photos.workspace.set and photos.tool.set switch modes with verification", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);

  const wsOutcome = await registry.execute("photos.workspace.set", { workspace: "paint" });
  assert.equal(wsOutcome.verification.passed, true);
  assert.equal(domain.workspace, "paint");

  const toolOutcome = await registry.execute("photos.tool.set", { tool: "pencil" });
  assert.equal(toolOutcome.verification.passed, true);
  assert.equal(domain.tool, "pencil");

  // Rejects invalid workspace or tool
  await assert.rejects(
    registry.execute("photos.workspace.set", { workspace: "invalid-mode" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("photos.tool.set", { tool: "magic-wand" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

// -----------------------------------------------------------------------------
// 4. Zoom Modes & Custom Factors
// -----------------------------------------------------------------------------
test("photos.zoom.set handles fit, fill, actual, and custom bounded factors", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);

  await registry.execute("photos.zoom.set", { mode: "fill" });
  assert.equal(domain.zoomMode, "fill");

  await registry.execute("photos.zoom.set", { mode: "actual" });
  assert.equal(domain.zoomMode, "actual");

  await registry.execute("photos.zoom.set", { mode: "custom", factor: 2.5 });
  assert.equal(domain.zoomMode, "custom");
  assert.equal(domain.zoom, 2.5);

  // Rejects out-of-range factor
  await assert.rejects(
    registry.execute("photos.zoom.set", { mode: "custom", factor: 100 }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("photos.zoom.set", { mode: "custom", factor: 0.001 }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

// -----------------------------------------------------------------------------
// 5. Transforms, Inversion, and History Stacking
// -----------------------------------------------------------------------------
test("Photos validation rejects without partial state changes and normalizes negative turns", () => {
  const domain = new PhotosModel({ hasImage: true });
  const before = domain.getState();
  assert.throws(() => domain.setZoom("custom", 100), /between 0.05 and 32/u);
  assert.deepEqual(domain.getState(), before, "invalid zoom cannot change mode");
  assert.throws(() => domain.setBrush({ primaryColor: "#ff0000", strokeWidth: 100 }), /between 1 and 80/u);
  assert.deepEqual(domain.getState(), before, "invalid brush width cannot partially change color");
  domain.transform("rotation", -3690);
  assert.equal(domain.rotation, 270, "all integer quarter-turns normalize into [0,360)");
});

test("photos.transform applies rotation and flips, creating undoable history", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);

  // Rotate right 90 degrees
  const rot1 = await registry.execute("photos.transform", { kind: "rotation", amount: 90 });
  assert.equal(rot1.verification.passed, true);
  assert.equal(domain.rotation, 90);
  assert.equal(domain.history.canUndo, true);

  // Flip horizontal: on a picture turned on its side that is the opened picture's other axis
  const flip = await registry.execute("photos.transform", { kind: "flipX" });
  assert.equal(flip.verification.passed, true);
  assert.equal(domain.flipY, true);

  // Undo flip
  const undoOutcome = await registry.execute("photos.undo", {});
  assert.equal(undoOutcome.verification.passed, true);
  assert.equal(domain.flipY, false);
  assert.equal(domain.rotation, 90);

  // Undo rotation
  await registry.execute("photos.undo", {});
  assert.equal(domain.rotation, 0);

  // Redo rotation
  const redoOutcome = await registry.execute("photos.redo", {});
  assert.equal(redoOutcome.verification.passed, true);
  assert.equal(domain.rotation, 90);
});

// -----------------------------------------------------------------------------
// 6. Non-Destructive Adjustments & Reset
// -----------------------------------------------------------------------------
test("photos.adjustment.set bounds values per property and photos.adjustments.reset restores defaults", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const app = photosComponent(), registry = photoContract(domain, app), document = oneTab(app);

  // Set brightness to 150
  const adjOutcome = await registry.execute("photos.adjustment.set", {
    property: "brightness",
    value: 150
  });
  assert.equal(adjOutcome.verification.passed, true);
  assert.equal(domain.adjustments.brightness, 150);

  // Set blur to 15
  await registry.execute("photos.adjustment.set", {
    property: "blur",
    value: 15
  });
  assert.equal(domain.adjustments.blur, 15);

  // Rejects blur > 20 (even though general schema allows up to 200, domain enforces property bounds)
  await assert.rejects(
    registry.execute("photos.adjustment.set", {
      property: "blur",
      value: 50
    }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );

  // Rejects grayscale > 100
  await assert.rejects(
    registry.execute("photos.adjustment.set", {
      property: "grayscale",
      value: 150
    }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );

  // Reset adjustments
  const resetOutcome = await registry.execute("photos.adjustments.reset", { document });
  assert.equal(resetOutcome.verification.passed, true);
  assert.deepEqual(domain.adjustments, DEFAULT_ADJUSTMENTS);

  // Undo reset restores custom adjustments
  await registry.execute("photos.undo", {});
  assert.equal(domain.adjustments.brightness, 150);
  assert.equal(domain.adjustments.blur, 15);
});

// -----------------------------------------------------------------------------
// 7. Brush Configuration
// -----------------------------------------------------------------------------
test("photos.brush.set configures colors and bounded stroke width", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);

  const brushOutcome = await registry.execute("photos.brush.set", {
    primaryColor: "#ff0000",
    strokeWidth: 24
  });
  assert.equal(brushOutcome.verification.passed, true);
  assert.equal(domain.primaryColor, "#ff0000");
  assert.equal(domain.strokeWidth, 24);

  // Rejects stroke width < 1 or > 80
  await assert.rejects(
    registry.execute("photos.brush.set", { strokeWidth: 0 }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    registry.execute("photos.brush.set", { strokeWidth: 100 }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

// -----------------------------------------------------------------------------
// 8. Selection, Crop Lifecycle, and Transform Guard
// -----------------------------------------------------------------------------
test("photos.crop.apply requires a valid selection", async () => {
  let cropApplied = false;
  const domain = new PhotosModel({
    dimensions: { width: 1000, height: 800 },
    hasImage: true,
    delegate: {
      onApplyCrop: async (rect) => {
        cropApplied = true;
        domain.dimensions = { width: rect.width, height: rect.height };
      }
    }
  });
  const registry = photoContract(domain);

  // Crop is disabled with no selection
  const desc = registry.describe();
  const cropCmd = desc.commands.find(c => c.id === "photos.crop.apply");
  assert.equal(cropCmd.enabled, false);

  await assert.rejects(
    registry.execute("photos.crop.apply", {}),
    /Unavailable: photos.crop.apply/
  );

  // Set valid selection
  domain.setSelection({ x: 100, y: 100, width: 400, height: 300 });
  assert.equal(registry.describe().commands.find(c => c.id === "photos.crop.apply").enabled, true);

  // A turned picture can be cropped too: the selection is on the picture itself
  domain.rotation = 90;
  assert.equal(registry.describe().commands.find(c => c.id === "photos.crop.apply").enabled, true);

  const cropOutcome = await registry.execute("photos.crop.apply", {});
  assert.equal(cropOutcome.verification.passed, true);
  assert.equal(cropApplied, true);
  assert.deepEqual(domain.dimensions, { width: 400, height: 300 });
  assert.equal(domain.selection, null);
  assert.equal(domain.workspace, "edit");
});

test("photos.selection.cancel clears active selection", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);

  domain.setSelection({ x: 50, y: 50, width: 200, height: 150 });
  assert.ok(domain.selection);

  const outcome = await registry.execute("photos.selection.cancel", {});
  assert.equal(outcome.verification.passed, true);
  assert.equal(domain.selection, null);
});

// -----------------------------------------------------------------------------
// 9. Paint Clear and Dirty Tracking
// -----------------------------------------------------------------------------
test("photos.paint.clear dispatches to delegate and marks dirty", async () => {
  let cleared = false;
  const domain = new PhotosModel({
    hasImage: true,
    delegate: {
      onClearPaint: () => { cleared = true; }
    }
  });
  const app = photosComponent(), registry = photoContract(domain, app), document = oneTab(app);

  const outcome = await registry.execute("photos.paint.clear", { document });
  assert.equal(outcome.verification.passed, true);
  assert.equal(cleared, true);
  assert.equal(domain.isDirty, true);
});

// -----------------------------------------------------------------------------
// 10. Persistence Lifecycle: Save & Export
// -----------------------------------------------------------------------------
test("photos.save and photos.export require active loaded image", async () => {
  let saved = false;
  let exported = false;
  const domain = new PhotosModel({
    hasImage: false,
    delegate: {
      onSave: async () => {
        saved = true;
        return {
          saved: true,
          sha256: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        };
      },
      onExport: async () => {
        exported = true;
        return {
          exported: true,
          durable: true,
          sha256: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        };
      }
    }
  });
  const registry = photoContract(domain);

  // Both commands disabled when hasImage is false
  assert.equal(registry.describe().commands.find(c => c.id === "photos.save").enabled, false);
  assert.equal(registry.describe().commands.find(c => c.id === "photos.export").enabled, false);

  await assert.rejects(registry.execute("photos.save", {}), /Unavailable: photos.save/);
  await assert.rejects(registry.execute("photos.export", {}), /Unavailable: photos.export/);

  // Enable image
  domain.setDocument({ width: 640, height: 480, hasImage: true });
  domain.markDirty(true);

  const saveOutcome = await registry.execute("photos.save", { filePath: "/tmp/sample.png" });
  assert.equal(saveOutcome.verification.passed, true);
  assert.equal(saved, true);
  assert.equal(domain.isDirty, false);

  const exportOutcome = await registry.execute("photos.export", { filePath: "/tmp/exported.png" });
  assert.equal(exportOutcome.verification.passed, true);
  assert.equal(exported, true);
});

test("photos.save propagates failures and cancellation without clearing dirty state", async () => {
  const domain = new PhotosModel({
    hasImage: true,
    isDirty: true,
    delegate: {
      onSave: async (input) => {
        if (input.filePath === "/tmp/fail.png") {
          throw new Error("Disk full or permission denied");
        }
        if (input.filePath === "/tmp/cancel.png") {
          return { saved: false, cancelled: true };
        }
        return {
          saved: true,
          filePath: input.filePath || "/tmp/saved.png",
          sha256: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        };
      }
    }
  });
  const registry = photoContract(domain);

  // 1. Failure throws and dirty state is preserved
  await assert.rejects(
    registry.execute("photos.save", { filePath: "/tmp/fail.png" }),
    /Disk full or permission denied/
  );
  assert.equal(domain.isDirty, true, "Dirty state must remain true upon save failure");

  // 2. Cancellation propagates rejection without clearing dirty state
  await assert.rejects(
    registry.execute("photos.save", { filePath: "/tmp/cancel.png" }),
    /Save cancelled by user/
  );
  assert.equal(domain.isDirty, true, "Dirty state must remain true upon save cancellation");
});

test("photos.save and photos.export refuse to synthesize success when delegates are absent", async () => {
  const domain = new PhotosModel({
    hasImage: true,
    isDirty: true
  });
  const registry = photoContract(domain);

  await assert.rejects(
    registry.execute("photos.save", { filePath: "/tmp/test.png" }),
    /Save delegate unavailable/
  );
  assert.equal(domain.isDirty, true, "Dirty state must not be cleared when delegate is absent");

  await assert.rejects(
    registry.execute("photos.export", { filePath: "/tmp/test.png" }),
    /Export delegate unavailable/
  );
});

test("photos.save fails verification when sha256 digest proof is missing", async () => {
  const domain = new PhotosModel({
    hasImage: true,
    isDirty: true,
    delegate: {
      onSave: async () => ({ saved: true }) // missing sha256
    }
  });
  const registry = photoContract(domain);
  await assert.rejects(
    registry.execute("photos.save", { filePath: "/tmp/test.png" }),
    /Verification failed: photos\.save/
  );
});

test("photos.export distinguishes durable file export from browser download dispatch", async () => {
  const domain = new PhotosModel({
    hasImage: true,
    delegate: {
      onExport: async (input) => {
        if (input.filePath) {
          return { exported: true, durable: true, filePath: input.filePath, sha256: "sha256:abc" };
        }
        return { exported: false, durable: false, dispatched: true, unverified: true };
      }
    }
  });
  const registry = photoContract(domain);

  // Durable export with filePath
  const durableOutcome = await registry.execute("photos.export", { filePath: "/tmp/test.png" });
  assert.equal(durableOutcome.verification.supported, true);
  assert.equal(durableOutcome.verification.passed, true);

  // Browser download dispatch without filePath
  const browserOutcome = await registry.execute("photos.export", {});
  assert.equal(browserOutcome.verification.supported, false);
  assert.equal(browserOutcome.result.dispatched, true);
});

test("OsPhotosApp.savePhoto and exportToFile enforce writeFileVerified hash proof and handle rejections", async () => {
  const app = createPhotosApp();
  const tab = {
    path: "/home/user/Pictures/sample.png",
    title: "sample.png",
    content: "initial-base64",
    originalContent: "initial-base64",
    dirty: true
  };
  Object.defineProperty(app, "currentTab", { value: tab, configurable: true, writable: true });
  app._renderTabStrip = () => {};

  app.encodedBase64 = async () => ({
    blob: new Blob(["sample-image-data"], { type: "image/png" }),
    base64: Buffer.from("sample-image-data").toString("base64")
  });

  // 1. Successful writeFileVerified updates tab and clears dirty
  app.rpc = async (method, params) => {
    assert.equal(method, "FileManagerRpc.writeFileVerified");
    assert.equal(params.filePath, tab.path);
    assert.ok(params.expectedSha256.startsWith("sha256:"));
    return { success: true, sha256: params.expectedSha256, bytes: 17, atomic: true };
  };

  const saveRes = await app.savePhoto(tab, tab.path);
  assert.equal(saveRes.saved, true);
  assert.equal(tab.dirty, false);
  assert.ok(saveRes.sha256.startsWith("sha256:"));

  // 2. Hash mismatch or failure throws and preserves dirty state
  tab.dirty = true;
  app.rpc = async () => {
    throw Object.assign(new Error("On-disk file digest differs from exported bytes"), { code: "DURABLE_VERIFY_FAILED" });
  };
  await assert.rejects(app.savePhoto(tab, tab.path), { code: "DURABLE_VERIFY_FAILED" });
  assert.equal(tab.dirty, true, "Dirty state must remain true on write verification failure");

  // 3. exportToFile with successful writeFileVerified returns durable export result
  app.rpc = async (_method, params) => ({
    success: true,
    sha256: params.expectedSha256,
    bytes: 17,
    atomic: true
  });
  const exportRes = await app.exportToFile("/home/user/Pictures/exported.png");
  assert.equal(exportRes.exported, true);
  assert.equal(exportRes.durable, true);
  assert.ok(exportRes.sha256.startsWith("sha256:"));
});

// -----------------------------------------------------------------------------
// 11. UiController Integration
// -----------------------------------------------------------------------------
test("Photos connects to UiController with verified execution", async () => {
  const domain = new PhotosModel({ hasImage: true });
  const registry = photoContract(domain);
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map();
  controller.controls = new Map();
  const registered = controller.commands;
  const cleanup = registry.connectUi(controller);
  assert.throws(() => registry.connectUi(controller), /Duplicate agent command id/u);
  assert.ok(registered.has("photos.workspace.set"));
  assert.ok(registered.has("photos.transform"));
  assert.ok(registered.has("app.state.read"));

  // Execute via UiController registered runner
  const wsCmd = registered.get("photos.workspace.set");
  const result = await wsCmd.run({ workspace: "paint" });
  assert.equal(result.result.workspace, "paint");
  assert.equal(result.verification.passed, true);

  cleanup();
  assert.equal(registered.size, 0);
});

// -----------------------------------------------------------------------------
// 12. Component Command Bindings & Parity
// -----------------------------------------------------------------------------
test("OsPhotosApp binds commands to DOM elements with shared executor parity", async () => {
  const app = createPhotosApp();
  const button = {
    dataset: {},
    disabled: false,
    isConnected: true,
    addEventListener(event, handler) { this._handler = handler; },
    removeEventListener() { this._handler = null; },
    click() { this._handler?.({ preventDefault: () => {} }); }
  };

  // Bind command to mock element
  app.bindCommand(button, {
    commandId: "photos.workspace.set",
    input: { workspace: "edit" }
  });

  assert.equal(button.dataset.agentCommandBound, "true");
  assert.equal(button.dataset.command, "photos.workspace.set");

  // Clicking the element runs the shared contract command
  button.click();
  // Allow async execute to settle
  await new Promise(r => setTimeout(r, 10));
  assert.equal(app.model.workspace, "edit");

  // Dynamic region release cleans up bindings
  const container = {
    contains: (el) => el === button
  };
  const released = app.releaseCommandBindings(container);
  assert.equal(released, 1);
  assert.equal(button.dataset.agentCommandBound, undefined);
});

// -----------------------------------------------------------------------------
// 13. Live Runner Guards: Preflight, Fixture Isolation, and Verified Cleanup
// -----------------------------------------------------------------------------
test("photos live contract preflight enforces native window and controller isolation", async () => {
  const { startPreflight } = await import("../../../../../scripts/test/photos-live-contract.mjs");

  // Clean baseline passes
  assert.deepEqual(startPreflight({ windows: [], controllers: [] }), { safe: true, problems: [] });

  // Native window presence blocks
  const winBlocked = startPreflight({
    windows: [{ id: "win-1", appId: "org.appmage.Photos", windowInstanceId: "w1" }],
    controllers: []
  });
  assert.equal(winBlocked.safe, false);
  assert.match(winBlocked.problems[0], /PHOTOS_OPEN/);

  // Native app ID presence blocks
  const nativeAppBlocked = startPreflight({
    windows: [{ id: "win-2", nativeAppId: "org.appmage.Photos", windowInstanceId: "w2" }],
    controllers: []
  });
  assert.equal(nativeAppBlocked.safe, false);
  assert.match(nativeAppBlocked.problems[0], /PHOTOS_OPEN/);

  // Controller presence blocks
  const ctrlBlocked = startPreflight({
    windows: [],
    controllers: [{ appId: "org.appmage.Photos", controllerInstanceId: "c1" }]
  });
  assert.equal(ctrlBlocked.safe, false);
  assert.match(ctrlBlocked.problems[0], /PHOTOS_CONTROLLER_CONNECTED/);

  // Unreadable arrays block
  const unreadable = startPreflight({ windows: null, controllers: null });
  assert.equal(unreadable.safe, false);
  assert.ok(unreadable.problems.includes("UNREADABLE_WINDOWS"));
  assert.ok(unreadable.problems.includes("UNREADABLE_CONTROLLERS"));
});

test("prepareFixture never mutates external fixtures and copies into owned tempDir", async () => {
  const { prepareFixture, readPngDimensions } = await import("../../../../../scripts/test/photos-live-contract.mjs");
  const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "photos-test-fixture-"));
  const externalDir = await mkdtemp(path.join(os.tmpdir(), "photos-test-ext-"));
  try {
    const externalPath = path.join(externalDir, "external.png");
    const originalContent = Buffer.from("fake-png-content-do-not-overwrite");
    await writeFile(externalPath, originalContent);

    // Prepare fixture with external path
    const target = await prepareFixture({ externalFixturePath: externalPath, tempDir });
    assert.notEqual(target, externalPath, "Fixture target must not be the external path");
    assert.ok(target.startsWith(tempDir), "Fixture target must be inside tempDir");

    // External file remains unchanged
    const externalContent = await readFile(externalPath);
    assert.deepEqual(externalContent, originalContent, "External fixture must never be overwritten");

    // Prepare fixture without external path creates valid synthetic PNG
    const syntheticTarget = await prepareFixture({ externalFixturePath: null, tempDir });
    assert.ok(syntheticTarget.startsWith(tempDir));
    const syntheticBuf = await readFile(syntheticTarget);
    const dims = readPngDimensions(syntheticBuf);
    assert.equal(dims.width, 32);
    assert.equal(dims.height, 16);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    await rm(externalDir, { recursive: true, force: true });
  }
});

test("cleanupSession closes exact owned windows via DesktopWindowRpc.performAction and verifies removal without swallowing errors", async () => {
  const { cleanupSession } = await import("../../../../../scripts/test/photos-live-contract.mjs");

  const closedActions = [];
  const mockRpc = async (method, params) => {
    if (method === "DesktopWindowRpc.performAction") {
      closedActions.push(params);
      return { success: true };
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };

  let mockWindows = [
    { id: "win-100", appId: "org.appmage.Photos", windowInstanceId: "owned-w1" },
    { id: "win-200", appId: "org.appmage.Terminal", windowInstanceId: "other-w2" }
  ];
  let mockSurfaces = [
    { appId: "org.appmage.Photos", windowInstanceId: "owned-w1", controllerInstanceId: "c1" }
  ];

  // Run cleanup where removal succeeds immediately
  await cleanupSession({
    owned: ["owned-w1"],
    listWindows: async () => {
      const res = [...mockWindows];
      mockWindows = mockWindows.filter(w => w.windowInstanceId !== "owned-w1");
      return res;
    },
    surfaces: async () => {
      const res = [...mockSurfaces];
      mockSurfaces = mockSurfaces.filter(s => s.windowInstanceId !== "owned-w1");
      return res;
    },
    rpc: mockRpc,
    tempDir: null,
    timeout: 1000
  });

  // Verified performAction close on exact native ID
  assert.equal(closedActions.length, 1);
  assert.deepEqual(closedActions[0], { id: "win-100", action: "close" });

  // Assert timeout fails if window or surface fails to disappear (zero swallowed errors)
  await assert.rejects(
    cleanupSession({
      owned: ["stuck-window"],
      listWindows: async () => [{ id: "win-stuck", appId: "org.appmage.Photos", windowInstanceId: "stuck-window" }],
      surfaces: async () => [],
      rpc: mockRpc,
      tempDir: null,
      timeout: 150,
      interval: 50
    }),
    /Timed out waiting for owned Photos teardown/
  );
});

test("photos live contract source strictly adheres to cleanup and preflight invariants", async () => {
  const fs = await import("node:fs/promises");
  const source = await fs.readFile(
    new URL("../../../../../scripts/test/photos-live-contract.mjs", import.meta.url),
    "utf8"
  );

  // Prohibit obsolete or nonexistent closeWindow RPC
  assert.ok(!source.includes("closeWindow"), "photos live contract must not call nonexistent DesktopWindowRpc.closeWindow");
  assert.ok(source.includes("DesktopWindowRpc.performAction"), "photos live contract must use DesktopWindowRpc.performAction");
  assert.ok(source.includes("DesktopWindowRpc.listWindows"), "photos live contract must check DesktopWindowRpc.listWindows");

  // Prohibit empty catch blocks around cleanup
  assert.ok(!/catch\s*\(\s*\)\s*\{\s*\}/.test(source), "photos live contract must not contain empty catch blocks that swallow errors");
});
