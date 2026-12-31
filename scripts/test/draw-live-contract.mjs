// Every job of Draw's review, once, on a running system. Fixture setup uses diagnostic inspection; all app operations use
// its semantic contract. The clipboard is used; everything else lies in one folder of the script's own.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, readFile, chown } from "node:fs/promises";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { semanticResult } from "./appmage-live-lib.mjs";
import { restoreOwnedTabStorage } from "./owned-tab-storage.mjs";

/** The jobs of tests/qualification.json this script checks on a running system, and the command of each. */
const JOBS = {
  "shared-new-tab": "app.tab.new", "shared-select-tab": "app.tab.select", "select-element": "draw.selection.set", "move-element": "draw.element.move",
  "resize-element": "draw.element.resize", "duplicate-element": "draw.element.duplicate", "delete-element": "draw.element.delete", "insert-picture": "draw.picture.insert",
  "copy-element": "draw.element.copy", "paste": "draw.paste", "set-tool": "draw.tool.set", "set-style": "draw.style.set", "set-background": "draw.background.set",
  "set-zoom": "draw.zoom.set", "pan-canvas": "draw.canvas.pan", "add-element": "draw.element.add", "undo": "draw.undo", "redo": "draw.redo", "clear-canvas": "draw.canvas.clear",
  "export-png": "draw.export.png", "export-json": "draw.export.json", "document-new": "draw.document.new", "document-open": "draw.document.open", "tab-select": "draw.tab.select",
  "tab-close": "draw.tab.close", "document-save": "document.save", "document-save-as": "draw.document.save-as", "print": "draw.print"
};

const exec = promisify(execFile);
// The answer of a refused command stands on standard output; the message only repeats the command that was sent.
const answered = (what) => (error) => new RegExp(what, "iu").test(`${error.stdout || ""} ${error.stderr || ""} ${error.code || ""}`);
const uid = process.argv[2];
assert.match(uid || "", /^\d+$/);
const instance = `draw-test-${crypto.randomUUID()}`;
const directory = await mkdtemp("/tmp/appmage-draw-test-");
let target;
const STORAGE_KEY = "oas-draw-tabs-state";
let storageTarget;
let storageSnapshot;
let ownedStorageValue = null;
let recoveryFile;

async function cli(args) {
  const { stdout } = await exec("os-cfg", [...args, "--uid", uid], { timeout: 30000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}

const rpc = (method, params = {}) => cli(["rpc", "call", method, "--params-base64", Buffer.from(JSON.stringify(params)).toString("base64url")]);

async function diagnostic(code) {
  const file = `${directory}/fixture.js`;
  await writeFile(file, code);
  const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  if (!result?.results) return result;
  assert.equal(result.ok, true);
  assert.equal(result.generation, target.generation);
  assert.equal(result.results?.[0]?.ok, true);
  return result.results[0].value;
}

async function command(id, value = {}) {
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
  return semanticResult(response, target, id).data;
}

async function sharedTabCommand(id, value = {}) {
  const response = await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value)]);
  assert.equal(response.ok, true);
  assert.equal(response.results?.length, 1);
  const step = response.results[0];
  assert.equal(step.ok, true);
  assert.equal(step.value?.after?.controllerInstanceId, target.controllerInstanceId);
  assert.equal(step.value?.after?.generation, target.generation);
  assert.equal(step.value?.verification?.supported, true);
  assert.equal(step.value.verification.passed, true, `${id}: shared verifier must pass`);
  return step.value.result;
}

async function storageDiagnostic(code) {
  const file = `${directory}/storage.json`;
  const guarded = `
    if (window.__appmageUiController?.instanceId !== ${JSON.stringify(storageTarget.controllerInstanceId)}
      || window.__appmageUiController?.generation !== ${JSON.stringify(storageTarget.generation)}) throw new Error('STALE_TARGET');
    ${code}
  `;
  await writeFile(file, JSON.stringify({ steps: [{ action: "eval", code: guarded }] }), { mode: 0o600 });
  await chown(file, Number(uid), sessionGid);
  const response = await cli(["ui", "batch", file, "--surface", storageTarget.controllerInstanceId]);
  assert.equal(response.ok, true, `storage witness failed: ${response.code || response.error || "unknown"}`);
  assert.equal(response.generation, storageTarget.generation, "STALE_TARGET: storage witness changed");
  assert.equal(response.results?.[0]?.ok, true, "storage witness refused the operation");
  return response.results[0].value;
}

const frontDocument = async () => { const { tabs, activeTabId } = (await command("app.state.read", { id: "draw.tabs" })).value; return tabs.find((tab) => tab.id === activeTabId).document; };
const state = async () => (await command("app.state.read", { id: "draw.state" })).value;
const sessionGid = Number((await exec("getent", ["passwd", uid])).stdout.trim().split(":")[3]);
assert.ok(Number.isInteger(sessionGid), "session user's primary group must resolve");
await chown(directory, Number(uid), sessionGid);   // the folder is private; the app saves in it as the person

try {
// Preflight isolation check
const preflightWindows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Draw");
assert.equal(preflightWindows.length, 0, "PREFLIGHT_DIRTY: unexpected existing Draw window");
const preflightSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.appId === "org.appmage.Draw");
assert.equal(preflightSurfaces.length, 0, "PREFLIGHT_DIRTY: unexpected existing Draw surface");

  const witnesses = (await cli(["ui", "surfaces"])).filter(item => item.surface === "desktop" && item.readinessPhase === "ready");
  assert.equal(witnesses.length, 1, "exact ready same-origin desktop storage witness required");
  storageTarget = Object.fromEntries(["controllerInstanceId", "generation"].map(key => [key, witnesses[0][key]]));
  storageSnapshot = await storageDiagnostic(`return { before: localStorage.getItem(${JSON.stringify(STORAGE_KEY)}), origin: location.origin };`);
  assert.ok(storageSnapshot.before === null || typeof storageSnapshot.before === "string");
  assert.ok(Buffer.byteLength(storageSnapshot.before || "") <= 1024 * 1024, "saved-tab snapshot exceeds fixture budget");
  recoveryFile = `/var/tmp/appmage-draw-recovery-${crypto.randomUUID()}.json`;
  await writeFile(recoveryFile, JSON.stringify({ key: STORAGE_KEY, ...storageSnapshot }), { mode: 0o600, flag: "wx" });
  await storageDiagnostic(`
    const key = ${JSON.stringify(STORAGE_KEY)};
    if (localStorage.getItem(key) !== ${JSON.stringify(storageSnapshot.before)}) throw new Error('OWNED_STATE_CHANGED');
    localStorage.removeItem(key);
    return { isolated: localStorage.getItem(key) === null };
  `).then(value => assert.equal(value.isolated, true));
  await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Draw", startupIntent: "new", windowInstanceId: instance });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const matches = (await cli(["ui", "surfaces"])).filter(item => item.appId === "org.appmage.Draw" && item.windowInstanceId === instance);
    assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: fixture draw");
    if (matches[0]?.readinessPhase === "ready") {
      target = Object.fromEntries(["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"].map(key => [key, matches[0][key]]));
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(target, "Draw controller must be ready");

  const isolated = await diagnostic(`
    const comp = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDrawApp');
    if (!comp || comp.config.localStorageKey !== ${JSON.stringify(STORAGE_KEY)}) throw new Error('Unexpected fixture owner');
    clearTimeout(comp._saveStateTimer);
    comp.config.localStorageKey = null;
    return { ownedValue: localStorage.getItem(${JSON.stringify(STORAGE_KEY)}), origin: location.origin,
      onlyBlankTabs: comp.documentTabs.every(tab => !tab.path && !tab.dirty) };
  `);
  assert.equal(isolated.origin, storageSnapshot.origin, "storage witness and Draw must share the exact origin");
  ownedStorageValue = isolated.ownedValue;
  assert.equal(isolated.onlyBlankTabs, true, "fixture must not load user documents");

  // Inherited shell commands are real capabilities too, not invented exclusions.
  const tabsBefore = (await command("app.state.read", { id: "draw.tabs" })).value;
  await sharedTabCommand("app.tab.new");
  const tabsAdded = (await command("app.state.read", { id: "draw.tabs" })).value;
  const createdTabs = tabsAdded.tabs.filter(tab => !tabsBefore.tabs.some(old => old.id === tab.id));
  assert.equal(createdTabs.length, 1);
  assert.equal(tabsAdded.activeTabId, createdTabs[0].id);
  await sharedTabCommand("app.tab.select", tabsBefore.activeTabId);
  assert.equal((await command("app.state.read", { id: "draw.tabs" })).value.activeTabId, tabsBefore.activeTabId);
  await command("draw.tab.close", { tabId: createdTabs[0].id });
  assert.deepEqual((await command("app.state.read", { id: "draw.tabs" })).value.tabs.map(tab => tab.id), tabsBefore.tabs.map(tab => tab.id));

  // Initial state assertion
  const initialState = await state();
  assert.equal(initialState.activeTool, "brush");
  assert.equal(initialState.zoom, 1.0);
  const baseCount = initialState.elementCount || 0;

  // 1. Semantic command: draw.tool.set
  const toolRes = await command("draw.tool.set", { tool: "rect" });
  assert.equal(toolRes.activeTool, "rect");
  assert.equal((await state()).activeTool, "rect");

  // 2. Semantic command: draw.style.set
  const styleRes = await command("draw.style.set", {
    strokeColor: "#ffaa00",
    fillColor: "#0055ff",
    strokeWidth: 8,
    strokeOpacity: 0.9,
    strokeStyle: "dashed"
  });
  assert.equal(styleRes.strokeColor, "#ffaa00");
  const sAfter = await state();
  assert.equal(sAfter.strokeColor, "#ffaa00");
  assert.equal(sAfter.strokeWidth, 8);
  assert.equal(sAfter.strokeStyle, "dashed");

  // 3. Semantic command: draw.zoom.set
  const zoomRes = await command("draw.zoom.set", { mode: "in" });
  assert.equal(zoomRes.zoom, 1.1);
  const zoomReset = await command("draw.zoom.set", { mode: "reset" });
  assert.equal(zoomReset.zoom, 1.0);

  // 4. Semantic command: draw.element.add
  const addRes1 = await command("draw.element.add", {
    element: { type: "rect", x: 50, y: 50, w: 200, h: 100, color: "#ffaa00" }
  });
  assert.equal(addRes1.added, true);
  assert.equal(addRes1.elementCount, baseCount + 1);

  const addRes2 = await command("draw.element.add", {
    element: { type: "circle", x: 300, y: 150, r: 60, fill: "#0055ff" }
  });
  assert.equal(addRes2.elementCount, baseCount + 2);
  assert.equal((await state()).elementCount, baseCount + 2);

  // Stable document element addressing, selection, movement and history.
  const rectangleId = addRes1.element.id;
  await command("draw.selection.set", { elementId: rectangleId });
  assert.equal((await state()).selectedElementId, rectangleId);
  const moved = await command("draw.element.move", { elementId: rectangleId, deltaX: 15, deltaY: 10 });
  assert.equal(moved.element.x, 65);
  assert.equal(moved.element.y, 60);
  await command("draw.undo");
  const restoredElements = (await command("app.state.read", { id: "draw.elements" })).value.elements;
  assert.equal(restoredElements.find(element => element.id === rectangleId).x, 50);
  await command("draw.selection.set", { clear: true });

  // 5. Semantic command: draw.undo and draw.redo
  const undoRes = await command("draw.undo", {});
  assert.equal(undoRes.undone, true);
  assert.equal((await state()).elementCount, baseCount + 1);

  const redoRes = await command("draw.redo", {});
  assert.equal(redoRes.redone, true);
  assert.equal((await state()).elementCount, baseCount + 2);

  // 6. Semantic command: draw.export.png
  const pngExportPath = `${directory}/drawing.png`;
  const pngExportRes = await command("draw.export.png", { filePath: pngExportPath });
  assert.equal(pngExportRes.exported, true);
  assert.equal(pngExportRes.durable, true);
  assert.ok(pngExportRes.digest.startsWith("sha256:"));

  // Verify file on disk exists and matches digest
  const pngBytes = await readFile(pngExportPath);
  const actualPngDigest = `sha256:${crypto.createHash("sha256").update(pngBytes).digest("hex")}`;
  assert.equal(actualPngDigest, pngExportRes.digest, "Exported PNG SHA-256 digest match");

  // Header dimensions alone do not prove that the compressed pixels decode.
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(pngBytes.length > 24, "Exported PNG must contain valid file header and IHDR chunk");
  assert.ok(pngBytes.subarray(0, 8).equals(PNG_MAGIC), "Exported file must begin with PNG magic header");
  const ihdrChunkType = pngBytes.subarray(12, 16).toString("ascii");
  assert.equal(ihdrChunkType, "IHDR", "First chunk in exported PNG must be IHDR");
  const width = pngBytes.readUInt32BE(16);
  const height = pngBytes.readUInt32BE(20);
  assert.ok(width > 0 && height > 0, `Exported PNG must have non-zero dimensions (${width}x${height})`);
  assert.ok(width * height <= 16 * 1024 * 1024, "Bound exported fixture pixel count");
  const { stdout: pixels } = await exec("ffmpeg", [
    "-v", "error", "-i", pngExportPath, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"
  ], { encoding: "buffer", timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(pixels.length, width * height * 4, "Independent decoder produces every RGBA pixel");
  let orangePixels = 0;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (pixels[offset] > 180 && pixels[offset + 1] > 80 && pixels[offset + 1] < 210
        && pixels[offset + 2] < 60 && pixels[offset + 3] > 100) orangePixels++;
  }
  assert.ok(orangePixels > 20, "Decoded export contains the owned orange rectangle stroke");

  // 7. Semantic command: draw.export.json
  const jsonExportPath = `${directory}/drawing.json`;
  const jsonExportRes = await command("draw.export.json", { filePath: jsonExportPath });
  assert.equal(jsonExportRes.exported, true);
  assert.equal(jsonExportRes.durable, true);
  assert.ok(jsonExportRes.digest.startsWith("sha256:"));

  // Verify JSON on disk
  const jsonBytes = await readFile(jsonExportPath);
  const actualJsonDigest = `sha256:${crypto.createHash("sha256").update(jsonBytes).digest("hex")}`;
  assert.equal(actualJsonDigest, jsonExportRes.digest, "Exported JSON SHA-256 digest match");

  // 8. Human button click parity
  const humanButtonResult = await diagnostic(`
    const waitFor = async (predicate, timeout = 3000) => {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('Timeout waiting for state condition');
    };
    const comp = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDrawApp');
    if (!comp) throw new Error('Missing Draw component instance');

    // Click line tool button
    const lineBtn = comp._toolBtns?.['line'];
    if (!lineBtn) throw new Error('Missing line tool button');
    lineBtn.click();
    await waitFor(() => comp.model.activeTool === 'line');

    // Click triangle tool button
    const triBtn = comp._toolBtns?.['triangle'];
    if (!triBtn) throw new Error('Missing triangle tool button');
    triBtn.click();
    await waitFor(() => comp.model.activeTool === 'triangle');

    return { activeTool: comp.model.activeTool };
  `);
  assert.equal(humanButtonResult.activeTool, "triangle");
  assert.equal((await state()).activeTool, "triangle");

  // 9. Semantic command: draw.canvas.clear
  const clearRes = await command("draw.canvas.clear", { document: await frontDocument() });
  assert.equal(clearRes.cleared, true);
  assert.equal((await state()).elementCount, 0);

  // 10. Semantic command: draw.canvas.pan
  const panRes1 = await command("draw.canvas.pan", { panX: 150, panY: -60 });
  assert.equal(panRes1.panX, 150);
  assert.equal(panRes1.panY, -60);
  const panRes2 = await command("draw.canvas.pan", { deltaX: -50, deltaY: 20 });
  assert.equal(panRes2.panX, 100);
  assert.equal(panRes2.panY, -40);

  // 11. Semantic commands: draw.document.new, draw.tab.select, draw.tab.close
  const newTabRes = await command("draw.document.new", {});
  assert.ok(newTabRes.tabId);
  const tab2Id = newTabRes.tabId;

  // Add element to tab2 and export to file
  await command("draw.element.add", {
    element: { type: "rect", x: 20, y: 20, w: 100, h: 50, color: "#00ff00" }
  });
  const savedDocPath = `${directory}/saved-drawing.json`;
  const exportDocRes = await command("draw.export.json", { filePath: savedDocPath });
  assert.equal(exportDocRes.exported, true);

  // Close tab2 with discardChanges: true
  const closeTabRes = await command("draw.tab.close", { tabId: tab2Id, discardChanges: true, document: await frontDocument() });
  assert.equal(closeTabRes.closedTabId, tab2Id);

  // Open the saved drawing
  const openRes = await command("draw.document.open", { path: savedDocPath });
  assert.ok(openRes.tabId);

  // Save the opened document via document.save
  const saveDocRes = await command("document.save", { filePath: savedDocPath });
  assert.equal(saveDocRes.filePath, savedDocPath);
  assert.equal(saveDocRes.readbackMatches, true);

  // Query draw.tabs
  const tabsRes = await command("app.state.read", { id: "draw.tabs" });
  assert.ok(Array.isArray(tabsRes.value.tabs));

  // 12. Shapes in a new drawing: size, copy, background, picture, clipboard; then its first name and the print window
  const shapes = async () => (await command("app.state.read", { id: "draw.elements" })).value.elements;
  const { tabId: shapesTab } = await command("draw.document.new", {});
  const { element: box } = await command("draw.element.add", { element: { type: "rect", x: 10, y: 10, w: 100, h: 50, color: "#00ff00" } });
  assert.deepEqual((await command("draw.element.resize", { elementId: box.id, x: 20, y: 30, w: 200, h: 80 })).bounds, { x: 20, y: 30, w: 200, h: 80 });
  const { element: twin } = await command("draw.element.duplicate", { elementId: box.id, deltaX: 0, deltaY: 100 });
  assert.deepEqual([twin.x, twin.y, twin.w, twin.h], [20, 130, 200, 80]);
  await command("draw.element.delete", { elementId: twin.id });
  assert.deepEqual((await shapes()).map(({ id }) => id), [box.id]);
  await assert.rejects(command("draw.element.delete", { elementId: twin.id }));
  await command("draw.background.set", { color: "#102030" });
  await command("draw.element.copy", { elementId: box.id });
  const { elements: pasted } = await command("draw.paste", {});
  assert.deepEqual([pasted.length, pasted[0].type, pasted[0].w], [1, "rect", 200]);
  const picturePath = `${directory}/picture.png`;
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=30x20", "-frames:v", "1", picturePath]);
  await chown(picturePath, Number(uid), sessionGid);
  await command("draw.picture.insert", { filePath: picturePath, x: 300, y: 200 });
  assert.equal((await shapes()).length, 3);
  const namedPath = `${directory}/named.excalidraw`;
  await command("draw.document.save-as", { filePath: namedPath });
  const named = JSON.parse(await readFile(namedPath, "utf8"));
  assert.deepEqual([named.background, named.elements.length, named.elements[0].w], ["#102030", 3, 200]);
  assert.equal((await command("app.state.read", { id: "draw.tabs" })).value.tabs.find((tab) => tab.id === shapesTab).path, namedPath);
  await assert.rejects(command("draw.document.save-as", { filePath: savedDocPath }), answered("FILE_EXISTS"));
  // The print window belongs to the person: only that Draw hands it the whole drawing is checked.
  await diagnostic(`const comp = Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDrawApp');
    comp._printPreview = (page) => { window.__drawPrinted = page.querySelector('img').src.length; }; return true;`);
  assert.equal((await command("draw.print", {})).printWindowOpened, true);
  assert.ok(await diagnostic(`const size = window.__drawPrinted; delete window.__drawPrinted;
    delete Object.values(app.layoutEngine.componentManager.componentInstances).find(item => item.constructor.name === 'OsDrawApp')._printPreview; return size;`) > 1000);
  await command("draw.tab.select", { tabId: openRes.tabId });
  assert.equal((await command("app.state.read", { id: "draw.tabs" })).value.activeTabId, openRes.tabId);

  // 13. Negative tests: invalid tool and stale target generation
  await assert.rejects(
    command("draw.tool.set", { tool: "invalid-tool-name" }),
    answered("INVALID_COMMAND_INPUT")
  );

  await assert.rejects(
    cli(["ui", "semantic", JSON.stringify({ ...target, generation: target.generation + 999 }), "command", "draw.tool.set", "--value", JSON.stringify({ tool: "brush" })]),
    answered("STALE_TARGET|generation changed")
  );

} finally {
  // Owned cleanup: close native window and poll until removed
  const windows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Draw" && item.windowInstanceId === instance);
  assert.ok(windows.length <= 1);
  if (windows[0]) {
    await rpc("DesktopWindowRpc.performAction", { id: windows[0].id, action: "close" });
  }

  // Poll until both native window and UI surface are gone
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const wRemain = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Draw" && item.windowInstanceId === instance);
    const sRemain = target ? (await cli(["ui", "surfaces"])).filter(item => item.controllerInstanceId === target.controllerInstanceId) : [];
    if (wRemain.length === 0 && sRemain.length === 0) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  const finalWindows = (await rpc("DesktopWindowRpc.listWindows")).filter(item => item.appId === "org.appmage.Draw" && item.windowInstanceId === instance);
  assert.equal(finalWindows.length, 0, "Owned Draw native window must be closed");

  if (target) {
    const finalSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.controllerInstanceId === target.controllerInstanceId);
    assert.equal(finalSurfaces.length, 0, "Owned Draw surface must be removed");
  }

  if (storageSnapshot && recoveryFile) {
    const restored = await storageDiagnostic(`
      return (${restoreOwnedTabStorage.toString()})(localStorage, ${JSON.stringify({ key: STORAGE_KEY, before: storageSnapshot.before, ownedValue: ownedStorageValue })});
    `);
    assert.equal(restored.restored, true, `saved-tab restoration failed; private recovery: ${recoveryFile}`);
    await rm(recoveryFile);
  }
  await rm(directory, { recursive: true, force: true });
}

process.stdout.write(JSON.stringify({
  ok: true,
  target,
  savedTabsRestored: true,
  qualification: {
    cleanup: true,
    exactTarget: true,
    gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"],
    jobs: Object.keys(JOBS)
  },
  scope: "isolated semantic draw operations, tool switching, style configuration, zoom controls, canvas panning, vector elements, undo/redo stack, destructive clear, durable PNG and JSON export, tab and document lifecycle (new, open, select, close, save), human button click parity, and owned window cleanup"
}) + "\n");
