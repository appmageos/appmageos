import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");
const methods = source.slice(source.indexOf("  resetState() {"), source.indexOf("  deactivate() {"));
const menus = source.slice(source.indexOf("  closeAppMenu() {"), source.indexOf("  /** The launcher's own small menu"));
const Launcher = Function("document", "requestAnimationFrame", `return class { ${methods} ${menus} }`)(
  { documentElement: { dataset: {} }, removeEventListener() {} }, () => {}
);

function fixture({ prepared = true, selected = false } = {}) {
  const grid = { querySelector: selector => selector === ".os-launcher-app" ? prepared : selected };
  const calls = [];
  const app = Object.assign(new Launcher(), {
    apps: [{ id: "app" }], activeCategory: "All", _resultRevision: 4, _searchGeneration: 0,
    root: { querySelector: selector => selector === ".os-launcher-grid" ? grid : null },
    registerActiveListeners() {}, hideSpinner() {}, sayStatus() {}, setLauncherActionError() {}, focusInput() {},
    rebuildCategoryTabs() { calls.push("tabs"); },
    filterAndRenderApps() { calls.push("grid"); },
    loadApps() { calls.push("load"); }
  });
  return { app, calls };
}

test("opening a prepared launcher advances command revision without replacing buttons", () => {
  const { app, calls } = fixture();
  app.activate();
  assert.deepEqual(calls, []);
  assert.equal(app._resultRevision, 5);
});

test("empty or keyboard-navigated grids refresh and missing apps still load", () => {
  for (const opts of [{ prepared: false }, { selected: true }]) {
    const { app, calls } = fixture(opts);
    app.activate();
    assert.deepEqual(calls, ["tabs", "grid"]);
  }
  const { app, calls } = fixture();
  app.apps = [];
  app.activate();
  assert.deepEqual(calls, ["load"]);
});

test("search and category resets rebuild All once", () => {
  for (const state of [{ searchQuery: "abc" }, { activeCategory: "Games" }]) {
    const { app, calls } = fixture();
    Object.assign(app, state).activate();
    assert.equal(app.activeCategory, "All");
    assert.equal(app.searchQuery, "");
    assert.deepEqual(calls, ["grid"]);
  }
});

test("reset restores the shared sections and grid scroll position and closes the menu", () => {
  const { app } = fixture();
  const list = { scrollTop: 240 };
  let removed = false;
  app.root.querySelector = selector => selector === ".os-launcher-grid-wrapper" ? list : null;
  app._appMenu = { remove() { removed = true; } };
  app.resetState();
  assert.equal(list.scrollTop, 0);
  assert.equal(removed, true);
  assert.equal(app._appMenu, null);
});

test("a delayed menu response cannot reopen the menu after a reset", async () => {
  const { app } = fixture();
  app.active = true;
  app.rpc = async () => [];
  app.t = text => text;
  app.showLauncherMenu = () => assert.fail("stale menu");
  const opening = app.openAppMenu({ id: "app" }, { isConnected: true });
  app.resetState();
  await opening;
});
