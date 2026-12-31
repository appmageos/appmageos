// What a person opens can be read whole: a menu at the screen's edge is not cut off, a dock preview does not cover
// the dock's menu, the Assistant's figure stands behind it, and notifications show beside it.
import test from "node:test";
import assert from "node:assert/strict";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { besideSurface } from "../src/client/components/overlays/besideSurface.js";

/** Where a box ends up, from the sides its style sets, as the browser lays it out. */
function laidOut(style, size, view) {
  const px = side => (style[side] === undefined || style[side] === "auto" ? null : parseFloat(style[side]));
  const left = px("left") ?? view.width - px("right") - size.width, top = px("top") ?? view.height - px("bottom") - size.height;
  return { left, top, right: left + size.width, bottom: top + size.height };
}

test("a menu asked for at any edge or corner is whole, also when it grows after it was placed", t => {
  const prior = globalThis.window;
  t.after(() => { globalThis.window = prior; });
  const view = { width: 1366, height: 720 };
  globalThis.window = { innerWidth: view.width, innerHeight: view.height };
  for (const [x, y] of [[300, 300], [300, 700], [1360, 300], [1360, 715], [0, 0]]) {
    const menu = { style: {} }, size = { width: 220, height: 262 };
    OsContextMenu.prototype.keepOnScreen(menu, { left: x, top: y }, size);
    for (const grown of [size, { width: 220, height: size.height + (y > 400 ? 60 : 0) }]) {
      const box = laidOut(menu.style, grown, view);
      assert.ok(box.left >= 8 && box.top >= 8 && box.right <= view.width - 8 && box.bottom <= view.height - 8, `asked at ${x},${y}: ${JSON.stringify(box)}`);
    }
  }
  const free = { style: {} };
  OsContextMenu.prototype.keepOnScreen(free, { left: 300, top: 300 }, { width: 220, height: 262 });
  assert.deepEqual([free.style.left, free.style.top], ["300px", "300px"], "where there is room it opens at the pointer");
});

test("a menu's size is its laid-out size, not that of its opening animation", t => {
  const prior = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame };
  t.after(() => { globalThis.window = prior.window; globalThis.document = prior.document; globalThis.requestAnimationFrame = prior.raf; });
  const element = () => ({
    style: {}, dataset: {}, classList: { add() {} }, setAttribute() {}, addEventListener() {}, appendChild() {}, append() {}, focus() {}, querySelectorAll: () => [],
    offsetWidth: 220, offsetHeight: 280, getBoundingClientRect: () => ({ width: 209, height: 266 }) // scale(0.95)
  });
  globalThis.window = { innerWidth: 1920, innerHeight: 1032 };
  globalThis.document = { documentElement: { dir: "ltr" }, createElement: element };
  globalThis.requestAnimationFrame = () => 0;
  const asked = [];
  const owner = Object.assign(Object.create(OsContextMenu.prototype), { root: element(), el: element, t: text => text, keepOnScreen: (_menu, _at, size) => asked.push(size) });
  owner.renderMenu({ items: [], x: 300, y: 908 });
  assert.deepEqual(asked, [{ width: 220, height: 280 }]);
});

test("notifications move beside a popup in their place, and stay when it is elsewhere or there is no room", () => {
  const view = { width: 1920, height: 1032 }, toasts = { left: 1532, top: 4, width: 380, height: 0 };
  const quick = { left: 1552, top: 8, width: 360, height: 420 };
  const { right } = besideSurface({ surface: quick, toasts, view });
  assert.ok(view.width - right <= quick.left, "their right side is left of Quick Settings");
  assert.equal(besideSurface({ surface: { ...quick, left: 8 }, toasts, view }), null, "a popup on the other side");
  assert.equal(besideSurface({ surface: { ...quick, top: 600 }, toasts, view }), null, "a popup below them");
  assert.ok(besideSurface({ surface: { ...quick, top: 600 }, toasts: { ...toasts, fromBottom: true }, view }), "a panel at the bottom: both are there");
  const { left } = besideSurface({ surface: { ...quick, left: 8 }, toasts: { ...toasts, left: 4 }, view });
  assert.ok(left >= 368, "a panel on the left: to its right");
  assert.equal(besideSurface({ surface: { left: 8, top: 8, width: 344, height: 420 }, toasts: { ...toasts, left: 0, width: 344 }, view: { width: 360, height: 700 } }), null, "a phone's width");
});

test("the figure stands behind an open surface and comes back in front; in the welcome tour it stays in front", () => {
  const behind = [];
  const page = Object.assign(Object.create(OsSystemOverlay.prototype), { avatarLayer: { setBehind: value => behind.push(value) }, assistantActions: { touring: false }, activeOverlay: "context_menu" });
  page.makeRoomForSurface();
  page.activeOverlay = null;
  page.makeRoomForSurface();
  page.activeOverlay = "quick";
  page.assistantActions.touring = true;
  page.makeRoomForSurface();
  assert.deepEqual(behind, [true, false, false]);
});

test("a dock preview does not open over a menu", async () => {
  for (const [component, opens] of [["context_menu", false], ["app_shell_menu", false], ["quick", true]]) {
    const drawn = [], closed = [];
    const page = Object.assign(Object.create(OsSystemOverlay.prototype), {
      instances: { window_preview: { activate: () => drawn.push(component) } }, containers: { window_preview: { style: { removeProperty() {} } } },
      _placement: { isElsewhere: () => false }, activeOverlay: component, activeTransient: { component }, closeWindowPreview: request => closed.push(request.requestId)
    });
    await page.showWindowPreview({ requestId: "p1", component: "window_preview" });
    assert.deepEqual([drawn.length, closed.length], opens ? [1, 0] : [0, 1], component);
  }
});
