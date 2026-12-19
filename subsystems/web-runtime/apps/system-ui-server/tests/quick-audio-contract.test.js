import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../src/client/core/ApplicationContract.js";
import { bindQuickAudioControls } from "../../desktop-shell/src/client/DesktopQuickAudioControls.js";
import { OsQuickSettings } from "../../desktop-shell/src/client/components/overlays/OsQuickSettings.js";
import { UiController } from "../src/client/core/UiController.js";

function fixture() {
  let target = { requestId: "owned", generation: 1 };
  const controls = { volume: 40, micVolume: 30, isMuted: false, isMicMuted: true,
    categoryVolumes: { media: 40, notification: 50, communication: 60, voice: 70 }, wifiStatus: { ssid: "private" } };
  const writes = [];
  const owner = Object.assign(new OsQuickSettings({ readTransientTarget: () => target }), { active: true, container: { isConnected: true },
    rpc: async (method, params) => {
      if (method === "SystemRpc.getSystemControls") return controls;
      writes.push(params);
      if (params.type === "volume") controls.volume = params.value;
      if (params.type === "micVolume") controls.micVolume = params.value;
      if (params.type === "mute") controls.isMuted = params.value;
      if (params.type === "micMute") controls.isMicMuted = params.value;
      if (params.type === "categoryVolume") controls.categoryVolumes[params.category] = params.value;
      return true;
    } });
  const contract = owner.initializeCapabilities();
  return { contract, owner, controls, writes, target, replace: () => { target = { requestId: "new", generation: 2 }; } };
}
test("Quick audio reads exclude unrelated private state and writes use owning RPC/readback", async () => {
  const f = fixture();
  const read = await f.contract.execute("desktop.quick.audio.read", { target: f.target });
  assert.equal(JSON.stringify(read).includes("private"), false);
  assert.equal(read.result.values.input.muted, true);
  const changed = await f.contract.execute("desktop.quick.audio.volume.set", { target: f.target, channel: "notification", value: 25 });
  assert.equal(changed.verification.passed, true);
  assert.deepEqual(f.writes[0], { type: "categoryVolume", category: "notification", value: 25 });
  assert.equal((await f.contract.execute("desktop.quick.audio.mute.set", { target: f.target, channel: "output", value: true })).verification.passed, true);
});
test("Quick audio rejects invalid/stale inputs before writes and replacement after dispatch", async () => {
  const f = fixture();
  await assert.rejects(f.contract.execute("desktop.quick.audio.volume.set", { target: f.target, channel: "output", value: 101 }), { code: "INVALID_COMMAND_INPUT" });
  await assert.rejects(f.contract.execute("desktop.quick.audio.volume.set", { target: { ...f.target, generation: 2 }, channel: "output", value: 20 }), { code: "STALE_TARGET" });
  assert.equal(f.writes.length, 0);
  f.owner.rpc = async () => { f.replace(); return true; };
  await assert.rejects(f.contract.execute("desktop.quick.audio.volume.set", { target: f.target, channel: "output", value: 20 }), { code: "STALE_TARGET" });
});
test("Quick audio backend rejection or unchanged readback cannot be success", async () => {
  const f = fixture();
  f.owner.rpc = async method => method === "SystemRpc.getSystemControls" ? f.controls : false;
  await assert.rejects(f.contract.execute("desktop.quick.audio.volume.set", { target: f.target, channel: "output", value: 20 }), { code: "CONTROL_FAILED" });
  f.owner.rpc = async method => method === "SystemRpc.getSystemControls" ? f.controls : true;
  await assert.rejects(f.contract.execute("desktop.quick.audio.volume.set", { target: f.target, channel: "output", value: 20 }), { code: "VERIFICATION_FAILED" });
});

test("human audio bindings use shared commands, coalesce input and clean real control registrations", async () => {
  const f = fixture();
  Object.setPrototypeOf(f.owner, OsQuickSettings.prototype);
  Object.defineProperty(f.owner, "log", { value: { warn() {} } });
  Object.assign(f.owner, { t: value => value, _agentControlElements: new Map(), _agentControlCleanups: new Map() });
  const prior = globalThis.window;
  const controller = Object.assign(Object.create(UiController.prototype), { controls: new Map(), register() {} });
  globalThis.window = { __appmageUiController: controller };
  const selectors = ["#volume-slider", "#mic-slider", "#category-media-slider", "#category-notification-slider", "#category-comm-slider", "#category-voice-slider", "#quick-volume-icon", "#quick-mic-icon"];
  const nodes = new Map(selectors.map(selector => {
    const handlers = new Map(), attributes = new Map();
    return [selector, { value: "40", dataset: {}, isConnected: true, handlers,
      addEventListener: (event, callback) => handlers.set(event, callback), removeEventListener: event => handlers.delete(event),
      setAttribute: (key, value) => attributes.set(key, value), getAttribute: key => attributes.get(key), removeAttribute: key => attributes.delete(key) }];
  }));
  const root = { querySelector: selector => nodes.get(selector) };
  let binding;
  try {
    for (let i = 0; i < 100; i++) { binding?.dispose(); binding = bindQuickAudioControls(f.owner, root); assert.equal(controller.controls.size, 8); }
    const slider = nodes.get("#volume-slider");
    for (let i = 0; i < 100; i++) { slider.value = String(i); slider.handlers.get("input")(); }
    await binding.flush();
    assert.equal(f.controls.volume, 99);
    assert.equal(f.writes.length, 1);
    const descriptor = controller.controls.get(JSON.stringify([f.owner._componentCapabilityInstanceId, "desktop.quick.audio.output.volume"])).descriptor;
    assert.equal(descriptor.componentInstanceId, f.owner._componentCapabilityInstanceId);
    const result = await descriptor.run({ target: f.target, value: 20 });
    assert.equal(result.verification.passed, true);
    assert.equal(f.controls.volume, 20);
    binding.dispose();
    assert.equal(controller.controls.size, 0);
    assert.equal(f.owner._agentControlElements.size, 0);
    assert.equal(slider.handlers.size, 0);
  } finally { binding?.dispose(); globalThis.window = prior; }
});
