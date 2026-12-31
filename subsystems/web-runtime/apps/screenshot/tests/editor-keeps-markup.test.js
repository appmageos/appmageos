// Spec: docs/usage.md "Markup is never dropped unasked".
import test from "node:test";
import assert from "node:assert/strict";
import { CaptureEditor } from "../src/client/CaptureEditor.js";
import { MarkupStore } from "../src/client/MarkupStore.js";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";
import { fileService } from "../../draw/tests/helpers/draw-screen.js";
import { SoftwareCanvas, decodePicture, encodePng } from "../../system-ui-server/tests/helpers/software-canvas.js";

const SHOT = "/home/u/Pictures/Screenshots/a.png", OTHER = "/home/u/Pictures/Screenshots/b.png";
const white = () => { const canvas = new SoftwareCanvas(80, 60); canvas.data.fill(255); return canvas; };
const PNG = encodePng(white());
const BOX = { kind: "highlight", x: 10, y: 10, width: 40, height: 30, color: "#ff3b30" };

function node(selector) {
  const one = selector === ".ce-canvas" ? new SoftwareCanvas(80, 60) : { style: {}, dataset: {}, hidden: selector === ".ce-text-input" || selector === ".ce-ask", classList: { toggle() {} }, setAttribute() {}, listeners: {}, focus() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelectorAll: () => [], querySelector: () => null };
  if (selector === ".ce-ask") {
    const answers = ["cancel", "discard", "save"].map((answer) => Object.assign(node("button"), { dataset: { answer } }));
    one.querySelectorAll = () => answers;
    one.press = (answer) => answers.find((button) => button.dataset.answer === answer).listeners.click();
  }
  return one;
}
function page() {
  const nodes = new Map();
  return { hidden: true, innerHTML: "", replaceChildren() { nodes.clear(); }, querySelectorAll: () => [], querySelector: (selector) => nodes.get(selector) || nodes.set(selector, node(selector)).get(selector) };
}
function storage() { const map = new Map(); return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) }; }

globalThis.Image = class { naturalWidth = 80; naturalHeight = 60; width = 80; height = 60; data = white().data; decode() { return Promise.resolve(); } };

async function editor({ files = { [SHOT]: PNG, [OTHER]: PNG }, fail, keep = storage(), open = SHOT } = {}) {
  const service = fileService(files, { fail });
  let closed = 0;
  const made = new CaptureEditor({ host: page(), rpc: service.rpc, store: new MarkupStore(keep), onClose: async () => { if (await made.mayLeave()) { closed += 1; made.close(); } } });
  globalThis.document = { createElement: () => new SoftwareCanvas(1, 1) };
  await made.open(open);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
  return { editor: made, keep, ...service, closed: () => closed, settle, ask: () => made.host.querySelector(".ce-ask"), status: () => made.host.querySelector(".ce-status"),
    key: async (key, more = {}) => { made.onKey({ key, preventDefault() {}, ...more }); await settle(); } };
}

test("Escape with markup asks; Cancel and a second Escape keep every shape", async () => {
  const s = await editor();
  s.editor.add(BOX);
  await s.key("Escape");
  assert.equal(s.ask().hidden, false);
  s.ask().press("cancel"); await s.settle();
  await s.key("Escape");
  await s.key("Escape");
  assert.deepEqual([s.closed(), s.ask().hidden, s.editor.state.annotations.count, s.editor.dirty], [0, true, 1, true]);
});

test("Escape first gives up only the shape being drawn", async () => {
  const s = await editor();
  s.editor.add(BOX);
  s.editor.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 80, height: 60 });
  s.editor.onDown({ button: 0, clientX: 5, clientY: 5 });
  s.editor.onMove({ clientX: 40, clientY: 40 });
  await s.key("Escape");
  assert.deepEqual([s.ask().hidden, s.editor.draft, s.editor.state.annotations.count], [true, null, 1]);
});

test("Save in the question writes the markup into the picture, then closes; Don't Save leaves the file alone", async () => {
  const saved = await editor();
  saved.editor.add(BOX);
  await saved.key("Escape"); saved.ask().press("save"); await saved.settle(); await saved.settle();
  assert.equal(saved.closed(), 1);
  const [r, g] = decodePicture(saved.disk.get(SHOT)).pixel(30, 25);
  assert.ok(r > g, "the highlight is in the file");
  assert.equal(saved.editor.dirty, false, "a closed editor is not in the way of the next screenshot");
  await saved.editor.open(OTHER);
  assert.deepEqual([saved.editor.path, saved.editor.dirty], [OTHER, false]);
  const dropped = await editor();
  dropped.editor.add(BOX);
  await dropped.key("Escape"); dropped.ask().press("discard"); await dropped.settle();
  assert.equal(dropped.closed(), 1);
  assert.ok(dropped.disk.get(SHOT).equals(PNG));
  assert.deepEqual(new MarkupStore(dropped.keep).all(), []);
});

test("a failed save keeps the markup, the file and the editor, and says why in plain words", async () => {
  for (const [code, words] of [["ENOSPC", /no space left/u], ["EACCES", /permission/u]]) {
    const s = await editor({ fail: (method) => (method === "writeFileVerified" ? Object.assign(new Error(`${code} raw words`), { code }) : null) });
    s.editor.add(BOX);
    await s.key("s", { ctrlKey: true });
    assert.match(s.status().textContent, words);
    assert.doesNotMatch(s.status().textContent, /raw words/u);
    await s.key("Escape"); s.ask().press("save"); await s.settle();
    assert.deepEqual([s.closed(), s.editor.dirty, s.disk.get(SHOT).equals(PNG)], [0, true, true]);
  }
});

test("unsaved markup is back after a crash, and saved markup is not drawn twice", async () => {
  const before = await editor();
  before.editor.add(BOX);
  const after = await editor({ keep: before.keep });
  assert.deepEqual([after.editor.state.annotations.count, after.editor.dirty], [1, true]);
  await after.editor.save();
  assert.equal(after.editor.dirty, false);
  after.editor.add({ kind: "step", x: 5, y: 5 });
  const last = await editor({ keep: before.keep, files: Object.fromEntries(after.disk) });
  assert.deepEqual(last.editor.state.annotations.kinds, ["step"]);
});

test("an undo after a save is a change again, and a redo takes it back", async () => {
  const s = await editor();
  s.editor.add(BOX);
  await s.editor.save();
  s.editor.undo();
  assert.equal(s.editor.dirty, true);
  s.editor.redo();
  assert.equal(s.editor.dirty, false);
});

test("a copy never replaces an earlier copy", async () => {
  const s = await editor();
  s.editor.add(BOX);
  const first = await s.editor.save({ asCopy: true }), second = await s.editor.save({ asCopy: true });
  assert.deepEqual([first.filepath, second.filepath], ["/home/u/Pictures/Screenshots/a-edited.png", "/home/u/Pictures/Screenshots/a-edited-2.png"]);
  assert.equal(s.editor.dirty, true, "the screenshot itself is not saved yet");
});

test("the shortcut while editing, and the Assistant, never drop markup", async () => {
  const s = await editor(), previous = globalThis.window;
  globalThis.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600 };
  try {
    const tool = createScreenshotTool({});
    tool.editor = s.editor;
    tool.renderContent = () => {};
    s.editor.add(BOX);
    tool.activate({ props: {} });
    tool.activate({ props: { quick: "capture_screen" } });
    assert.equal(s.editor.state.annotations.count, 1);
    const run = (id, input = {}) => tool.applicationContract.execute(id, input);
    await assert.rejects(run("screenshot.edit.close"), { code: "UNSAVED_CHANGES" });
    await assert.rejects(run("screenshot.close", { target: tool.model.getTarget() }), { code: "UNSAVED_CHANGES" });
    tool.root = { isConnected: true, querySelector: () => null, style: {} };
    await assert.rejects(run("screenshot.edit.open", { path: OTHER }), { code: "UNSAVED_CHANGES" });
    assert.equal(s.editor.path, SHOT);
    const read = () => tool.applicationContract.read("screenshot.edit.state").value.document, looked = read();
    assert.deepEqual(read(), looked, "reading changes nothing");
    s.editor.add({ ...BOX, x: 20 });
    await assert.rejects(run("screenshot.edit.close", { discardChanges: true }), { code: "INVALID_COMMAND_INPUT" });
    await assert.rejects(run("screenshot.edit.close", { discardChanges: true, document: looked }), { code: "STALE_TARGET" });
    assert.equal(s.editor.state.annotations.count, 2, "markup added since then stays");
    await run("screenshot.edit.close", { discardChanges: true, document: read() });
    assert.equal(s.editor.state.open, false);
  } finally { globalThis.window = previous; }
});

test("Don't Save counts for the markup that was there when it was asked", async () => {
  const s = await editor();
  s.editor.add(BOX);
  const leaving = s.editor.mayLeave();
  await s.settle();
  s.editor.add({ ...BOX, x: 20 });
  s.ask().press("discard"); await s.settle();
  assert.equal(s.editor.state.asking, true, "it asks again");
  s.ask().press("cancel");
  assert.equal(await leaving, false);
  assert.equal(s.editor.state.annotations.count, 2);
});

test("markup that can't be kept for a crash is told once, and stays in the editor", async () => {
  const full = { getItem: () => null, setItem() { throw new Error("QuotaExceededError"); } };
  const s = await editor({ keep: full });
  s.editor.add(BOX);
  assert.match(s.status().textContent, /can't be kept safe right now.*Save your work/u);
  s.editor.status("");
  s.editor.add({ ...BOX, x: 20 });
  assert.equal(s.status().textContent, "");
  assert.equal(s.editor.dirty, true);
});

test("a press with hardly any movement adds nothing and is no error", async () => {
  const s = await editor();
  s.editor.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 80, height: 60 });
  for (const kind of ["box", "arrow", "pen"]) {
    s.editor.tool = kind;
    s.editor.onDown({ button: 0, clientX: 5, clientY: 5 });
    s.editor.onUp({ button: 0, clientX: 5, clientY: 5 });
  }
  assert.deepEqual([s.editor.state.annotations.count, s.editor.dirty, s.editor.draft], [0, false, null]);
});

test("words still being typed on the picture are unsaved work, and typing on makes it another document", async () => {
  const s = await editor(), previous = globalThis.window;
  globalThis.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600 };
  try {
    const tool = createScreenshotTool({}), field = s.editor.textInput;
    tool.editor = s.editor;
    tool.renderContent = () => {};
    tool.root = { isConnected: true, querySelector: () => null, style: {} };
    s.editor.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 80, height: 60 });
    s.editor.tool = "text";
    s.editor.onDown({ button: 0, clientX: 5, clientY: 5, preventDefault() {} });
    assert.equal(s.editor.dirty, false, "an empty field is no work");
    field.value = "call Anna";
    const run = (id, input = {}) => tool.applicationContract.execute(id, input), read = () => tool.applicationContract.read("screenshot.edit.state").value;
    tool.model.active = true;
    await assert.rejects(run("screenshot.edit.close"), { code: "UNSAVED_CHANGES" });
    await assert.rejects(run("screenshot.close", { target: tool.model.getTarget() }), { code: "UNSAVED_CHANGES" });
    await assert.rejects(run("screenshot.edit.open", { path: OTHER }), { code: "UNSAVED_CHANGES" });
    const looked = read().document;
    assert.deepEqual([read().document, field.value, field.hidden], [looked, "call Anna", false], "looking changes nothing");
    field.value = "call Anna at nine";
    await assert.rejects(run("screenshot.edit.close", { discardChanges: true, document: looked }), { code: "STALE_TARGET" });
    assert.equal(field.value, "call Anna at nine");
    await run("screenshot.edit.close", { discardChanges: true, document: read().document });
    assert.deepEqual([s.editor.state.open, s.editor.dirty], [false, false]);
  } finally { globalThis.window = previous; }
});

test("markup of an earlier session that comes back makes it another document", async () => {
  const before = await editor();
  before.editor.add(BOX);
  const s = await editor({ keep: before.keep });
  const opening = s.editor.open(SHOT), early = s.editor.state.document;
  await opening;
  assert.equal(s.editor.state.annotations.count, 1);
  assert.notDeepEqual(s.editor.state.document, early);
});
