// 2026-12-16 at 125% on the default VM: the system overlay's CSS pixel is 0.847 logical px (devicePixelRatio 1.693,
// innerWidth 1814 on a 1536-logical output). Every compositor mirror placed from that page (the workspace
// overview's thumbnails and window pictures, the dock's window preview) was sent in CSS pixels, drawn as logical
// pixels: 1.18x too large and pushed down and right, out of its frame (screenshot 23-36-20 and 23-37-33).
// And the overview's thumbnails, "New workspace" and search sat under the full-page stage, so a click on them
// landed on the stage and closed the overview.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mirrorRect, cssPerLogicalOf } from "../src/client/components/overlays/PreviewMirrorRect.js";
import { OsWorkspaceOverview } from "../src/client/components/overlays/OsWorkspaceOverview.js";
import { OsWindowPreview } from "../src/client/components/overlays/OsWindowPreview.js";

globalThis.window ??= globalThis;
const K = 1814 / 1536; // CSS px per logical px, as measured live
const ORIGIN = { x: 0, y: 48 };
const inside = (rect, box, origin, k, label) => {
  assert.ok(rect.x >= origin.x + box.x / k - 1e-6, `${label}: left edge inside its box`);
  assert.ok(rect.y >= origin.y + box.y / k - 1e-6, `${label}: top edge inside its box`);
  assert.ok(rect.x + rect.width <= origin.x + (box.x + box.width) / k + 1e-6, `${label}: right edge inside its box`);
  assert.ok(rect.y + rect.height <= origin.y + (box.y + box.height) / k + 1e-6, `${label}: bottom edge inside its box`);
  assert.ok(rect.width >= box.width / k - 2 && rect.height >= box.height / k - 2, `${label}: fills its box`);
};

test("a page box becomes logical pixels, rounded inwards", () => {
  assert.deepEqual(mirrorRect({ x: 546, y: 100, width: 230, height: 133 }, ORIGIN, K), { x: 463, y: 133, width: 194, height: 112 });
  assert.deepEqual(mirrorRect({ left: 10, top: 20, width: 100, height: 50 }, { x: 5, y: 7 }, 1), { x: 15, y: 27, width: 100, height: 50 });
  assert.equal(cssPerLogicalOf(null), 1);
  assert.equal(cssPerLogicalOf({ cssPerLogical: 0 }), 1);
  assert.equal(cssPerLogicalOf({ cssPerLogical: K }), K);
});

const OUTPUT = { logicalWidth: 1536, logicalHeight: 864, workarea: { x: 0, y: 48, width: 1536, height: 816 }, mirrorModes: ["windowsOnly", "desktop"], output: "Virtual-1" };
const win = (id, x, y, width, height) => ({ id, x, y, width, height, title: `Window ${id}`, appId: `org.appmage.App${id}` });

test("the workspace overview places every mirror inside its box on a page whose CSS pixel is not a logical pixel", () => {
  const view = Object.assign(Object.create(OsWorkspaceOverview.prototype), {
    targets: [
      { workspaceX: 0, workspaceY: 0, current: true, ...OUTPUT, windows: [win(11, 0, 0, 1200, 800), win(12, 300, 200, 800, 500)] },
      { workspaceX: 1, workspaceY: 0, current: false, ...OUTPUT, windows: [] }
    ],
    layout: {}, apps: new Map(), query: "", selected: -1, mirrorIds: new Set(),
    log: { debug() {}, warn() {} }, t: s => s,
    readViewportGeometry: () => ({ insets: { top: 48, left: 0, right: 0, bottom: 0 } }),
    readViewportScale: () => ({ devicePixelRatio: 1.693, cssPerLogical: K })
  });
  view.scene = view.computeScene(1814, 963);
  const wanted = view.wantedMirrors();
  const geo = view.scene.geo;
  for (const mirror of wanted) {
    const box = mirror.viewId !== undefined
      ? view.windows.find(item => item.viewId === mirror.viewId).slot
      : /thumb/u.test(mirror.id) ? geo.thumbs[Number(mirror.id.split(":")[2])] : geo.cards[Number(mirror.id.split(":")[2])];
    inside(mirror.rect, box, ORIGIN, K, mirror.id);
  }
  assert.ok(wanted.some(m => m.viewId === 11) && wanted.some(m => /thumb/u.test(m.id)), "windows and thumbnails are pictured");
});

test("the dock's window preview places its mirror inside its tile on such a page", async () => {
  const calls = [];
  const box = { left: 1074, top: 120, width: 300, height: 190 };
  const slot = { getBoundingClientRect: () => box, classList: { add() {} } };
  const preview = Object.assign(Object.create(OsWindowPreview.prototype), {
    request: { requestId: "r1", generation: 1, props: {} }, windows: [{ appId: "org.appmage.Installer", title: "Install AppMageOS" }],
    mirrorToken: 0, log: { debug() {}, warn() {} }, clearMirrors() {},
    readViewportGeometry: () => ({ insets: { top: 48, left: 0, right: 0, bottom: 0 } }),
    readViewportScale: () => ({ devicePixelRatio: 1.693, cssPerLogical: K }),
    element: { querySelectorAll: () => [{ dataset: { index: 0 }, querySelector: () => slot }] },
    rpc: async (method, input) => { calls.push({ method, input }); return { success: true }; }
  });
  await preview.showMirrors();
  const mirror = calls.find(c => c.method === "DesktopWindowRpc.setPreviewMirror");
  inside(mirror.input.rect, { x: box.left, y: box.top, width: box.width, height: box.height }, ORIGIN, K, "window preview");
});

test("the system overlay gives both mirror-placing overlays its CSS pixel size", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /\["window_preview", "workspaces"(, "[a-z_]+")*\]\.includes\(key\) \? \{ readViewportScale: \(\) => this\.computeViewportScale\(\) \}/u);
});

test("the overview's search, thumbnails and New workspace are above the full-page stage", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsWorkspaceOverview.js", import.meta.url), "utf8");
  // The stage is a later, full-page positioned sibling: without a z-index these are under it for clicks and drops.
  assert.match(source, /\.wo-stage\{position:absolute;inset:0\}/u);
  assert.match(source, /\.wo-search\{position:absolute;z-index:1;/u);
  assert.match(source, /\.wo-thumb,\.wo-new\{position:absolute;z-index:1;/u);
  assert.ok(source.indexOf('class="wo-thumbs"') < source.indexOf('class="wo-stage"'), "the strip comes before the stage in the page");
});

test("a workspace with no picture yet is not a warning", async () => {
  const levels = [];
  const view = Object.assign(Object.create(OsWorkspaceOverview.prototype), {
    element: { isConnected: true, classList: { contains: () => true }, querySelector: () => null },
    mirrorIds: new Set(), _mirrorToken: 0,
    log: { debug: () => levels.push("debug"), warn: () => levels.push("warn") },
    wantedMirrors: () => [{ id: "overview:thumb-desk:1:", workspace: { x: 1, y: 0 }, desktop: true, rect: { x: 0, y: 0, width: 10, height: 10 } }],
    rpc: async () => { throw new Error("no picture of that desktop yet"); }
  });
  await view.showMirrors();
  assert.deepEqual(levels, ["debug"]);
});
