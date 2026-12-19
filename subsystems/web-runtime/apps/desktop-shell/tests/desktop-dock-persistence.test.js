import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../../system-ui-server/src/server/services/DesktopWindowService.js";

function fixture(save) {
  const settings = { pinnedAppIds: ["original"], position: "bottom" };
  const events = [];
  const owner = Object.create(DesktopWindowService.prototype);
  owner.pinnedAppIds = ["original"];
  owner.appServer = { getService: async () => ({ getSettings: async () => settings, saveSettings: save }),
    io: { emit: (name, value) => events.push({ name, value }) } };
  return { owner, settings, events };
}

test("dock save failures do not mutate settings/cache or broadcast success", async () => {
  const { owner, settings, events } = fixture(async () => { throw new Error("disk full"); });
  await assert.rejects(owner.setPinnedAppIds(["new"]), /disk full/);
  assert.deepEqual(owner.pinnedAppIds, ["original"]);
  assert.deepEqual(settings.pinnedAppIds, ["original"]);
  assert.equal(events.length, 0);
});

test("dock success follows persistence and does not retain caller array aliases", async () => {
  let persisted;
  const { owner, settings, events } = fixture(async (name, value) => {
    assert.equal(name, "dock"); persisted = value;
    assert.equal(events.length, 0); assert.deepEqual(owner.pinnedAppIds, ["original"]);
  });
  const input = ["org.appmage.Terminal", "external.desktop"];
  assert.deepEqual(await owner.setPinnedAppIds(input), { success: true });
  input.push("mutated-after-call");
  assert.deepEqual(owner.pinnedAppIds, ["org.appmage.Terminal", "external.desktop"]);
  assert.deepEqual(persisted, { position: "bottom", pinnedAppIds: ["org.appmage.Terminal", "external.desktop"] });
  assert.deepEqual(settings.pinnedAppIds, ["original"]);
  assert.equal(events.length, 1);
});

test("dock rejects malformed and unbounded IDs before persistence", async () => {
  let calls = 0;
  const { owner } = fixture(async () => { calls++; });
  for (const value of [null, [""], [null], ["same", "same"], ["bad\n"], ["x".repeat(257)], Array.from({ length: 257 }, (_, i) => `id${i}`)]) {
    await assert.rejects(owner.setPinnedAppIds(value), { code: "INVALID_COMMAND_INPUT" });
  }
  assert.equal(calls, 0);
  await owner.setPinnedAppIds([]); assert.equal(calls, 1);
});

test("exact-app pin rejects owning update failure and false readback before publication", async () => {
  for (const failReadback of [false, true]) {
    const owner = Object.create(DesktopWindowService.prototype);
    owner.pinnedAppIds = ["original"];
    const events = [];
    owner.appServer = { io: { emit: (...event) => events.push(event) }, getService: async () => ({
      updateSettingsStrict: async () => {
        if (!failReadback) throw Object.assign(new Error("disk unavailable"), { code: "EIO" });
        return { pinnedAppIds: ["original"] };
      }
    }) };
    await assert.rejects(owner.setAppPinned({ appId: "owned", pinned: true }), { code: failReadback ? "VERIFICATION_FAILED" : "EIO" });
    assert.deepEqual(owner.pinnedAppIds, ["original"]); assert.deepEqual(events, []);
    for (const input of [{ appId: "", pinned: true }, { appId: "owned", pinned: 1 }, { appId: "bad\n", pinned: false }])
      await assert.rejects(owner.setAppPinned(input), { code: "INVALID_COMMAND_INPUT" });
  }
});
