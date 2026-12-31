// Installed live qualification for Photos. Invoked by `just test-photos-live <instance> <uid>`, never inline JS.
// The desktop background comes back at the end. The clipboard doesn't: it holds the script's own picture afterwards.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, copyFile, rm, stat, readFile, readdir, chown } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { semanticResult } from "./appmage-live-lib.mjs";

/** The jobs of tests/qualification.json this script checks on a running system, and the command of each. */
export const JOBS = Object.freeze({
  "tab-new": "app.tab.new", "tab-select": "app.tab.select", "open": "photos.open", "tab-close": "photos.tab.close",
  "workspace-set": "photos.workspace.set", "zoom-set": "photos.zoom.set", "transform": "photos.transform",
  "adjustment-set": "photos.adjustment.set", "adjustments-reset": "photos.adjustments.reset", "original-show": "photos.original.show",
  "tool-set": "photos.tool.set", "brush-set": "photos.brush.set", "paint-add": "photos.paint.add", "color-pick": "photos.color.pick", "paint-clear": "photos.paint.clear",
  "crop-select": "photos.crop.select", "crop-apply": "photos.crop.apply", "selection-cancel": "photos.selection.cancel", "undo": "photos.undo", "redo": "photos.redo",
  "save": "photos.save", "export": "photos.export", "copy": "photos.copy", "print": "photos.print", "show-in-files": "photos.show-in-files", "background-set": "photos.background.set",
  "picture-step": "photos.picture.step", "trash": "photos.trash", "folder-show": "photos.folder.show", "folder-close": "photos.folder.close", "folder-open": "photos.folder.open",
  "folder-select": "photos.folder.select", "folder-trash": "photos.folder.trash", "trash-restore": "photos.trash.restore", "slideshow-set": "photos.slideshow.set"
});

export const APP_ID = "org.appmage.Photos";
export const INITIAL_WIDTH = 32;
export const INITIAL_HEIGHT = 16;
export const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Pure preflight check: ensure the user does not have an active Photos window or controller */
export function startPreflight({ windows, controllers }) {
  const problems = [];
  if (!Array.isArray(windows)) problems.push("UNREADABLE_WINDOWS");
  else {
    const active = windows.filter((w) => w.appId === APP_ID || w.nativeAppId === APP_ID);
    if (active.length > 0) {
      problems.push(`PHOTOS_OPEN: active native user Photos window present (${active.map((w) => w.id || w.windowInstanceId).join(", ")})`);
    }
  }

  if (!Array.isArray(controllers)) problems.push("UNREADABLE_CONTROLLERS");
  else {
    const activeControllers = controllers.filter((s) => s.appId === APP_ID);
    if (activeControllers.length > 0) {
      problems.push(`PHOTOS_CONTROLLER_CONNECTED: active Photos UI controller surface present (${activeControllers.map((c) => c.controllerInstanceId || c.windowInstanceId).join(", ")})`);
    }
  }

  return { safe: problems.length === 0, problems };
}

// Non-square synthetic PNG generator (width != height to prove rotation geometry)
function crc32(buf) {
  let table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = ((c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1));
    table[i] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const toCrc = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(toCrc), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function createSyntheticPng(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // color type RGBA
  ihdrData[10] = 0; // compression
  ihdrData[11] = 0; // filter
  ihdrData[12] = 0; // interlace
  const ihdrChunk = makeChunk("IHDR", ihdrData);

  const rowLen = 1 + width * 4;
  const rawData = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowLen;
    rawData[rowOffset] = 0; // Filter 0
    for (let x = 0; x < width; x++) {
      const pxOffset = rowOffset + 1 + x * 4;
      rawData[pxOffset] = (x * 8) % 256;       // R gradient
      rawData[pxOffset + 1] = (y * 16) % 256;  // G gradient
      rawData[pxOffset + 2] = 180;             // B
      rawData[pxOffset + 3] = 255;             // A
    }
  }
  const idatChunk = makeChunk("IDAT", deflateSync(rawData));
  const iendChunk = makeChunk("IEND", Buffer.alloc(0));
  return Buffer.concat([sig, ihdrChunk, idatChunk, iendChunk]);
}

export function readPngDimensions(buf) {
  assert.ok(
    buf.subarray(0, 8).equals(PNG_HEADER),
    "File must start with valid 8-byte PNG signature"
  );
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

/** Prepares an owned fixture path inside tempDir, never mutating external paths */
export async function prepareFixture({ externalFixturePath, tempDir, initialWidth = INITIAL_WIDTH, initialHeight = INITIAL_HEIGHT }) {
  if (externalFixturePath) {
    const targetPath = path.join(tempDir, "owned-fixture.png");
    await copyFile(externalFixturePath, targetPath);
    return targetPath;
  }
  const targetPath = path.join(tempDir, "synthetic-32x16.png");
  const png = createSyntheticPng(initialWidth, initialHeight);
  await writeFile(targetPath, png);
  return targetPath;
}

/** Closes all owned windows and verifies BOTH native windows and UI controller surfaces are gone */
export async function cleanupSession({ owned, listWindows, surfaces, rpc, tempDir, timeout = 10000, interval = 100 }) {
  if (Array.isArray(owned) && owned.length > 0) {
    const nativeWindows = await listWindows();
    const matching = (nativeWindows || []).filter(
      (w) => (w.appId === APP_ID || w.nativeAppId === APP_ID) && owned.includes(w.windowInstanceId)
    );
    for (const win of matching) {
      if (win.id) {
        await rpc("DesktopWindowRpc.performAction", { id: win.id, action: "close" });
      }
    }

    // Wait until both native windows and controllers disappear
    const deadline = Date.now() + timeout;
    for (;;) {
      const currentWindows = await listWindows();
      const stillPresentWindows = (currentWindows || []).filter(
        (w) => (w.appId === APP_ID || w.nativeAppId === APP_ID) && owned.includes(w.windowInstanceId)
      );
      const currentSurfaces = await surfaces();
      const stillPresentSurfaces = (currentSurfaces || []).filter(
        (s) => s.appId === APP_ID && owned.includes(s.windowInstanceId)
      );

      if (stillPresentWindows.length === 0 && stillPresentSurfaces.length === 0) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for owned Photos teardown: ${stillPresentWindows.length} native window(s) and ${stillPresentSurfaces.length} controller surface(s) remained after ${timeout}ms`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
}

/** Takes what came out of the script's own folder out of the Trash again, and nothing else. */
export async function emptyOwnTrash(folder) {
  const trash = path.join(path.dirname(folder), ".local/share/Trash");
  for (const name of await readdir(path.join(trash, "info")).catch(() => [])) {
    const info = path.join(trash, "info", name);
    const from = decodeURIComponent((await readFile(info, "utf8")).match(/^Path=(.*)$/mu)?.[1] || "");
    if (!from.startsWith(`${folder}/`)) continue;
    await rm(path.join(trash, "files", name.replace(/\.trashinfo$/u, "")), { recursive: true, force: true });
    await rm(info, { force: true });
  }
}

async function main() {
  const exec = promisify(execFile);
  const uid = process.argv[2];
  if (!/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");

  async function cli(args) {
    try {
      const { stdout } = await exec("os-cfg", [...args, "--uid", uid], {
        timeout: 40000,
        maxBuffer: 1024 * 1024
      });
      return JSON.parse(stdout);
    } catch (cause) {
      let result;
      try {
        result = JSON.parse(cause.stdout);
      } catch {}
      const step = result?.results?.find((item) => item.ok === false);
      const error = new Error(step?.error || cause.stderr || "os-cfg operation failed");
      error.code = step?.code || result?.code;
      error.stderr = cause.stderr;
      throw error;
    }
  }

  const rpc = (method, params = {}) =>
    cli([
      "rpc",
      "call",
      method,
      "--params-base64",
      Buffer.from(JSON.stringify(params)).toString("base64url")
    ]);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const listWindows = () => rpc("DesktopWindowRpc.listWindows");
  const surfaces = () => cli(["ui", "surfaces"]);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), "appmage-photos-live-"));
  await exec("chmod", ["777", tempDir]);

  const externalArg = process.argv[3] || null;
  const fixturePath = await prepareFixture({ externalFixturePath: externalArg, tempDir });
  await exec("chmod", ["666", fixturePath]);

  const owned = [];
  let target = null, ownFolder = null, openedFiles = null, background = null;
  const outcomes = [];

  async function diagnostic(code) {
    const file = path.join(tempDir, "fixture.js");
    await writeFile(file, code);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    if (!result?.results) return result;
    assert.equal(result.ok, true);
    assert.equal(result.generation, target.generation);
    assert.equal(result.results?.[0]?.ok, true);
    return result.results[0].value;
  }

  try {
    // 1. Preflight check: verify native window list and UI surface list
    const preflight = startPreflight({
      windows: await listWindows(),
      controllers: await surfaces()
    });
    if (!preflight.safe) {
      throw new Error(`Preflight blocked: ${preflight.problems.join("; ")}`);
    }

    // 2. Track explicit UUID window instance ID before launch (guarantees cleanup even on timeout)
    const instance = `photos-test-${randomUUID()}`;
    owned.push(instance);

    // 3. Launch owned fresh window with startupIntent: "new" and explicit windowInstanceId
    await rpc("DesktopAppRegistryRpc.launchApp", {
      id: APP_ID,
      startupIntent: "new",
      windowInstanceId: instance,
      filePath: fixturePath
    });

    // 4. Resolve exact target with ambiguity rejection and readinessPhase: "ready"
    const readyDeadline = Date.now() + 25000;
    while (Date.now() < readyDeadline && !target) {
      const matches = (await surfaces()).filter(
        (item) => item.appId === APP_ID && item.windowInstanceId === instance
      );
      assert.ok(
        matches.length <= 1,
        `AMBIGUOUS_TARGET: multiple surfaces matched owned windowInstanceId ${instance}`
      );
      if (matches[0]?.readinessPhase === "ready" && matches[0]?.controllerInstanceId) {
        target = Object.fromEntries(
          [
            "appId",
            "surfaceKind",
            "windowInstanceId",
            "controllerInstanceId",
            "generation",
            "surface"
          ].map((key) => [key, matches[0][key]])
        );
        break;
      }
      await sleep(100);
    }

    assert.ok(
      target,
      `Owned Photos window (${instance}) must become operationally ready with readinessPhase 'ready'`
    );
    outcomes.push({ id: "exact-target", target });

    async function command(id, value = {}) {
      let response;
      try {
        response = await cli([
          "ui",
          "semantic",
          JSON.stringify(target),
          "command",
          id,
          "--value",
          JSON.stringify(value)
        ]);
      } catch (error) {
        error.message = `${id}: ${error.message}`;
        throw error;
      }
      const unwrapped = semanticResult(response, target, id);
      outcomes.push({ id, verified: unwrapped.verification });
      return unwrapped.data;
    }

    const read = async (id) => (await command("app.state.read", { id })).value;

    // 5. Assert human UI bindings via file-based eval on exact controller
    const boundCommands = await diagnostic(`
      return Array.from(document.querySelectorAll('[data-agent-command-bound="true"]')).map(el => el.dataset.command);
    `);
    assert.ok(Array.isArray(boundCommands), "Live DOM bound commands must be an array");
    for (const requiredCmd of [
      "photos.workspace.set",
      "photos.zoom.set",
      "photos.undo",
      "photos.redo",
      "photos.transform",
      "photos.adjustments.reset"
    ]) {
      assert.ok(boundCommands.includes(requiredCmd), `Human UI binding missing for: ${requiredCmd}`);
    }

    const looked = async () => (await read("photos.state")).document;
    // 6. Initial state read & loaded fixture dimension verification
    const initialState = await read("photos.state");
    assert.ok(initialState, "Photos state must be readable");
    assert.equal(initialState.hasImage, true, "Loaded synthetic fixture must populate hasImage");
    assert.equal(initialState.dimensions?.width, INITIAL_WIDTH, `Initial width must be ${INITIAL_WIDTH}`);
    assert.equal(initialState.dimensions?.height, INITIAL_HEIGHT, `Initial height must be ${INITIAL_HEIGHT}`);
    const initialWorkspace = initialState.workspace;
    const initialZoomMode = initialState.zoomMode;

    // 7. Human DOM button clicks for workspace and zoom parity
    const editClicked = await diagnostic(`
      const btn = document.querySelector('[data-command="photos.workspace.set"][data-workspace="edit"]') ||
                  document.querySelector('.photos-rail button[data-workspace="edit"]');
      if (!btn) throw new Error('Missing edit workspace button in live DOM');
      btn.click();
      return true;
    `);
    assert.equal(editClicked, true, "Human edit workspace button must be clickable");
    assert.equal((await read("photos.state")).workspace, "edit");

    // Switch to actual first to prove human click transition to fit
    await command("photos.zoom.set", { mode: "actual" });
    assert.equal((await read("photos.state")).zoomMode, "actual");

    const fitClicked = await diagnostic(`
      const btn = Array.from(document.querySelectorAll('button[data-command="photos.zoom.set"]')).find(b => b.querySelector('.bi-arrows-fullscreen') || /fit/i.test(b.textContent));
      if (!btn) throw new Error('Missing fit zoom button in live DOM');
      btn.click();
      return true;
    `);
    assert.equal(fitClicked, true, "Human fit zoom button must be clickable");
    assert.equal((await read("photos.state")).zoomMode, "fit");

    // 8. Semantic workspace and zoom commands
    await command("photos.workspace.set", { workspace: "paint" });
    assert.equal((await read("photos.state")).workspace, "paint");

    await command("photos.workspace.set", { workspace: "view" });
    assert.equal((await read("photos.state")).workspace, "view");

    await command("photos.zoom.set", { mode: "actual" });
    assert.equal((await read("photos.state")).zoomMode, "actual");

    // 9. Adjustment mutation and human reset button click parity
    await command("photos.workspace.set", { workspace: "edit" });
    await command("photos.adjustment.set", { property: "brightness", value: 120 });
    const adj = await read("photos.adjustments");
    assert.equal(adj.brightness, 120);

    const resetClicked = await diagnostic(`
      const btn = document.querySelector('[data-command="photos.adjustments.reset"]');
      if (!btn) throw new Error('Missing adjustments reset button in live DOM');
      btn.click();
      return true;
    `);
    assert.equal(resetClicked, true, "Human adjustments reset button must be clickable");
    const resetAdj = await read("photos.adjustments");
    assert.equal(resetAdj.brightness, 100);

    // 10. Paint tool & brush configuration
    await command("photos.workspace.set", { workspace: "paint" });
    await command("photos.tool.set", { tool: "brush" });
    assert.equal((await read("photos.state")).tool, "brush");

    await command("photos.brush.set", {
      primaryColor: "#ff0000",
      strokeWidth: 12
    });
    const brushState = await read("photos.state");
    assert.equal(brushState.primaryColor, "#ff0000");
    assert.equal(brushState.strokeWidth, 12);

    // 11. Negative validation: reject invalid adjustments
    let rejected = false;
    try {
      await command("photos.adjustment.set", { property: "brightness", value: 9999 });
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "Out-of-bounds adjustment must be rejected");

    // 12. Stale target / generation rejection test
    await assert.rejects(
      cli([
        "ui",
        "semantic",
        JSON.stringify({ ...target, generation: target.generation + 999 }),
        "command",
        "photos.workspace.set",
        "--value",
        JSON.stringify({ workspace: "view" })
      ]),
      (error) => error.code === "STALE_TARGET" || /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "")
    );

    // 13. Geometric Quarter Rotation & Physical Dimensions Proof
    // Rotate 90 degrees: transforms non-square 32x16 into 16x32 geometry
    await command("photos.transform", { kind: "rotation", amount: 90 });
    const rotatedState = await read("photos.state");
    assert.equal(rotatedState.rotation, 90, "Rotation state must reflect 90-degree quarter turn");

    // 14. Verified durable export: assert sha256 AND geometry inversion (16x32) in saved file
    const exportPath = path.join(tempDir, "exported-rotated-16x32.png");
    const exportResult = await command("photos.export", { filePath: exportPath });
    assert.equal(exportResult.exported, true);
    assert.equal(exportResult.durable, true);
    assert.ok(typeof exportResult.sha256 === "string" && exportResult.sha256.startsWith("sha256:"));

    const exportStat = await stat(exportPath);
    assert.ok(exportStat.isFile(), "Exported artifact must be a regular file");
    assert.ok(exportStat.size > 0, "Exported artifact must have non-zero size");
    const exportBuf = await readFile(exportPath);
    const actualExportSha = `sha256:${createHash("sha256").update(exportBuf).digest("hex")}`;
    assert.equal(actualExportSha, exportResult.sha256, "Independent export file digest must match durable proof");

    // Geometric validation from PNG IHDR chunk
    const exportDims = readPngDimensions(exportBuf);
    assert.equal(exportDims.width, INITIAL_HEIGHT, `Exported width after 90deg turn must be ${INITIAL_HEIGHT} (was ${INITIAL_WIDTH})`);
    assert.equal(exportDims.height, INITIAL_WIDTH, `Exported height after 90deg turn must be ${INITIAL_WIDTH} (was ${INITIAL_HEIGHT})`);

    // 15. Verified durable save: assert sha256 AND geometry inversion (16x32) in saved fixture file
    const saveResult = await command("photos.save", { filePath: fixturePath, replace: true, document: await looked() });
    assert.equal(saveResult.saved, true);
    assert.ok(typeof saveResult.sha256 === "string" && saveResult.sha256.startsWith("sha256:"));

    const saveStat = await stat(fixturePath);
    assert.ok(saveStat.isFile(), "Saved artifact must be a regular file");
    assert.ok(saveStat.size > 0, "Saved artifact must have non-zero size");
    const saveBuf = await readFile(fixturePath);
    const actualSaveSha = `sha256:${createHash("sha256").update(saveBuf).digest("hex")}`;
    assert.equal(actualSaveSha, saveResult.sha256, "Independent save file digest must match durable proof");

    // Geometric validation from saved PNG IHDR chunk
    const saveDims = readPngDimensions(saveBuf);
    assert.equal(saveDims.width, INITIAL_HEIGHT, `Saved fixture width after 90deg turn must be ${INITIAL_HEIGHT} (was ${INITIAL_WIDTH})`);
    assert.equal(saveDims.height, INITIAL_WIDTH, `Saved fixture height after 90deg turn must be ${INITIAL_WIDTH} (was ${INITIAL_HEIGHT})`);

    // 16. Painting, colours, crop and the comparison: what the state says and what the exported file holds.
    await command("photos.workspace.set", { workspace: "paint" });
    const steps = async () => (await read("photos.history")).undoCount;
    const before = await steps();
    assert.equal((await command("photos.paint.add", { kind: "rectangle", points: [{ x: 2, y: 2 }, { x: 13, y: 12 }], color: "#ff0000", strokeWidth: 3 })).changed, true);
    assert.equal(await steps(), before + 1);
    assert.equal((await command("photos.color.pick", { x: 2, y: 7 })).color, "#ff0000");
    await command("photos.undo");
    assert.notEqual((await command("photos.color.pick", { x: 2, y: 7 })).color, "#ff0000");
    await command("photos.redo");
    assert.equal((await command("photos.color.pick", { x: 2, y: 7 })).color, "#ff0000");
    await assert.rejects(command("photos.paint.add", { kind: "brush", points: [{ x: 5000, y: 1 }] }));
    await command("photos.original.show", { show: true });
    assert.equal((await read("photos.state")).showingOriginal, true);
    await command("photos.original.show", { show: false });
    const old = await looked();
    assert.equal((await command("photos.paint.clear", { document: old })).cleared, true);
    await assert.rejects(command("photos.paint.clear", { document: old }), "the picture is another one now");
    assert.equal((await command("photos.paint.clear", { document: await looked() })).cleared, false);
    await command("photos.zoom.set", { mode: "custom", factor: 4, center: { x: 2, y: 2 } });
    assert.equal((await read("photos.state")).zoom, 4);
    await command("photos.crop.select");
    assert.equal((await read("photos.state")).choosingArea, true);
    await command("photos.selection.cancel");
    assert.equal((await read("photos.state")).choosingArea, false);
    await command("photos.crop.select", { x: 1, y: 2, width: 10, height: 20 });
    assert.deepEqual((await read("photos.state")).areaShown, { x: 1, y: 2, width: 10, height: 20 });
    await command("photos.crop.apply");
    const croppedPath = path.join(tempDir, "cropped.png");
    await command("photos.export", { filePath: croppedPath });
    assert.deepEqual(readPngDimensions(await readFile(croppedPath)), { width: 10, height: 20 });

    // 17. Tabs, the folder, the Trash and the slideshow, in a folder of the script's own in the test account's home.
    const { home } = await rpc("FileManagerRpc.getUserDirectories"), owner = await stat(home);
    ownFolder = await mkdtemp(path.join(home, "appmage-live-photos-"));
    await chown(ownFolder, owner.uid, owner.gid);
    const mine = async (name, bytes) => { const file = path.join(ownFolder, name); await writeFile(file, bytes); await chown(file, owner.uid, owner.gid); return file; };
    const [a, b, broken] = [await mine("a.png", createSyntheticPng(40, 20)), await mine("b.png", createSyntheticPng(20, 40)), await mine("c.png", "no picture")];
    const exists = (file) => stat(file).then(() => true, () => false);
    const tabs = async () => (await read("photos.tabs"));
    const shared = async (id, value) => (await cli(["ui", "semantic", JSON.stringify(target), "command", id, "--value", JSON.stringify(value ?? {})])).results[0].value;
    const start = await tabs();
    assert.equal((await shared("app.tab.new")).verification.passed, true);
    const added = (await tabs()).tabs.find((tab) => !start.tabs.some((old) => old.id === tab.id));
    assert.ok(added, "a new tab is there");
    assert.equal((await shared("app.tab.select", start.activeTabId)).verification.passed, true);
    assert.equal((await tabs()).activeTabId, start.activeTabId);
    await command("photos.tab.close", { tabId: added.id });
    await assert.rejects(command("photos.tab.close", { tabId: start.activeTabId }), "the cropped picture is unsaved");
    await command("photos.tab.close", { tabId: start.activeTabId, discardChanges: true, document: await looked() });
    assert.equal((await command("photos.open", { filePath: a })).shown, true);
    assert.deepEqual([(await read("photos.state")).filePath, (await read("photos.state")).format], [a, "PNG"]);
    assert.deepEqual(await command("photos.picture.step", { direction: "next" }), { filePath: b, position: 2, total: 3, shown: true });
    assert.equal((await command("photos.picture.step", { direction: "next" })).shown, false);
    assert.equal((await read("photos.state")).unreadable, true);
    await command("photos.folder.show", { folderPath: ownFolder });
    assert.deepEqual((await read("photos.folder")).names, ["a.png", "b.png", "c.png"]);
    await command("photos.folder.select", { mode: "only", filePaths: [a, b] });
    await command("photos.slideshow.set", { action: "start", seconds: 60 });
    assert.deepEqual([(await read("photos.slideshow")).total, (await read("photos.slideshow")).filePath], [2, a]);
    await command("photos.slideshow.set", { action: "next" });
    assert.equal((await read("photos.slideshow")).filePath, b);
    await command("photos.slideshow.set", { action: "stop" });
    await command("photos.folder.trash", { filePaths: [a, b] });
    assert.deepEqual([await exists(a), await exists(b), await exists(broken)], [false, false, true]);
    await command("photos.trash.restore");
    assert.deepEqual([await exists(a), await exists(b)], [true, true]);
    await command("photos.folder.open", { filePath: a });
    assert.equal((await read("photos.state")).filePath, a);
    await command("photos.folder.show", { folderPath: ownFolder });
    await command("photos.folder.close");
    assert.equal((await read("photos.folder")).open, false);

    // 18. What leaves the window: clipboard, Files, desktop background, print. The person's background comes back.
    await command("photos.copy");
    const filesBefore = (await listWindows()).filter((w) => w.appId === "org.appmage.Files").map((w) => w.id);
    await command("photos.show-in-files");
    for (let tried = 0; tried < 100 && !openedFiles; tried += 1) { openedFiles = (await listWindows()).find((w) => w.appId === "org.appmage.Files" && !filesBefore.includes(w.id)); if (!openedFiles) await sleep(100); }
    assert.ok(openedFiles, "Files opened a window");
    background = (await rpc("WallpaperRpc.getWallpapers")).desktopConfig ;
    background ||= { type: "image", value: (await rpc("WallpaperRpc.getWallpapers")).desktop };
    await command("photos.background.set");
    assert.equal((await rpc("WallpaperRpc.getWallpapers")).desktopConfig?.value, a);
    // The system's print window belongs to a person; this checks the page that is handed to it.
    await diagnostic(`const view = Object.values(app.layoutEngine.componentManager.componentInstances).find((item) => item.constructor.name === "OsPhotosApp"); view._printPreview = (page) => { window.__printed = page.querySelector("img")?.src.slice(0, 22); }; return true;`);
    await command("photos.print");
    assert.equal(await diagnostic("return window.__printed;"), "data:image/png;base64,");
    await command("photos.trash", { filePath: a });
    assert.equal(await exists(a), false);
    assert.equal((await read("photos.state")).filePath, b, "the next picture of the folder is shown");

    // Restore baseline
    await command("photos.adjustments.reset", { document: await looked() });
    await command("photos.workspace.set", { workspace: initialWorkspace });
    await command("photos.zoom.set", { mode: initialZoomMode });
  } finally {
    // Guaranteed cleanup: closes windows via DesktopWindowRpc.performAction, asserts both native windows and controllers gone, and does not swallow failures
    // Each step runs whatever became of the one before; what failed is reported together.
    const problems = [];
    const step = (work) => Promise.resolve().then(work).catch((error) => problems.push(error));
    if (background) await step(() => rpc("WallpaperRpc.saveBackgroundSettings", { target: "desktop", config: background }));
    if (openedFiles) await step(() => rpc("DesktopWindowRpc.performAction", { id: openedFiles.id, action: "close" }));
    if (ownFolder) await step(() => emptyOwnTrash(ownFolder));
    if (ownFolder) await step(() => rm(ownFolder, { recursive: true, force: true }));
    await step(() => cleanupSession({ owned, listWindows, surfaces, rpc, tempDir }));
    if (problems.length) throw new AggregateError(problems, `Clean-up: ${problems.map((error) => error.message).join("; ")}`);
  }

  // Emitted strictly after cleanup confirmation
  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      target,
      ownedWindowInstanceId: owned[0] || null,
      commandsTested: outcomes.length,
      qualification: { cleanup: true, exactTarget: true, jobs: Object.keys(JOBS), gates: ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"] },
      verifiedCommands: outcomes.filter((o) => o.verified?.passed).length,
      scope: "owned fresh Photos window qualification, explicit UUID and startupIntent new, native window and UI preflight, exact controller targeting with ambiguity rejection and readinessPhase ready, human DOM click parity, nonsquare synthetic PNG with quarter-rotation geometry proof (32x16 -> 16x32), independent digest readback, and verified dual-surface cleanup"
    })}\n`
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`photos-live-contract failed: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
