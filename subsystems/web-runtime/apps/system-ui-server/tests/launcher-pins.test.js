// Launcher pins are the launcher's own list, apart from the dock's.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function rpcWith({ stored = {}, dock = ["a", "b"], apps = [{ id: "a" }, { id: "b" }, { id: "c" }] } = {}) {
  const { default: LauncherRpc } = await import("../src/server/rpc/LauncherRpc.js");
  let settings = structuredClone(stored);
  const dockState = [...dock];
  const emitted = [];
  const services = {
    OSConfigurationService: {
      getSettingsStrict: async () => structuredClone(settings),
      updateSettingsStrict: async (_n, update) => (settings = await update(structuredClone(settings))),
    },
    DesktopWindowService: { getPinnedAppIds: async () => [...dockState] },
    DesktopAppRegistryService: { getApps: async () => apps },
  };
  const rpc = Object.create(LauncherRpc.prototype);
  rpc.appServer = { getService: async (n) => services[n], io: { emit: (e, d) => emitted.push([e, d]) } };
  return { rpc, settings: () => settings, dockState, emitted };
}

test("first read keeps what the Pinned section showed (the dock's pins), then the lists are separate", async () => {
  const { rpc, settings, dockState } = await rpcWith();
  assert.deepEqual((await rpc.getPinnedApps()).pinnedAppIds, ["a", "b"]);
  assert.deepEqual(settings().pinnedAppIds, ["a", "b"]);
  const r = await rpc.setAppPinnedInLauncher({ appId: "c", pinned: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.pinnedAppIds, ["a", "b", "c"]);
  assert.deepEqual(dockState, ["a", "b"], "the dock is untouched");
  await rpc.setAppPinnedInLauncher({ appId: "a", pinned: false });
  assert.deepEqual(settings().pinnedAppIds, ["b", "c"]);
});

test("moving before another pin, unknown apps refused, change broadcast", async () => {
  const { rpc, emitted } = await rpcWith({ stored: { pinnedAppIds: ["a", "b", "c"] } });
  const r = await rpc.setAppPinnedInLauncher({ appId: "c", pinned: true, beforeAppId: "a" });
  assert.deepEqual(r.pinnedAppIds, ["c", "a", "b"]);
  assert.deepEqual(emitted.at(-1), ["launcher-pins-updated", ["c", "a", "b"]]);
  assert.equal((await rpc.setAppPinnedInLauncher({ appId: "zz", pinned: true })).code, "APP_NOT_FOUND");
});

test("the launcher reads its own pins and offers pin, dock and info entries from a menu", async () => {
  const src = await readFile(new URL("../../desktop-shell/src/client/components/overlays/OsAppLauncher.js", import.meta.url), "utf8");
  const sections = src.slice(src.indexOf("async renderSections"), src.indexOf("async renderSections") + 800);
  assert.doesNotMatch(sections, /DesktopWindowRpc\.getPinnedAppIds/u, "Pinned no longer shows the dock's list");
  for (const label of ["Pin to launcher", "Unpin from launcher", "Add to dock", "Remove from dock", "Open", "App info"]) assert.ok(src.includes(`"${label}"`), label);
  assert.match(src, /event\.key === "ContextMenu" \|\| \(event\.key === "F10" && event\.shiftKey\)/u);
  assert.match(src, /LauncherRpc\.setAppPinnedInLauncher", \{ appId: moved, pinned: true, beforeAppId: app\.id \}/u);
  const permissions = await readFile(new URL("../src/server/ai/permissions/PermissionProfiles.js", import.meta.url), "utf8");
  assert.match(permissions, /"LauncherRpc\.setAppPinnedInLauncher"/u);
});

test("the Assistant finds the launcher's pins and the dock's apart", async () => {
  const { AgentCatalogue } = await import("../src/server/ai/catalogue/AgentCatalogue.js");
  const catalogue = await new AgentCatalogue().load();
  for (const [q, want] of [
    ["pin calculator to the launcher", "rpc:LauncherRpc.setAppPinnedInLauncher"],
    ["pin calculator to the start menu", "rpc:LauncherRpc.setAppPinnedInLauncher"],
    ["add calculator to the dock", "rpc:DesktopWindowRpc.setAppPinned"],
    ["unpin files from the dock", "rpc:DesktopWindowRpc.setAppPinned"],
    ["what's pinned on my dock", "rpc:DesktopWindowRpc.getPinnedAppIds"],
    ["what's pinned in my start menu", "rpc:LauncherRpc.getPinnedApps"],
  ]) assert.equal(catalogue.find(q, { limit: 3 }).entries[0]?.id, want, q);
});
