// The dimmer, the timer and recording flows, remembered settings and the markup model.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";
import { AnnotationStack, normalizeAnnotation, dimOutside } from "../src/client/Annotations.js";

function withWindow(fn) {
  return async () => {
    const previous = { window: globalThis.window, screen: globalThis.screen };
    const events = [];
    globalThis.window = { innerWidth: 1000, innerHeight: 800, dispatchEvent(e) { events.push(e?.type); }, addEventListener() {}, removeEventListener() {} };
    globalThis.screen = { width: 1000, height: 800 };
    try { await fn(events); } finally { globalThis.window = previous.window; globalThis.screen = previous.screen; }
  };
}

function tool(handlers = {}) {
  const calls = [];
  const overlay = createScreenshotTool({ rpcClient: { call: async (method, params) => {
    calls.push({ method, params, at: Date.now() });
    if (handlers[method]) return handlers[method](params);
    if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0" }];
    if (method === "SystemRpc.captureScreenshot") return { success: true, filepath: "/home/u/Pictures/Screenshots/a.png", bytes: 10, pixel: { width: 10, height: 10 } };
    if (method === "SystemRpc.startScreencast") return { success: true, recordingId: "11111111-1111-4111-8111-111111111111", filepath: "/home/u/Videos/Screencasts/a.mp4" };
    if (method === "DesktopWindowRpc.openTransientSurface") return { success: true, requestId: `card-${calls.length}`, generation: calls.length };
    if (method === "CaptureRpc.setSettings") return { success: true, settings: { ...params } };
    return { success: true };
  } } }, {});
  overlay.root = { style: {}, querySelector: () => null, querySelectorAll: () => [] };
  overlay.menuWrapper = { style: {} }; overlay.box = { style: {}, querySelector: () => null }; overlay.dimmer = { style: {} }; overlay.winHighlight = { style: {} }; overlay.flash = { style: {} };
  overlay.model.active = true;
  return { overlay, calls };
}

test("the selection dims the screen outside it, not inside", withWindow(async () => {
  const { overlay } = tool();
  Object.assign(overlay.selection, { x: 100, y: 50, width: 300, height: 200 });
  overlay.updateBoxPosition();
  const clip = overlay.dimmer.style.clipPath;
  // inset() would keep only the selection dimmed: the bug that was reported
  assert.doesNotMatch(clip, /^inset\(/u);
  assert.equal(clip, dimOutside(1000, 800, 100, 50, 300, 200));
  assert.match(clip, /^polygon\(evenodd, 0 0, 1000px 0, 1000px 800px, 0 800px, 0 0, 100px 50px, 400px 50px, 400px 250px, 100px 250px, 100px 50px\)$/u);
}));

test("a timed screenshot gives the screen back, counts down, then captures without a toast and shows the thumbnail", withWindow(async (events) => {
  const { overlay, calls } = tool();
  overlay.options.delay = 1;
  const result = await overlay.triggerCapture({ type: "screen" });
  assert.equal(result.success, true);
  const order = calls.map(c => c.method === "DesktopWindowRpc.openTransientSurface" ? `card:${c.params.props.kind}` : c.method);
  const shot = order.indexOf("SystemRpc.captureScreenshot");
  assert.ok(order.indexOf("card:countdown") >= 0 && order.indexOf("card:countdown") < shot, "countdown before the capture");
  assert.ok(order.indexOf("DesktopWindowRpc.closeTransientSurface") < shot, "the countdown card is gone before the capture");
  assert.ok(events.includes("desktop-close-overlays"), "the overlay closed for the timer");
  const capture = calls.find(c => c.method === "SystemRpc.captureScreenshot");
  assert.equal(capture.params.notify, false, "the thumbnail replaces the toast");
  const countdownAt = calls.find(c => c.method === "DesktopWindowRpc.openTransientSurface").at;
  assert.ok(capture.at - countdownAt >= 950, "waited the timer");
  await new Promise(r => setTimeout(r, 5));
  const thumb = calls.filter(c => c.method === "DesktopWindowRpc.openTransientSurface").at(-1);
  assert.equal(thumb.params.props.kind, "screenshot");
  assert.equal(thumb.params.props.path, "/home/u/Pictures/Screenshots/a.png");
  assert.equal(thumb.params.lane, "ambient");
  assert.equal(overlay.lastCapture.path, "/home/u/Pictures/Screenshots/a.png");
}));

test("a recording records the chosen sound and frames the area from outside", withWindow(async () => {
  const { overlay, calls } = tool();
  overlay.model.mediaType = "screencast";
  overlay.options.countdown = false;
  overlay.options.mic = true;
  overlay.options.desktopAudio = true;
  const result = await overlay.triggerCapture({ type: "selection", region: { x: 10, y: 20, width: 300, height: 200 } });
  assert.equal(result.recording, true);
  const start = calls.find(c => c.method === "SystemRpc.startScreencast");
  assert.deepEqual(start.params.audio, ["mic", "desktop"]);
  await new Promise(r => setTimeout(r, 5));
  const frame = calls.find(c => c.method === "DesktopWindowRpc.openTransientSurface" && c.params.props.kind === "frame");
  assert.deepEqual(frame.params.props.region, { x: 10, y: 20, width: 300, height: 200 });
}));

test("timer and options are commands, validated and remembered", withWindow(async () => {
  const { overlay, calls } = tool();
  const set = await overlay.applicationContract.execute("screenshot.delay.set", { seconds: 5 });
  assert.equal(set.verification.passed, true);
  assert.equal(overlay.options.delay, 5);
  assert.deepEqual(calls.find(c => c.method === "CaptureRpc.setSettings").params, { delay: 5 });
  await overlay.updateOptions({ mic: true, showCursor: true });
  assert.equal(overlay.options.mic, true);
  assert.equal(overlay.showCursor, true);
  await assert.rejects(overlay.updateOptions({ seconds: 11 }), /0 to 10/u);
  await assert.rejects(overlay.applicationContract.execute("screenshot.delay.set", { seconds: 11 }));
  await assert.rejects(overlay.updateOptions({}), /Nothing to change/u);
}));

test("file commands act on the last capture and refuse when there is none", withWindow(async () => {
  const { overlay, calls } = tool({ "OcrRpc.recognize": () => ({ success: true, text: "Hello\nworld", lineCount: 2, empty: false }) });
  assert.throws(() => overlay.capturePath(), /take one first/u);
  overlay.lastCapture = { kind: "screenshot", path: "/home/u/Pictures/Screenshots/a.png" };
  const read = await overlay.applicationContract.execute("screenshot.text.read", { copy: true });
  assert.equal(read.verification.passed, true);
  const value = read.result;
  assert.equal(value.text, "Hello\nworld");
  assert.equal(value.copied, true);
  assert.deepEqual(calls.find(c => c.method === "ClipboardRpc.write").params, { text: "Hello\nworld" });
}));

test("annotations: normalized into the image, numbered steps, undo/redo and the crop bounds", () => {
  const stack = new AnnotationStack({ width: 800, height: 600 });
  assert.equal(stack.add({ kind: "box", x: 700, y: 500, width: 300, height: 300 }).width, 100, "clamped to the image");
  assert.equal(stack.add({ kind: "box", x: 10, y: 10, width: 1, height: 1 }), null, "no size, no annotation");
  assert.deepEqual(stack.add({ kind: "blur", x: 50, y: 60, width: -40, height: 20 }), { kind: "blur", x: 10, y: 60, width: 40, height: 20 }, "a backwards drag is a rectangle");
  stack.add({ kind: "step", x: 5, y: 5 });
  stack.add({ kind: "arrow", x: 0, y: 0, x2: 100, y2: 100 });
  stack.add({ kind: "step", x: 9, y: 9 });
  assert.deepEqual(stack.stepNumbers().filter(Boolean), [1, 2]);
  stack.add({ kind: "crop", x: 100, y: 100, width: 200, height: 150 });
  assert.deepEqual(stack.bounds(), { x: 100, y: 100, width: 200, height: 150 });
  stack.undo();
  assert.deepEqual(stack.bounds(), { x: 0, y: 0, width: 800, height: 600 });
  stack.redo();
  assert.equal(stack.summary().count, 6);
  assert.equal(normalizeAnnotation({ kind: "text", x: 1, y: 1, text: "   " }), null);
  assert.equal(normalizeAnnotation({ kind: "script", x: 1, y: 1 }), null);
  assert.equal(normalizeAnnotation({ kind: "box", x: 0, y: 0, width: 10, height: 10, color: "red;x" }).color, "#ff3b30", "colours are hex only");
});
