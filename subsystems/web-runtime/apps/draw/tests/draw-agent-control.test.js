import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OsDrawApp } from "../src/client/components/OsDrawApp.js";
import { DrawModel } from "../src/client/DrawModel.js";
import { drawComponent, drawContract, capabilityFixture, drawUiController } from "./helpers/draw-component-fixture.js";
import { hitElement } from "../src/client/DrawingGeometry.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

test("the generated Draw capability schemas match the actual component", async () => {
  const app = drawComponent();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const generated = (await agentSource("apps"));
  const baked = generated.apps.find(item => item.id === "org.appmage.Draw");
  assert.equal(baked.package.name, "draw");
  for (const kind of ["commands", "states"]) for (const live of app.applicationContract.describe()[kind]) {
    const item = baked[kind].find(item => item.id === live.id);
    assert.equal(item?.schemaCoverage, "source-derived", live.id);
    assert.deepEqual(item.inputSchema, JSON.parse(JSON.stringify(live.inputSchema)), live.id);
  }
  app.destroy();
});

test("actual Draw lifecycle registers once, refuses duplicates, and restores fixture globals", () => {
  const baseline = { document: globalThis.document, window: globalThis.window };
  const app = drawComponent();
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map(); controller.controls = new Map();
  app.uiController = controller;
  app.initializeCapabilities(); app.markCapabilitiesReady();
  const keys = [...controller.commands.keys()];
  assert.equal(keys.length, 28);
  app.initializeCapabilities();
  assert.deepEqual([...controller.commands.keys()], keys);
  assert.throws(() => controller.registerCommand(controller.commands.get(keys[0])), /Duplicate agent command id/u);
  assert.equal(app.model._listeners.size, 3);
  app.destroy();
  assert.equal(app.model._listeners.size, 0);
  assert.equal(controller.commands.size, 0);
  assert.throws(() => app.chooseTool({ tool: "brush" }), error => error.code === "CONTRACT_CLOSED");
  assert.equal(globalThis.document, baseline.document);
  assert.equal(globalThis.window, baseline.window);
});

test("inherited Draw tab commands require real selection/new-tab state changes", async () => {
  const owner = Object.create(OsDrawApp.prototype);
  const commands = new Map();
  Object.assign(owner, {
    config: { tabsEnabled: true }, tabs: [{ id: "first" }, { id: "second" }], activeTabId: "first",
    _agentTabCommandCleanups: [],
    uiController: { registerCommand(descriptor) { commands.set(descriptor.id, descriptor); return () => commands.delete(descriptor.id); } },
    selectTab(id) { this.activeTabId = id; },
    async _addTabCallback() { this.tabs.push({ id: "created" }); this.activeTabId = "created"; },
  });
  owner.installAgentTabCommands();
  const select = commands.get("app.tab.select"), create = commands.get("app.tab.new");
  const selected = await select.run("second");
  assert.equal(select.verify("second", selected).passed, true);
  assert.equal(owner.activeTabId, "second");
  assert.throws(() => select.run("missing"), { code: "TAB_NOT_FOUND" });
  const created = await create.run({});
  assert.equal(create.verify({}, created).passed, true);
  owner._addTabCallback = async () => {};
  assert.equal(create.verify({}, await create.run({})).passed, false, "dispatch without creation is not success");
  for (const cleanup of owner._agentTabCommandCleanups) cleanup();
  assert.equal(commands.size, 0);
});

function createMockDrawApp(domainConfig = {}) {
  const app = drawComponent();
  app.model = new DrawModel(domainConfig, app);
  app.commands = drawContract(app.model, undefined, app);
  app.applicationContract = app.commands;
  app._domainUnsubscribe = null;
  app._toolBtns = {};
  app._commandBindings = new Map();
  app._agentControlCleanups = new Map();
  app._agentControlElements = new Map();
  app._agentCommandCleanups = [];
  app._agentMenuCommandCleanups = [];
  app._agentTabCommandCleanups = [];
  app._componentHotkeys = new Set();
  app._rdsHandlers = new Map();
  app.config = { readEncoding: "utf8" };
  app.log = { debug() {}, info() {}, warn() {}, error() {} };

  app.documentTabs = [
    {
      id: "tab-1",
      path: "/home/user/Pictures/test.excalidraw",
      title: "test.excalidraw",
      content: JSON.stringify({ elements: [] }),
      originalContent: JSON.stringify({ elements: [] }),
      dirty: false
    }
  ];
  app.activeTabId = "tab-1";

  Object.defineProperty(app, "currentTab", {
    get() {
      return this.documentTabs.find(t => t.id === this.activeTabId);
    },
    configurable: true
  });

  app.newUntitledTab = () => {
    const newId = `tab-${Math.random().toString(36).slice(2, 8)}`;
    const tab = {
      id: newId,
      path: null,
      title: "Untitled.excalidraw",
      content: JSON.stringify({ elements: [] }),
      originalContent: JSON.stringify({ elements: [] }),
      dirty: false
    };
    app.documentTabs.push(tab);
    app.activeTabId = newId;
    return tab;
  };

  app.loadFile = async (filePath) => {
    const newId = `tab-${Math.random().toString(36).slice(2, 8)}`;
    const tab = {
      id: newId,
      path: filePath,
      title: path.basename(filePath),
      content: JSON.stringify({ elements: [] }),
      originalContent: JSON.stringify({ elements: [] }),
      dirty: false
    };
    app.documentTabs.push(tab);
    app.activeTabId = newId;
    return tab;
  };

  app.selectTab = (id) => {
    app.activeTabId = id;
  };

  app.closeTabDirect = async (id) => {
    const idx = app.documentTabs.findIndex(t => t.id === id);
    if (idx !== -1) app.documentTabs.splice(idx, 1);
  };

  app.saveFile = async (tab) => {
    tab.originalContent = tab.content;
    tab.dirty = false;
    return true;
  };

  app.rpc = async (method, params) => {
    if (method === "FileManagerRpc.readFile") {
      return { content: app.currentTab?.content || "" };
    }
    return { success: true };
  };

  app.canvas = {
    width: 800,
    height: 600,
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    toDataURL: () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  };
  app.ctx = {
    clearRect: () => {},
    save: () => {},
    restore: () => {},
    translate: () => {},
    scale: () => {},
    beginPath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    stroke: () => {},
    fill: () => {},
    fillRect: () => {},
    strokeRect: () => {},
    arc: () => {},
    closePath: () => {},
    setLineDash: () => {},
    fillText: () => {}
  };

  app.redraw = () => {};
  app._onCanvasChange = () => {};
  app.markActiveTabDirty = (dirty) => { if (app.currentTab) app.currentTab.dirty = dirty; };
  app._updateMenu = () => {};
  app.t = (k) => k;

  return app;
}

// -----------------------------------------------------------------------------
// 1. Capability Inventory & Schema Verification
// -----------------------------------------------------------------------------
test("Actual component describes all 26 commands and 3 states with strict schemas", () => {
  const domain = new DrawModel();
  const registry = drawContract(domain);
  const desc = registry.describe();

  assert.equal(desc.commands.length, 26);
  assert.equal(desc.states.length, 3);

  const commandIds = desc.commands.map(c => c.id).sort();
  assert.deepEqual(commandIds, [
    "document.save",
    "draw.background.set",
    "draw.canvas.clear",
    "draw.canvas.pan",
    "draw.document.new",
    "draw.document.open",
    "draw.document.save-as",
    "draw.element.add",
    "draw.element.copy",
    "draw.element.delete",
    "draw.element.duplicate",
    "draw.element.move",
    "draw.element.resize",
    "draw.export.json",
    "draw.export.png",
    "draw.paste",
    "draw.picture.insert",
    "draw.print",
    "draw.redo",
    "draw.selection.set",
    "draw.style.set",
    "draw.tab.close",
    "draw.tab.select",
    "draw.tool.set",
    "draw.undo",
    "draw.zoom.set"
  ]);

  const stateIds = desc.states.map(s => s.id).sort();
  assert.deepEqual(stateIds, ["draw.elements", "draw.state", "draw.tabs"]);

  for (const cmd of desc.commands) {
    assert.ok(cmd.description, `Command ${cmd.id} must have description`);
    assert.ok(cmd.inputSchema, `Command ${cmd.id} must have inputSchema`);
    assert.equal(cmd.inputSchema.type, "object", `Command ${cmd.id} schema must be object`);
  }
});

// -----------------------------------------------------------------------------
// 2. Synchronous State & Boundedness
// -----------------------------------------------------------------------------
test("DrawModel state is bounded, observable, and initial defaults are correct", () => {
  const domain = new DrawModel();
  const state = domain.getState();

  assert.equal(state.activeTool, "brush");
  assert.equal(state.strokeColor, "#ffffff");
  assert.equal(state.fillColor, "transparent");
  assert.equal(state.strokeWidth, 3);
  assert.equal(state.strokeOpacity, 1.0);
  assert.equal(state.strokeStyle, "solid");
  assert.equal(state.zoom, 1.0);
  assert.equal(state.elementCount, 0);
  assert.equal(state.undoCount, 0);
  assert.equal(state.redoCount, 0);

  // Observable notification
  let notificationCount = 0;
  const unsubscribe = domain.subscribe((s) => {
    notificationCount++;
    assert.equal(typeof s, "object");
  });

  domain.setTool("line");
  assert.equal(notificationCount, 1);
  assert.equal(domain.activeTool, "line");

  unsubscribe();
  domain.setTool("rect");
  assert.equal(notificationCount, 1); // Unsubscribed, no additional notifications
});

// -----------------------------------------------------------------------------
// 3. Tool Switching & Negative Validation
// -----------------------------------------------------------------------------
test("draw.tool.set validates input schema, switches active tool, and rejects unknown tools", async () => {
  const domain = new DrawModel();
  const feature = capabilityFixture(domain);
  const toolCmd = feature.commands.find(c => c.id === "draw.tool.set");

  // Valid tools
  for (const tool of ["select", "brush", "line", "arrow", "rect", "circle", "triangle", "text", "eraser"]) {
    const res = await toolCmd.execute({ tool });
    assert.equal(res.activeTool, tool);
    const verification = toolCmd.verify({ tool }, res);
    assert.equal(verification.verified, true);
    assert.equal(verification.activeTool, tool);
  }

  // Invalid tool
  await assert.rejects(
    async () => toolCmd.execute({ tool: "laser" }),
    error => error.code === "INVALID_COMMAND_INPUT"
  );
});

// -----------------------------------------------------------------------------
// 4. Style Settings & Parameter Bounds
// -----------------------------------------------------------------------------
test("draw.style.set updates strokeColor, fillColor, strokeWidth, strokeOpacity, and strokeStyle with boundary validation", async () => {
  const domain = new DrawModel();
  const feature = capabilityFixture(domain);
  const styleCmd = feature.commands.find(c => c.id === "draw.style.set");

  // Valid updates
  const res1 = await styleCmd.execute({
    strokeColor: "#ff0000",
    fillColor: "#00ff00",
    strokeWidth: 12,
    strokeOpacity: 0.8,
    strokeStyle: "dashed"
  });
  assert.equal(res1.strokeColor, "#ff0000");
  assert.equal(res1.fillColor, "#00ff00");
  assert.equal(res1.strokeWidth, 12);
  assert.equal(res1.strokeOpacity, 0.8);
  assert.equal(res1.strokeStyle, "dashed");

  const v1 = styleCmd.verify({ strokeColor: "#ff0000", strokeWidth: 12 }, res1);
  assert.equal(v1.verified, true);

  // Boundary checks: strokeWidth must be 1-40
  await assert.rejects(async () => styleCmd.execute({ strokeWidth: 0 }), error => error.code === "INVALID_COMMAND_INPUT");
  await assert.rejects(async () => styleCmd.execute({ strokeWidth: 41 }), error => error.code === "INVALID_COMMAND_INPUT");

  // Boundary checks: strokeOpacity must be 0.1-1.0
  await assert.rejects(async () => styleCmd.execute({ strokeOpacity: 0.05 }), error => error.code === "INVALID_COMMAND_INPUT");
  await assert.rejects(async () => styleCmd.execute({ strokeOpacity: 1.1 }), error => error.code === "INVALID_COMMAND_INPUT");

  // Stroke style enum
  await assert.rejects(async () => styleCmd.execute({ strokeStyle: "wavy" }), error => error.code === "INVALID_COMMAND_INPUT");
});

// -----------------------------------------------------------------------------
// 5. Zoom & Viewport Controls
// -----------------------------------------------------------------------------
test("draw.zoom.set handles in, out, reset, and bounded factor modes correctly", async () => {
  const domain = new DrawModel({ zoom: 1.0, panX: 50, panY: 50 });
  const feature = capabilityFixture(domain);
  const zoomCmd = feature.commands.find(c => c.id === "draw.zoom.set");

  // Zoom in
  const r1 = await zoomCmd.execute({ mode: "in" });
  assert.equal(r1.zoom, 1.1);

  // Zoom out
  const r2 = await zoomCmd.execute({ mode: "out" });
  assert.equal(r2.zoom, 1.0);

  // Zoom factor
  const r3 = await zoomCmd.execute({ mode: "factor", factor: 2.5 });
  assert.equal(r3.zoom, 2.5);

  // Zoom reset
  const r4 = await zoomCmd.execute({ mode: "reset" });
  assert.equal(r4.zoom, 1.0);
  assert.equal(r4.panX, 0);
  assert.equal(r4.panY, 0);

  // Negative bounds
  await assert.rejects(async () => zoomCmd.execute({ mode: "factor", factor: 0.1 }), error => error.code === "INVALID_COMMAND_INPUT");
  await assert.rejects(async () => zoomCmd.execute({ mode: "factor", factor: 5.0 }), error => error.code === "INVALID_COMMAND_INPUT");
  await assert.rejects(async () => zoomCmd.execute({ mode: "unknown" }), error => error.code === "INVALID_COMMAND_INPUT");
});

// -----------------------------------------------------------------------------
// 6. Vector Element Management
// -----------------------------------------------------------------------------
test("draw.element.add validates element schema, pushes undo state, and clears redo stack", async () => {
  const domain = new DrawModel();
  const feature = capabilityFixture(domain);
  const addCmd = feature.commands.find(c => c.id === "draw.element.add");

  const elem1 = { type: "rect", x: 10, y: 10, w: 100, h: 80 };
  const r1 = await addCmd.execute({ element: elem1 });
  assert.equal(r1.added, true);
  assert.equal(r1.elementCount, 1);
  assert.equal(domain.undoCount, 1);
  assert.equal(domain.redoCount, 0);

  const elem2 = { type: "circle", x: 200, y: 200, r: 50 };
  const r2 = await addCmd.execute({ element: elem2 });
  assert.equal(r2.elementCount, 2);

  const verification = addCmd.verify({ element: elem2 }, r2);
  assert.equal(verification.verified, true);
  assert.equal(verification.elementCount, 2);

  // Reject element without type
  await assert.rejects(async () => addCmd.execute({ element: { x: 10 } }), error => error.code === "INVALID_COMMAND_INPUT");
  await assert.rejects(async () => addCmd.execute({ element: null }), error => error.code === "INVALID_COMMAND_INPUT");
});

// -----------------------------------------------------------------------------
// 7. Undo / Redo Lifecycle
// -----------------------------------------------------------------------------
test("draw.undo and draw.redo correctly traverse element history stack", async () => {
  const domain = new DrawModel();
  const feature = capabilityFixture(domain);
  const addCmd = feature.commands.find(c => c.id === "draw.element.add");
  const undoCmd = feature.commands.find(c => c.id === "draw.undo");
  const redoCmd = feature.commands.find(c => c.id === "draw.redo");

  // Initial state has nothing to undo
  const u0 = await undoCmd.execute({});
  assert.equal(u0.undone, false);

  // Add 3 elements
  await addCmd.execute({ element: { type: "rect", x: 0, y: 0, w: 10, h: 10 } });
  await addCmd.execute({ element: { type: "circle", x: 20, y: 20, r: 5 } });
  await addCmd.execute({ element: { type: "line", x1: 0, y1: 0, x2: 10, y2: 10 } });
  assert.equal(domain.elementCount, 3);
  assert.equal(domain.undoCount, 3);

  // Undo 1
  const u1 = await undoCmd.execute({});
  assert.equal(u1.undone, true);
  assert.equal(domain.elementCount, 2);
  assert.equal(domain.redoCount, 1);

  // Undo 2
  const u2 = await undoCmd.execute({});
  assert.equal(u2.undone, true);
  assert.equal(domain.elementCount, 1);
  assert.equal(domain.redoCount, 2);

  // Redo 1
  const r1 = await redoCmd.execute({});
  assert.equal(r1.redone, true);
  assert.equal(domain.elementCount, 2);
  assert.equal(domain.redoCount, 1);

  // Redo 2
  const r2 = await redoCmd.execute({});
  assert.equal(r2.redone, true);
  assert.equal(domain.elementCount, 3);
  assert.equal(domain.redoCount, 0);

  // Redo when nothing to redo
  const r3 = await redoCmd.execute({});
  assert.equal(r3.redone, false);
});

// -----------------------------------------------------------------------------
// 8. Destructive Clear Canvas
// -----------------------------------------------------------------------------
test("draw.canvas.clear wipes all elements, records undo state, and leaves 0 elements", async () => {
  const app = createMockDrawApp(), domain = app.model, run = (id, input = {}) => app.commands.execute(id, input);
  await run("draw.element.add", { element: { type: "text", x: 10, y: 10, text: "Hello" } });
  await run("draw.element.add", { element: { type: "arrow", x1: 0, y1: 0, x2: 50, y2: 50 } });
  assert.equal(domain.elementCount, 2);

  const { result, verification } = await run("draw.canvas.clear", { document: domain.tabs[0].document });
  assert.equal(result.cleared, true);
  assert.equal(domain.elementCount, 0);
  assert.equal(verification.passed, true);

  // Undo can restore cleared canvas
  await run("draw.undo");
  assert.equal(domain.elementCount, 2);
});

// -----------------------------------------------------------------------------
// 9. Bounded Elements State Query
// -----------------------------------------------------------------------------
test("draw.elements returns bounded slices with limit and offset", () => {
  const domain = new DrawModel();
  for (let i = 0; i < 25; i++) {
    domain.addElement({ type: "rect", x: i, y: i, w: 10, h: 10 });
  }
  assert.equal(domain.elementCount, 25);

  const feature = capabilityFixture(domain);
  const elementsState = feature.states.find(s => s.id === "draw.elements");

  const page1 = elementsState.read({ limit: 10, offset: 0 });
  assert.equal(page1.elements.length, 10);
  assert.equal(page1.total, 25);
  assert.equal(page1.offset, 0);

  const page2 = elementsState.read({ limit: 10, offset: 10 });
  assert.equal(page2.elements.length, 10);
  assert.equal(page2.offset, 10);

  const page3 = elementsState.read({ limit: 10, offset: 20 });
  assert.equal(page3.elements.length, 5);
  assert.equal(page3.offset, 20);
});

// -----------------------------------------------------------------------------
// 10. Durable PNG and JSON Export Delegation
// -----------------------------------------------------------------------------
test("draw.export.png delegates to exportPng with SHA-256 digest proof or browser fallback", async () => {
  let exportCalls = [];
  const delegate = {
    exportPng: async (input) => {
      exportCalls.push(input);
      return { exported: true, durable: true, filePath: "/tmp/test.png", digest: "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210" };
    }
  };
  const domain = new DrawModel();
  const feature = capabilityFixture(domain, delegate);
  const pngCmd = feature.commands.find(c => c.id === "draw.export.png");

  const res = await pngCmd.execute({ filePath: "/tmp/test.png" });
  assert.equal(res.exported, true);
  assert.equal(res.durable, true);
  assert.ok(res.digest.startsWith("sha256:"));

  const v = pngCmd.verify({ filePath: "/tmp/test.png" }, res);
  assert.equal(v.verified, true);
  assert.equal(v.digest, res.digest);
  assert.equal(exportCalls.length, 1);
});

test("draw.export.json delegates to exportJson with SHA-256 digest proof or browser fallback", async () => {
  let exportCalls = [];
  const delegate = {
    exportJson: async (input) => {
      exportCalls.push(input);
      return { exported: true, durable: true, filePath: "/tmp/test.excalidraw", digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" };
    }
  };
  const domain = new DrawModel();
  const feature = capabilityFixture(domain, delegate);
  const jsonCmd = feature.commands.find(c => c.id === "draw.export.json");

  const res = await jsonCmd.execute({ filePath: "/tmp/test.excalidraw" });
  assert.equal(res.exported, true);
  assert.equal(res.durable, true);
  assert.ok(res.digest.startsWith("sha256:"));

  const v = jsonCmd.verify({ filePath: "/tmp/test.excalidraw" }, res);
  assert.equal(v.verified, true);
  assert.equal(v.digest, res.digest);
  assert.equal(exportCalls.length, 1);
});

// -----------------------------------------------------------------------------
// 11. Error Propagation on Missing or Failing Delegate
// -----------------------------------------------------------------------------
test("Export failure or delegate rejection propagates error truthfully without silent swallow", async () => {
  const domain = new DrawModel();
  const featureNoDelegate = capabilityFixture(domain, {});
  const pngCmd = featureNoDelegate.commands.find(c => c.id === "draw.export.png");
  const jsonCmd = featureNoDelegate.commands.find(c => c.id === "draw.export.json");

  await assert.rejects(async () => pngCmd.execute({ filePath: "/test.png" }), /exportPng delegate not bound on active controller/);
  await assert.rejects(async () => jsonCmd.execute({ filePath: "/test.json" }), /exportJson delegate not bound on active controller/);

  const failingDelegate = {
    exportPng: async () => { throw new Error("Disk full or permission denied"); }
  };
  const featureFailing = capabilityFixture(domain, failingDelegate);
  const pngFailingCmd = featureFailing.commands.find(c => c.id === "draw.export.png");
  await assert.rejects(async () => pngFailingCmd.execute({ filePath: "/test.png" }), /Disk full or permission denied/);
});

// -----------------------------------------------------------------------------
// 12. UiController Semantic Execution
// -----------------------------------------------------------------------------
test("UiController semantic execution runs draw commands with parameter validation and verified readbacks", async () => {
  const domain = new DrawModel();
  const registry = drawContract(domain);
  const controller = drawUiController({ componentInstanceId: "draw-test-1", appId: "org.appmage.Draw" });

  registry.connectUi(controller);

  // Execute draw.tool.set via controller
  const r1 = await controller.executeSemantic({
    kind: "command",
    id: "draw.tool.set",
    operation: "activate",
    value: { tool: "circle" }
  });
  assert.equal(r1.verification.passed, true);
  const res1 = r1.result?.result ?? r1.result;
  assert.equal(res1.activeTool, "circle");
  assert.equal(domain.activeTool, "circle");

  // Read state via controller
  const stateOutcome = await controller.executeSemantic({
    kind: "command",
    id: "app.state.read",
    operation: "activate",
    value: { id: "draw.state" }
  });
  const state = stateOutcome.result?.result ?? stateOutcome.result;
  assert.equal(state.value.activeTool, "circle");

  // Execute draw.element.add via controller
  const r2 = await controller.executeSemantic({
    kind: "command",
    id: "draw.element.add",
    operation: "activate",
    value: {
      element: { type: "circle", x: 100, y: 100, r: 25 }
    }
  });
  assert.equal(r2.verification.passed, true);
  const res2 = r2.result?.result ?? r2.result;
  assert.equal(res2.added, true);
  assert.equal(domain.elementCount, 1);
});

// -----------------------------------------------------------------------------
// 13. DOM Button Bindings & Human Parity
// -----------------------------------------------------------------------------
test("DOM button bindings dispatch draw commands with human click parity", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ componentInstanceId: "draw-dom-test", appId: "org.appmage.Draw" });
  app.commands.connectUi(controller);
  app.uiController = controller;

  // Create mock button element
  const mockButton = {
    dataset: {},
    isConnected: true,
    addEventListener: (event, handler) => {
      mockButton._handler = handler;
    },
    removeEventListener: () => {},
    setAttribute: () => {},
    getAttribute: () => null,
    click: async () => {
      if (mockButton._handler) await mockButton._handler({ target: mockButton, preventDefault() {} });
    }
  };

  // Bind command using app.bindCommand
  app.bindCommand(mockButton, {
    commandId: "draw.tool.set",
    input: { tool: "triangle" }
  });

  // Clicking the human button triggers the exact command
  await mockButton.click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(app.model.activeTool, "triangle");
});

// -----------------------------------------------------------------------------
// 14. Document Serialization & Deserialization
// -----------------------------------------------------------------------------
test("Draw document serialization (serialize/load) preserves element graphs and handles invalid JSON gracefully", () => {
  const domain = new DrawModel();
  domain.addElement({ type: "rect", x: 10, y: 20, w: 30, h: 40 });
  domain.addElement({ type: "text", x: 50, y: 60, text: "Sample" });

  const serialized = domain.serialize();
  assert.equal(typeof serialized, "string");
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.elements.length, 2);

  // Load into fresh domain
  const domain2 = new DrawModel();
  domain2.load(serialized);
  assert.equal(domain2.elementCount, 2);
  assert.equal(domain2.elements[0].type, "rect");
  assert.equal(domain2.elements[1].text, "Sample");

  // Invalid JSON throws clean error
  assert.throws(() => domain2.load("{ invalid json"), /Failed to parse drawing JSON/);
});

// -----------------------------------------------------------------------------
// 15. Clean Teardown & Lifecycle
// -----------------------------------------------------------------------------
test("Unload and destroy release domain listeners and command bindings without leaking", () => {
  const app = createMockDrawApp();
  let listenerCalls = 0;
  const unsub = app.model.subscribe(() => { listenerCalls++; });
  app._domainUnsubscribe = unsub;

  app.model.setTool("rect");
  assert.equal(listenerCalls, 1);

  app.destroy();

  app.model.setTool("circle");
  assert.equal(listenerCalls, 1); // Unsubscribed, no further calls
});

// -----------------------------------------------------------------------------
// 16. Live Contract Invariants
// -----------------------------------------------------------------------------
test("selection and movement preserve stable identity, one undo step and persisted coordinates", async () => {
  const domain = new DrawModel();
  const registry = drawContract(domain);
  const element = domain.addElement({ type: "rect", x: 20, y: 30, w: 60, h: 40 }).element;
  assert.equal(hitElement(domain.elements, { x: 30, y: 40 }), element.id);
  await registry.execute("draw.selection.set", { elementId: element.id });
  const before = domain.undoCount;
  await registry.execute("draw.element.move", { elementId: element.id, deltaX: 10, deltaY: -5 });
  assert.equal(domain.undoCount, before + 1);
  assert.equal(domain.elements[0].x, 30);
  assert.equal(domain.elements[0].y, 25);
  domain.undo();
  assert.equal(domain.elements[0].id, element.id);
  assert.equal(domain.elements[0].x, 20);
  domain.redo();
  const restored = new DrawModel();
  restored.load(domain.serialize());
  assert.equal(restored.elements[0].id, element.id);
  assert.equal(restored.elements[0].x, 30);
  await assert.rejects(registry.execute("draw.element.move", { elementId: "missing", deltaX: 1, deltaY: 1 }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(registry.execute("draw.element.move", { elementId: element.id, deltaX: 10001, deltaY: 0 }), { code: "INVALID_COMMAND_INPUT" });
});

test("Select/Move pointer gesture uses document coordinates and commits once", () => {
  const app = createMockDrawApp();
  app.model.setTool("select");
  app.model.setZoom({ mode: "factor", factor: 2 });
  app.model.setPan({ panX: 10, panY: 20 });
  const element = app.model.addElement({ type: "rect", x: 20, y: 30, w: 60, h: 40 }).element;
  const canvasListeners = new Map(), areaListeners = new Map();
  app.canvas.addEventListener = (type, callback) => canvasListeners.set(type, callback);
  app.canvasArea = { addEventListener: (type, callback) => areaListeners.set(type, callback) };
  app.registerHotkey = () => {};
  app._setupCanvasEvents();
  const start = { button: 0, pointerId: 1, clientX: 70, clientY: 100 };
  canvasListeners.get("pointerdown")(start);
  const finish = { ...start, clientX: 90, clientY: 110 };
  canvasListeners.get("pointerup")(finish);
  areaListeners.get("pointerup")(finish);
  assert.equal(app.model.selectedElementId, element.id);
  assert.equal(app.model.elements[0].x, 30);
  assert.equal(app.model.elements[0].y, 35);
  assert.equal(app.model.undoCount, 2);
});

test("one bubbled pointer-up commits one shape, and cancellation commits nothing", () => {
  const app = createMockDrawApp();
  const canvasListeners = new Map();
  const areaListeners = new Map();
  app.canvas.addEventListener = (type, callback) => canvasListeners.set(type, callback);
  app.canvasArea = { addEventListener: (type, callback) => areaListeners.set(type, callback) };
  app.registerHotkey = () => {};
  app.currentPoint = { x: 0, y: 0 };
  app._setupCanvasEvents();
  app.model.setTool("rect");
  const event = { button: 0, pointerId: 1, clientX: 20, clientY: 30 };
  canvasListeners.get("pointerdown")(event);
  canvasListeners.get("pointerup")({ ...event, clientX: 80, clientY: 70 });
  areaListeners.get("pointerup")({ ...event, clientX: 80, clientY: 70 });
  assert.equal(app.model.elementCount, 1);
  canvasListeners.get("pointerdown")(event);
  canvasListeners.get("pointercancel")(event);
  areaListeners.get("pointerup")(event);
  assert.equal(app.model.elementCount, 1);
  assert.equal(app.isDrawing, false);
});

const LIVE_SCRIPT_PATH = fileURLToPath(new URL("../../../../../scripts/test/draw-live-contract.mjs", import.meta.url));

test("Draw live contract preflight enforces native window and controller isolation", async () => {
  const content = await fs.readFile(LIVE_SCRIPT_PATH, "utf8");

  // Must assert preflight isolation
  assert.ok(content.includes("preflight"), "Live contract must enforce preflight checks");
  assert.ok(content.includes("exactTarget") || content.includes("target"), "Live contract must assert exact target");
  assert.ok(content.includes("cleanup"), "Live contract must verify cleanup");
});

test("Draw live contract cleanupSession closes exact owned windows via DesktopWindowRpc.performAction and verifies removal without swallowing errors", async () => {
  const content = await fs.readFile(LIVE_SCRIPT_PATH, "utf8");

  assert.ok(content.includes("DesktopWindowRpc.performAction"), "Cleanup must call DesktopWindowRpc.performAction");
  assert.ok(content.includes("close"), "Cleanup action must be close");
  assert.ok(!content.includes("catch {}") && !content.includes("catch () {}"), "Cleanup must not swallow errors with empty catch blocks");
});

test("Live fixture preserves saved tabs privately before isolation and verifies restoration after close", async () => {
  const content = await fs.readFile(LIVE_SCRIPT_PATH, "utf8");
  const wrapper = await fs.readFile(new URL("../../../../../scripts/just/test-draw-live.sh", import.meta.url), "utf8");
  assert.ok(content.indexOf('await writeFile(recoveryFile') < content.indexOf('localStorage.removeItem(key)'));
  assert.ok(content.includes('mode: 0o600, flag: "wx"'));
  assert.ok(content.indexOf('comp.config.localStorageKey = null') < content.indexOf('command("draw.tool.set", { tool: "rect" })'));
  assert.ok(content.indexOf('restoreOwnedTabStorage.toString()') > content.indexOf('Owned Draw surface must be removed'));
  assert.ok(content.indexOf('await rm(recoveryFile)') > content.indexOf('assert.equal(restored.restored'));
  assert.ok(content.includes('storage witness and Draw must share the exact origin'));
  assert.ok(wrapper.includes(' owned-tab-storage.mjs '));
});

test("DrawModel observer error path logs error and does not corrupt domain or block other observers", () => {
  const domain = new DrawModel();
  let loggedError = null;
  domain._log = {
    debug() {},
    info() {},
    warn() {},
    error(msg, err) { loggedError = { msg, err }; }
  };

  let secondObserverCalled = false;
  domain.subscribe(() => { throw new Error("Failing observer"); });
  domain.subscribe(() => { secondObserverCalled = true; });

  domain.setTool("rect");
  assert.equal(domain.activeTool, "rect");
  assert.equal(secondObserverCalled, true, "Second observer still executes despite first throwing");
  assert.ok(loggedError, "Observer error must be logged via domain logger");
  assert.equal(loggedError.msg, "Listener notification failed");
});

// -----------------------------------------------------------------------------
// 17. Document Lifecycle & Canvas Pan Tests
// -----------------------------------------------------------------------------
test("draw.canvas.pan sets absolute coordinates and applies delta offsets with verification", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const exec = async (id, value = {}) => {
    const res = await controller.executeSemantic({ kind: "command", id, operation: "activate", value });
    return { data: res.result?.result ?? res.result, verification: res.verification };
  };

  const res1 = await exec("draw.canvas.pan", { panX: 120, panY: -80 });
  assert.equal(res1.data.panX, 120);
  assert.equal(res1.data.panY, -80);
  assert.equal(app.model.panX, 120);
  assert.equal(app.model.panY, -80);
  assert.equal(res1.verification.passed, true);

  const res2 = await exec("draw.canvas.pan", { deltaX: -20, deltaY: 30 });
  assert.equal(res2.data.panX, 100);
  assert.equal(res2.data.panY, -50);
  assert.equal(app.model.panX, 100);
  assert.equal(app.model.panY, -50);
  assert.equal(res2.verification.passed, true);
});

test("draw.document.new creates untitled document tab and activates it cleanly", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const exec = async (id, value = {}) => {
    const res = await controller.executeSemantic({ kind: "command", id, operation: "activate", value });
    return { data: res.result?.result ?? res.result, verification: res.verification };
  };

  const res = await exec("draw.document.new", {});
  assert.ok(res.data.tabId, "Must return created tabId");
  assert.equal(app.activeTabId, res.data.tabId);
  assert.equal(app.currentTab.path, null);
  assert.equal(app.currentTab.dirty, false);
  assert.equal(res.verification.passed, true);
});

test("draw.document.open loads valid file into tab, sets active, and rejects unsupported extension", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const exec = async (id, value = {}) => {
    const res = await controller.executeSemantic({ kind: "command", id, operation: "activate", value });
    return { data: res.result?.result ?? res.result, verification: res.verification };
  };

  const res = await exec("draw.document.open", { path: "/home/user/Pictures/sketch.json" });
  assert.ok(res.data.tabId);
  assert.equal(app.activeTabId, res.data.tabId);
  assert.equal(app.currentTab.path, "/home/user/Pictures/sketch.json");
  assert.equal(res.verification.passed, true);

  await assert.rejects(
    exec("draw.document.open", { path: "/home/user/binary.exe" }),
    /INVALID_COMMAND_INPUT|drawing file types/i
  );
});

test("draw.tab.select and draw.tab.close manage tab set and enforce dirty tab protection", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const exec = async (id, value = {}) => {
    const res = await controller.executeSemantic({ kind: "command", id, operation: "activate", value });
    return { data: res.result?.result ?? res.result, verification: res.verification };
  };

  // Create second tab
  const newTabRes = await exec("draw.document.new", {});
  const tab2Id = newTabRes.data.tabId;
  assert.equal(app.documentTabs.length, 2);

  // Select tab-1
  const selRes = await exec("draw.tab.select", { tabId: "tab-1" });
  assert.equal(selRes.data.activeTabId, "tab-1");
  assert.equal(app.activeTabId, "tab-1");
  assert.equal(selRes.verification.passed, true);

  // Mark tab2 dirty and attempt close without discardChanges
  const tab2 = app.documentTabs.find(t => t.id === tab2Id);
  tab2.dirty = true;
  await assert.rejects(
    exec("draw.tab.close", { tabId: tab2Id }),
    /CONTROL_NOT_ACTIONABLE|unsaved changes/i
  );

  // Close tab2 with discardChanges: true
  const closeRes = await exec("draw.tab.close", { tabId: tab2Id, discardChanges: true, document: app.commands.read("draw.tabs").value.tabs.find((tab) => tab.id === tab2Id).document });
  assert.equal(closeRes.data.closedTabId, tab2Id);
  assert.equal(app.documentTabs.length, 1);
  assert.equal(closeRes.verification.passed, true);
});

test("document.save saves active path-bound tab with readback verification and rejects stale path", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const exec = async (id, value = {}) => {
    const res = await controller.executeSemantic({ kind: "command", id, operation: "activate", value });
    return { data: res.result?.result ?? res.result, verification: res.verification };
  };

  // Current tab is path-bound: /home/user/Pictures/test.excalidraw
  app.model.addElement({ type: "rect", x: 10, y: 10, w: 50, h: 50 });
  app.currentTab.dirty = true;

  const saveRes = await exec("document.save", { filePath: "/home/user/Pictures/test.excalidraw" });
  assert.equal(saveRes.data.filePath, "/home/user/Pictures/test.excalidraw");
  assert.equal(saveRes.data.readbackMatches, true);
  assert.equal(saveRes.verification.passed, true);
  assert.equal(app.currentTab.dirty, false);

  // Rejects when filePath does not match
  await assert.rejects(
    exec("document.save", { filePath: "/different/path.json" }),
    error => error.code === "STALE_TARGET" || /differs from approved path/i.test(error.message)
  );
});

test("draw.tabs state query returns all tabs and activeTabId", async () => {
  const app = createMockDrawApp();
  const controller = drawUiController({ app, applicationContract: app.commands });
  app.commands.connectUi(controller);

  const queryRes = await controller.executeSemantic({
    kind: "command",
    id: "app.state.read",
    operation: "activate",
    value: { id: "draw.tabs" }
  });
  const data = queryRes.result?.result ?? queryRes.result;
  assert.ok(Array.isArray(data.value.tabs));
  assert.equal(data.value.tabs.length, 1);
  assert.equal(data.value.activeTabId, "tab-1");
  assert.equal(data.value.tabs[0].path, "/home/user/Pictures/test.excalidraw");
});
