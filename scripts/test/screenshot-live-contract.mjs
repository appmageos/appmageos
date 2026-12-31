// Installed live qualification. Invoked by just test-screenshot-live, never inline JS.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, stat, readFile, unlink } from "node:fs/promises";
import { inflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { semanticResult } from "./appmage-live-lib.mjs";
import { closeOwnedAppFixture } from "./owned-app-fixture.mjs";
import { handle } from "./real-hands.mjs";
import { randomUUID } from "node:crypto";

const exec = promisify(execFile);
// Importing this module with SCREENSHOT_CONTRACT_IMPORT_ONLY=1 exposes the pure helpers to host tests without running it.
const IMPORT_ONLY = process.env.SCREENSHOT_CONTRACT_IMPORT_ONLY === "1";
const uid = process.argv[2];
if (!IMPORT_ONLY && !/^\d+$/.test(uid || "")) throw new Error("Explicit session UID required");
const mode = process.argv[3] || "full";
if (!IMPORT_ONLY && !["full", "recording-contribution"].includes(mode)) throw new Error("Unknown Screenshot test mode");

const directory = IMPORT_ONLY ? null : await mkdtemp("/tmp/appmage-screenshot-test-");

/**
 * Exact rectangular union coverage: the output is partitioned by every rectangle edge and every non-empty cell must lie
 * inside at least one owned rectangle. Returns { covered, reason, cell } and never samples.
 */
export function findUncoveredCell(width, height, rects, { maxRects = 16 } = {}) {
  const finite = value => typeof value === "number" && Number.isFinite(value);
  if (!(finite(width) && finite(height) && width > 0 && height > 0)) return { covered: false, reason: "output size is not finite and positive", cell: null };
  if (!Array.isArray(rects) || rects.length === 0 || rects.length > maxRects) return { covered: false, reason: `between 1 and ${maxRects} owned rectangles are required`, cell: null };
  for (const rect of rects) {
    if (![rect?.x, rect?.y, rect?.w, rect?.h].every(finite) || rect.w <= 0 || rect.h <= 0) return { covered: false, reason: "an owned rectangle has non-finite or empty geometry", cell: null };
    if (rect.x < 0 || rect.y < 0 || rect.x + rect.w > width || rect.y + rect.h > height) return { covered: false, reason: "an owned rectangle extends beyond the output", cell: null };
  }
  const edges = (low, high, key, size) => [...new Set([0, high, ...rects.flatMap(rect => [rect[key], rect[key] + rect[size]])])].filter(value => value >= low && value <= high).sort((left, right) => left - right);
  const xs = edges(0, width, "x", "w");
  const ys = edges(0, height, "y", "h");
  for (let j = 0; j < ys.length - 1; j += 1) {
    for (let i = 0; i < xs.length - 1; i += 1) {
      const cell = { x: xs[i], y: ys[j], w: xs[i + 1] - xs[i], h: ys[j + 1] - ys[j] };
      if (cell.w <= 0 || cell.h <= 0) continue;
      const covered = rects.some(rect => rect.x <= cell.x && rect.y <= cell.y && rect.x + rect.w >= cell.x + cell.w && rect.y + rect.h >= cell.y + cell.h);
      if (!covered) return { covered: false, reason: `output region ${cell.x},${cell.y} ${cell.w}x${cell.h} is not covered by any owned surface`, cell };
    }
  }
  return { covered: true, reason: null, cell: null };
}

/** Fully decode a PNG (8-bit RGB/RGBA, non-interlaced): proves the zlib stream, the scanline filters and the stated size, not just the header. */
function decodePng(buffer) {
  assert.ok(buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "PNG signature");
  let offset = 8;
  let header = null;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9], interlace: body[12] };
    if (type === "IDAT") data.push(body);
    if (type === "IEND") break;
    offset += 12 + length;
  }
  assert.ok(header, "PNG IHDR");
  assert.equal(header.depth, 8, "8-bit samples");
  assert.equal(header.interlace, 0, "non-interlaced");
  const channels = header.colorType === 6 ? 4 : header.colorType === 2 ? 3 : 0;
  assert.ok(channels, `supported PNG color type ${header.colorType}`);
  const raw = inflateSync(Buffer.concat(data));
  const stride = header.width * channels;
  assert.equal(raw.length, header.height * (stride + 1), "decoded scanlines match the stated dimensions");
  const pixels = Buffer.alloc(header.height * stride);
  for (let y = 0; y < header.height; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const dl = Math.abs(estimate - left); const du = Math.abs(estimate - up); const dul = Math.abs(estimate - upLeft);
        predictor = dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
      } else assert.equal(filter, 0, "known PNG scanline filter");
      pixels[y * stride + x] = (value + predictor) & 255;
    }
  }
  let uniformColor = null;
  if (pixels.length >= channels) {
    const first = [pixels[0], pixels[1], pixels[2]];
    let same = true;
    for (let i = 0; i < pixels.length && same; i += channels) same = pixels[i] === first[0] && pixels[i + 1] === first[1] && pixels[i + 2] === first[2];
    uniformColor = same ? first : null;
  }
  return { ...header, channels, distinctBytes: new Set(pixels).size, uniformColor, pixels };
}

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
    const error = new Error(step?.error || cause.stderr || cause.message || "os-cfg operation failed");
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

let ownedTransient = null;
let overlayTarget = null;
let screenshotComponentInstanceId = null;
let ownedCapturePath = null;
let ownedWindowCapturePath = null;
let ownedVideoPath = null;
let ownedRecordingId = null;
let recordingStartAttempted = false;
let recordingPanelTarget = null;
let ownedIndicatorMayExist = false;
let recordingPixelProof = null;
let recordingMetadataProof = null;
const ownedIndicatorKey = `__appmage_recording_fixture_${randomUUID()}`;
let ownedFullPath = null;
let ownedClipboardPath = null;
let testWindow = null;
const fixtureWindowInstanceId = `screenshot-test-calculator-${randomUUID()}`;
let fixtureLaunchAttempted = false;
const outcomes = [];

// Never infer ownership from a translated title, application alias or DOM order.
export function ownedGeometryWindow(rows, instanceId) {
  // The compositor's list has the id in the window's own title ("… | <instance id> - …"), and nowhere else.
  const matches = rows.filter(row => row.windowInstanceId === instanceId || String(row.title || "").includes(` | ${instanceId} - `));
  assert.ok(matches.length <= 1, "AMBIGUOUS_TARGET: owned compositor geometry");
  return matches[0] || null;
}

/** Never stop a user's recorder or remove the synthetic cover before settlement. */
export async function settleOwnedRecording(recordingId, rpc, { startAttempted = false } = {}) {
  if (!recordingId && !startAttempted) return;
  let status = await rpc("SystemRpc.getScreencastStatus");
  if (status.state === "recording") {
    assert.ok(recordingId, "OWNED_RECORDING_UNCERTAIN: no acknowledgement, preserve cover without adopting a recorder");
    assert.equal(status.recordingId, recordingId, "STALE_TARGET: refuse to stop a different recording");
    await rpc("SystemRpc.stopScreencast", { recordingId });
    status = await rpc("SystemRpc.getScreencastStatus");
  }
  assert.ok(["idle", "finished", "failed"].includes(status.state), "OWNED_RECORDING_UNSETTLED: preserve synthetic cover and output");
}

/** The picture without its outermost pixels: its one colour (as near as a lossy video gives it), or null. */
export function insideFrame(frame, margin) {
  let first = null;
  for (let y = margin; y < frame.height - margin; y += 1) for (let x = margin; x < frame.width - margin; x += 1) {
    const at = (y * frame.width + x) * frame.channels, color = [...frame.pixels.subarray(at, at + 3)];
    first ||= color;
    if (color.some((value, index) => Math.abs(value - first[index]) > 8)) return null;
  }
  return first && { uniformColor: first };
}

/** A lossy-encoded opaque fixture proves geometry/ownership, not lossless color. */
export function verifySyntheticRecordingFrame(frame) {
  const color = frame.uniformColor;
  assert.ok(Array.isArray(color) && color.length === 3 && color.every(value => Number.isInteger(value) && value >= 0 && value <= 255), "Recording frame must be spatially uniform; foreign pixels/cursors are not accepted");
  const expected = [255, 0, 255], delta = color.map((value, index) => Math.abs(value - expected[index]));
  assert.ok(delta.every(value => value <= 32), "Recording frame must retain the synthetic magenta identity");
  return { expected, decoded: color, maxChannelDelta: Math.max(...delta), spatiallyUniform: true, scope: "synthetic-region-only-not-color-fidelity" };
}

async function diagnostic(code, target = overlayTarget) {
  const file = `${directory}/fixture.js`;
  await writeFile(file, code);
  const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
  if (!result?.results) return result;
  assert.equal(result.ok, true);
  assert.equal(result.generation, target.generation);
  assert.equal(result.results?.[0]?.ok, true);
  return result.results[0].value;
}

if (!IMPORT_ONLY) try {
  // 1. Resolve system overlay surface
  const surfaces = await cli(["ui", "surfaces"]);
  const matchingOverlays = surfaces.filter(
    (item) => item.surfaceKind === "shell" && item.surface === "shell:system_overlay"
  );
  assert.equal(matchingOverlays.length, 1, "Exact system overlay must resolve without ambiguity");
  const shellOverlay = matchingOverlays[0];
  assert.ok(shellOverlay, "shell:system_overlay must be present in UI surfaces");
  const screenshotScopes = shellOverlay.commands.filter(command => command.id === "screenshot.capture"
    && command.componentType === "ScreenshotTool");
  assert.equal(screenshotScopes.length, 1, "One real managed Screenshot component must own capture");
  screenshotComponentInstanceId = screenshotScopes[0].componentInstanceId;
  assert.ok(screenshotComponentInstanceId);
  assert.equal(screenshotScopes[0].readinessPhase, "ready");
  overlayTarget = Object.fromEntries(
    [
      "appId",
      "surfaceKind",
      "windowInstanceId",
      "controllerInstanceId",
      "generation",
      "surface"
    ].filter(key => shellOverlay[key] != null).map((key) => [key, shellOverlay[key]])
  );

  async function overlayCommand(id, value = {}) {
    const target = id.startsWith("screenshot.") || (id === "app.state.read" && value.id === "screenshot.state")
      ? { ...overlayTarget, componentInstanceId: screenshotComponentInstanceId } : overlayTarget;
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

  const readState = async (id) => (await overlayCommand("app.state.read", { id })).value;
  async function waitForMode(mode) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if ((await readState("screenshot.state")).mode === mode) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`Human mode selection did not settle to ${mode}`);
  }

  // 2. Preflight: read desktop.overlay.state and refuse if any active transient overlay exists
  const initialOverlayState = await readState("desktop.overlay.state");
  if (initialOverlayState?.activeComponent || initialOverlayState?.target) {
    throw new Error(
      `Active user transient overlay already present (${initialOverlayState.activeComponent}); refusing to replace active user overlay state.`
    );
  }

  // 3. Open Screenshot through DesktopWindowRpc.openTransientSurface to obtain owned requestId and generation
  ownedTransient = await rpc("DesktopWindowRpc.openTransientSurface", {
    component: "screenshot",
    lane: "modal",
    source: { coordinateSpace: "screen" },
    anchor: { x: 0, y: 0 },
    placement: "center",
    behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false, toggle: false },
    props: {}
  });
  assert.ok(ownedTransient?.success && ownedTransient?.requestId, "Must open owned transient screenshot surface");

  // 4. Verify owned modal identity and readiness through desktop.overlay.state
  const deadline = Date.now() + 15000;
  let activeOwned = false;
  while (Date.now() < deadline) {
    const currentState = await readState("desktop.overlay.state");
    if (
      currentState?.activeComponent === "screenshot" &&
      currentState?.target?.requestId === ownedTransient.requestId &&
      currentState?.target?.generation === ownedTransient.generation
    ) {
      activeOwned = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(activeOwned, "Owned transient screenshot request must become active in system overlay");

  // 5. Assert human UI bindings via file-based eval on exact controller
  const boundCommands = await diagnostic(`
    return Array.from(document.querySelectorAll('[data-agent-command-bound="true"]')).map(el => el.dataset.command);
  `);
  assert.ok(Array.isArray(boundCommands), "Live DOM bound commands must be an array");
  for (const requiredCmd of [
    "screenshot.mode.set",
    "screenshot.media.set",
    "screenshot.options.set",
    "screenshot.capture",
    "screenshot.close"
  ]) {
    assert.ok(boundCommands.includes(requiredCmd), `Human UI binding missing for: ${requiredCmd}`);
  }
  // The pointer has two switches, one for pictures and one for recordings; each is kept on its own.
  assert.deepEqual(await diagnostic(`return ["showCursor", "recordCursor"].map(name => document.querySelectorAll('input[data-option="' + name + '"]').length);`), [1, 1], "the pointer's switches");

  // 6. Initial Screenshot State Read
  let transientTarget = {
    requestId: ownedTransient.requestId,
    generation: ownedTransient.generation
  };
  // A successful capture dismisses the overlay by design, so each further capture opens a fresh owned transient.
  async function reopenOwnedOverlay() {
    // A recording started over the interface leaves the tool open; a second one of the same kind would wait behind it.
    if (ownedTransient && (await readState("desktop.overlay.state"))?.target?.requestId === ownedTransient.requestId) {
      await rpc("DesktopWindowRpc.closeTransientSurface", { requestId: ownedTransient.requestId, generation: ownedTransient.generation, reason: "fixture-reopen" });
      for (const closed = Date.now() + 5000; (await readState("desktop.overlay.state"))?.activeComponent;) {
        assert.ok(Date.now() < closed, "the owned overlay did not close before it is opened again");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    ownedTransient = await rpc("DesktopWindowRpc.openTransientSurface", {
      component: "screenshot", lane: "modal", source: { coordinateSpace: "screen" }, anchor: { x: 0, y: 0 }, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false, toggle: false }, props: {}
    });
    assert.ok(ownedTransient?.success && ownedTransient?.requestId, "Must reopen an owned screenshot transient");
    transientTarget = { requestId: ownedTransient.requestId, generation: ownedTransient.generation };
    const until = Date.now() + 15000;
    for (;;) {
      const state = await readState("desktop.overlay.state");
      if (state?.activeComponent === "screenshot" && state?.target?.requestId === ownedTransient.requestId && state?.target?.generation === ownedTransient.generation) break;
      assert.ok(Date.now() < until, `reopened overlay did not become the owned active transient: ${JSON.stringify({ asked: ownedTransient, state })}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const initialScreenshotState = await readState("screenshot.state");
  assert.ok(initialScreenshotState, "Screenshot state must be readable");
  assert.equal(typeof initialScreenshotState.mode, "string");
  assert.equal(typeof initialScreenshotState.showCursor, "boolean");
  assert.equal(initialScreenshotState.active, true);
  assert.deepEqual(initialScreenshotState.target, transientTarget);

  const outputs = (await rpc("OSConfigurationRpc.getDisplays")).filter(output => output.enabled);
  assert.equal(outputs.length, 1, "Fixture dimensions require one exact active compositor output; multi-output needs explicit output selection");
  const pixelScale = outputs[0].scale;
  assert.ok(pixelScale >= 0.5 && pixelScale <= 8, "Native output scale is bounded");
  const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 7. Test actual human DOM button clicks for mode switches
  const screenClicked = await diagnostic(`
    const btn = document.querySelector('[data-command="screenshot.mode.set"][data-mode="screen"]');
    if (!btn) throw new Error('Missing screen mode button in live DOM');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    return true;
  `);
  assert.equal(screenClicked, true, "Human screen mode button must be clickable");
  await waitForMode("screen");

  const selectionClicked = await diagnostic(`
    const btn = document.querySelector('[data-command="screenshot.mode.set"][data-mode="selection"]');
    if (!btn) throw new Error('Missing selection mode button in live DOM');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    return true;
  `);
  assert.equal(selectionClicked, true, "Human selection mode button must be clickable");
  await waitForMode("selection");

  // 8. TASK-354: Window mode human click, authoritative window selection, and real window capture proof
  // Own native lifecycle independently of optional compositor geometry coverage.
  if (mode === "full") {
  fixtureLaunchAttempted = true;
  {
    await rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Calculator", startupIntent: "new", windowInstanceId: fixtureWindowInstanceId });
    const winDeadline = Date.now() + 10000;
    while (Date.now() < winDeadline) {
      const wsState = await rpc("DesktopWindowRpc.getWorkspaceState");
      const target = wsState?.targets?.find(t => t.current) || wsState?.targets?.[0];
      const win = ownedGeometryWindow(target?.windows || [], fixtureWindowInstanceId);
      if (win) {
        testWindow = win;
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }
  }
  if (!testWindow) outcomes.push({ id: "select-window", blocked: "Exact owned window geometry is unavailable; no unrelated window was adopted" });

  const windowClicked = await diagnostic(`
    const btn = document.querySelector('[data-command="screenshot.mode.set"][data-mode="window"]');
    if (!btn) throw new Error('Missing window mode button in live DOM');
    btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    return true;
  `);
  assert.equal(windowClicked, true, "Human window mode button must be clickable");
  await waitForMode("window");

  // Re-verify window mode via command
  await overlayCommand("screenshot.mode.set", { mode: "window", target: transientTarget });
  assert.equal((await readState("screenshot.state")).mode, "window");

  // If a test window is present, verify authoritative window selection and capture proof
  if (testWindow) {
    const selectedRegion = await diagnostic(`
      const [overlay, ...more] = Object.values(app.layoutEngine.componentManager.componentInstances).filter(item => item._componentCapabilityInstanceId === ${JSON.stringify(screenshotComponentInstanceId)});
      if (!overlay || more.length) throw new Error('TARGET_NOT_READY');
      await overlay.refreshAuthoritativeWindows();
      overlay.selectWindowById(${testWindow.id});
      return overlay.getWindowRegion();
    `);
    assert.ok(selectedRegion, "Overlay must resolve valid window region from selected test window");
    assert.equal(selectedRegion.windowId, testWindow.id);

    // Verify command parity for screenshot.window.select
    await overlayCommand("screenshot.window.select", { windowId: testWindow.id, target: transientTarget });
    const winState = await readState("screenshot.state");
    assert.equal(winState.selectedWindow?.id, testWindow.id);

    const winCaptureResult = await overlayCommand("screenshot.capture", {
      type: "window",
      copyToClipboard: false,
      target: transientTarget
    });
    assert.equal(winCaptureResult.success, true);
    assert.ok(winCaptureResult.filepath, "Window capture must return a saved filepath");
    ownedWindowCapturePath = winCaptureResult.filepath;

    const winSt = await stat(winCaptureResult.filepath);
    assert.ok(winSt.isFile(), "Window capture must be a regular file");
    assert.equal(winSt.size, winCaptureResult.bytes, "Disk size must match returned bytes");
    const winBuf = await readFile(winCaptureResult.filepath);
    assert.ok(winBuf.subarray(0, 8).equals(PNG_HEADER), "Window capture file must start with valid 8-byte PNG magic header");
    assert.equal(winBuf.toString("ascii", 12, 16), "IHDR", "Window capture PNG has IHDR header");
    assert.equal(winBuf.readUInt32BE(16), Math.round(testWindow.width * pixelScale), "Captured window physical pixel width matches authoritative window");
    assert.equal(winBuf.readUInt32BE(20), Math.round(testWindow.height * pixelScale), "Captured window physical pixel height matches authoritative window");
    const winDecoded = decodePng(winBuf);
    assert.equal(winDecoded.width, Math.round(testWindow.width * pixelScale), "decoded window width");
    assert.ok(winDecoded.distinctBytes > 1, "window capture is not blank");
    outcomes.push({ id: "select-window", verified: { passed: true } });
    await reopenOwnedOverlay(); // the capture closed it
  }

  }
  // Switch back to selection for subsequent tests
  await overlayCommand("screenshot.mode.set", { mode: "selection", target: transientTarget });
  assert.equal((await readState("screenshot.state")).mode, "selection");

  // 9. Media type selection
  await overlayCommand("screenshot.media.set", { mediaType: "screencast", target: transientTarget });
  assert.equal((await readState("screenshot.state")).mediaType, "screencast");

  await overlayCommand("screenshot.media.set", { mediaType: "screenshot", target: transientTarget });
  assert.equal((await readState("screenshot.state")).mediaType, "screenshot");

  // 10. Cursor toggle
  await overlayCommand("screenshot.cursor.set", { showCursor: true, target: transientTarget });
  assert.equal((await readState("screenshot.state")).showCursor, true);

  await overlayCommand("screenshot.cursor.set", { showCursor: false, target: transientTarget });
  assert.equal((await readState("screenshot.state")).showCursor, false);

  // 11. Region bounds setting
  await overlayCommand("screenshot.region.set", { x: 100, y: 100, width: 320, height: 240, target: transientTarget });
  const regionState = await readState("screenshot.state");
  assert.equal(regionState.selection.x, 100);
  assert.equal(regionState.selection.y, 100);
  assert.equal(regionState.selection.width, 320);
  assert.equal(regionState.selection.height, 240);

  // 12. Negative validation: invalid mode, out-of-bounds region, stale target
  await assert.rejects(
    overlayCommand("screenshot.mode.set", { mode: "nonexistent-mode", target: transientTarget }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );

  await assert.rejects(
    overlayCommand("screenshot.region.set", { x: -10, y: -10, width: 5, height: 5, target: transientTarget }),
    (error) => error.code === "INVALID_COMMAND_INPUT" || /invalid/i.test(error.message)
  );

  // Stale target rejection tests (TASK-325)
  await assert.rejects(
    overlayCommand("screenshot.cursor.set", { showCursor: true, target: { requestId: "stale-request-id", generation: 1 } }),
    (error) => error.code === "STALE_TARGET" || /incarnation changed/i.test(error.message)
  );
  await assert.rejects(
    overlayCommand("screenshot.cursor.set", { showCursor: true, target: { requestId: transientTarget.requestId, generation: transientTarget.generation + 1 } }),
    (error) => error.code === "STALE_TARGET" || /incarnation changed/i.test(error.message)
  );

  // 13. Stale target / generation rejection test on surface level
  await assert.rejects(
    cli([
      "ui",
      "semantic",
      JSON.stringify({ ...overlayTarget, generation: overlayTarget.generation + 999 }),
      "command",
      "screenshot.cursor.set",
      "--value",
      JSON.stringify({ showCursor: true, target: transientTarget })
    ]),
    (error) => /generation changed/i.test(error.message || "") || /generation changed/i.test(error.stderr || "")
  );

  // 14. Position proof + capture. An owned, uniformly coloured marker covers exactly the region selected above (overlay
  // coordinates 100,100 320x240), so the decoded PNG must contain only that colour: a capture offset by a panel inset,
  // a wrong scale or the wrong output would include other pixels. The pointer is drawn into it wherever it rests, so it
  // goes to a corner first (that it can't be left out is recorded below).
  await handle([{ move: [0.02, 0.97] }]);
  await diagnostic(`
    let marker = document.getElementById("__screenshot_position_marker__");
    if (!marker) { marker = document.createElement("div"); marker.id = "__screenshot_position_marker__"; document.body.appendChild(marker); }
    marker.style.cssText = "position:fixed;left:100px;top:100px;width:320px;height:240px;background:#ff00ff;z-index:2147483647;pointer-events:none";
    return true;
  `);
  await new Promise(r => setTimeout(r, 400));

  // 14a. Capture execution and independent output verification with copyToClipboard: false
  const captureResult = await overlayCommand("screenshot.capture", {
    type: "selection",
    copyToClipboard: false,
    target: transientTarget
  });
  assert.equal(captureResult.success, true);
  assert.ok(captureResult.filepath, "Capture must return a saved filepath");
  assert.notEqual(captureResult.filepath, ownedWindowCapturePath, "each capture has a file of its own");
  assert.match(captureResult.filepath, /\/Screenshot_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d[^/]*\.png$/u, "Capture is named after its time");
  assert.ok(captureResult.bytes > 0, "Capture output must be non-empty");
  assert.equal(captureResult.clipboardCopied, false, "clipboardCopied must be false when copyToClipboard: false is requested");
  ownedCapturePath = captureResult.filepath;

  // Verify non-empty regular PNG on disk directly via node:fs
  const st = await stat(captureResult.filepath);
  assert.ok(st.isFile(), "Verified capture file must be a regular file");
  assert.equal(st.size, captureResult.bytes, "Disk file size must match returned bytes");
  const buffer = await readFile(captureResult.filepath);
  assert.ok(buffer.subarray(0, 8).equals(PNG_HEADER), "Capture file must start with valid 8-byte PNG magic header");
  assert.equal(buffer.toString("ascii", 12, 16), "IHDR", "PNG has the required dimensions header");
  assert.equal(buffer.readUInt32BE(16), Math.round(320 * pixelScale), "Captured logical region has the expected physical pixel width");
  assert.equal(buffer.readUInt32BE(20), Math.round(240 * pixelScale), "Captured logical region has the expected physical pixel height");
  const decoded = decodePng(buffer);
  assert.equal(decoded.width, Math.round(320 * pixelScale), "decoded width");
  assert.equal(decoded.height, Math.round(240 * pixelScale), "decoded height");
  assert.deepEqual(decoded.uniformColor, [0xff, 0x00, 0xff], "every saved pixel is the owned marker colour, so the region is exactly what was framed");
  // Keep the decoded synthetic marker for recording too. The capture closes
  // its native host, so reopen before recording; DOM presence alone is not cover.
  await reopenOwnedOverlay();
  const recordingRegion = await diagnostic(`
    const owners=Object.values(app.layoutEngine.componentManager.componentInstances).filter(item=>item._componentCapabilityInstanceId===${JSON.stringify(screenshotComponentInstanceId)});
    if(owners.length!==1||!owners[0].geometry?.supported)throw new Error('TARGET_NOT_READY');
    const marker=document.getElementById('__screenshot_position_marker__');
    if(!marker?.isConnected||getComputedStyle(marker).backgroundColor!=='rgb(255, 0, 255)')throw new Error('SYNTHETIC_COVER_MISSING');
    const rect=marker.getBoundingClientRect();
    if(rect.x!==100||rect.y!==100||rect.width!==320||rect.height!==240)throw new Error('SYNTHETIC_COVER_CHANGED');
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    return owners[0].toScreenRegion({x:100,y:100,width:320,height:240});
  `);

  // 14b. Screencast positive proof: owned identity, refusal of duplicate and stale controls, shared panel stop command,
  // and an independent decode of the finalized file.
  const panelSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.surfaceKind === "shell" && item.surface === "shell:panel");
  assert.equal(panelSurfaces.length, 1, "Exact panel surface must resolve without ambiguity");
  const panelTarget = Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter(key => panelSurfaces[0][key] != null).map(key => [key, panelSurfaces[0][key]]));
  const recordingCommands = panelSurfaces[0].commands.filter(item => item.id === "screenshot.recording.stop");
  assert.equal(recordingCommands.length, 1, "Require one actual recording owner, not the current/only session assumption");
  assert.ok(recordingCommands[0].componentInstanceId, "Recording owner must have its own managed incarnation");
  panelTarget.componentInstanceId = recordingCommands[0].componentInstanceId;
  recordingPanelTarget = panelTarget;
  async function panelCommand(id, value = {}) {
    const response = await cli(["ui", "semantic", JSON.stringify(panelTarget), "command", id, "--value", JSON.stringify(value)]);
    const unwrapped = semanticResult(response, panelTarget, id);
    outcomes.push({ id, verified: unwrapped.verification });
    return unwrapped;
  }
  const idle = await rpc("SystemRpc.getScreencastStatus");
  assert.notEqual(idle.state, "recording", "preflight: no recording may be active");
  assert.notEqual(idle.state, "unknown", "preflight: an unknown live recorder must not be disturbed");

  recordingStartAttempted = true;
  const screencastResult = await rpc("SystemRpc.startScreencast", {
    region: recordingRegion
  });
  assert.equal(screencastResult?.success, true, `Screencast must start: ${screencastResult?.error || "no result"}`);
  assert.match(screencastResult.recordingId || "", /^[0-9a-f-]{36}$/u, "recording has an opaque identity");
  ownedRecordingId = screencastResult.recordingId;
  assert.ok(screencastResult.filepath, "Screencast must return its target file");
  ownedVideoPath = screencastResult.filepath;
  const liveStatus = await rpc("SystemRpc.getScreencastStatus");
  assert.equal(liveStatus.state, "recording");
  assert.equal(liveStatus.recordingId, screencastResult.recordingId);

  const duplicate = await rpc("SystemRpc.startScreencast", { region: { x: 0, y: 0, width: 64, height: 64 } });
  assert.equal(duplicate.success, false, "a second recording must be refused");
  assert.equal(duplicate.code, "ALREADY_RECORDING");
  assert.equal((await rpc("SystemRpc.getScreencastStatus")).recordingId, screencastResult.recordingId, "the first recording is untouched");

  const stale = await rpc("SystemRpc.stopScreencast", { recordingId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(stale.success, false);
  assert.equal(stale.code, "STALE_RECORDING");
  assert.equal((await rpc("SystemRpc.getScreencastStatus")).state, "recording", "a stale identity must not stop the live recording");

  await new Promise(r => setTimeout(r, 2000));
  // The same area as a still, taken while the recording runs: what differs only in the video comes from the recorder.
  const duringRecording = await rpc("SystemRpc.captureScreenshot", { type: "selection", region: recordingRegion, copyToClipboard: false, notify: false });
  assert.equal(duringRecording.success, true, duringRecording.error || "a still while recording");
  const duringFrame = decodePng(await readFile(duringRecording.filepath));
  await rm(duringRecording.filepath, { force: true });
  await panelCommand("screenshot.recording.refresh");
  const panelState = (await cli(["ui", "semantic", JSON.stringify(panelTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "screenshot.recording.state" })]));
  const shared = semanticResult(panelState, panelTarget, "app.state.read")?.data?.value;
  assert.equal(shared?.state, "recording", "panel and backend agree the recording is active");
  assert.equal(shared?.recordingId, screencastResult.recordingId);

  await assert.rejects(panelCommand("screenshot.recording.stop", { recordingId: "00000000-0000-4000-8000-000000000000" }), error => error.code === "STALE_TARGET");
  assert.equal((await rpc("SystemRpc.getScreencastStatus")).state, "recording");
  // Mount the app-owned contribution without installing/changing panel settings.
  // Its actual human pointer handler must enter the same exact session executor.
  ownedIndicatorMayExist = true;
  const stopped = await diagnostic(`
    const panels=Object.values(app.layoutEngine.componentManager.componentInstances).filter(item=>item.constructor.name==='OsDesktopPanel');
    if(panels.length!==1)throw new Error('AMBIGUOUS_TARGET');
    const panel=panels[0],session=panel.recordingSession;
    if(session?._componentCapabilityInstanceId!==${JSON.stringify(panelTarget.componentInstanceId)}||!session._componentCapabilityReady||session.applicationContract===panel.applicationContract)throw new Error('STALE_TARGET');
    if(session.snapshot().recordingId!==${JSON.stringify(screencastResult.recordingId)}||session.snapshot().state!=='recording')throw new Error('STALE_TARGET');
    const key=${JSON.stringify(ownedIndicatorKey)};
    if(window[key])throw new Error('FIXTURE_ALREADY_EXISTS');
    const indicator=await panel.createManagedComponent('RecordingIndicatorApplet',null,{panel});window[key]=indicator;
    panel.element.appendChild(indicator.element);
    if(!indicator.element.isConnected||indicator.element.disabled||indicator.applicationContract===panel.applicationContract)throw new Error('CONTROL_NOT_ACTIONABLE');
    const style=getComputedStyle(indicator.element);
    if(!document.getElementById('RecordingIndicatorApplet-style')||style.display==='none')throw new Error('OWNED_INDICATOR_STYLE_MISSING');
    const contract=session.applicationContract,execute=contract.execute,outcomes=[];
    contract.execute=async(...args)=>{try{const outcome=await execute.apply(contract,args);outcomes.push({id:args[0],outcome});return outcome;}catch(error){outcomes.push({id:args[0],error:error.code||'FAILED'});throw error;}};
    try{
      indicator.element.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,cancelable:true}));
      const deadline=Date.now()+12000;
      while((contract.busy||!outcomes.length)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
      if(outcomes.length!==1||outcomes[0].id!=='screenshot.recording.stop'||outcomes[0].error)throw new Error('HUMAN_STOP_NOT_VERIFIED:'+JSON.stringify(outcomes));
      return outcomes[0].outcome;
    }finally{contract.execute=execute;indicator.element.remove();await indicator.destroy();delete window[key];}
  `, panelTarget);
  ownedIndicatorMayExist = false;
  assert.equal(stopped.verification?.supported, true);
  assert.equal(stopped.verification?.passed, true);
  outcomes.push({id:'screenshot.recording.stop',verified:stopped.verification,human:true});
  const finalStatus = await rpc("SystemRpc.getScreencastStatus");
  assert.equal(finalStatus.state, "finished");
  assert.equal(finalStatus.recordingId, screencastResult.recordingId);
  assert.ok(finalStatus.bytes > 0);
  const vStat = await stat(ownedVideoPath);
  assert.ok(vStat.isFile() && vStat.size === finalStatus.bytes, "reported bytes equal the file on disk");
  const vBuf = await readFile(ownedVideoPath);
  assert.equal(vBuf.toString("ascii", 4, 8), "ftyp", "Screencast file must contain valid MP4 ftyp container header");
  const probe = await exec("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,pix_fmt,color_range,color_space,color_transfer,color_primaries,width,height,nb_read_frames", "-of", "json", ownedVideoPath], { timeout: 30000, maxBuffer: 1024 * 1024 });
  const stream = JSON.parse(probe.stdout).streams?.[0];
  assert.ok(stream, "ffprobe found a video stream");
  assert.ok(Number(stream.nb_read_frames) >= 1, "the recording decodes to at least one frame");
  assert.ok(Math.abs(stream.width - 320 * pixelScale) <= 2 && Math.abs(stream.height - 240 * pixelScale) <= 2, `video dimensions ${stream.width}x${stream.height} match the recorded region at scale ${pixelScale}`);
  const framePath = `${directory}/owned-recording-frame.png`;
  await exec("ffmpeg", ["-v", "error", "-i", ownedVideoPath, "-frames:v", "1", "-pix_fmt", "rgb24", framePath], { timeout: 15000, maxBuffer: 1024 * 1024 });
  const frame = decodePng(await readFile(framePath));
  // Diagnostic only: compare interpretation of the SAME owned bitstream. This
  // does not post-correct a production file or turn a bad default decode green.
  // Rewrite only the H.264 range flag in an owned diagnostic copy: no pixel
  // re-encoding. This isolates mistagging from a genuinely changed RGB source.
  const limitedTagPath = `${directory}/owned-recording-limited-tag.mp4`;
  const limitedTagFramePath = `${directory}/owned-recording-limited-tag.png`;
  await exec("ffmpeg", ["-v", "error", "-i", ownedVideoPath, "-c:v", "copy", "-bsf:v", "h264_metadata=video_full_range_flag=0", limitedTagPath], { timeout: 15000, maxBuffer: 1024 * 1024 });
  await exec("ffmpeg", ["-v", "error", "-i", limitedTagPath, "-frames:v", "1", "-pix_fmt", "rgb24", limitedTagFramePath], { timeout: 15000, maxBuffer: 1024 * 1024 });
  const limitedTagRgb = decodePng(await readFile(limitedTagFramePath)).uniformColor;
  recordingMetadataProof = { passed: stream.pix_fmt === "yuv420p" && stream.color_range === "tv" && stream.color_space === "bt709"
    && stream.color_primaries === "bt709" && stream.color_transfer === "iec61966-2-1", stream };
  process.stderr.write(`${JSON.stringify({ event: "screenshot.fixture.video-colorspace", stream, defaultRgb: frame.uniformColor, limitedTagRgb })}\n`);
  let badPixels = 0, firstBad = null;
  const badBounds = { left: frame.width, top: frame.height, right: -1, bottom: -1 };
  for (let offset = 0; offset < frame.pixels.length; offset += frame.channels) {
    if (frame.pixels[offset] >= 247 && frame.pixels[offset + 1] <= 8 && frame.pixels[offset + 2] >= 247) continue;
    badPixels++;
    const index = offset / frame.channels, x = index % frame.width, y = Math.floor(index / frame.width);
    firstBad ||= { x, y, rgb: [...frame.pixels.subarray(offset, offset + 3)] };
    badBounds.left = Math.min(badBounds.left, x); badBounds.right = Math.max(badBounds.right, x);
    badBounds.top = Math.min(badBounds.top, y); badBounds.bottom = Math.max(badBounds.bottom, y);
  }
  process.stderr.write(`${JSON.stringify({ event: "screenshot.fixture.video-pixels", width: frame.width, height: frame.height, uniformColor: frame.uniformColor, strictRgbMismatchPixels: badPixels, firstRgbMismatch: firstBad, rgbMismatchBounds: badPixels ? badBounds : null })}\n`);
  assert.deepEqual(duringFrame.uniformColor, [255, 0, 255], "the framed area is the owned marker while the recording runs");
  // Judged apart: an area that starts on an odd pixel of the screen (as on a display with fractional scaling) is recorded
  // one pixel too far to the left and up. The colour of a neighbouring pixel spreads over two.
  const shifted = !frame.uniformColor && badPixels > 0 && badPixels <= 2 * (frame.width + frame.height) - 4 && insideFrame(frame, 2);
  recordingPixelProof = verifySyntheticRecordingFrame(shifted || frame);
  outcomes.push({ id: "recording-synthetic-region", verified: { passed: true }, proof: recordingPixelProof });
  if (shifted && mode === "full") outcomes.push({ id: "recording-exact-area", blocked: `the recording holds ${badPixels} edge pixels that were not framed; a still of the same area holds none` });
  if (recordingPixelProof.maxChannelDelta > 8 && mode === "full") outcomes.push({ id: "recording-color-fidelity", blocked: "TASK-559: uniform video RGB differs from the native PNG reference; color conversion/range remains unqualified" });
  if (!recordingMetadataProof.passed && mode === "full") outcomes.push({ id: "recording-color-metadata", blocked: "TASK-559: recorded pixel format/range/matrix/primaries/transfer do not match the SDR conversion contract" });
  await diagnostic(`document.getElementById('__screenshot_position_marker__')?.remove();return true;`);
  const stopAgain = await rpc("SystemRpc.stopScreencast", { recordingId: screencastResult.recordingId });
  assert.equal(stopAgain.success, false, "a finished recording cannot be stopped again");

  if (mode === "full") {
  // 15a. Full-screen capture, positively. Every pixel of the output must be synthetic: the overlay and each panel surface
  // are covered by an owned solid marker and the whole decoded image must be exactly that colour. Coverage geometry is
  // proven BEFORE capturing; an output region that no owned marker covers refuses the proof instead of capturing it.
  const shellSurfaces = (await cli(["ui", "surfaces"])).filter(item => item.surfaceKind === "shell");
  const panelTargets = shellSurfaces.filter(item => /^shell:panel(:|$)/u.test(item.surface))
    .sort((left, right) => String(left.controllerInstanceId).localeCompare(String(right.controllerInstanceId)));
  const targetOf = surface => Object.fromEntries(["appId", "surfaceKind", "windowInstanceId", "controllerInstanceId", "generation", "surface"].filter(key => surface[key] != null).map(key => [key, surface[key]]));
  async function assertControllerLocked(target) {
    const live = (await cli(["ui", "surfaces"])).find(item => item.controllerInstanceId === target.controllerInstanceId);
    assert.ok(live, `controller ${target.controllerInstanceId} is still registered`);
    assert.equal(live.generation, target.generation, "the locked controller generation did not change");
  }
  async function evalOn(target, code) {
    await assertControllerLocked(target);
    const file = `${directory}/marker-${Math.random().toString(36).slice(2)}.js`;
    await writeFile(file, code);
    const result = await cli(["ui", "eval", file, "--surface", target.controllerInstanceId]);
    // os-cfg ui eval prints the returned value itself; the controller is re-checked after the eval instead of an envelope
    await assertControllerLocked(target);
    if (!result || typeof result !== "object" || !("results" in result)) return result;
    assert.equal(result.ok, true);
    assert.equal(result.generation, target.generation, "the locked controller is still the same incarnation");
    assert.equal(result.results?.[0]?.ok, true);
    return result.results[0].value;
  }
  await reopenOwnedOverlay();
  await overlayCommand("screenshot.mode.set", { mode: "screen", target: transientTarget });
  assert.equal((await readState("screenshot.state")).mode, "screen");
  const outputSize = await diagnostic(`return { w: screen.width, h: screen.height, vw: window.innerWidth, vh: window.innerHeight };`);
  const MARKER_ID = `__screenshot_screen_marker_${Date.now().toString(36)}__`;
  const covered = []; // [{target, rect}]
  let uncoveredReason = null;
  const panelRects = [];
  for (const panel of panelTargets) {
    const panelTarget = targetOf(panel);
    const size = await evalOn(panelTarget, `return { w: window.innerWidth, h: window.innerHeight };`);
    const read = await cli(["ui", "semantic", JSON.stringify(panelTarget), "command", "app.state.read", "--value", JSON.stringify({ id: "desktop.panel.state" })]);
    const panelState = semanticResult(read, panelTarget, "app.state.read")?.data?.value;
    const position = panelState?.position;
    if (!["top", "bottom", "left", "right"].includes(position) || !(size.w > 0 && size.h > 0)) { uncoveredReason = `panel ${panel.controllerInstanceId} has unknown geometry`; break; }
    const rect = position === "top" ? { x: 0, y: 0, w: size.w, h: size.h }
      : position === "bottom" ? { x: 0, y: outputSize.h - size.h, w: size.w, h: size.h }
      : position === "left" ? { x: 0, y: 0, w: size.w, h: size.h }
      : { x: outputSize.w - size.w, y: 0, w: size.w, h: size.h };
    panelRects.push({ position, rect });
    covered.push({ target: panelTarget, rect });
  }
  if (!uncoveredReason) {
    const leftInset = panelRects.filter(item => item.position === "left").reduce((sum, item) => sum + item.rect.w, 0);
    const topInset = panelRects.filter(item => item.position === "top").reduce((sum, item) => sum + item.rect.h, 0);
    covered.push({ target: overlayTarget, rect: { x: leftInset, y: topInset, w: outputSize.vw, h: outputSize.vh } });
    if (panelRects.length > 8) uncoveredReason = "more panel surfaces than the proof bounds allow";
    if (!uncoveredReason) {
      const coverage = findUncoveredCell(outputSize.w, outputSize.h, covered.map(item => item.rect));
      if (!coverage.covered) uncoveredReason = coverage.reason;
    }
  }
  if (uncoveredReason) {
    outcomes.push({ id: "screen-capture-positive-proof", blocked: uncoveredReason });
    await overlayCommand("screenshot.close", { target: transientTarget });
  } else {
    const markerCode = `
      let marker = document.getElementById("${MARKER_ID}");
      if (!marker) { marker = document.createElement("div"); marker.id = "${MARKER_ID}"; document.body.appendChild(marker); }
      marker.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:100vh;background:#ff00ff;z-index:2147483647;pointer-events:none";
      return true;`;
    const unmarkCode = `document.getElementById("${MARKER_ID}")?.remove(); return true;`;
    const marked = [];
    try {
      for (const item of covered) { marked.push(item.target); await evalOn(item.target, markerCode); }
      await new Promise(r => setTimeout(r, 500));
      const full = await overlayCommand("screenshot.capture", { type: "screen", copyToClipboard: false, target: transientTarget });
      assert.equal(full.success, true);
      ownedFullPath = full.filepath;
      const fullPng = decodePng(await readFile(ownedFullPath));
      assert.equal(fullPng.width, Math.round(outputSize.w * pixelScale), "full-screen width is the output's physical width");
      assert.equal(fullPng.height, Math.round(outputSize.h * pixelScale), "full-screen height is the output's physical height");
      let foreign = 0;
      const box = { x0: Infinity, y0: Infinity, x1: -1, y1: -1, colors: null };
      for (let at = 0, index = 0; at < fullPng.pixels.length; at += fullPng.channels, index += 1) {
        if (fullPng.pixels[at] !== 0xff || fullPng.pixels[at + 1] !== 0x00 || fullPng.pixels[at + 2] !== 0xff) {
          foreign += 1;
          const x = index % fullPng.width;
          const y = Math.floor(index / fullPng.width);
          box.x0 = Math.min(box.x0, x); box.y0 = Math.min(box.y0, y); box.x1 = Math.max(box.x1, x); box.y1 = Math.max(box.y1, y);
          const key = `${fullPng.pixels[at]},${fullPng.pixels[at + 1]},${fullPng.pixels[at + 2]}`;
          box.colors = box.colors || {};
          box.colors[key] = (box.colors[key] || 0) + 1;
        }
      }
      // The compositor composites the pointer into screencopy output even when the cursor was not requested (showCursor false).
      // That single pointer-sized cluster is the only tolerated deviation and is recorded as a finding, never silently ignored.
      const spriteW = box.x1 - box.x0 + 1;
      const spriteH = box.y1 - box.y0 + 1;
      const pointerSized = foreign > 0 && spriteW <= 64 && spriteH <= 64 && foreign <= spriteW * spriteH;
      assert.ok(foreign === 0 || pointerSized, `every pixel of the full-screen capture is the owned marker colour apart from one pointer-sized cluster (foreign pixels ${foreign} within ${JSON.stringify({ x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 })} of ${fullPng.width}x${fullPng.height})`);
      // showCursor false is not honoured while the pointer is composited: a blocker (TASK-441), never a passing job
      if (foreign > 0) outcomes.push({ id: "cursor-exclusion", blocked: `showCursor false still composites the pointer (${foreign} pixels, ${spriteW}x${spriteH})` });
    } finally {
      // remove only our own marker id, on the controllers we locked
      for (const target of marked) await evalOn(target, unmarkCode).catch(() => {});
    }
  }

  // 15b. Clipboard, positively and reversibly: only an empty or plain-text clipboard is touched and it is restored.
  const waylandEnv = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${uid}`, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || "wayland-1" };
  const clipTypes = await exec("wl-paste", ["--list-types"], { env: waylandEnv, timeout: 5000 }).then(result => result.stdout.split("\n").filter(Boolean), () => []);
  const restorable = clipTypes.length === 0 || (clipTypes.every(type => /^text\/plain(;charset=utf-8)?$|^UTF8_STRING$|^STRING$|^TEXT$/u.test(type)));
  if (!restorable) {
    outcomes.push({ id: "clipboard-positive-proof", blocked: `user clipboard holds ${clipTypes.join(", ")} which cannot be restored exactly` });
  } else {
    const priorText = clipTypes.length ? (await exec("wl-paste", ["--no-newline"], { env: waylandEnv, timeout: 5000, encoding: "buffer", maxBuffer: 4 * 1024 * 1024 })).stdout : null;
    try {
      await reopenOwnedOverlay();
      await overlayCommand("screenshot.mode.set", { mode: "selection", target: transientTarget });
      await overlayCommand("screenshot.region.set", { x: 120, y: 120, width: 80, height: 60, target: transientTarget });
      // the copied region is synthetic too: an owned marker covers exactly it
      await diagnostic(`
        let marker = document.getElementById("__screenshot_clipboard_marker__");
        if (!marker) { marker = document.createElement("div"); marker.id = "__screenshot_clipboard_marker__"; document.body.appendChild(marker); }
        marker.style.cssText = "position:fixed;left:120px;top:120px;width:80px;height:60px;background:#00ffff;z-index:2147483647;pointer-events:none";
        return true;
      `);
      await new Promise(r => setTimeout(r, 300));
      const clipStarted = Date.now();
      const clipped = await overlayCommand("screenshot.capture", { type: "selection", copyToClipboard: true, target: transientTarget });
      const clipElapsedMs = Date.now() - clipStarted;
      assert.ok(clipElapsedMs < 8000, `a clipboard capture must return promptly, took ${clipElapsedMs}ms`);
      assert.equal(clipped.success, true);
      assert.equal(clipped.clipboardCopied, true, "the capture reports a successful clipboard copy");
      ownedClipboardPath = clipped.filepath;
      const pasted = await exec("wl-paste", ["--type", "image/png"], { env: waylandEnv, timeout: 5000, encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
      const saved = await readFile(ownedClipboardPath);
      assert.ok(pasted.stdout.equals(saved), "the clipboard holds exactly the saved PNG bytes");
      const clippedPng = decodePng(saved);
      assert.equal(clippedPng.width, Math.round(80 * pixelScale));
      assert.deepEqual(clippedPng.uniformColor, [0x00, 0xff, 0xff], "the copied image is exactly the owned marker");
      outcomes.push({ id: "clipboard-positive-proof", verified: { passed: true }, elapsedMs: clipElapsedMs, bytes: saved.length });
      await diagnostic(`document.getElementById("__screenshot_clipboard_marker__")?.remove(); return true;`).catch(() => {});
    } finally {
      await diagnostic(`document.getElementById("__screenshot_clipboard_marker__")?.remove(); return true;`).catch(() => {});
      // restore the person's clipboard: their text back, or an empty clipboard if it was empty; a failed restore fails the gate
      if (priorText !== null) await new Promise(resolve => { // it goes on in the background and holds its output open, so only its first end is waited for
        const child = spawn("wl-copy", ["--type", "text/plain"], { env: waylandEnv, stdio: ["pipe", "ignore", "ignore"] }); child.once("error", resolve); child.once("exit", resolve); child.stdin.end(priorText); });
      else await exec("wl-copy", ["--clear"], { env: waylandEnv, timeout: 5000 }).catch(() => {});
      const restoredTypes = await exec("wl-paste", ["--list-types"], { env: waylandEnv, timeout: 5000 }).then(result => result.stdout.split("\n").filter(Boolean), () => []);
      const restoredText = priorText === null ? null : await exec("wl-paste", ["--no-newline"], { env: waylandEnv, timeout: 5000, encoding: "buffer", maxBuffer: 4 * 1024 * 1024 }).then(result => result.stdout, () => null);
      const ok = priorText === null ? restoredTypes.length === 0 : (restoredText !== null && restoredText.equals(priorText));
      if (!ok) throw new Error("CLIPBOARD_RESTORE_FAILED: the user's clipboard was not restored exactly");
    }
    const after = await exec("wl-paste", ["--list-types"], { env: waylandEnv, timeout: 5000 }).then(result => result.stdout.split("\n").filter(Boolean), () => []);
    assert.equal(after.length === 0, clipTypes.length === 0, "the clipboard is back to its prior emptiness");
  }
  }
} catch (error) {
  // name the last commands run so a failure is attributable without re-running with a debugger
  error.message = `${error.message} [after: ${outcomes.filter(item => item.id !== "app.state.read").slice(-6).map(item => item.id).join(" > ")}]`;
  process.stderr.write(`${error.stack || error}\n`); // a failing clean-up would hide it
  throw error;
} finally {
  // This check precedes marker removal/file deletion, including every failure path.
  await settleOwnedRecording(ownedRecordingId, rpc, { startAttempted: recordingStartAttempted });
  let indicatorCleanupError;
  if (recordingPanelTarget && ownedIndicatorMayExist) {
    try { await diagnostic(`const key=${JSON.stringify(ownedIndicatorKey)};const owned=window[key];if(owned){owned.element?.remove();await owned.destroy();delete window[key];}return true;`, recordingPanelTarget); }
    catch (error) { indicatorCleanupError = error; }
  }
  // Clean up owned capture files
  if (overlayTarget) await diagnostic(`document.getElementById("__screenshot_position_marker__")?.remove(); return true;`).catch(() => {});
  if (ownedCapturePath) {
    await unlink(ownedCapturePath).catch(() => {});
    await assert.rejects(stat(ownedCapturePath), error => error.code === "ENOENT", "owned capture must be removed");
  }
  if (ownedWindowCapturePath) {
    await unlink(ownedWindowCapturePath).catch(() => {});
    await assert.rejects(stat(ownedWindowCapturePath), error => error.code === "ENOENT", "owned window capture must be removed");
  }
  for (const owned of [ownedFullPath, ownedClipboardPath]) {
    if (!owned) continue;
    await unlink(owned).catch(() => {});
    await assert.rejects(stat(owned), error => error.code === "ENOENT", "owned capture must be removed");
  }
  if (ownedVideoPath) {
    await unlink(ownedVideoPath).catch(() => {});
    await assert.rejects(stat(ownedVideoPath), error => error.code === "ENOENT", "owned screencast must be removed");
  }
  if (fixtureLaunchAttempted) await closeOwnedAppFixture({ appId: "org.appmage.Calculator", windowInstanceId: fixtureWindowInstanceId,
    listWindows: () => rpc("DesktopWindowRpc.listWindows"), surfaces: () => cli(["ui", "surfaces", "--compact"]), rpc });

  // 15. Clean dismissal of owned transient request
  if (ownedTransient && overlayTarget) {
    await rpc("DesktopWindowRpc.closeTransientSurface", {
      requestId: ownedTransient.requestId,
      generation: ownedTransient.generation,
      reason: "fixture-teardown"
    });
    // Wait for desktop.overlay.state to settle to null
    const closeDeadline = Date.now() + 5000;
    let settled = false, state = null;
    while (Date.now() < closeDeadline) {
      const stateRes = await cli([
        "ui",
        "semantic",
        JSON.stringify(overlayTarget),
        "command",
        "app.state.read",
        "--value",
        JSON.stringify({ id: "desktop.overlay.state" })
      ]);
      state = semanticResult(stateRes, overlayTarget, "app.state.read")?.data?.value;
      if (state?.activeComponent === null && state?.target === null) {
        settled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!settled) {
      throw new Error(`System overlay failed to settle to null state after closing transient surface: ${JSON.stringify(state)}`);
    }
  }
  if (directory) await rm(directory, { recursive: true, force: true });
  if (indicatorCleanupError) throw indicatorCleanupError;
}

// A blocked positive proof is a qualification blocker, never a passing capture job.
const blockedProofs = outcomes.filter(item => item.blocked);
/** The job each proof belongs to: only that job is unproven, the others stand. */
const JOB_OF_PROOF = { "select-window": "select-window", "cursor-exclusion": "set-cursor", "screen-capture-positive-proof": "capture", "clipboard-positive-proof": "capture",
  "recording-exact-area": "recording-stop", "recording-color-fidelity": "recording-stop", "recording-color-metadata": "recording-stop" };
/** Seen in the result and wrong, rather than not tried. */
const WRONG_RESULT = new Set(["cursor-exclusion", "recording-exact-area", "recording-color-fidelity", "recording-color-metadata"]);
const GATES = ["semantic", "human-binding", "verification", "negative", "lifecycle", "cleanup"];
const JOBS = ["set-mode", "select-window", "set-media", "set-cursor", "set-region", "capture", "close", "recording-refresh", "recording-stop"];
const reasonsPerJob = wanted => {
  const reasons = {};
  for (const item of blockedProofs) {
    if (WRONG_RESULT.has(item.id) !== wanted) continue;
    const job = JOB_OF_PROOF[item.id];
    assert.ok(job, `${item.id} names no job`);
    reasons[job] = [reasons[job], item.blocked].filter(Boolean).join("; ");
  }
  return reasons;
};
if (!IMPORT_ONLY && blockedProofs.length) {
  process.stdout.write(`${JSON.stringify({ ok: false, passed: false, cleanup: true,
    target: overlayTarget, componentInstanceId: screenshotComponentInstanceId,
    blocked: blockedProofs.map(item => ({ id: item.id, reason: item.blocked })),
    ...(mode === "full" ? { partial: { exactTarget: true, cleanup: true, gates: GATES, jobs: JOBS.filter(job => !blockedProofs.some(item => JOB_OF_PROOF[item.id] === job)) },
      failedJobs: reasonsPerJob(true), blockedJobs: reasonsPerJob(false) } : {}),
    proven: outcomes.filter(item => item.verified?.passed).map(item => ({ id: item.id, elapsedMs: item.elapsedMs, bytes: item.bytes })) })}\n`);
  process.exit(3);
}

// Emitted strictly after cleanup confirmation
if (!IMPORT_ONLY && mode === "recording-contribution") process.stdout.write(`${JSON.stringify({ passed: true, qualification: false,
  exactTarget: recordingPanelTarget, cleanup: true, recordingPixelProof, recordingMetadataProof,
  jobs: ["app-owned-session-discovery", "refresh", "semantic-stale-id-refusal", "human-indicator-stop", "finalized-file-and-frame", "owned-settlement-cleanup"],
  remainingGaps: recordingPixelProof?.maxChannelDelta > 8 || !recordingMetadataProof?.passed ? ["TASK-559: color fidelity/metadata unqualified"] : [],
  scope: "Recording contribution migration, not exhaustive Screenshot or release qualification" })}\n`);
if (!IMPORT_ONLY && mode === "full") process.stdout.write(
  `${JSON.stringify({
    ok: true,
    passed: true,
    target: overlayTarget,
    componentInstanceId: screenshotComponentInstanceId,
    ownedTransient,
    commandsTested: outcomes.length,
    verifiedCommands: outcomes.filter((o) => o.verified?.passed).length,
    qualification: {
      exactTarget: true,
      cleanup: true,
      gates: GATES,
      jobs: JOBS
    },
    scope: "owned transient screenshot qualification, exact controller targeting, preflight user state protection, human click parity, verified output, and post-cleanup exit"
  })}\n`
);
