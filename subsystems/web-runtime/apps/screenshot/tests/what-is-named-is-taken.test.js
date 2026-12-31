// docs/usage.md, "Privacy and automation" and "If a Capture Fails": a named window or area is what ends in the picture, an
// order that can't be carried out is refused with its reason, and a refusal of the system never looks like success.
import test from "node:test";
import assert from "node:assert/strict";
import { MiniDocument } from "../../installer/tests/helpers/mini-dom.js";
import { markupProblem } from "../src/client/Annotations.js";
import { CaptureCard } from "../src/client/components/CaptureCard.js";
import { RecordingIndicatorApplet } from "../src/client/components/RecordingIndicatorApplet.js";
import { RecordingSession } from "../src/client/components/RecordingSession.js";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

const TARGET = { requestId: "r", generation: 1 }, AREA = { x: 10, y: 20, width: 300, height: 200 }, SHOT = "/home/u/Pictures/Screenshots/a.png";
const WINDOW = { id: 22, appId: "a", title: "Settings", x: 600, y: 200, width: 700, height: 500, mapped: true, toplevel: true, output: "V", workspace: { x: 0, y: 0 }, minimized: false, activated: true };

/** The real tool, open on a screen of 1920 x 1080, with a system behind it that answers as told. */
function tool(t, answers = {}) {
  const before = { window: globalThis.window, screen: globalThis.screen }, asked = [], heard = new Map();
  globalThis.window = { innerWidth: 1920, innerHeight: 1080, dispatchEvent() {}, addEventListener: (type, fn) => heard.set(fn, type), removeEventListener: (type, fn) => { if (heard.get(fn) === type) heard.delete(fn); } };
  globalThis.screen = { width: 1920, height: 1080 };
  t.after(() => Object.assign(globalThis, before));
  const made = createScreenshotTool({ rpcClient: { call: async (method, params) => {
    asked.push({ method, params });
    if (method in answers) return answers[method];
    if (method === "SystemRpc.captureScreenshot") return { success: true, filepath: SHOT, bytes: 10, pixel: { width: 10, height: 10 } };
    if (method === "OSConfigurationRpc.getDisplays") return [{ enabled: true, position: "0,0" }];
    if (method === "DesktopWindowRpc.getWorkspaceState") return { targets: [{ current: true, output: "V", workspaceX: 0, workspaceY: 0, windows: [WINDOW] }] };
    if (method === "DesktopWindowRpc.listCompositorViews") return { views: [WINDOW] };
    if (method === "DesktopWindowRpc.openTransientSurface") return { success: true, requestId: "card", generation: 1 };
    return { success: true };
  } } }, {});
  const node = () => ({ style: {}, dataset: {}, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} });
  Object.assign(made, { root: node(), menuWrapper: node(), box: node(), dimmer: node(), winHighlight: node(), flash: node(), renderContent() {} });
  Object.assign(made.model, { active: true, mode: "screen" });
  made.model.getTarget = () => TARGET;
  const run = async (id, input) => (await made.applicationContract.execute(id, input)).data;
  return { tool: made, run, asked, heard, taken: () => asked.filter((call) => call.method === "SystemRpc.captureScreenshot").map((call) => call.params) };
}

test("a named area or window is taken although the tool stands on Screen; a contradiction is refused", async (t) => {
  const s = tool(t);
  await s.run("screenshot.capture", { target: TARGET, region: AREA });
  assert.deepEqual([s.taken()[0].type, s.taken()[0].region.width], ["selection", 300]);
  s.tool.model.active = true;
  await s.tool.refreshAuthoritativeWindows();
  await s.run("screenshot.capture", { target: TARGET, windowId: 22 });
  assert.equal(s.taken()[1].type, "window");
  s.tool.model.active = true;
  for (const wrong of [{ type: "screen", region: AREA }, { type: "screen", windowId: 22 }, { type: "selection", windowId: 22 }]) {
    await assert.rejects(s.run("screenshot.capture", { target: TARGET, ...wrong }), { code: "INVALID_COMMAND_INPUT" });
  }
  assert.equal(s.taken().length, 2);
});

test("an area that doesn't fit on the screen is refused and the old one stays", async (t) => {
  const s = tool(t);
  await s.run("screenshot.region.set", { target: TARGET, ...AREA });
  await assert.rejects(s.run("screenshot.region.set", { target: TARGET, x: 1800, y: 20, width: 300, height: 200 }), /1920x1080/u);
  assert.equal(s.tool.model.selection.x, 10);
});

test("an option that could not be remembered is no success", async (t) => {
  const s = tool(t, { "CaptureRpc.setSettings": { success: false, error: "read-only" } });
  await assert.rejects(s.run("screenshot.delay.set", { seconds: 5 }));
  await assert.rejects(s.run("screenshot.options.set", { countdown: false }));
});

test("markup that is described without its place, outside the picture or in no colour is refused", () => {
  const image = { width: 100, height: 80 };
  for (const [input, reason] of [
    [{ kind: "arrow", x: 1, y: 1 }, /x2, y2/u], [{ kind: "step" }, /x, y/u], [{ kind: "blur", x: 1, y: 1 }, /width, height/u], [{ kind: "pen" }, /points/u],
    [{ kind: "step", x: 101, y: 1 }, /100 x 80/u], [{ kind: "pen", points: [[1, 1], [1, 90]] }, /100 x 80/u], [{ kind: "step", x: 1, y: 1, color: "red" }, /#rrggbb/u]
  ]) assert.match(markupProblem(input, image), reason);
  assert.equal(markupProblem({ kind: "arrow", x: 1, y: 1, x2: 50, y2: 50, color: "#00ff00" }, image), null);
});

test("a screenshot that can't be shown leaves no empty editor", async (t) => {
  const s = tool(t);
  s.tool.lastCapture = { kind: "screenshot", path: SHOT };
  let closed = 0;
  Object.assign(s.tool.root, { isConnected: true, querySelector: (selector) => (selector === ".ce-host" ? {} : null) });
  s.tool.editor = { path: null, dirty: false, state: { open: false }, open: async (file) => { s.tool.editor.path = file; throw new Error("gone"); }, close: () => { closed += 1; } };
  await assert.rejects(s.tool.openEditorOn("/home/u/other.png"), { code: "OPEN_FAILED" });
  assert.deepEqual([closed, s.tool.lastCapture.path], [1, SHOT]);
});

test("a closed tool no longer listens to the keyboard", (t) => {
  const s = tool(t);
  s.tool.setupEventListeners();
  assert.ok([...s.heard.values()].includes("keydown"));
  s.tool.destroy();
  assert.deepEqual([...s.heard.values()].filter((type) => type.startsWith("key") || type.startsWith("pointer")), []);
});

/** The card with one capture, and a system that answers when it is told to. */
function card(answer) {
  const said = [], closed = [];
  const made = Object.assign(Object.create(CaptureCard.prototype), { request: { requestId: "one", props: { path: SHOT } }, timers: new Set(), busy: false, t: (text) => text, log: { warn() {} },
    clearStay() {}, scheduleStay() {}, status: (text, tone) => said.push([text, tone]), close: () => closed.push(made.request.requestId), rpc: async () => answer() });
  return { card: made, said, closed };
}

test("the card stays and says so when Files or the player did not open", async () => {
  for (const action of ["folder", "open"]) {
    const s = card(() => ({ success: false, error: "no app" }));
    await s.card.act(action);
    assert.deepEqual([s.closed, s.said.at(-1)], [[], ["That did not work", "error"]]);
  }
});

test("work that ends late neither writes on the next capture's card nor closes it", async () => {
  let end;
  const s = card(() => new Promise((resolve) => { end = resolve; })), work = s.card.act("delete");
  s.card.request = { requestId: "two", props: { path: "/home/u/Pictures/Screenshots/b.png" } };
  const before = s.said.length;
  end({ success: true });
  await work;
  assert.deepEqual([s.closed, s.said.length], [[], before]);
});

test("a Pause that did not work is told in the panel", async (t) => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "document"), doc = new MiniDocument();
  globalThis.document = doc;
  t.after(() => { if (had) Object.defineProperty(globalThis, "document", had); else delete globalThis.document; });
  const session = new RecordingSession({});
  session.rpc = async () => ({ success: false, error: "busy", state: "recording" });
  const contract = session.initializeCapabilities(), applet = new RecordingIndicatorApplet({ panel: { recordingSession: session } });
  applet.applyStyles = () => {};
  applet.el = (tag, className) => { const made = doc.createElement(tag); made.className = className; return made; };
  await applet.render();
  t.after(() => { applet.destroy(); contract.destroy(); session.destroy(); });
  session.onStarted({ recordingId: "6f1c2d9e-8a4b-4c1e-9b7a-0d3e5f6a7b8c", startedAt: 1 });
  const button = { dataset: { command: "screenshot.recording.pause" } };
  await applet._onPointerDown({ stopPropagation() {}, target: { closest: (selector) => (selector === "[data-command]" ? button : null) } });
  const words = applet.element.querySelector(".ri-silent");
  assert.deepEqual([words.hidden, words.textContent], [false, "The recording could not be paused"]);
});

test("a picture that can't be opened is refused at once with its reason when the tool was closed", { timeout: 5_000 }, async (t) => {
  const s = tool(t), wrong = Object.assign(new Error("Could not open the screenshot"), { code: "OPEN_FAILED" });
  s.tool.active = false;
  const opened = s.tool.openEditorOn.bind(s.tool), call = s.tool.rpc;
  s.tool.rpc = async (method, params) => {
    if (method === "DesktopWindowRpc.openTransientSurface") { s.tool.openEditorOn = async () => { throw wrong; }; s.tool.activate({ props: params.props }); }
    return call.call(s.tool, method, params);
  };
  globalThis.window.webkit = undefined;
  await assert.rejects(opened("/home/u/gone.png"), { code: "OPEN_FAILED" });
});
