// The launcher and the shortcut sheet are made ready while the desktop is idle, so their
// first open is as fast as a later one.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay, PREPARED_OVERLAYS } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsShortcutSheet } from "../src/client/components/overlays/OsShortcutSheet.js";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";

function fakeContainer() {
  const style = { display: "none", visibility: "", removeProperty(name) { this[name] = ""; } };
  const seen = [];
  return {
    style, seen,
    get offsetHeight() { seen.push({ display: style.display, visibility: style.visibility }); return 100; },
    querySelectorAll: () => [],
  };
}

test("the launcher and the shortcut sheet are the overlays prepared while idle", () => {
  assert.deepEqual([...PREPARED_OVERLAYS], ["launcher", "shortcuts"]);
});

test("idle prepare builds each overlay's content and lays it out once, invisibly, then hides it again", async () => {
  const overlay = new OsSystemOverlay({});
  const calls = [];
  const launcher = { prepare: async () => calls.push("launcher") };
  const sheet = { prepare: async () => calls.push("shortcuts") };
  overlay.instances = { launcher, shortcuts: sheet, quick: {} };
  overlay.containers = { launcher: fakeContainer(), shortcuts: fakeContainer(), quick: fakeContainer() };
  const prepared = await overlay.prepareOverlays();
  assert.deepEqual(prepared, ["launcher", "shortcuts"]);
  assert.deepEqual(calls, ["launcher", "shortcuts"]);
  for (const key of ["launcher", "shortcuts"]) {
    const container = overlay.containers[key];
    assert.deepEqual(container.seen, [{ display: "", visibility: "hidden" }], `${key} laid out once, invisibly`);
    assert.equal(container.style.display, "none", `${key} hidden again`);
    assert.equal(container.style.visibility, "", `${key} not left invisible`);
  }
});

test("an overlay that is open (or opening) is not touched by idle prepare", async () => {
  const overlay = new OsSystemOverlay({});
  let prepared = 0;
  overlay.instances = { launcher: { prepare: async () => { prepared++; } } };
  overlay.containers = { launcher: fakeContainer() };
  overlay.activeOverlay = "launcher";
  assert.deepEqual(await overlay.prepareOverlays(["launcher"]), []);
  assert.equal(prepared, 0);
});

test("a failing prepare never breaks the overlay: the rest still prepare", async () => {
  const overlay = new OsSystemOverlay({});
  overlay.log = { warn() {}, info() {}, error() {} };
  overlay.instances = { launcher: { prepare: async () => { throw new Error("no apps"); } }, shortcuts: { prepare: async () => {} } };
  overlay.containers = { launcher: fakeContainer(), shortcuts: fakeContainer() };
  assert.deepEqual(await overlay.prepareOverlays(), ["shortcuts"]);
  assert.equal(overlay.containers.launcher.style.display, "none");
});

test("the shortcut sheet's prepare fetches the bindings and builds the list, so the first open keeps it", async () => {
  const sheet = Object.create(OsShortcutSheet.prototype);
  let rendered = 0;
  sheet.element = {};
  sheet.rpc = async (method, params) => {
    assert.equal(method, "OSConfigurationRpc.listShortcuts");
    assert.deepEqual(params, { grouped: true });
    return { ok: true, areas: [{ id: "desktop", items: [{ id: "command:files", keys: "Super + E" }] }] };
  };
  sheet.renderSheet = () => { rendered++; };
  await sheet.prepare();
  assert.equal(rendered, 1);
  assert.equal(sheet.areas.length, 1);
  await sheet.prepare();
  assert.equal(rendered, 1, "already built: nothing more to do");
});

test("the launcher's prepare loads the apps once and only rebuilds the grid after that", async () => {
  const launcher = Object.create(OsAppLauncher.prototype);
  const calls = [];
  launcher.root = {};
  launcher.active = false;
  launcher.loadApps = async () => { calls.push("load"); launcher.apps = [{ id: "a" }]; };
  launcher.filterAndRenderApps = () => calls.push("grid");
  await launcher.prepare();
  await launcher.prepare();
  assert.deepEqual(calls, ["load", "grid"]);
  launcher.active = true;
  await launcher.prepare();
  assert.deepEqual(calls, ["load", "grid"], "an open launcher is left alone");
});

test("showing an overlay always clears an idle prepare's visibility", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /style\.removeProperty\("display"\);\s*this\.containers\[key\]\.style\.removeProperty\("visibility"\)/u);
  assert.match(source, /this\._scheduleOverlayPrepare\(\);\s*(?:this\._scheduleHostedMount\(\);\s*)?\}\)\(\);/u, "scheduled once the overlay components exist");
});
