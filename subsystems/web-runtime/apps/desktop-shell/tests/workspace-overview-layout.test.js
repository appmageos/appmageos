// The workspace overview after GNOME's Activities. Live pictures are compositor mirrors placed at
// output-local coordinates above the overlay's page, so their rectangles are computed here, without a DOM, and
// checked. (Screenshot 2026-12-16: every picture sat a panel height above its card, over the heading, with
// an empty strip at the bottom; both cards showed the current workspace's widgets.)
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsWorkspaceOverview } from "../src/client/components/overlays/OsWorkspaceOverview.js";
import { spreadWindows, stageLayout, windowLocalRect, cleanWindowTitle, windowAppId, windowLabel, fullyVisible, withCurrent, oneOutputTargets } from "../src/client/components/overlays/WorkspaceOverviewLayout.js";

globalThis.window ??= globalThis;
const OUTPUT = { logicalWidth: 1536, logicalHeight: 864 };
const WORKAREA = { workarea: { x: 0, y: 48, width: 1536, height: 816 }, mirrorModes: ["windowsOnly", "desktop"] };
const twoWorkspaces = (windows0 = [], windows1 = []) => [
  { workspaceX: 0, workspaceY: 0, current: true, output: "Virtual-1", ...OUTPUT, ...WORKAREA, windows: windows0 },
  { workspaceX: 1, workspaceY: 0, current: false, output: "Virtual-1", ...OUTPUT, ...WORKAREA, windows: windows1 }
];
const win = (id, x, y, width, height, title = `Window ${id} - AppMageOS - org.appmage.App${id}`) => ({ id, x, y, width, height, title, appId: "com.appmage.shell.desktop" });

function overview(fields = {}) {
  const calls = [];
  const view = Object.assign(Object.create(OsWorkspaceOverview.prototype), {
    targets: twoWorkspaces(), layout: {}, apps: new Map(), query: "", selected: -1, mirrorIds: new Set(), _mirrorToken: 0, _openToken: 0, _switchToken: 0,
    log: { debug() {}, warn() {} }, t: (s, p = {}) => s.replace(/\{(\w+)\}/gu, (_, k) => p[k]),
    rpc: async (method, input) => { calls.push({ method, input }); return { success: true }; },
    readViewportGeometry: () => ({ insets: { top: 48, left: 0, right: 0, bottom: 0 } }),
    element: null
  }, fields);
  return { view, calls };
}

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test("windows are spread so none overlap, each keeps its shape and stays inside its card", () => {
  const windows = [win(1, 0, 0, 1200, 800), win(2, 100, 50, 1200, 800), win(3, 300, 200, 600, 700), win(4, 900, 100, 500, 400), win(5, 50, 400, 800, 300)];
  const area = { width: 1100, height: 620 };
  const slots = spreadWindows(windows, area, { maxScale: 1100 / 1536 });
  assert.equal(slots.length, windows.length);
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    assert.ok(s.x >= 0 && s.y >= 0 && s.x + s.width <= area.width && s.y + s.height <= area.height, `slot ${i} inside the card`);
    assert.ok(Math.abs(s.width / s.height - windows[i].width / windows[i].height) < 0.03, `slot ${i} keeps its window's shape`);
    for (let j = i + 1; j < slots.length; j++) assert.ok(!overlaps(s, slots[j]), `slots ${i} and ${j} overlap`);
  }
});

test("a single small window is not blown up beyond the card's scale", () => {
  const [slot] = spreadWindows([win(1, 0, 0, 400, 300)], { width: 768, height: 432 }, { maxScale: 0.5 });
  assert.deepEqual([slot.width, slot.height], [200, 150]);
});

test("windows on another workspace are placed on their own workspace's area", () => {
  const current = { workspaceX: 0, workspaceY: 0 };
  const right = { workspaceX: 1, workspaceY: 0 };
  assert.deepEqual(windowLocalRect({ x: 1536 + 100, y: 40, width: 300, height: 200 }, right, current, { width: 1536, height: 864 }), { x: 100, y: 40, width: 300, height: 200 });
});

test("titles lose the shell's suffixes and the app id comes from the title marker", () => {
  assert.equal(cleanWindowTitle("Inbox | 1a2b - AppMageOS - org.appmage.Mail"), "Inbox");
  assert.equal(windowAppId({ title: "Inbox | 1a2b - AppMageOS - org.appmage.Mail", appId: "com.appmage.shell.desktop" }), "org.appmage.Mail");
  assert.equal(windowAppId({ title: "Terminal", appId: "foot" }), "foot");
});

test("a window titled only with its app id is labelled with the app's name (2026-12-16: \"org.appmage.Files\")", () => {
  const files = { title: "org.appmage.Files | shared-org.appmage.Files - AppMageOS - org.appmage.Files" };
  assert.equal(windowLabel(files, "Files"), "Files");
  assert.equal(windowLabel(files, ""), "org.appmage.Files", "no registry entry: the id is still better than nothing");
  assert.equal(windowLabel({ title: "Camera | shared-org.appmage.Camera - AppMageOS - org.appmage.Camera" }, "Camera"), "Camera");
  assert.equal(windowLabel({ title: "Inbox | 1a2b - AppMageOS - org.appmage.Mail" }, "Mail"), "Inbox", "a real title wins");
  assert.equal(windowLabel({ title: "", appId: "foot" }, "Terminal"), "Terminal");
  const { view } = overview({
    targets: twoWorkspaces([{ ...win(11, 100, 100, 800, 600), title: files.title }], []),
    apps: new Map([["org.appmage.Files", { id: "org.appmage.Files", name: "Files" }]])
  });
  view.scene = view.computeScene(1536, 816);
  assert.equal(view.windows[0].title, "Files");
});

test("the current workspace is large and centred with the output's shape; its neighbours wait wholly off the page", () => {
  const geo = stageLayout({ width: 1536, height: 816, aspect: 1536 / 864, count: 3, currentIndex: 1 });
  const c = geo.current;
  assert.ok(Math.abs(c.width / c.height - 1536 / 864) < 0.01, "the card has the output's shape");
  assert.ok(Math.abs(c.x + c.width / 2 - 768) <= 1, "centred");
  assert.ok(c.width >= 1536 * 0.5, "large");
  assert.ok(fullyVisible(c, 1536, 816));
  const [left, , right] = geo.cards;
  // The next workspace was cut in half by the screen's edge. It comes in only while swiping.
  assert.ok(left.x + left.width <= 0, "the previous workspace is wholly off the page");
  assert.ok(right.x >= 1536, "the next one is wholly off the page");
  assert.ok(geo.search.y + geo.search.height <= geo.thumbs[0].y && geo.thumbs[0].y + geo.thumbs[0].height <= c.y, "search, then workspaces, then the stage");
  assert.equal(geo.thumbs.length, 3);
});

test("every picture is placed in output coordinates: page rectangles shifted by the work area's origin", () => {
  const { view } = overview({ targets: twoWorkspaces([win(11, 100, 100, 800, 600)], [win(12, 1536 + 50, 60, 600, 400)]) });
  view.scene = view.computeScene(1536, 816);
  const wanted = view.wantedMirrors();
  const winMirror = wanted.find(m => m.viewId === 11);
  const slot = view.windows[0].slot;
  assert.deepEqual(winMirror.rect, { x: slot.x, y: slot.y + 48, width: slot.width, height: slot.height });
  const thumb = wanted.find(m => m.id === "overview:thumb:1:");
  const geoThumb = view.scene.geo.thumbs[1];
  assert.deepEqual(thumb.rect, { x: geoThumb.x, y: geoThumb.y + 48, width: geoThumb.width, height: geoThumb.height });
});

test("workspace pictures are windows only or that workspace's own desktop, never the live background over another workspace", () => {
  const { view } = overview({
    targets: twoWorkspaces([], [win(12, 1536 + 50, 60, 600, 400)]),
    layout: { widgets: [{ type: "clock", workspace: "0,0", x: 10, y: 10 }, { type: "notes", workspace: "1,0", x: 900, y: 500, title: "Groceries" }] }
  });
  view.scene = view.computeScene(1536, 816);
  for (const mirror of view.wantedMirrors().filter(m => m.workspace)) {
    assert.ok(Boolean(mirror.windowsOnly) !== Boolean(mirror.desktop), `${mirror.id}: exactly one of windowsOnly and desktop`);
  }
  const second = view.workspaceSketch(view.targets[1], { width: 1536, height: 864 });
  assert.match(second, /Groceries/u);
  assert.doesNotMatch(second, /Clock/u, "the second workspace does not show the first one's widgets");
});

test("a card that does not fit wholly in the page gets no picture (a mirror is never clipped)", () => {
  const { view } = overview({ targets: [...twoWorkspaces(), { workspaceX: 2, workspaceY: 0, current: false, output: "Virtual-1", ...OUTPUT, ...WORKAREA, windows: [] }] });
  view.targets[0].current = false;
  view.targets[1].current = true;
  view.scene = view.computeScene(1536, 816);
  assert.ok(!view.wantedMirrors().some(m => m.id.startsWith("overview:ws:")), "the peeking neighbours stay drawn by the page");
});

test("search filters the windows; Enter goes to the only match or hands the text to the launcher", async () => {
  const { view, calls } = overview({ targets: twoWorkspaces([win(1, 0, 0, 800, 600, "Inbox - AppMageOS - org.appmage.Mail"), win(2, 900, 0, 600, 600, "notes.md - AppMageOS - org.appmage.TextEditor")]) });
  view.close = () => calls.push({ method: "close" });
  view.deactivate = () => {};
  view.scene = view.computeScene(1536, 816);
  view.query = "inbox";
  assert.deepEqual(view.windows.map(item => view.matches(item)), [true, false]);
  assert.ok(!view.wantedMirrors().some(m => m.viewId === 2), "a filtered-out window loses its picture");
  await view.submitSearch();
  assert.deepEqual(calls.find(c => c.method === "DesktopWindowRpc.focusCompositorView").input, { viewId: 1 });
  calls.length = 0;
  view.query = "weather";
  await view.submitSearch();
  const handOff = calls.find(c => c.method === "DesktopWindowRpc.openTransientSurface");
  assert.equal(handOff.input.component, "launcher");
  assert.equal(handOff.input.lane, "interactive");
  assert.deepEqual(handOff.input.props, { query: "weather" });
});

test("clicking a window goes to it and closes the overview", async () => {
  const { view, calls } = overview({ targets: twoWorkspaces([win(7, 0, 0, 800, 600)]) });
  let closed = 0;
  view.close = () => { closed++; };
  view.scene = view.computeScene(1536, 816);
  await view.onClick({ target: { closest: sel => (sel === ".wo-window" ? { dataset: { window: "0" } } : null) } });
  assert.deepEqual(calls.filter(c => c.method === "DesktopWindowRpc.focusCompositorView").map(c => c.input), [{ viewId: 7 }]);
  assert.equal(closed, 1);
});

test("dropping a window on another workspace moves it there", async () => {
  const { view, calls } = overview({ targets: twoWorkspaces([win(7, 0, 0, 800, 600)]) });
  view.renderOverview = () => {};
  view.scene = view.computeScene(1536, 816);
  await view.moveWindow(0, 1);
  assert.deepEqual(calls.find(c => c.method === "DesktopWindowRpc.moveViewToWorkspace").input, { viewId: 7, x: 1, y: 0 });
});

test("arrow keys move through the windows, then on to the next workspace", async () => {
  const { view, calls } = overview({ targets: twoWorkspaces([win(1, 0, 0, 600, 400), win(2, 700, 0, 600, 400)]) });
  view.renderOverview = () => { view.scene = view.computeScene(1536, 816); };
  view.select = index => { view.selected = index; };
  view.showMirrors = () => {};
  view.scene = view.computeScene(1536, 816);
  view.step(1); assert.equal(view.selected, 0);
  view.step(1); assert.equal(view.selected, 1);
  const moving = view.step(1);
  assert.equal(view.currentIndex, 1, "the overview shows the next workspace as current in the same frame");
  await moving;
  // Like GNOME: the real workspace switches at once behind the overview, without the slide animation.
  assert.deepEqual(calls.find(c => c.method === "DesktopWindowRpc.setWorkspace").input, { x: 1, y: 0, output: "Virtual-1", instant: true });
});

test("a switch shown before the compositor answers keeps windows where they are on their workspaces", () => {
  const targets = twoWorkspaces([win(1, 100, 50, 600, 400)], [win(2, 1536 + 200, 80, 500, 300)]);
  const next = withCurrent(targets, 1);
  assert.deepEqual(next.map(t => t.current), [false, true]);
  assert.equal(next[1].windows[0].x, 200, "now relative to workspace 2");
  assert.equal(next[0].windows[0].x, 100 - 1536);
  assert.equal(withCurrent(targets, 0), targets, "already current: unchanged");
});

test("only one output's workspaces are shown: a second monitor is not extra workspaces", () => {
  const laptop = twoWorkspaces().map(t => ({ ...t, output: "eDP-1" }));
  const monitor = twoWorkspaces().map(t => ({ ...t, output: "HDMI-A-1" }));
  assert.deepEqual(oneOutputTargets([...laptop, ...monitor], "eDP-1").map(t => t.output), ["eDP-1", "eDP-1"]);
  assert.deepEqual(oneOutputTargets([...laptop, ...monitor], "HDMI-A-1").map(t => t.output), ["HDMI-A-1", "HDMI-A-1"]);
  assert.equal(oneOutputTargets([...laptop, ...monitor]).length, 2, "an older plugin (no activeOutput): the first output's");
  const { view } = overview({ element: { classList: { contains: () => true } } });
  view.relayout = () => {};
  view.noteState({ sequence: 1, activeOutput: "eDP-1", targets: [...laptop, ...monitor] });
  assert.equal(view.targets.length, 2);
});

test("screen reader labels name each workspace and its windows", () => {
  const { view } = overview({ targets: twoWorkspaces([win(1, 0, 0, 600, 400)]) });
  // The visible name comes first (label in name); which one is current is aria-current.
  assert.equal(view.workspaceLabel(0, view.targets[0]), "Workspace 1, 1 window");
  assert.equal(view.workspaceLabel(1, view.targets[1]), "Workspace 2, 0 windows");
});

test("the system overlay gives the overview its insets", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  const passes = source.match(/\[([^\]]*)\]\.includes\(key\) \? \{ readViewportGeometry/u);
  assert.ok(passes);
  assert.match(passes[1], /"workspaces"/u);
});

test("the overview reads insets from the config the component manager passes", () => {
  const insets = { top: 40, left: 0, right: 0, bottom: 0 };
  const view = new OsWorkspaceOverview({ name: "overlay-workspaces", readViewportGeometry: () => ({ insets }) });
  assert.deepEqual(view.origin(), { x: 0, y: 40 });
});

test("nothing that carries a picture is moved by CSS", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsWorkspaceOverview.js", import.meta.url), "utf8");
  const css = source.slice(source.indexOf("style.textContent"));
  for (const selector of ["wo-window", "wo-thumb", "wo-card"]) {
    const rules = [...css.matchAll(new RegExp(`\\.${selector}(?![\\w-])[^{}]*\\{([^}]*)\\}`, "gu"))].map(m => m[1]);
    assert.ok(rules.length, selector);
    for (const rule of rules) assert.doesNotMatch(rule, /transform\s*:/u, `.${selector} must not be transformed`);
  }
});

test("overlay insets come from the compositor's work area once it is known, settings only before", async () => {
  const { OsSystemOverlay } = await import("../src/client/components/overlays/OsSystemOverlay.js");
  const overlay = Object.create(OsSystemOverlay.prototype);
  overlay.panelSettings = { panels: [{ position: "top", height: 48 }] };
  assert.deepEqual(overlay.readViewportGeometry().insets, { top: 48, bottom: 0, left: 0, right: 0 });
  overlay.noteCompositorState({ targets: [
    { current: false, logicalWidth: 1920, logicalHeight: 1080, workarea: { x: 0, y: 0, width: 1920, height: 1080 } },
    { current: true, logicalWidth: 1920, logicalHeight: 1080, workarea: { x: 56, y: 0, width: 1864, height: 1044 } }
  ] });
  assert.deepEqual(overlay.readViewportGeometry().insets, { top: 0, left: 56, right: 0, bottom: 36 });
});

test("reported case 2026-12-16: each card shows its own workspace's widgets, from layout data, whichever is current", () => {
  // Desktop 1 has a clock and a note; Desktop 2 has none. The live background surface only ever shows the
  // current desktop's widgets, so a picture including it showed Desktop 1's widgets on Desktop 2's card, and none
  // anywhere while on Desktop 2. The cards' widgets come from layout data and the pictures are windows only.
  const layout = { widgets: [{ type: "clock", workspace: "0,0", x: 10, y: 10 }, { type: "notes", workspace: "0,0", x: 600, y: 300, title: "Groceries" }] };
  const output = { width: 1536, height: 864 };
  for (const currentIndex of [0, 1]) {
    const targets = twoWorkspaces();
    targets.forEach((t, i) => { t.current = i === currentIndex; });
    const { view } = overview({ targets, layout });
    view.scene = view.computeScene(1536, 816);
    const first = view.workspaceSketch(targets[0], output);
    const second = view.workspaceSketch(targets[1], output);
    assert.match(first, /Clock/u, `Desktop 1 shows its clock (current: Desktop ${currentIndex + 1})`);
    assert.match(first, /Groceries/u);
    assert.doesNotMatch(second, /wo-mini-widget/u, `Desktop 2 shows no widgets (current: Desktop ${currentIndex + 1})`);
    const pictures = view.wantedMirrors().filter(m => m.workspace);
    assert.ok(pictures.every(m => Boolean(m.windowsOnly) !== Boolean(m.desktop)), "no workspace picture is a full one");
    // Each desktop picture names its own workspace: the compositor answers with that desktop as it was last left
    // (or live when current), never the background surface's current content.
    for (const m of pictures.filter(p => p.desktop)) {
      const index = Number(m.id.match(/:(\d+):$/u)[1]);
      assert.deepEqual(m.workspace, { x: targets[index].workspaceX, y: targets[index].workspaceY }, m.id);
    }
    assert.ok(pictures.some(m => m.id === `overview:desk:${currentIndex}:` && m.desktop), "the current card shows the real desktop");
  }
});

test("with a compositor plugin that does not name both picture modes, workspaces keep the page's own sketch", () => {
  const older = [
    twoWorkspaces([win(1, 0, 0, 800, 600)]).map(({ workarea, mirrorModes, ...t }) => t),
    twoWorkspaces([win(1, 0, 0, 800, 600)]).map(({ mirrorModes, ...t }) => t)
  ];
  for (const targets of older) {
    const { view } = overview({ targets });
    view.scene = view.computeScene(1536, 816);
    const wanted = view.wantedMirrors();
    assert.ok(!wanted.some(m => m.workspace), "no workspace picture from an older plugin");
    assert.ok(wanted.some(m => m.viewId === 1), "window pictures still show");
  }
});

test("the open overview follows the compositor: a window that closed is dropped, a new one is laid out (2026-12-16)", async () => {
  const shown = { classList: { contains: name => name === "shown" } };
  const { view } = overview({ element: shown, targets: twoWorkspaces([win(11, 100, 100, 800, 600), win(12, 900, 100, 500, 400)], []) });
  view._stateSequence = 4;
  let relaid = 0;
  view.relayout = () => { relaid++; view.scene = view.computeScene(1536, 816); };
  view.scene = view.computeScene(1536, 816);
  assert.deepEqual(view.wantedMirrors().filter(m => m.viewId).map(m => m.viewId).sort(), [11, 12]);

  assert.equal(view.noteState({ sequence: 5, targets: twoWorkspaces([win(11, 100, 100, 800, 600), win(12, 900, 100, 500, 400)], []) }), false, "nothing it draws changed");
  assert.equal(view.noteState({ sequence: 3, targets: twoWorkspaces([win(11, 100, 100, 800, 600)], []) }), false, "an older state is ignored");
  assert.equal(view.noteState({ sequence: 6, targets: twoWorkspaces([win(11, 100, 100, 800, 600), win(13, 300, 300, 600, 400)], []) }), true);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(relaid, 1, "one new layout");
  assert.deepEqual(view.wantedMirrors().filter(m => m.viewId).map(m => m.viewId).sort(), [11, 13], "no picture is asked for the closed window");

  view.drag = { index: 0 };
  assert.equal(view.noteState({ sequence: 7, targets: twoWorkspaces([win(11, 100, 100, 800, 600)], []) }), false, "not while dragging");
  view.drag = null;
  view.element = { classList: { contains: () => false } };
  assert.equal(view.noteState({ sequence: 8, targets: twoWorkspaces([], []) }), false, "not while closed");
});

test("the system overlay forwards compositor states to the overview only while it is open", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /this\.activeOverlay === "workspaces"\) this\.instances\?\.workspaces\?\.noteState\?\.\(state\)/u);
});

/** Just enough of an element and a page for activate()/deactivate(). */
function fakePage() {
  const classes = new Set();
  const element = {
    innerHTML: "", isConnected: true,
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle() {} },
    querySelector: () => null, querySelectorAll: () => [], contains: () => false
  };
  globalThis.requestAnimationFrame ??= fn => setTimeout(fn, 0);
  globalThis.addEventListener ??= () => {};
  globalThis.removeEventListener ??= () => {};
  return element;
}

test("every opening shows only the windows the compositor reports now (2026-12-16: apps closed long ago)", async () => {
  const states = [
    { sequence: 1, targets: twoWorkspaces([win(21, 100, 100, 800, 600, "A - AppMageOS - org.a"), win(22, 900, 100, 500, 400, "B - AppMageOS - org.b")], []) },
    { sequence: 2, targets: twoWorkspaces([win(21, 100, 100, 800, 600, "A - AppMageOS - org.a")], []) },
    { sequence: 3, targets: twoWorkspaces([], []) }
  ];
  let reads = 0;
  const { view } = overview({
    element: fakePage(),
    rpc: async method => {
      if (method === "DesktopWindowRpc.getWorkspaceState") return states[reads++];
      if (method === "DesktopAppRegistryRpc.listApps") return [];
      return method === "DesktopWindowRpc.setPreviewMirror" ? { success: true } : {};
    }
  });
  view.renderOverview = function () { view.scene = view.computeScene(1536, 816); view.element.innerHTML = view.windows.map(w => `<button class="wo-window" data-view="${w.viewId}">`).join(""); };
  view.showMirrors = async () => {};

  await view.activate();
  assert.deepEqual(view.windows.map(w => w.viewId).sort(), [21, 22]);
  view.deactivate();
  assert.equal(view.element.innerHTML, "", "nothing of this opening stays in the page");
  assert.deepEqual(view.targets, []);

  await view.activate();
  assert.equal(reads, 2, "the second opening read the compositor again");
  assert.deepEqual(view.windows.map(w => w.viewId), [21], "B closed: only A");
  view.deactivate();

  await view.activate();
  assert.deepEqual(view.windows, [], "every window closed: none");
  assert.doesNotMatch(view.element.innerHTML, /wo-window/u);
  view.deactivate();
});

test("closing while the opening still reads the compositor shows nothing afterwards", async () => {
  let answer;
  const { view } = overview({
    element: fakePage(),
    rpc: method => method === "DesktopWindowRpc.getWorkspaceState" ? new Promise(resolve => { answer = resolve; }) : Promise.resolve({})
  });
  let rendered = 0;
  view.renderOverview = () => { rendered++; };
  const opening = view.activate();
  await new Promise(resolve => setTimeout(resolve, 0));
  view.deactivate();
  answer({ sequence: 9, targets: twoWorkspaces([win(31, 0, 0, 600, 400)], []) });
  await opening;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(rendered, 0, "a late answer is not shown");
  assert.equal(view.element.classList.contains("shown"), false);
});

test("a picture answered after the overview closed is removed again", async () => {
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const element = fakePage();
  element.classList.add("shown");
  const { view } = overview({
    element, targets: twoWorkspaces([win(41, 100, 100, 800, 600)], []),
    rpc: async (method, input) => {
      calls.push({ method, input });
      if (method === "DesktopWindowRpc.setPreviewMirror") { await gate; return { success: true }; }
      return { success: true };
    }
  });
  view.scene = view.computeScene(1536, 816);
  const placing = view.showMirrors();
  view.deactivate();
  release();
  await placing;
  const cleared = calls.filter(c => c.method === "DesktopWindowRpc.clearPreviewMirrors").map(c => c.input.prefix);
  assert.ok(cleared.includes("overview:win:41:"), `the late picture is removed (cleared: ${cleared.join(", ")})`);
  assert.equal(view.mirrorIds.size, 0);
});

test("with desktop items shared by every workspace (Workspace Settings), every card sketches them", () => {
  const layout = { widgets: [{ type: "clock", workspace: "0,0", x: 10, y: 10 }] };
  const { view } = overview({ layout, localizeDesktop: false });
  view.scene = view.computeScene(1536, 816);
  assert.match(view.workspaceSketch(view.targets[1], { width: 1536, height: 864 }), /Clock/u);
  view.localizeDesktop = true;
  assert.doesNotMatch(view.workspaceSketch(view.targets[1], { width: 1536, height: 864 }), /Clock/u);
});
