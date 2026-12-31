// The area can be placed without a pointer, and moving it to an edge keeps its size. Only Enter and
// Escape did something, and a box dragged over the edge came back smaller.
import test from "node:test";
import assert from "node:assert/strict";
import { createScreenshotTool } from "./helpers/screenshot-component-fixture.js";

function open() {
  const before = globalThis.window;
  globalThis.window = { innerWidth: 800, innerHeight: 600, addEventListener() {}, removeEventListener() {} };
  const tool = createScreenshotTool();
  Object.assign(tool, { active: true, mode: "selection", root: { isConnected: true, offsetParent: {}, getClientRects: () => [1], querySelector: () => null }, box: { style: {}, querySelector: () => null } });
  Object.assign(tool.selection, { x: 100, y: 100, width: 200, height: 150 });
  let taken = 0;
  const key = (name, more = {}) => tool.onKeyDown({ key: name, preventDefault() { taken += 1; }, stopPropagation() {}, target: { closest: () => null }, ...more });
  return { tool, key, taken: () => taken, area: () => { const { x, y, width, height } = tool.selection; return [x, y, width, height]; }, close() { globalThis.window = before; } };
}

test("arrows move the area, Ctrl sizes it, Shift goes ten at a time", () => {
  const { key, area, close } = open();
  try {
    key("ArrowRight"); key("ArrowDown", { shiftKey: true });
    assert.deepEqual(area(), [101, 110, 200, 150]);
    key("ArrowLeft", { ctrlKey: true }); key("ArrowDown", { ctrlKey: true, shiftKey: true });
    assert.deepEqual(area(), [101, 110, 199, 160]);
  } finally { close(); }
});

test("the area stops at the edge with its size, by key and by pointer", () => {
  const { tool, key, area, close } = open();
  try {
    for (let i = 0; i < 80; i += 1) key("ArrowRight", { shiftKey: true });
    assert.deepEqual(area(), [600, 100, 200, 150]);
    for (let i = 0; i < 80; i += 1) key("ArrowUp", { shiftKey: true });
    assert.deepEqual(area(), [600, 0, 200, 150]);
    Object.assign(tool, { dragType: "move", dragStart: { x: 0, y: 0, boxX: 600, boxY: 0, boxW: 200, boxH: 150 } });
    tool.onPointerMove({ clientX: 500, clientY: 900 });
    assert.deepEqual(area(), [600, 450, 200, 150]);
  } finally { close(); }
});

test("a list or a slider keeps its arrows, and the other modes have no area to move", () => {
  const { tool, key, area, taken, close } = open();
  try {
    key("ArrowRight", { target: { closest: () => ({}) } });
    tool.mode = "fullscreen";
    key("ArrowRight");
    assert.deepEqual(area(), [100, 100, 200, 150]);
    assert.equal(taken(), 0);
  } finally { close(); }
});

test("Enter and Space press the bar's focused button, not always the capture", () => {
  const { tool, key, taken, close } = open();
  const before = globalThis.PointerEvent, pressed = [];
  globalThis.PointerEvent = class { constructor(type) { this.type = type; } };
  const button = (name) => ({ tagName: "BUTTON", closest: (selector) => (selector.includes(name) ? { dispatchEvent: (event) => pressed.push(`${name} ${event.type}`) } : null) });
  tool.root.querySelector = (selector) => ({ dispatchEvent: () => pressed.push(selector) });
  try {
    key("Enter", { target: button(".media-btn") });
    key(" ", { target: button("#btn-close-overlay") });
    assert.deepEqual(pressed, [".media-btn pointerdown", "#btn-close-overlay pointerdown"]);
    assert.equal(taken(), 2);
    key("Enter", { target: button("#btn-timer") });
    assert.equal(pressed.length, 2, "the timer button gets its own click");
    assert.equal(taken(), 2);
    key("Enter");
    assert.equal(pressed.at(-1), "#btn-capture");
  } finally { globalThis.PointerEvent = before; close(); }
});
