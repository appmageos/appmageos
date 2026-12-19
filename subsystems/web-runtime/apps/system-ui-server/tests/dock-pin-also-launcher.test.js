// "actually, put it in the dock instead" after a launcher pin was reported done while the
// launcher pin stayed. A dock pin now says where else the app is still pinned.
import test from "node:test";
import assert from "node:assert/strict";

test("pinning to the dock reports that the app is still pinned in the launcher", async () => {
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs");
  const rpc = Object.create(DesktopWindowRpc.prototype);
  const services = {
    DesktopAppRegistryService: { getApps: async () => [{ id: "org.appmage.Calculator", name: "Calculator" }] },
    DesktopWindowService: { setAppPinned: async ({ appId, pinned }) => ({ success: true, appId, pinned, pinnedAppIds: [appId] }) },
    OSConfigurationService: { getSettingsStrict: async (group) => (group === "launcher-apps" ? { pinnedAppIds: ["org.appmage.Calculator"] } : {}) },
  };
  rpc.appServer = { getService: async (name) => services[name] };
  const pinned = await rpc.setAppPinned({ appId: "org.appmage.Calculator", pinned: true });
  assert.deepEqual(pinned.alsoPinnedIn, ["launcher"]);
  services.OSConfigurationService.getSettingsStrict = async () => ({ pinnedAppIds: [] });
  const only = await rpc.setAppPinned({ appId: "org.appmage.Calculator", pinned: true });
  assert.equal(only.alsoPinnedIn, undefined);
});

test("\"instead\" is not done while a change reports the old one still in place", async () => {
  const { claimCheck, recordOf } = await import("../src/server/ai/tools/ClaimCheck.js");
  const pin = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { success: true, alsoPinnedIn: ["launcher"], remaining: "still pinned in the launcher (start menu)" } });
  assert.ok(claimCheck("I've put it in the dock.", [pin], { said: "actually, put it in the dock instead" }), "sent back");
  assert.equal(claimCheck("I've put it in the dock.", [pin], { said: "pin calculator to the dock" }), null, "a plain pin is fine");
  const unpin = recordOf("os_rpc_call", "local-write", { ok: true, dispatched: true, result: { ok: true, verified: true } });
  assert.equal(claimCheck("I've moved it to the dock.", [pin, unpin], { said: "put it in the dock instead" }), null, "settled by the unpin");
});
