import test from "node:test";
import assert from "node:assert/strict";
import { OsScannerApp } from "../src/client/components/OsScannerApp.js";
import { ScannerModel } from "../src/client/ScannerModel.js";
import {scannerComponent} from "./helpers/scanner-component-fixture.js";

if (typeof globalThis.window === "undefined") {
  globalThis.window = { location: { pathname: "/scanner", search: "" } };
}
if (typeof globalThis.document === "undefined") {
  globalThis.document = {
    createElement: () => ({ setAttribute() {}, getAttribute() {}, appendChild() {}, style: {} }),
    head: { appendChild() {} },
    body: { appendChild() {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null
  };
}

const FIXTURE_SCANNERS = [
  { device: "airscan:e0:HP_OfficeJet_Pro", vendor: "HP", model: "OfficeJet Pro 9010", type: "AirScan" },
  { device: "genesys:libusb:001:004", vendor: "Canon", model: "LiDE 120", type: "flatbed scanner" },
  { device: "v4l:/dev/video0", vendor: "Linux", model: "USB Webcam", type: "virtual device" }
];

function createMockScannerApp(initial = {}) {
  let scanners = [...FIXTURE_SCANNERS];
  let scanCount = 0;

  let app;
  const model = new ScannerModel({
    ...initial,
    delegate: {
      onGetScanners: async () => scanners,
      onScanDocument: async ({ device, resolution, mode }) => {
        scanCount += 1;
        return {
          success: true,
          path: `/home/user/Pictures/Scans/Scan-2026-10-04_${scanCount}.png`,
          fileBytes: 1048576,
          device,
          resolution,
          mode
        };
      },
      onGetScanArtifactStatus: async ({ fileName }) => ({
        exists: true,
        fileBytes: 1048576,
        validPngHeader: true,
        fileName
      }),
      onRender: () => {
        if (app?.root) app.renderContent();
      }
    }
  });

  app = scannerComponent(model);
  app.commands = app.applicationContract;
  app._commandBindings = new Map();
  app._agentControlCleanups = new Map();
  app._agentControlElements = new Map();
  app._agentCommandCleanups = [];
  app._agentMenuCommandCleanups = [];
  app._agentTabCommandCleanups = [];
  app._componentHotkeys = new Set();
  app._rdsHandlers = new Map();
  app.config = {};
  app.log = { debug() {}, info() {}, warn() {}, error() {} };

  app.t = (str) => str;
  app.escapeHtml = (str) => String(str ?? "");

  // Minimal DOM node factory
  function createMockElement(tagName = "div", className = "") {
    const el = {
      tagName: tagName.toUpperCase(),
      className,
      children: [],
      dataset: {},
      attributes: {},
      style: {},
      textContent: "",
      innerHTML: "",
      onclick: null,
      onchange: null,
      disabled: false,
      value: "",
      append(...items) {
        for (const item of items) {
          if (typeof item === "string") {
            const textNode = createMockElement("span");
            textNode.textContent = item;
            el.children.push(textNode);
          } else if (item) {
            if (item.selected) el.value = item.value || item.textContent;
            el.children.push(item);
          }
        }
      },
      replaceChildren(...items) {
        el.children = [];
        el.append(...items);
      },
      setAttribute(name, val) {
        el.attributes[name] = String(val);
      },
      getAttribute(name) {
        return el.attributes[name] ?? null;
      },
      querySelector(selector) {
        if (selector === "[data-refresh]" && el.attributes["data-refresh"] !== undefined) return el;
        if (selector === "[data-status]" && el.attributes["data-status"] !== undefined) return el;
        if (selector.startsWith("[data-scan]") && el.attributes["data-scan"] !== undefined) return el;
        if (selector.startsWith(".") && el.className?.split(" ").includes(selector.slice(1))) return el;
        for (const child of el.children) {
          if (selector.startsWith(".") && child.className?.split(" ").includes(selector.slice(1))) return child;
          const found = child.querySelector?.(selector);
          if (found) return found;
        }
        return null;
      },
      querySelectorAll(selector) {
        const matches = [];
        const testMatch = (node) => {
          if (selector === "[data-refresh]" && node.attributes["data-refresh"] !== undefined) matches.push(node);
          else if (selector === "[data-status]" && node.attributes["data-status"] !== undefined) matches.push(node);
          else if (selector === "[data-scan]" && node.attributes["data-scan"] !== undefined) matches.push(node);
          else if (selector.startsWith(".") && node.className?.split(" ").includes(selector.slice(1))) matches.push(node);
          for (const child of node.children || []) testMatch(child);
        };
        testMatch(el);
        return matches;
      },
      closest() {
        return el;
      }
    };
    return el;
  }

  app.el = (tagName, className, textContent) => {
    const node = createMockElement(tagName, className);
    if (textContent) node.textContent = textContent;
    return node;
  };

  app.bindCommand = (element, { commandId, input = {} }) => {
    element.onclick = async () => {
      const payload = typeof input === "function" ? input({ element }) : input;
      return app.commands.execute(commandId, payload);
    };
  };

  app.releaseCommandBindings = () => {};

  return { app, setScannersList: (list) => { scanners = list; } };
}

test("ScannerModel: initialization defaults and v4l webcam filtering", () => {
  const domain = new ScannerModel();
  const state = domain.getState();
  assert.equal(state.scannerCount, 0);
  assert.equal(state.selectedDevice, null);
  assert.equal(state.resolution, 300);
  assert.equal(state.mode, "Color");
  assert.equal(state.isScanning, false);
  assert.equal(state.statusText, "");
  assert.equal(state.lastScan, null);

  // Set scanners including v4l pseudo webcam
  domain.setScanners(FIXTURE_SCANNERS);
  const after = domain.getState();
  assert.equal(after.scannerCount, 2, "v4l webcam pseudo-device must be excluded");
  assert.equal(after.selectedDevice, "airscan:e0:HP_OfficeJet_Pro", "defaults to first non-v4l scanner");
  assert.deepEqual(after.scanners.map(s => s.device), [
    "airscan:e0:HP_OfficeJet_Pro",
    "genesys:libusb:001:004"
  ]);
});

test("ScannerModel: selectDevice and settings validation", () => {
  const domain = new ScannerModel({ scanners: FIXTURE_SCANNERS });
  assert.equal(domain.selectedDevice, "airscan:e0:HP_OfficeJet_Pro");

  // Select valid device
  const result = domain.selectDevice("genesys:libusb:001:004");
  assert.equal(result.selectedDevice, "genesys:libusb:001:004");
  assert.equal(domain.getState().selectedDevice, "genesys:libusb:001:004");

  // Rejection: empty or non-string device
  assert.throws(() => domain.selectDevice(""), err => err.code === "INVALID_COMMAND_INPUT");
  assert.throws(() => domain.selectDevice(null), err => err.code === "INVALID_COMMAND_INPUT");

  // Rejection: unknown device
  assert.throws(() => domain.selectDevice("unknown:device:id"), err => err.code === "SCANNER_DEVICE_NOT_FOUND");

  // Settings: resolution
  domain.setSettings({ resolution: 600 });
  assert.equal(domain.resolution, 600);
  domain.setSettings({ resolution: 150 });
  assert.equal(domain.resolution, 150);
  assert.throws(() => domain.setSettings({ resolution: 50 }), err => err.code === "INVALID_COMMAND_INPUT");
  assert.throws(() => domain.setSettings({ resolution: 2400 }), err => err.code === "INVALID_COMMAND_INPUT");
  assert.throws(() => domain.setSettings({ resolution: "300" }), err => err.code === "INVALID_COMMAND_INPUT");

  // Settings: mode
  domain.setSettings({ mode: "Gray" });
  assert.equal(domain.mode, "Gray");
  domain.setSettings({ mode: "Lineart" });
  assert.equal(domain.mode, "Lineart");
  assert.throws(() => domain.setSettings({ mode: "CMYK" }), err => err.code === "INVALID_COMMAND_INPUT");
});

test("ScannerModel: refresh operation through delegate", async () => {
  let fetched = false;
  const domain = new ScannerModel({
    delegate: {
      onGetScanners: async () => {
        fetched = true;
        return [
          { device: "airscan:e0:HP_Envy", vendor: "HP", model: "Envy Photo", type: "AirScan" }
        ];
      }
    }
  });

  const res = await domain.refresh();
  assert.equal(fetched, true);
  assert.equal(res.refreshed, true);
  assert.equal(res.scannerCount, 1);
  assert.equal(domain.selectedDevice, "airscan:e0:HP_Envy");
});

test("ScannerModel: scan execution, artifact verification, and concurrency guard", async () => {
  let scannedArgs = null;
  const domain = new ScannerModel({
    scanners: FIXTURE_SCANNERS,
    delegate: {
      onScanDocument: async (args) => {
        scannedArgs = args;
        return {
          success: true,
          path: "/home/user/Pictures/Scans/Scan-2026-10-04_123.png",
          fileBytes: 524288
        };
      },
      onGetScanArtifactStatus: async ({ fileName }) => {
        assert.equal(fileName, "Scan-2026-10-04_123.png");
        return { exists: true, fileBytes: 524288, validPngHeader: true };
      }
    }
  });

  const scanResult = await domain.scan({
    device: "genesys:libusb:001:004",
    resolution: 600,
    mode: "Gray"
  });

  assert.equal(scanResult.success, true);
  assert.equal(scanResult.verified, true);
  assert.equal(scanResult.path, "/home/user/Pictures/Scans/Scan-2026-10-04_123.png");
  assert.deepEqual(scannedArgs, {
    device: "genesys:libusb:001:004",
    resolution: 600,
    mode: "Gray"
  });

  const state = domain.getState();
  assert.equal(state.isScanning, false);
  assert.equal(state.lastScan.verified, true);
  assert.match(state.statusText, /Saved to/);

  // Concurrency guard test
  domain.isScanning = true;
  await assert.rejects(
    domain.scan(),
    err => err.code === "SCAN_IN_PROGRESS"
  );
  domain.isScanning = false;

  // No scanner available error
  const emptyDomain = new ScannerModel();
  await assert.rejects(
    emptyDomain.scan(),
    err => err.code === "NO_SCANNER_AVAILABLE"
  );
});

test("component fields: contract commands and queries execution and schema bounds", async () => {
  const { app } = createMockScannerApp({ scanners: FIXTURE_SCANNERS });
  const contract = app.commands;

  // 1. Query: scanner.state
  const stateQuery = contract.read("scanner.state");
  assert.equal(stateQuery.stateId, "scanner.state");
  assert.equal(typeof stateQuery.value.scannerCount, "number");
  assert.equal(stateQuery.value.resolution, 300);

  // 2. Query: scanner.devices
  const devicesQuery = contract.read("scanner.devices");
  assert.equal(devicesQuery.stateId, "scanner.devices");
  assert.ok(Array.isArray(devicesQuery.value));
  assert.equal(devicesQuery.value.length, 2);

  // 3. Command: scanner.refresh
  const refreshRes = await contract.execute("scanner.refresh", {});
  assert.equal(refreshRes.result.refreshed, true);
  assert.equal(refreshRes.result.scannerCount, 2);
  assert.equal(refreshRes.verification.passed, true);

  // Rejection: scanner.refresh with unknown property
  await assert.rejects(
    contract.execute("scanner.refresh", { extra: true }),
    err => err.code === "INVALID_COMMAND_INPUT"
  );

  // 4. Command: scanner.device.select
  const selectRes = await contract.execute("scanner.device.select", { device: "genesys:libusb:001:004" });
  assert.equal(selectRes.result.selectedDevice, "genesys:libusb:001:004");
  assert.equal(selectRes.verification.passed, true);

  // Rejection: scanner.device.select with invalid input
  await assert.rejects(
    contract.execute("scanner.device.select", {}),
    err => err.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    contract.execute("scanner.device.select", { device: 12345 }),
    err => err.code === "INVALID_COMMAND_INPUT"
  );

  // 5. Command: scanner.settings.set
  const settingsRes = await contract.execute("scanner.settings.set", { resolution: 150, mode: "Lineart" });
  assert.equal(settingsRes.result.resolution, 150);
  assert.equal(settingsRes.result.mode, "Lineart");
  assert.equal(settingsRes.verification.passed, true);

  // Rejection: scanner.settings.set invalid values
  await assert.rejects(
    contract.execute("scanner.settings.set", { resolution: 20 }),
    err => err.code === "INVALID_COMMAND_INPUT"
  );
  await assert.rejects(
    contract.execute("scanner.settings.set", { mode: "InvalidMode" }),
    err => err.code === "INVALID_COMMAND_INPUT"
  );

  // 6. Command: scanner.document.scan
  const scanRes = await contract.execute("scanner.document.scan", {
    device: "airscan:e0:HP_OfficeJet_Pro",
    resolution: 300,
    mode: "Color"
  });
  assert.equal(scanRes.result.success, true);
  assert.equal(scanRes.result.verified, true);
  assert.equal(scanRes.verification.passed, true);
  assert.match(scanRes.result.path, /Scan-2026-10-04/);

  // Rejection: scanner.document.scan with invalid parameter
  await assert.rejects(
    contract.execute("scanner.document.scan", { unexpected: "property" }),
    err => err.code === "INVALID_COMMAND_INPUT"
  );
});

test("component fields: verifiers return passed: true and truthful evidence", async () => {
  const domain = new ScannerModel({ scanners: FIXTURE_SCANNERS });
  const commands = scannerComponent(domain).applicationContract.commands;

  const refreshCmd = commands.get("scanner.refresh");
  const refreshEvidence = refreshCmd.verify({}, { refreshed: true, scannerCount: 2 });
  assert.equal(refreshEvidence.passed, true);
  assert.equal(refreshEvidence.refreshed, true);

  const selectCmd = commands.get("scanner.device.select");
  const selectEvidence = selectCmd.verify({ device: "dev1" }, { selectedDevice: "dev1" });
  assert.equal(selectEvidence.passed, true);
  assert.equal(selectEvidence.selectedDevice, "dev1");

  const settingsCmd = commands.get("scanner.settings.set");
  const settingsEvidence = settingsCmd.verify({ resolution: 600, mode: "Gray" }, { resolution: 600, mode: "Gray" });
  assert.equal(settingsEvidence.passed, true);
  assert.equal(settingsEvidence.resolution, 600);
  assert.equal(settingsEvidence.mode, "Gray");

  const scanCmd = commands.get("scanner.document.scan");
  const scanEvidence = scanCmd.verify({}, { success: true, path: "/path/to/scan.png", fileBytes: 1024, verified: true });
  assert.equal(scanEvidence.passed, true);
  assert.equal(scanEvidence.verified, true);
  assert.equal(scanEvidence.path, "/path/to/scan.png");
});

test("OsScannerApp: DOM rendering and human button bindings", async () => {
  const { app } = createMockScannerApp({ scanners: FIXTURE_SCANNERS });
  app.root = app.el("main", "peripheral-app");
  app.renderContent();

  assert.equal(app.root.querySelector("[data-refresh]"), null, "Refresh is the title bar's, not a page button");

  const rows = app.root.querySelectorAll(".peripheral-row");
  assert.equal(rows.length, 2, "Renders two discovered scanner rows");

  const scanBtn = rows[0].querySelector("[data-scan]");
  assert.ok(scanBtn, "Scan button rendered in row");

  // Click scan button executes bound contract
  let scanRanWith = null;
  app.commands.execute = async (id, input) => {
    if (id === "scanner.document.scan") scanRanWith = input;
    return { success: true, path: "/test.png", verified: true };
  };
  await scanBtn.onclick();
  assert.equal(scanRanWith.device, "airscan:e0:HP_OfficeJet_Pro");
  assert.equal(scanRanWith.resolution, 300);
  assert.equal(scanRanWith.mode, "Color");
});

test("OsScannerApp: empty state rendering when no hardware scanners discovered", () => {
  const { app, setScannersList } = createMockScannerApp();
  setScannersList([]);
  app.model.setScanners([]);
  app.root = app.el("main", "peripheral-app");
  app.renderContent();

  const emptyMsg = app.root.querySelector(".peripheral-empty");
  assert.ok(emptyMsg, "Renders empty state message when no scanners present");
  assert.match(emptyMsg.textContent, /No scanner discovered/);
});

test("OsScannerApp: lifecycle cleanups release subscriptions", () => {
  const { app } = createMockScannerApp();
  let unsubCalled = false;
  app._unsubscribeModel = () => { unsubCalled = true; };

  app.destroy();
  assert.equal(unsubCalled, true, "Domain listener unsubscribed on app destroy");
  assert.equal(app._unsubscribeModel, null);
  assert.equal(app.model.listeners.size, 0);
});

test("bounded semantic scanner summaries preserve all human/model devices and total count",()=> {
  const model=new ScannerModel({scanners:Array.from({length:150},(_,index)=>({device:`test:${index}`,vendor:"Test",model:"Fixture",type:"AirScan"}))});
  const app=scannerComponent(model);
  assert.equal(app.readScannerState().scanners.length,128);
  assert.equal(app.readScannerState().scannerCount,150);
  assert.equal(app.readScannerState().truncated,true);
  assert.equal(app.readDevices().length,128);
  assert.equal(model.getState().scanners.length,150);
  app.destroy();
});

// Refresh scanners is the title bar's one action and runs scanner.refresh (no bar-only path).
test("Scanner's title bar: Refresh runs scanner.refresh, and the bar fits at 1200 and 400 px in both directions", { timeout: 60_000 }, async (t) => {
  const { clickEveryTitlebarItem } = await import("../../system-ui-server/tests/helpers/titlebar-clicks.js");
  const { findChrome, measureTitlebar, layoutProblems } = await import("../../system-ui-server/tests/helpers/titlebar-layout.js");
  const { app } = createMockScannerApp({ scanners: FIXTURE_SCANNERS });
  const clicks = await clickEveryTitlebarItem(app);
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [["scanner.refresh", ["scanner.refresh", {}]]]);
  const chrome = await findChrome();
  if (!chrome) { t.skip("no headless Chrome"); return; }
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Scanner", stills, name: "scanner" });
  const rtl = await measureTitlebar(chrome, app.titlebarSpec(), { appName: "Scanner", widths: [400], dir: "rtl", stills, name: "scanner" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
});
