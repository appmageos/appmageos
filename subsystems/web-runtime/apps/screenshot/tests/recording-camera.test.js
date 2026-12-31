// The camera picture in a recording: where it is, and that the camera is on only as long as the recording.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { CaptureCard } from "../src/client/components/CaptureCard.js";
import { SegmentedRecording } from "../../system-ui-server/src/server/helpers/recording-segments.js";
import { OsSystemOverlay } from "../../desktop-shell/src/client/components/overlays/OsSystemOverlay.js";
import { RecordingCamera, cameraPlace } from "../src/client/components/RecordingCamera.js";

const CAMERAS = [
  { kind: "videoinput", deviceId: "cast", label: "xdg-desktop-portal-wlr" }, { kind: "videoinput", deviceId: "ir", label: "Integrated IR Camera" },
  { kind: "videoinput", deviceId: "web", label: "default: Integrated Camera" }, { kind: "videoinput", deviceId: "phone", label: "Pixel camera" }
];
class Node {
  constructor() { this.style = {}; this.children = []; this.attributes = {}; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  appendChild(child) { this.children.push(child); child.parent = this; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
}
const AREA = { x: 0, y: 0, width: 1000, height: 1000 };
const settle = async () => { for (let n = 0; n < 12; n += 1) await Promise.resolve(); };

function setup({ states = [], cameras = CAMERAS, getUserMedia } = {}) {
  const opened = [], stopped = [], host = new Node(), listeners = {};
  const track = { stop: () => stopped.push(opened.at(-1)), addEventListener: (type, run) => { listeners[type] = run; } };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] };
  const closer = { markStarted() {}, close: async made => made?.getTracks().forEach(item => item.stop()) };
  const camera = new RecordingCamera({ host, closer, t: words => words, createElement: () => new Node(),
    rpc: async () => ({ state: states.length > 1 ? states.shift() : states[0] }),
    media: () => ({ enumerateDevices: async () => cameras, getUserMedia: getUserMedia ? () => getUserMedia(stream) : async ({ video }) => { opened.push(video.deviceId.exact); return stream; } }) });
  camera._log = { warn() {} };
  return { camera, host, opened, stopped, listeners };
}
const timed = run => async () => { mock.timers.enable({ apis: ["setTimeout", "Date"] }); try { await run(); } finally { mock.timers.reset(); } };

test("the picture sits in its corner of the recorded area, also in a small one", () => {
  assert.deepEqual(cameraPlace({ x: 100, y: 50, width: 1000, height: 500 }, "bottom-right"), { size: 110, x: 966, y: 416 });
  assert.deepEqual(cameraPlace({ x: 100, y: 50, width: 1000, height: 500 }, "top-left"), { size: 110, x: 124, y: 74 });
  const small = cameraPlace({ x: 0, y: 0, width: 60, height: 40 }, "bottom-right");
  assert.ok(small.size <= 40 && small.x >= 0 && small.y >= 0);
});

test("the phone's camera is taken by its name; without a name the first real camera, never a screen cast", timed(async () => {
  const phone = setup({ states: ["recording"] }), any = setup({ states: ["recording"] });
  await phone.camera.show({ name: "Pixel camera" }, AREA);
  await any.camera.show({}, AREA);
  assert.deepEqual([phone.opened, any.opened], [["phone"], ["web"]]);
  phone.camera.end(); any.camera.end();
}));

test("the camera goes off when the recording is over, though nobody tells it", timed(async () => {
  const { camera, host, opened, stopped } = setup({ states: ["idle", "recording", "paused", "recording", "finished"] });
  await camera.show({}, AREA);
  for (let n = 0; n < 4; n += 1) { mock.timers.tick(2000); await settle(); }
  assert.deepEqual(stopped, [], "on while it is recorded, paused, or about to start");
  mock.timers.tick(2000); await settle();
  assert.deepEqual(stopped, opened);
  assert.equal(host.children.length, 0);
}));

test("a recording that never starts doesn't leave the camera on", timed(async () => {
  const { camera, stopped } = setup({ states: ["idle"] });
  await camera.show({}, AREA);
  for (let n = 0; n < 22; n += 1) { mock.timers.tick(2000); await settle(); }
  assert.equal(stopped.length, 1);
}));

test("before a camera was open WebKit tells no names: one is opened, and the chosen one after it", timed(async () => {
  const opened = [], stream = id => ({ id, getTracks: () => [{ stop() { opened.push(`off ${id}`); } }], getVideoTracks: () => [{ getSettings: () => ({ deviceId: id }), addEventListener() {} }] });
  const { camera } = setup({ states: ["recording"] });
  camera.media = () => ({ enumerateDevices: async () => (opened.length ? CAMERAS : [{ kind: "videoinput", deviceId: "", label: "" }]),
    getUserMedia: async ({ video }) => { const id = video.deviceId?.exact || "web"; opened.push(id); return stream(id); } });
  await camera.show({ name: "Pixel camera" }, AREA);
  assert.deepEqual(opened, ["web", "off web", "phone"]);
  camera.end();
}));

test("a camera that opens after the recording ended is closed at once", timed(async () => {
  let open;
  const { camera, stopped } = setup({ states: ["recording"], getUserMedia: stream => new Promise(resolve => { open = () => resolve(stream); }) });
  const shown = camera.show({}, AREA);
  await settle();
  camera.end();
  open();
  await shown;
  assert.ok(stopped.length >= 1);
}));

test("no camera is said in words and taken away; the recording goes on", timed(async () => {
  const { camera, host } = setup({ states: ["recording"], cameras: [CAMERAS[0]] });
  await camera.show({}, AREA);
  assert.equal(host.children[0].textContent, "No camera found");
  mock.timers.tick(6000);
  assert.equal(host.children.length, 0);
}));

test("the chosen camera and no other: when it is away no camera goes on", timed(async () => {
  const { camera, host, opened } = setup({ states: ["recording"], cameras: CAMERAS.slice(0, 3) });
  await camera.show({ name: "Pixel camera" }, AREA);
  assert.deepEqual([opened, host.children[0].textContent], [[], "The chosen camera isn't connected"]);
  camera.end();
}));

test("the camera goes off at Stop, though the pieces are still being joined", timed(async () => {
  let id = 0;
  const pieces = new SegmentedRecording({ recorder: { start: async ({ filePath }) => ({ recordingId: `c${id += 1}`, filepath: filePath }), stop: async () => ({ filepath: "/v/a.part0.mp4", bytes: 1 }) },
    renameImpl: async () => {}, join: () => new Promise(() => {}) });
  const { recordingId } = await pieces.start({ filePath: "/v/a.mp4" });
  await pieces.pause({ recordingId }); await pieces.resume({ recordingId });
  const { camera, stopped } = setup();
  camera.rpc = async () => pieces.state();
  await camera.show({}, AREA);
  mock.timers.tick(2000); await settle();
  assert.equal(stopped.length, 0);
  void pieces.stop({ recordingId });
  mock.timers.tick(2000); await settle();
  assert.equal(stopped.length, 1);
}));

test("one lost answer keeps the picture; three in a row, or none at all, end it", timed(async () => {
  for (const lost of [async () => { throw new Error("gone"); }, () => new Promise(() => {})]) {
    const { camera, stopped } = setup();
    const answers = [async () => ({ state: "recording" }), lost, async () => ({ state: "recording" })];
    camera.rpc = () => (answers.shift() || lost)();
    await camera.show({}, AREA);
    for (let n = 0; n < 8; n += 1) { mock.timers.tick(1000); await settle(); }
    assert.equal(stopped.length, 0);
    for (let n = 0; n < 40; n += 1) { mock.timers.tick(1000); await settle(); }
    assert.equal(stopped.length, 1);
  }
}));

test("a camera opened only to read the names is closed when that fails", timed(async () => {
  const off = [];
  let asked = 0;
  const { camera } = setup({ states: ["recording"] });
  camera.media = () => ({ enumerateDevices: async () => { if (asked++) throw new Error("no list"); return [{ kind: "videoinput", deviceId: "", label: "" }]; },
    getUserMedia: async () => ({ getTracks: () => [{ stop: () => off.push("web") }], getVideoTracks: () => [] }) });
  await camera.show({}, AREA);
  assert.deepEqual(off, ["web"]);
  camera.end();
}));

/** The card with the camera, on a monitor that can change, as the overlay shows it again after a move. */
function card(states) {
  const made = setup({ states }), component = Object.create(CaptureCard.prototype);
  const screen = { now: "A" }, closed = [];
  Object.assign(component, { timers: new Set(), element: made.host, content: { innerHTML: "", querySelector: () => null }, camera: made.camera, requestClose: target => closed.push(target),
    setRegion() {}, setKeyboard() {}, readOverlayOutput: () => screen.now, cssPerLogical: () => 1, origin: () => ({ x: 0, y: 0 }), clearTimers() {}, clearContent() {} });
  made.camera.onEnd = () => component.cameraEnded();
  const request = { requestId: "r", generation: 1, props: { kind: "frame", frame: true, camera: { name: "", corner: "top-left" }, region: { x: 0, y: 0, width: 500, height: 500 }, output: "A" } };
  return { ...made, component, request, screen, closed };
}

test("a camera that has ended is not opened again when the overlay moves", timed(async () => {
  const { component, request, opened, stopped } = card(["recording", "finished"]);
  component.activate(request); await settle();
  mock.timers.tick(2000); await settle(); mock.timers.tick(2000); await settle();
  assert.deepEqual([opened.length, stopped.length], [1, 1]);
  component.activate(request); await settle();
  assert.equal(opened.length, 1);
}));

test("on another monitor the camera is off; back on the recorded one it is on again, but only while recording", timed(async () => {
  const states = ["recording"], { component, request, screen, opened, stopped } = card(states);
  component.activate(request); await settle();
  screen.now = "B"; component.activate(request); await settle();
  assert.deepEqual([opened.length, stopped.length], [1, 1]);
  screen.now = "A"; component.activate(request); await settle(); await settle();
  assert.equal(opened.length, 2);
  screen.now = "B"; component.activate(request); await settle();
  states[0] = "finished"; screen.now = "A"; component.activate(request); await settle(); await settle();
  assert.equal(opened.length, 2);
}));

test("the overlay on another monitor ends the camera, whatever card is shown", timed(async () => {
  for (const later of ["screenshot", "countdown", "message", null]) {
    const { component, request, screen, opened, stopped } = card(["recording"]);
    for (const show of ["showThumbnail", "showCountdown", "showMessage"]) component[show] = () => {};
    const overlay = Object.assign(Object.create(OsSystemOverlay.prototype), { instances: { capture_card: component }, _overlayOutput: "A", captureCardRequest: request, _registerTransientHost: async () => {} });
    const show = next => { overlay.captureCardRequest = next; if (next) component.activate(next); else component.deactivate(); };
    const move = async output => { screen.now = output; overlay.noteOverlayOutput(output); await settle(); };
    show(request); await settle();
    show(later && { requestId: "s", generation: 2, props: { kind: later } });
    assert.deepEqual([opened.length, stopped.length], [1, 0], `${later}: another card alone doesn't end it`);
    overlay._outputChanged(); await settle();
    assert.equal(stopped.length, 0, `${later}: still on the recorded monitor`);
    await move("B");
    assert.deepEqual([component.showsCamera(), stopped.length], [false, 1], `${later}: the camera is off`);
    await move("A");
    assert.equal(opened.length, 1, `${later}: and stays off`);
  }
}));
