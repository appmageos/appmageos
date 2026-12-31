import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readSettingsObjectStrict } from "../src/server/helpers/strict-settings-read.js";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

test("strict settings reads distinguish missing, corrupt, oversized and symlink files", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-strict-settings-"));
  try {
    const file = path.join(dir, "owned.json");
    assert.equal(await readSettingsObjectStrict(file), null);
    await writeFile(file, '{"pinnedAppIds":["owned"]}');
    assert.deepEqual(await readSettingsObjectStrict(file), { pinnedAppIds: ["owned"] });
    await assert.rejects(readSettingsObjectStrict(file, { maxBytes: 8 }), { code: "INVALID_SETTINGS" });
    await symlink(file, path.join(dir, "link.json"));
    await assert.rejects(readSettingsObjectStrict(path.join(dir, "link.json")), { code: "ELOOP" });
    for (const value of ["{bad", "null", "[]", "true"]) {
      await writeFile(file, value);
      await assert.rejects(readSettingsObjectStrict(file), { code: "INVALID_SETTINGS" });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("owning settings updates serialize latest state and reject corrupt storage without mutation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-settings-update-"));
  const user = { username: "owned" };
  const owner = Object.create(OSConfigurationService.prototype);
  owner.identity = { requireCurrentUser: () => user };
  owner.getCurrentUserConfigDir = () => dir;
  owner.systemConfigDir = path.join(dir, "defaults");
  owner.chownToUser = () => {}; owner.watchSettingsFile = () => {};
  owner.settingsCache = new Map(); owner.ownRevisions = new Map(); owner.announceSettings = () => {}; owner.applySettings = async () => ({ outcome: {} });
  Object.defineProperty(owner, "log", { value: { info() {}, warn() {} } });
  try {
    await mkdir(owner.systemConfigDir);
    await writeFile(path.join(owner.systemConfigDir, "dock.json"), JSON.stringify({ pinnedAppIds: ["factory"], position: "bottom" }));
    assert.deepEqual(await owner.getSettingsStrict("dock"), { pinnedAppIds: ["factory"], position: "bottom" });
    assert.equal(await readSettingsObjectStrict(path.join(dir, "dock.json")), null, "Strict reads do not materialize defaults");
    await writeFile(path.join(dir, "dock.json"), JSON.stringify({ position: "top" }));
    assert.deepEqual(await owner.getSettingsStrict("dock"), { pinnedAppIds: ["factory"], position: "top" });
    await writeFile(path.join(dir, "dock.json"), JSON.stringify({ pinnedAppIds: [] }));
    assert.deepEqual((await owner.getSettingsStrict("dock")).pinnedAppIds, [], "Explicit empty list overrides factory pins");
    await owner.saveSettings("dock", { pinnedAppIds: ["original"], position: "bottom" });
    await Promise.all(Array.from({ length: 20 }, (_, i) => owner.updateSettingsStrict("dock", async current => {
      await new Promise(resolve => setTimeout(resolve, 1));
      return { ...current, pinnedAppIds: [...current.pinnedAppIds, `owned-${i}`] };
    })));
    const saved = await owner.getSettingsStrict("dock");
    assert.equal(saved.position, "bottom");
    assert.deepEqual(saved.pinnedAppIds, ["original", ...Array.from({ length: 20 }, (_, i) => `owned-${i}`)]);
    const events = [];
    const dock = Object.create(DesktopWindowService.prototype);
    dock.appServer = { getService: async () => owner, io: { emit: (name, value) => events.push({ name, value }) } };
    dock.pinnedAppIds = ["stale cache"];
    const outcomes = await Promise.all(["first", "second"].map(appId => dock.setAppPinned({ appId, pinned: true })));
    assert.ok(outcomes.every(result => result.success && result.verificationScope === "persisted-settings"));
    // Both pins are kept (no lost update). Their order is not a contract: each call awaits its scope
    // before taking the settings lock, so the second can enter first (seen in the full bun run).
    const pinnedNow = (await owner.getSettingsStrict("dock")).pinnedAppIds;
    assert.deepEqual(pinnedNow.slice(0, -2), saved.pinnedAppIds);
    assert.deepEqual(pinnedNow.slice(-2).sort(), ["first", "second"]);
    assert.deepEqual(dock.pinnedAppIds, pinnedNow);
    await dock.setAppPinned({ appId: "absent", pinned: false });
    await dock.setAppPinned({ appId: "first", pinned: false });
    assert.equal((await owner.getSettingsStrict("dock")).pinnedAppIds.includes("first"), false);
    await dock.setAppPinned({ appId: "first", pinned: true, beforeAppId: "second" });
    assert.deepEqual((await owner.getSettingsStrict("dock")).pinnedAppIds, [...saved.pinnedAppIds, "first", "second"]);
    await assert.rejects(dock.setAppPinned({ appId: "first", pinned: true, beforeAppId: "missing" }), { code: "STALE_TARGET" });
    await assert.rejects(dock.setAppPinned({ appId: "first", pinned: true, beforeAppId: "first" }), { code: "INVALID_COMMAND_INPUT" });
    const cacheBefore = [...dock.pinnedAppIds], eventsBefore = events.length;
    const file = path.join(dir, "dock.json");
    await writeFile(file, "broken json");
    let called = false;
    await assert.rejects(owner.updateSettingsStrict("dock", current => { called = true; return current; }), { code: "INVALID_SETTINGS" });
    await assert.rejects(dock.setAppPinned({ appId: "new", pinned: true }), { code: "INVALID_SETTINGS" });
    assert.deepEqual(dock.pinnedAppIds, cacheBefore); assert.equal(events.length, eventsBefore);
    assert.equal(called, false);
    await assert.rejects(owner.getSettingsStrict("../dock"), { code: "INVALID_SETTINGS" });
    assert.equal(await readFile(file, "utf8"), "broken json");
    assert.deepEqual(await owner.getSettings("dock"), { pinnedAppIds: ["factory"], position: "bottom" });
    assert.equal(await readFile(file, "utf8"), "broken json", "Display fallback does not erase corrupt user content");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
