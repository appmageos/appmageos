// Workspace overview polish (screenshot 2026-12-16, 0.3): one focus look on the search pill, an opaque
// backdrop, framed thumbnails each with its name, a "New workspace" tile, no half-cut neighbour at the screen's
// edge, and a calm "No windows" under an empty workspace. Rendering is checked on the markup the component writes
// (no DOM needed) and on the geometry the live pictures are placed at.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsWorkspaceOverview } from "../src/client/components/overlays/OsWorkspaceOverview.js";
import { stageLayout, fullyVisible, canAddWorkspace, MAX_WORKSPACE_COLUMNS } from "../src/client/components/overlays/WorkspaceOverviewLayout.js";

globalThis.window ??= globalThis;
const SOURCE = await readFile(new URL("../src/client/components/overlays/OsWorkspaceOverview.js", import.meta.url), "utf8");
const CSS = SOURCE.slice(SOURCE.indexOf("style.textContent"));
const OUTPUT = { logicalWidth: 1920, logicalHeight: 1080, output: "Virtual-1", mirrorModes: ["windowsOnly", "desktop"] };
const ws = (x, current, windows = [], extra = {}) => ({ workspaceX: x, workspaceY: 0, gridWidth: 2, gridHeight: 1, current, ...OUTPUT, windows, ...extra });
const win = (id, x = 100, y = 100) => ({ id, x, y, width: 800, height: 600, title: `Window ${id} - AppMageOS - org.appmage.App${id}` });

function overview(fields = {}) {
  const calls = [];
  const element = {
    innerHTML: "", classList: { contains: name => name === "shown" },
    querySelectorAll: () => [], querySelector: () => null, contains: () => false
  };
  const view = Object.assign(Object.create(OsWorkspaceOverview.prototype), {
    targets: [ws(0, true, [win(1)]), ws(1, false)], layout: {}, apps: new Map(), query: "", selected: -1, mirrorIds: new Set(),
    _mirrorToken: 0, _openToken: 0, _switchToken: 0, workspaceNames: [],
    log: { debug() {}, warn() {}, info() {} }, t: (s, p = {}) => s.replace(/\{(\w+)\}/gu, (_, k) => p[k]),
    rpc: async (method, input) => { calls.push({ method, input }); return { success: true }; },
    readViewportGeometry: () => ({ insets: { top: 48, left: 0, right: 0, bottom: 0 } }),
    element
  }, fields);
  return { view, calls, element };
}

function render(view, width = 1920, height = 1032) {
  globalThis.innerWidth = width;
  globalThis.innerHeight = height;
  view.renderOverview({ mirrors: false });
  return view.element.innerHTML;
}

/** The CSS declarations of the rule whose selector list is exactly @selector. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return CSS.match(new RegExp(`(?:^|[}\\s])${escaped}\\{([^}]*)\\}`, "u"))?.[1] || "";
}

test("1. the search pill is the only focus look: the field inside draws no ring, the pill highlights while typing", () => {
  // framework-base.css rings every text field on :focus-visible at the specificity of one pseudo-class; a plain
  // `.wo-search-input { outline: none }` only tied with it, so the field showed a square ring inside the pill.
  const field = rule(".wo-search-input:focus,.wo-search-input:focus-visible");
  assert.match(field, /outline:none/u, "the field's own focus states draw no outline");
  assert.match(field, /box-shadow:none/u);
  assert.match(rule(".wo-search:focus-within"), /border-color:var\(--wo-accent\)/u, "the pill shows focus with the accent");
  assert.doesNotMatch(CSS, /\.wo-search:focus-within[^{]*\{[^}]*outline/u, "the pill highlights by its border, not a second ring");
});

test("2. the backdrop is opaque and from the theme's tokens: the desktop never shows behind the thumbnails", () => {
  const backdrop = rule(".os-workspace-overview");
  const background = backdrop.match(/background:([^;]*)/u)?.[1] || "";
  assert.ok(background, "a background is set");
  // The last layer of the background decides what shows through; it is the scrim colour, which is opaque.
  assert.match(background, /,var\(--os-scrim-color,#000\)$/u, "the bottom layer is the opaque scrim colour");
  assert.doesNotMatch(background, /94%,transparent\)$/u, "not the old 94 % see-through scrim");
});

test("2. thumbnails are larger, framed, rounded, shadowed and evenly spaced", () => {
  const geo = stageLayout({ width: 1920, height: 1032, aspect: 16 / 9, count: 3, currentIndex: 0 });
  assert.ok(geo.thumbs[0].height >= 120, `taller than before (was at most 96): ${geo.thumbs[0].height}`);
  const gaps = geo.thumbs.slice(1).map((t, i) => t.x - (geo.thumbs[i].x + geo.thumbs[i].width));
  assert.ok(gaps.every(g => g === gaps[0]), "one gap between all of them");
  const thumb = rule(".wo-thumb,.wo-new");
  assert.match(thumb, /border:1px solid color-mix\(in srgb,var\(--os-on-color, #fff\) 22%,transparent\)/u, "a subtle light border");
  assert.match(thumb, /border-radius:var\(--os-radius-lg, 10px\)/u);
  assert.match(thumb, /box-shadow:var\(--os-shadow-lg, 0 8px 22px/u);
  // Many workspaces still fit across the page, with the "New workspace" tile.
  const many = stageLayout({ width: 1366, height: 720, aspect: 16 / 9, count: 8, currentIndex: 0, addTile: true });
  const last = many.add;
  assert.ok(many.thumbs[0].x >= 0 && last.x + last.width <= 1366, "the strip fits the page at 1366 wide");
});

test("3. every workspace shows its name, the first one included; the current one has the accent and aria-current", () => {
  const { view } = overview({ workspaceNames: ["Workspace 1", "Mail"] });
  const html = render(view);
  const thumbs = html.match(/<button type="button" class="wo-thumb[^]*?<\/button>/gu);
  assert.equal(thumbs.length, 2);
  assert.match(thumbs[0], /class="wo-thumb current"/u);
  assert.match(thumbs[0], /aria-current="true"/u);
  assert.match(thumbs[0], /class="wo-thumb-label"><span data-i18n-skip>Workspace 1<\/span>/u, "the default name, translated");
  assert.match(thumbs[1], /aria-current="false"/u);
  assert.match(thumbs[1], /<span data-i18n-skip>Mail<\/span>/u, "the name from Workspace Settings");
  assert.match(rule(".wo-thumb.current"), /background:var\(--wo-accent\)/u, "the current frame is filled with the accent");
  assert.match(rule(".wo-thumb.current .wo-thumb-label span"), /background:var\(--wo-accent\)/u);
  // Desktop 1's number used to sit inside the picture, under the live picture the compositor draws on top.
  assert.match(rule(".wo-thumb-label"), /inset-block-start:calc\(100% \+ 6px\)/u, "the name is under the frame, not on the picture");
});

test("3. the live picture covers only the picture, inside the frame, so the frame and name stay visible", () => {
  const { view } = overview();
  render(view);
  const html = view.element.innerHTML;
  const geoThumb = view.scene.geo.thumbs[0];
  const button = html.match(/class="wo-thumb current"[^>]*style="left:(\d+)px;top:(\d+)px;width:(\d+)px;height:(\d+)px"/u).slice(1).map(Number);
  assert.ok(button[0] < geoThumb.x && button[1] < geoThumb.y, "the frame starts outside the picture");
  assert.ok(button[0] + button[2] > geoThumb.x + geoThumb.width && button[1] + button[3] > geoThumb.y + geoThumb.height, "and ends outside it");
  const mirror = view.wantedMirrors().find(m => m.id === "overview:thumb:0:");
  assert.deepEqual(mirror.rect, { x: geoThumb.x, y: geoThumb.y + 48, width: geoThumb.width, height: geoThumb.height });
});

test("4. a \"New workspace\" tile ends the strip and adds one through the shared workspace-grid action", async () => {
  const { view, calls } = overview();
  const html = render(view);
  assert.match(html, /<button type="button" class="wo-new"[^]*New workspace/u);
  assert.ok(html.indexOf("class=\"wo-new\"") > html.lastIndexOf("<button type=\"button\" class=\"wo-thumb"), "after the last workspace");
  const after = { targets: [ws(0, true, [win(1)], { gridWidth: 3 }), ws(1, false, [], { gridWidth: 3 }), ws(2, false, [], { gridWidth: 3 })], sequence: 9 };
  view.rpc = async (method, input) => {
    calls.push({ method, input });
    if (method === "DesktopWindowRpc.getWorkspaceState") return after;
    return { success: true };
  };
  view.showMirrors = () => {};
  view.relayout = () => {};
  assert.equal(await view.onClick({ target: { closest: sel => (sel === ".wo-new" ? {} : null) } }), true);
  assert.deepEqual(calls.find(c => c.method === "DesktopWindowRpc.configureWorkspaceGrid")?.input, { add: 1 });
  const go = calls.find(c => c.method === "DesktopWindowRpc.setWorkspace");
  assert.deepEqual([go?.input.x, go?.input.y], [2, 0], "then goes to the new workspace");
});

test("4. no tile at the most workspaces the grid takes", () => {
  const full = Array.from({ length: MAX_WORKSPACE_COLUMNS }, (_, i) => ws(i, i === 0, [], { gridWidth: MAX_WORKSPACE_COLUMNS }));
  assert.equal(canAddWorkspace(full), false);
  assert.equal(canAddWorkspace(full.slice(0, 2).map(t => ({ ...t, gridWidth: 2 }))), true);
  const { view } = overview({ targets: full });
  assert.doesNotMatch(render(view), /class="wo-new"/u);
});

test("4. adding a workspace that fails says so, translated, and stays put", async () => {
  const hint = { textContent: "" };
  const { view, element } = overview();
  render(view);
  element.querySelector = sel => (sel === ".wo-hint" ? hint : null);
  view.rpc = async () => { throw new Error("compositor gone"); };
  assert.equal(await view.addWorkspace(), false);
  assert.equal(hint.textContent, "Could not add a workspace");
});

test("5. no half-cut neighbour: at every size the current workspace is whole and its neighbours are off the page", () => {
  for (const [width, height] of [[1920, 1032], [1366, 720], [2560, 1392], [1280, 752]]) {
    const geo = stageLayout({ width, height, aspect: 16 / 9, count: 3, currentIndex: 1, addTile: true });
    assert.ok(fullyVisible(geo.current, width, height), `${width}x${height}: current whole`);
    for (const card of geo.cards.filter(c => c.offset !== 0)) {
      assert.ok(card.x + card.width <= 0 || card.x >= width, `${width}x${height}: neighbour ${card.offset} not on the page`);
    }
    for (const arrow of [geo.prev, geo.next]) {
      assert.ok(arrow && fullyVisible(arrow, width, height), `${width}x${height}: previous/next buttons fully on screen`);
      assert.ok(arrow.x + arrow.width <= geo.current.x || arrow.x >= geo.current.x + geo.current.width, "beside the card, not over it");
    }
    assert.ok(geo.caption.y + geo.caption.height <= height, "the caption line fits under the card");
  }
  const first = stageLayout({ width: 1920, height: 1032, aspect: 16 / 9, count: 2, currentIndex: 0 });
  assert.equal(first.prev, null, "no previous button on the first workspace");
  assert.ok(first.next);
});

test("5. the previous/next buttons switch workspace, by click and by Enter", async () => {
  const { view } = overview();
  const html = render(view);
  assert.match(html, /class="wo-nav" data-dir="1" aria-label="Next workspace"/u);
  assert.doesNotMatch(html, /data-dir="-1"/u, "nothing before the first workspace");
  const went = [];
  view.switchWorkspace = async index => { went.push(index); };
  const nav = { dataset: { dir: "1" }, classList: { contains: () => false }, closest: sel => (sel.split(",").some(s => s.trim() === ".wo-nav") ? nav : null) };
  await view.onClick({ target: nav });
  view.onKeyDown({ key: "Enter", preventDefault() {}, target: nav });
  await Promise.resolve();
  assert.deepEqual(went, [1, 1]);
});

test("6. an empty workspace says \"No windows\" under its picture; one with windows does not", () => {
  const { view } = overview({ targets: [ws(0, false, [win(1)]), ws(1, true)] });
  const empty = render(view);
  assert.match(empty, /<div class="wo-caption" style="[^"]*">No windows<\/div>/u);
  const caption = view.scene.geo.caption;
  assert.ok(caption.y >= view.scene.geo.current.y + view.scene.geo.current.height, "under the card the desktop picture covers");
  view.targets = [ws(0, true, [win(1)]), ws(1, false)];
  assert.doesNotMatch(render(view), /wo-caption/u);
});

test("6. the new strings are in all five dictionaries", async () => {
  for (const lang of ["en", "es", "ar", "hi", "ta"]) {
    const dict = JSON.parse(await readFile(new URL(`../../system-ui-server/src/client/i18n/${lang}.json`, import.meta.url), "utf8"));
    for (const key of ["New workspace", "No windows", "Could not add a workspace", "Workspace {n}", "Previous workspace", "Next workspace"]) {
      assert.ok(dict[key], `${lang}: ${key}`);
    }
  }
});

test("keyboard: Enter on a thumbnail reached with Tab goes to that workspace instead of closing the overview", async () => {
  const { view } = overview();
  render(view);
  const went = [];
  view.switchWorkspace = async index => { went.push(index); };
  let closed = false;
  view.close = () => { closed = true; };
  const thumb = { dataset: { index: "1" }, classList: { contains: () => false }, closest: sel => (sel.split(",").some(s => s.trim() === ".wo-thumb") ? thumb : null) };
  view.onKeyDown({ key: "Enter", preventDefault() {}, target: thumb });
  await Promise.resolve();
  assert.deepEqual(went, [1]);
  assert.equal(closed, false);
});
