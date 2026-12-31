// Every popup of a panel opens next to the applet that was clicked, on that monitor and inside its visible area:
// a panel at each edge, the monitor left, right, above or below another, scales 1, 1.25 and 2, both reading
// directions, a panel that hides, and several panels. Checked with the popup's rectangle against the applet's
// and the monitor's edges, through the panel's and the overlay's own code.
import test from "node:test";
import assert from "node:assert/strict";
import { OsDesktopPanel } from "../src/client/components/panel/OsDesktopPanel.js";
import { OsSystemOverlay, PANEL_POPUPS } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";
import { panelLayout, popupPlacement, regionAnchor } from "../src/client/PanelGeometry.js";

const SIZES = { launcher: [540, 600], quick: [360, 470], calendar: [720, 520], tasks: [420, 480], cloudsync: [420, 480], systemmonitor: [480, 600], agent: [380, 560] };
const ARRANGEMENTS = { left: { x: -1366, y: 0 }, right: { x: 1536, y: 200 }, above: { x: 100, y: -1080 }, below: { x: 0, y: 864 } };
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

function withPage({ width, height, screen, rtl = false, dataset = {} }, run) {
  const prior = { window: globalThis.window, document: globalThis.document };
  globalThis.window = { innerWidth: width, innerHeight: height, devicePixelRatio: 1, screen };
  globalThis.document = { documentElement: { dir: rtl ? "rtl" : "ltr", dataset } };
  try { return run(); } finally { Object.assign(globalThis, prior); }
}

/** A page's style object: what was set, as numbers. */
function box(width, height) {
  const style = { setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; } };
  return { style, offsetWidth: width, offsetHeight: height };
}

/** The monitor, its panels, and the anchor the panel's page sends for an applet at `at` (0..1) of the panel. */
function clicked({ monitor, panels, id, at, k, rtl }) {
  const { panels: rects, area } = panelLayout(panels, monitor);
  const rect = rects.get(id);
  const side = rect.edge === "left" || rect.edge === "right";
  const length = side ? rect.height : rect.width;
  const start = Math.min(length - 40, Math.max(0, at * length - 20));
  // A little animation across the panel must not matter: the applet's box is a few pixels off.
  const applet = side ? { x: 3, y: start * k, width: 34 * k, height: 40 * k } : { x: start * k, y: 3, width: 40 * k, height: 34 * k };
  const page = { width: rect.width * k, height: rect.height * k, screen: { width: monitor.width, height: monitor.height }, rtl };
  const panel = Object.create(OsDesktopPanel.prototype);
  Object.assign(panel, { panelId: id, rawSettings: {}, panelContext: { position: rect.edge, thickness: 48 }, panelSettings: {}, applets: new Map() });
  Object.defineProperty(panel, "outputRect", { value: () => rect });
  for (const applet_ of ["launcher", "quicksettings", "clock", "taskrunner", "cloudsync", "systemmonitor", "agenttrigger"]) {
    panel.applets.set(applet_, { element: { isConnected: true, getBoundingClientRect: () => applet } });
  }
  const span = side ? { x: rect.x, y: rect.y + start, width: rect.width, height: 40 } : { x: rect.x + start, y: rect.y, width: 40, height: rect.height };
  return { rect, area, span, side, open: key => withPage(page, () => panel.popupAnchor(key)), point: () => withPage(page, () => panel.anchorFor({ x: applet.x + 20 * k, y: applet.y + 20 * k })) };
}

/** What the overlay's page draws for a request, in logical pixels on the monitor. */
function shown({ monitor, panels, k, rtl, key, request, dataset, grow, resized }) {
  const { area } = panelLayout(panels, monitor);
  const overlay = Object.create(OsSystemOverlay.prototype);
  let [w, h] = SIZES[key] || [220, 300];
  const page = { width: area.width * k, height: area.height * k, screen: { width: monitor.width, height: monitor.height }, rtl, dataset };
  return withPage(page, () => {
    const container = box(w, h);
    Object.assign(overlay, {
      containers: { [key]: container }, activeOverlay: key, panelSettings: { panels }, activeSourceEdge: request?.props?.sourceEdge || null,
      activeSourceRegion: request?.props?.sourceRegion || null, activeSourcePanelId: request?.props?.sourcePanelId || null,
      activeTransient: { component: key, resolvedAnchor: request?.anchor, source: request?.source },
      _compositorTarget: { logicalWidth: monitor.width, logicalHeight: monitor.height, workarea: area }
    });
    overlay.placePopup(key);
    if (grow) {
      [w, h] = grow;
      Object.assign(container, { offsetWidth: w, offsetHeight: h });
      resized();
    }
    const px = name => (container.style[name] === "auto" ? null : Number.parseFloat(container.style[name]));
    const width = Math.min(w, px("max-width")), height = Math.min(h, px("max-height"));
    const x = px("left") ?? page.width - px("right") - width;
    const y = px("top") ?? page.height - px("bottom") - height;
    return { x: area.x + x / k, y: area.y + y / k, width: width / k, height: height / k };
  });
}

const near = (a, b, what) => assert.ok(Math.abs(a - b) <= 2, `${what}: ${a}, expected ${b}`);

/** Next to the panel, over the applet unless the monitor's side is in the way, and inside the monitor. */
function check(popup, { monitor, area, rect, span, side, k = 1 }, what) {
  assert.ok(popup.x >= -0.01 && popup.y >= -0.01 && popup.x + popup.width <= monitor.width + 0.01 && popup.y + popup.height <= monitor.height + 0.01, `${what}: inside the monitor ${JSON.stringify(popup)}`);
  assert.ok(!overlaps(popup, rect), `${what}: clear of the panel ${JSON.stringify(popup)}`);
  const gap = { top: popup.y - (rect.y + rect.height), bottom: rect.y - (popup.y + popup.height), left: popup.x - (rect.x + rect.width), right: rect.x - (popup.x + popup.width) }[rect.edge];
  near(gap, 4 / k, `${what}: beside the panel`);
  const [start, size, from, extent] = side ? [popup.y, popup.height, span.y, span.height] : [popup.x, popup.width, span.x, span.width];
  const [low, high] = side ? [area.y, area.y + area.height] : [area.x, area.x + area.width];
  const centre = from + extent / 2;
  const centred = Math.abs(start + size / 2 - centre) <= 2;
  assert.ok(centred || Math.abs(start - low - 8 / k) <= 2 || Math.abs(high - (start + size) - 8 / k) <= 2, `${what}: over its applet (${start}..${start + size}, applet at ${centre})`);
}

for (const [where, at] of Object.entries(ARRANGEMENTS)) {
  test(`the panel's monitor ${where} of another: every popup beside its applet`, () => {
    let checked = 0;
    for (const scale of [1, 1.25, 2]) for (const rtl of [false, true]) for (const k of [1, 1.181]) for (const autoHide of [false, true]) {
      const monitor = { ...at, width: Math.round(1920 / scale), height: Math.round(1080 / scale) };
      for (const position of ["top", "bottom", "left", "right"]) for (const along of [0, 0.3, 0.5, 0.8, 1]) {
        const panels = [{ id: "p", position, height: 48, autoHide, layout: {} }];
        const click = clicked({ monitor, panels, id: "p", at: along, k, rtl });
        for (const key of PANEL_POPUPS) {
          const request = { ...click.open(key), props: { sourcePanelId: "p", sourceEdge: position } };
          assert.equal(request.source.coordinateSpace, "output");
          check(shown({ monitor, panels, k, rtl, key, request }), { monitor, ...click, k }, `${key}, ${position}${autoHide ? " (hides)" : ""}, scale ${scale}, k ${k}, ${rtl ? "rtl" : "ltr"}, at ${along}`);
          checked += 1;
        }
      }
    }
    assert.equal(checked, 3 * 2 * 2 * 2 * 4 * 5 * PANEL_POPUPS.length);
  });
}

test("Quick Settings that grows when the account link is down is put beside its applet again, on every edge", () => {
  const monitor = { x: 0, y: 0, width: 1366, height: 768 };
  const prior = globalThis.ResizeObserver;
  try {
    for (const position of ["top", "bottom", "left", "right"]) for (const along of [0, 0.5, 1]) {
      const panels = [{ id: "p", position, height: 48, layout: {} }];
      const click = clicked({ monitor, panels, id: "p", at: along, k: 1, rtl: false });
      const request = { ...click.open("quick"), props: { sourcePanelId: "p", sourceEdge: position } };
      let resized = null;
      globalThis.ResizeObserver = class { constructor(run) { resized = run; } observe() {} disconnect() {} };
      const view = shown({ monitor, panels, k: 1, rtl: false, key: "quick", request, grow: [360, 640], resized: () => resized() });
      check(view, { monitor, ...click }, `${position}, at ${along}`);
      assert.equal(view.height, 640, "all of it is shown");
    }
  } finally { globalThis.ResizeObserver = prior; }
});

test("with several panels each popup opens beside the panel that was clicked", () => {
  const monitor = { x: -1536, y: 0, width: 1536, height: 864 };
  const panels = [{ id: "bar", position: "top", height: 32, layout: {} }, { id: "side", position: "left", height: 64, layout: {} }, { id: "dock", position: "bottom", height: 60, autoHide: true, layout: {} }];
  // The side panel begins below the top one, and the hidden dock lies in what both leave.
  assert.deepEqual(panelLayout(panels, monitor).panels.get("side"), { x: 0, y: 32, width: 64, height: 832, edge: "left", autoHide: false });
  assert.deepEqual(panelLayout(panels, monitor).panels.get("dock"), { x: 64, y: 804, width: 1472, height: 60, edge: "bottom", autoHide: true });
  for (const { id, position } of panels) for (const along of [0, 0.5, 1]) {
    const click = clicked({ monitor, panels, id, at: along, k: 1.181 });
    for (const key of PANEL_POPUPS) {
      check(shown({ monitor, panels, k: 1.181, key, request: { ...click.open(key), props: { sourcePanelId: id, sourceEdge: position } } }), { monitor, ...click, k: 1.181 }, `${key} from ${id} at ${along}`);
    }
  }
});

test("opened from the keyboard it is at the part of the panel that holds its applet, mirrored in right-to-left text", () => {
  const monitor = { width: 1536, height: 864 };
  const layout = { left: ["launcher"], center: ["clock"], right: ["quicksettings"] };
  const at = (key, position, rtl) => shown({ monitor, panels: [{ id: "p", position, height: 48, layout }], k: 1, rtl, key });
  assert.equal(at("launcher", "top", false).x, 8);
  assert.equal(at("launcher", "top", true).x, 1536 - 8 - 540);
  assert.equal(at("quick", "bottom", false).x, 1536 - 8 - 360);
  assert.equal(at("calendar", "bottom", false).x, (1536 - 720) / 2);
  assert.deepEqual([at("launcher", "right", true).y, at("launcher", "right", false).y], [8, 8], "a side panel's areas run from the top in every language");
  assert.equal(at("launcher", "left", true).x, 48 + 4, "beside a left panel, also in right-to-left text");
});

test("a monitor that shows no panel: the popup is at its edge, with no room left for one", () => {
  const overlay = Object.create(OsSystemOverlay.prototype);
  const container = box(...SIZES.launcher);
  withPage({ width: 1366, height: 768, screen: { width: 1366, height: 768 } }, () => {
    Object.assign(overlay, {
      containers: { launcher: container }, activeOverlay: "launcher", panelSettings: { panels: [{ id: "p", position: "bottom", height: 48, layout: { left: ["launcher"] } }] },
      activeTransient: { component: "launcher", source: {} }, _compositorTarget: { logicalWidth: 1366, logicalHeight: 768, workarea: { x: 0, y: 0, width: 1366, height: 768 } }
    });
    overlay.placePopup();
  });
  assert.equal(container.style.bottom, "4px");
  assert.equal(container.style.top, "auto");
});

test("a style that centres the launcher on the screen keeps it there; a full-screen one is not placed", () => {
  const monitor = { width: 1536, height: 864 }, panels = [{ id: "p", position: "bottom", height: 48, layout: { center: ["launcher"] } }];
  const click = clicked({ monitor, panels, id: "p", at: 0.4, k: 1 });
  const request = { ...click.open("launcher"), props: { sourceEdge: "bottom" } };
  assert.equal(shown({ monitor, panels, k: 1, key: "launcher", request, dataset: { launcher: "menu", launcherAlign: "center" } }).x, (1536 - 540) / 2);
  const overlay = Object.create(OsSystemOverlay.prototype), container = box(1536, 816);
  container.style.setProperty("top", "4px");
  withPage({ width: 1536, height: 816, screen: monitor, dataset: { launcher: "fullscreen-grid" } }, () => { Object.assign(overlay, { containers: { launcher: container } }); overlay.placePopup("launcher"); });
  assert.equal(container.style.top, undefined);
});

test("a panel's context menu begins at the pointer, beside the panel, on every edge", () => {
  for (const position of ["top", "bottom", "left", "right"]) for (const at of [0.02, 0.5, 0.98]) for (const rtl of [false, true]) {
    const monitor = { width: 1366, height: 768 }, panels = [{ id: "p", position, height: 48, layout: {} }];
    const click = clicked({ monitor, panels, id: "p", at, k: 1, rtl });
    const { area } = panelLayout(panels, monitor);
    const anchor = click.point();
    const view = { width: area.width, height: area.height };
    const place = popupPlacement({ anchor: { ...anchor, x: anchor.x - area.x, y: anchor.y - area.y }, edge: position, size: { width: 220, height: 300 }, view, gap: 10, align: "start", rtl });
    const x = area.x + (place.left ?? view.width - place.right - 220), y = area.y + (place.top ?? view.height - place.bottom - 300);
    assert.ok(x >= 0 && y >= 0 && x + 220 <= monitor.width && y + 300 <= monitor.height, `${position} ${at}: inside the monitor`);
    assert.ok(!overlaps({ x, y, width: 220, height: 300 }, click.rect), `${position} ${at}: clear of the panel`);
    const [from, size, pointer] = click.side ? [y, 300, anchor.y] : [x, 220, anchor.x];
    assert.ok(pointer >= from - 40 && pointer <= from + size + 40, `${position} ${at}: at the pointer`);
  }
  assert.equal(typeof OsContextMenu, "function");
});

test("a panel's page knows where it is on its monitor from the saved panels", () => {
  withPage({ width: 64, height: 832, screen: { width: 1536, height: 864 } }, () => {
    const panel = Object.create(OsDesktopPanel.prototype);
    Object.assign(panel, { panelId: "side", panelContext: { position: "left", thickness: 64 }, panelSettings: {}, rawSettings: { presetMode: "custom", panels: [{ id: "bar", position: "top", height: 32 }, { id: "side", position: "left", height: 64 }] } });
    panel.resolveSpecificPanelSettings(panel.rawSettings);
    assert.deepEqual(panel.outputRect(), { x: 0, y: 32, width: 64, height: 832, edge: "left", autoHide: false });
    assert.deepEqual(panel.anchorFor({ x: 10, y: 100, width: 40, height: 40 }), { x: 0, y: 132, width: 64, height: 40 });
  });
});

test("an area of a panel", () => {
  const panel = { x: 0, y: 32, width: 64, height: 832, edge: "left" };
  assert.deepEqual(regionAnchor("center", panel), { x: 0, y: 448, width: 64, height: 0 });
  assert.deepEqual(regionAnchor("right", { ...panel, x: 100, y: 0, width: 800, height: 40, edge: "top" }, { rtl: true }), { x: 100, y: 0, width: 0, height: 40 });
});
