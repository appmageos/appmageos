// Spec: docs/usage.md "Options" (the pointer: two remembered choices) and the time limits of slow work.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";
import { CaptureCard } from "../src/client/components/CaptureCard.js";
import { ScreenshotTool } from "../src/client/components/ScreenshotTool.js";
import { withCaptureDefaults } from "../../system-ui-server/src/server/helpers/capture-files.js";

const TARGET = { requestId: "standalone", generation: 1 };

/** A tool on a stand-in page whose settings live in `stored`, as CaptureRpc keeps them. */
async function withTool(stored, run) {
  const previous = { window: globalThis.window, screen: globalThis.screen };
  globalThis.window = { innerWidth: 1000, innerHeight: 800, dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  globalThis.screen = { width: 1000, height: 800 };
  const calls = [];
  const tool = createScreenshotTool({ rpcClient: { call: async (method, params) => {
    calls.push({ method, params });
    if (method === "CaptureRpc.getSettings") return withCaptureDefaults(stored);
    if (method === "CaptureRpc.setSettings") return { success: true, settings: withCaptureDefaults(Object.assign(stored, params)) };
    if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0" }];
    if (method === "SystemRpc.captureScreenshot") return { success: true, filepath: "/x.png", bytes: 10, pixel: { width: 10, height: 10 } };
    if (method === "SystemRpc.startScreencast") return { success: true, recordingId: "11111111-1111-4111-8111-111111111111", filepath: "/x.mp4" };
    return { success: true, requestId: "card", generation: 1 };
  } } });
  Object.assign(tool, { root: { style: {}, querySelector: () => null, querySelectorAll: () => [] }, menuWrapper: { style: {} }, box: { style: {}, querySelector: () => null }, dimmer: { style: {} }, winHighlight: { style: {} }, flash: { style: {} }, renderContent() {}, updateUI() {} });
  tool.model.active = true;
  const pointer = async (mediaType) => {
    tool.model.active = true;   // a capture closes the tool; this opens it again
    await tool.triggerCapture({ type: "screen", mediaType, target: TARGET, countdown: false });
    return calls.filter((call) => /captureScreenshot|startScreencast/u.test(call.method)).at(-1).params.showCursor;
  };
  try { await tool.loadSettings(); return await run({ tool, calls, pointer, stored }); }
  finally { clearTimeout(tool._persistTimer); Object.assign(globalThis, previous); }
}

test("the pointer is in recordings and not in screenshots, also with settings stored by an earlier version", async () => {
  for (const stored of [{}, { showCursor: false, media: "screenshot" }]) await withTool(stored, async ({ pointer }) => {
    assert.equal(await pointer("screencast"), true);
    assert.equal(await pointer("screenshot"), false);
  });
  await withTool({ showCursor: true }, async ({ pointer }) => assert.equal(await pointer("screenshot"), true));
});

test("each pointer choice is remembered and leaves the other one alone", async () => {
  const stored = {};
  await withTool(stored, async ({ tool, pointer }) => {
    await tool.applicationContract.execute("screenshot.options.set", { recordCursor: false });
    assert.deepEqual([await pointer("screencast"), await pointer("screenshot")], [false, false]);
    await tool.applicationContract.execute("screenshot.options.set", { showCursor: true });
    assert.deepEqual([await pointer("screencast"), await pointer("screenshot")], [false, true]);
  });
  await withTool(stored, async ({ pointer }) => assert.deepEqual([await pointer("screencast"), await pointer("screenshot")], [false, true]));
});

test("an area drawn or moved by the person is there at the next opening, also after a quick capture", async () => {
  const stored = { mode: "selection", modeChosen: true, region: { x: 1, y: 2, width: 30, height: 40 } }, saved = () => new Promise((done) => setTimeout(done, 450));
  await withTool(stored, async ({ tool }) => {
    Object.assign(tool, { isDrawing: true });
    Object.assign(tool.selection, { x: 240, y: 200, width: 360, height: 200 });
    tool.onPointerUp();
    tool.deactivate();
    Object.assign(tool.selection, { x: 0, y: 0, width: 500, height: 400 });   // opened again before it was written
    await saved();
    assert.deepEqual(stored.region, { x: 240, y: 200, width: 360, height: 200 });
  });
  await withTool(stored, async ({ tool }) => {
    Object.assign(tool, { root: { ...tool.root, isConnected: true, offsetParent: {}, getClientRects: () => [1] } });
    tool.onAreaKey({ key: "ArrowRight" });
    await saved();
    assert.equal(stored.region.x, 241);
  });
});

test("settings that arrive late don't undo what was picked meanwhile", async () => {
  await withTool({ mode: "window", media: "screenshot", delay: 5, region: { x: 1, y: 2, width: 30, height: 40 } }, async ({ tool }) => {
    Object.assign(tool.model, { mode: "screen", mediaType: "screenshot" });
    const late = tool.loadSettings();
    tool.model.setMode("selection", TARGET); tool.model.setMedia("screencast", TARGET);
    Object.assign(tool.selection, { x: 240, y: 200, width: 360, height: 200 });
    tool.areaChanged();
    await late;
    assert.deepEqual([tool.mode, tool.mediaType, tool.selection.x, tool.selection.width, tool.options.delay], ["selection", "screencast", 240, 360, 5]);
  });
});

test("a choice made before the stored settings arrive is the only thing written, and stays", async () => {
  const stored = () => ({ mode: "selection", modeChosen: true, media: "screencast", showCursor: true, recordCursor: false, delay: 5, mic: true, region: { x: 1, y: 2, width: 30, height: 40 } });
  const PICKS = [
    ["the photo pointer", (tool) => tool.model.setCursor(false, TARGET), { showCursor: false }],
    ["the timer", (tool) => tool.applicationContract.execute("screenshot.delay.set", { seconds: 3 }), { delay: 3 }],
    ["an option", (tool) => tool.applicationContract.execute("screenshot.options.set", { recordCursor: true }), { recordCursor: true }],
    ["the camera", (tool) => tool.saveCamera({ cameraCorner: "top-left" }), { cameraCorner: "top-left" }],
    ["photo or video", (tool) => tool.model.setMedia("screenshot", TARGET), { media: "screenshot" }],
    ["the mode", (tool) => tool.model.setMode("window", TARGET), { mode: "window" }],
    ["the area", (tool) => { Object.assign(tool.selection, { x: 240, y: 200, width: 360, height: 200 }); tool.areaChanged(); }, { region: { x: 240, y: 200, width: 360, height: 200 } }],
  ];
  for (const [name, pick, written] of PICKS) await withTool({}, async ({ tool, calls }) => {
    const before = stored(), rpc = tool.rpc.bind(tool);
    let arrive;
    tool.rpc = (method, params) => method === "CaptureRpc.getSettings" ? new Promise((done) => { arrive = () => done(withCaptureDefaults(before)); }) : rpc(method, params);
    // As after opening: nothing stored is known yet.
    Object.assign(tool.model, { mode: "screen", mediaType: "screenshot", showCursor: false, recordCursor: true });
    Object.assign(tool.options, { delay: 0, mic: false });
    calls.length = 0;
    const late = tool.loadSettings();
    await pick(tool);
    await new Promise((done) => setTimeout(done, 450));
    assert.deepEqual(calls.filter(({ method }) => /set(Settings|Camera)$/u.test(method)).map(({ params }) => params), [written], name);
    arrive();
    await late;
    const { x, y, width, height } = tool.selection, now = { mode: tool.mode, media: tool.mediaType, showCursor: tool.showCursor, recordCursor: tool.recordCursor, delay: tool.options.delay, mic: tool.options.mic, region: { x, y, width, height } };
    const { modeChosen, ...expected } = { ...before, ...written };
    if (written.cameraCorner) { assert.equal(tool.options.cameraCorner, "top-left"); delete expected.cameraCorner; }
    assert.deepEqual(now, expected, name);
  });
});

test("screenshot.cursor.set changes the choice of the media in front", async () => {
  await withTool({}, async ({ tool }) => {
    tool.model.mediaType = "screencast";
    const { verification } = await tool.applicationContract.execute("screenshot.cursor.set", { showCursor: false, target: TARGET });
    assert.equal(verification.passed, true);
    assert.deepEqual([tool.showCursor, tool.recordCursor], [false, false]);
    tool.model.mediaType = "screenshot";
    await tool.applicationContract.execute("screenshot.cursor.set", { showCursor: true, target: TARGET });
    assert.deepEqual([tool.showCursor, tool.recordCursor], [true, false]);
    assert.equal(tool.captureButtonInput(TARGET).showCursor, true);
  });
});

test("a screenshot with the longest timer is not called failed", async () => {
  const real = globalThis.setTimeout;
  await withTool({}, async ({ tool, calls }) => {
    tool.options.delay = 10;
    globalThis.setTimeout = (work, ms, ...rest) => real(work, ms / 50, ...rest);   // 10 s pass in 0.2 s
    try {
      const { result } = await tool.applicationContract.execute("screenshot.capture", { target: TARGET, type: "screen" });
      assert.equal(result.filepath, "/x.png");
    } finally { globalThis.setTimeout = real; }
    assert.equal(calls.filter((call) => call.method === "SystemRpc.captureScreenshot").length, 1);
  });
});

test("converting and trimming may take as long as the server allows, not the usual minute", async () => {
  const limits = {};
  for (const action of ["webm", "gif", "trim-save"]) {
    const card = new CaptureCard({});
    card.appClient = { rpcClient: { call: async (method, _params, _context, options = {}) => { limits[action] = options.timeoutMs ?? 60_000; return { success: true, filepath: "/home/u/Videos/a.webm" }; } } };
    const shown = [];
    Object.assign(card, { request: { props: { path: "/home/u/Videos/a.mp4", kind: "recording" } }, clearStay() {}, status: (text) => shown.push(text), t: (text) => text, thumbHost: () => ({ querySelector: (selector) => ({ value: selector === ".cc-end" ? 5 : 1 }) }) });
    await card.act(action);
    assert.match(shown.join(), /Saved/u, action);
  }
  // CaptureRpc stops its converter after 600 s.
  for (const [action, limit] of Object.entries(limits)) assert.ok(limit > 600_000, `${action}: ${limit} ms`);
});

test("a recording the Assistant made with the camera leaves the person's own setting as it was", async () => {
  const stored = { camera: false, cameraName: "Integrated Camera" };
  await withTool(stored, async ({ tool, calls }) => {
    const shown = () => calls.filter(call => call.params?.component === "capture_card" && call.params.props.camera).map(call => call.params.props.camera);
    tool.model.mediaType = "screencast";
    tool.options.countdown = false;
    const { result } = await tool.applicationContract.execute("screenshot.capture", { target: TARGET, type: "screen", camera: true, cameraName: "Phone", cameraCorner: "top-left" });
    assert.equal(result.recording, true);
    assert.deepEqual(shown()[0], { name: "Phone", corner: "top-left" });
    assert.deepEqual([stored.camera, stored.cameraName, tool.options.camera, tool.options.cameraName], [false, "Integrated Camera", false, "Integrated Camera"]);
    const before = shown().length;
    tool.model.active = true;
    await tool.triggerCapture({ type: "screen", mediaType: "screencast", target: TARGET });   // the person's own next one
    assert.equal(shown().length, before);
    for (const input of [{ camera: true }, { cameraName: "Phone" }]) await assert.rejects(tool.applicationContract.execute("screenshot.options.set", input), { code: "INVALID_COMMAND_INPUT" });
    assert.equal(calls.some(call => call.method === "CaptureRpc.setCamera"), false);
    await tool.applicationContract.execute("screenshot.camera.choose", { camera: true });   // the person's switch
    assert.deepEqual(calls.at(-1), { method: "CaptureRpc.setCamera", params: { camera: true } });
  });
});
