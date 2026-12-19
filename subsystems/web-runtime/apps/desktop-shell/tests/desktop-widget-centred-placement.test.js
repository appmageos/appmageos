// The starter clock and search are centred on the desktop's work area at any size or scale, and stay
// centred when the output changes ("widget and search is not centered horizontally").
// Before: their x was computed once from the viewport at first paint and saved as pixels; on a test
// install that left them 111/119 px left of centre on a 1814 px desktop. Moved widgets keep their spot.
import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopCanvas } from "../src/client/components/desktop/OsDesktopCanvas.js";
import { centredWidgetX, migrateWidgetAlignment } from "../src/client/DesktopCanvasModel.js";

const proto = OsDesktopCanvas.prototype;
const centreOffset = (widget, area) => widget.x + widget.w / 2 - (area.left + (area.right - area.left) / 2);

// The layout a fresh test install saved (OSConfigurationRpc desktop-canvas, 2026-12-17).
const ownerSavedLayout = () => ({
  widgets: [
    { id: "starter-clock", type: "clock", x: 576, y: 66, w: 440, h: 170, zones: ["UTC"], showWeather: true, latitude: 12.9716, longitude: 77.5946, location: "Bengaluru", workspace: "0,0" },
    { id: "starter-search", type: "search", x: 568, y: 248, w: 440, h: 56, workspace: "0,0" }
  ],
  positions: {}, groups: [], launchers: []
});

const owner = (area) => {
  const o = { getDesktopWorkArea: () => area, widgetCatalog: OsDesktopCanvas.prototype.widgetCatalog };
  o.clampWidgetGeometry = proto.clampWidgetGeometry.bind(o);
  return o;
};

for (const area of [
  { left: 0, top: 50, right: 1814, bottom: 1020 },   // a test VM desktop
  { left: 0, top: 42, right: 1280, bottom: 800 },    // a smaller output
  { left: 58, top: 0, right: 2560, bottom: 1440 },   // a left side panel reserving space
]) {
  test(`a saved starter layout renders centred on a ${area.right - area.left} px work area`, () => {
    const layout = proto.normalizeLayout.call({}, ownerSavedLayout());
    const o = owner(area);
    for (const widget of layout.widgets) {
      const geometry = { ...widget };
      o.clampWidgetGeometry(geometry);
      assert.ok(Math.abs(centreOffset(geometry, area)) <= 1, `${widget.id} is ${centreOffset(geometry, area)} px off centre`);
    }
  });
}

test("a moved widget keeps its spot and is only clamped on screen", () => {
  const o = owner({ left: 0, top: 50, right: 1280, bottom: 800 });
  const moved = { id: "starter-search", type: "search", align: "manual", x: 100, y: 300, w: 440, h: 56 };
  migrateWidgetAlignment(moved);
  assert.equal(moved.align, "manual", "a person's placement is never migrated to centred");
  const g = { ...moved };
  o.clampWidgetGeometry(g);
  assert.equal(g.x, 100);
  const offScreen = { id: "n1", type: "notes", x: 3000, y: 300, w: 240, h: 190 };
  o.clampWidgetGeometry(offScreen);
  assert.equal(offScreen.x, 1280 - 240 - 8, "clamped inside the work area");
});

test("new starter widgets are centre-aligned and centredWidgetX uses the work area, not the viewport", () => {
  assert.equal(centredWidgetX({ left: 58, right: 2560 }, 440), Math.round(58 + (2560 - 58 - 440) / 2));
  const store = new Map();
  const prior = globalThis.localStorage;
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  try {
    const o = { getDesktopWorkArea: () => ({ left: 0, top: 50, right: 1592, bottom: 900 }), normalizeLayout: proto.normalizeLayout };
    const layout = proto.loadLayout.call(o, { ignoreCache: true });
    for (const id of ["starter-clock", "starter-search"]) assert.equal(layout.widgets.find(w => w.id === id).align, "center", id);
  } finally { globalThis.localStorage = prior; }
});

function fakeCard(left, top) {
  const listeners = {};
  return {
    listeners,
    style: { left: `${left}px`, top: `${top}px`, setProperty() {} },
    dataset: { align: "center" },
    classList: { contains: () => false, add() {}, remove() {} },
    offsetWidth: 440, offsetHeight: 56,
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    querySelectorAll: () => [],
    setPointerCapture() {}, hasPointerCapture: () => true,
    getBoundingClientRect: () => ({ left, top, right: left + 440, bottom: top + 56 }),
  };
}

test("a click on a widget is not a move: nothing is snapped, saved or un-centred", () => {
  let saves = 0;
  const widget = { id: "starter-search", type: "search", align: "center", x: 687, y: 252, w: 440, h: 56 };
  const card = fakeCard(687, 252);
  const o = { layout: { positions: {} }, element: { classList: { add() {}, remove() {} } }, saveLayout: () => { saves += 1; },
    findAvailablePoint: (el, x, y) => ({ x, y }) };
  proto.makeMovable.call(o, card, widget.id, widget);
  const fire = (type, ev) => card.listeners[type].forEach(fn => fn({ button: 0, pointerId: 1, target: { closest: () => null }, preventDefault() {}, ...ev }));
  fire("pointerdown", { clientX: 900, clientY: 270 });
  fire("pointerup", { clientX: 901, clientY: 271 });
  assert.equal(saves, 0);
  assert.equal(widget.align, "center");
  assert.equal(card.style.left, "687px");
  fire("pointerdown", { clientX: 900, clientY: 270 });
  fire("pointerup", { clientX: 700, clientY: 400 });
  assert.equal(saves, 1);
  assert.equal(widget.align, "manual", "a real drag is the person placing it");
});

test("a resized output re-centres centred widgets without rewriting saved spots", () => {
  let area = { left: 0, top: 50, right: 1592, bottom: 900 };
  const clock = { id: "starter-clock", type: "clock", align: "center", x: 576, y: 66, w: 440, h: 170, workspace: "0,0" };
  const note = { id: "n1", type: "notes", align: "manual", x: 1400, y: 300, w: 240, h: 190, workspace: "0,0" };
  const cards = { "starter-clock": fakeCard(576, 66), n1: fakeCard(1400, 300) };
  const o = {
    layout: { widgets: [clock, note] },
    widgetCatalog: OsDesktopCanvas.prototype.widgetCatalog,
    getDesktopWorkArea: () => area,
    isOnCurrentWorkspace: () => true,
    resolveWidgetOverlaps() {},
    element: { isConnected: true, querySelector: sel => cards[/data-widget-id="([^"]+)"/.exec(sel)[1]] },
  };
  o.clampWidgetGeometry = proto.clampWidgetGeometry.bind(o);
  area = { left: 0, top: 50, right: 1814, bottom: 1020 };
  proto.reflowWidgets.call(o);
  assert.equal(cards["starter-clock"].style.left, `${(1814 - 440) / 2}px`);
  area = { left: 0, top: 50, right: 1280, bottom: 800 };
  proto.reflowWidgets.call(o);
  assert.equal(cards["starter-clock"].style.left, `${(1280 - 440) / 2}px`);
  assert.equal(cards.n1.style.left, `${1280 - 240 - 8}px`, "clamped on the smaller output");
  assert.equal(note.x, 1400, "the saved spot comes back when the output grows");
});

// The Add widgets gallery (screenshot 2026-12-17): stars overlapped the titles, "Add" was grey
// text, and a widget already on the desktop was still offered as a plain "Add".
test("gallery tiles: preview, translated title and description, star apart from the text, Add vs On desktop", () => {
  const owner = Object.create(OsDesktopCanvas.prototype);
  Object.defineProperty(owner, "widgetCatalog", { value: OsDesktopCanvas.prototype.widgetCatalog });
  owner.extensionWidgets = {};
  owner.localeSettings = { use24h: true };
  owner.currentWorkspaceKey = "0,0";
  owner.workspaceLocalization = true;
  owner.t = (key, params = {}) => `⟦${key.replace(/\{(\w+)\}/g, (_, k) => params[k])}⟧`;
  owner.layout = { widgets: [{ id: "starter-clock", type: "clock", workspace: "0,0" }] };
  const html = owner.widgetTileMarkup("clock", OsDesktopCanvas.prototype.widgetCatalog.clock, false);
  assert.match(html, /class="widget-tile-preview"/);
  assert.match(html, /<b>⟦Clock &amp; Weather⟧<\/b>/);
  assert.match(html, /<small>⟦The time here and elsewhere, with local weather⟧<\/small>/);
  assert.ok(html.indexOf("data-favorite-widget") < html.indexOf("widget-tile-text"), "the star is its own control, not inside the title");
  assert.match(html, /aria-pressed="false"/);
  const labels = {};
  const tile = (type) => ({ dataset: { widgetTile: type }, querySelector: () => ({ set textContent(v) { labels[type] = v; } }) });
  const tiles = [tile("clock"), tile("system")];
  owner.refreshWidgetGalleryPlacement({ querySelectorAll: () => tiles });
  assert.equal(tiles[0].dataset.onDesktop, "true");
  assert.equal(labels.clock, "⟦Add another⟧");
  assert.equal(tiles[1].dataset.onDesktop, "false");
  assert.equal(labels.system, "⟦Add⟧");
});

test("the starter clock sits clear of the top panel", () => {
  const prior = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  try {
    const o = { getDesktopWorkArea: () => ({ left: 0, top: 50, right: 1814, bottom: 1020 }), normalizeLayout: proto.normalizeLayout };
    const layout = proto.loadLayout.call(o, { ignoreCache: true });
    const clock = layout.widgets.find(w => w.id === "starter-clock"), search = layout.widgets.find(w => w.id === "starter-search");
    assert.equal(clock.y, 90);
    assert.ok(search.y >= clock.y + clock.h + 16);
  } finally { globalThis.localStorage = prior; }
});
