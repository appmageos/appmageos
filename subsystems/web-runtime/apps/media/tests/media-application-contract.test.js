import test from "node:test";
import assert from "node:assert/strict";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { MediaPlaybackState } from "../src/client/MediaPlaybackState.js";
import { MediaWorkspaceState } from "../src/client/MediaWorkspaceState.js";
import { MediaWorkspaceController } from "../src/client/MediaWorkspaceController.js";
import { MediaQueueController } from "../src/client/MediaQueueController.js";
import { MediaPlaybackController } from "../src/client/MediaPlaybackController.js";
import { runContractScenario } from "../../system-ui-server/src/client/core/ContractScenario.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
import { mediaComponent, mediaContract } from "./helpers/media-component-fixture.js";

test("passive Media state registers before native initialization, stays unready, and disposes through the actual component", async () => {
  const app = mediaComponent();
  assert.equal(app.playback, null, "constructor must not create media/native backends");
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map(); controller.controls = new Map();
  controller.semanticState = () => ({ controllerInstanceId: "fixture", generation: 1, readinessPhase: "loading" });
  app.uiController = controller;
  app.initializeCapabilities();
  const keys = [...controller.commands.keys()];
  assert.equal(keys.length, 46);
  assert.equal(app._componentCapabilityReady, false);
  await assert.rejects(controller.executeSemantic({ kind: "command", id: "playback.open", value: "/tmp/fixture.wav" }), error => error.code === "TARGET_NOT_READY");
  app.initializeCapabilities();
  assert.deepEqual([...controller.commands.keys()], keys);
  assert.throws(() => controller.registerCommand(controller.commands.get(keys[0])), /Duplicate agent command id/u);
  assert.equal(app.playbackState.stateListeners.size, 1);
  assert.equal(app.queue.listeners.size, 1);
  app.destroy();
  assert.equal(controller.commands.size, 0);
  assert.equal(app.playbackState.stateListeners.size, 0);
  assert.equal(app.queue.listeners.size, 0);
  assert.throws(() => app.playbackOpen("/tmp/fixture.wav"), error => error.code === "CONTRACT_CLOSED");
});

test("shared app base binds menu command references and live availability without duplicate handlers", async () => {
  const { contract, calls } = media();
  const shell = Object.create(OsAppShellBase.prototype);
  shell.applicationContract = contract;
  const item = shell.bindMenuCommand({ id: "volume-up", commandId: "playback.volume.adjust", commandInput: 0.05 });
  assert.equal(item.disabled, false, "function-valued availability must not disable every menu item");
  await item.action();
  assert.equal(calls.length, 1);
  assert.throws(() => shell.bindMenuCommand({ commandId: "missing" }), /Unknown menu command/);
  const unavailable = shell.bindMenuCommand({ commandId: "playback.seek", commandInput: 5 });
  assert.equal(unavailable.disabled, true);
});

test("all forty-eight generated Media command/state schemas match the actual fields", async () => {
  const app = mediaComponent();
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  const generated = (await agentSource("apps"));
  const baked = generated.apps.find(item => item.id === "org.appmage.Media");
  assert.equal(baked.package.name, "media");
  for (const kind of ["commands", "states"]) for (const live of app.applicationContract.describe()[kind]) {
    const item = baked[kind].find(item => item.id === live.id);
    assert.equal(item?.schemaCoverage, "source-derived", live.id);
    assert.deepEqual(item.inputSchema, JSON.parse(JSON.stringify(live.inputSchema)), live.id);
  }
  app.destroy();
});
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

function media() {
  const state = new MediaPlaybackState();
  const queue = new MediaQueueController();
  const workspaceState = new MediaWorkspaceState();
  const calls = [];
  const playback = { state, queue, activeBackend: { currentTime: 0, playbackRate: 1 },
    setVolume: value => { calls.push(["volume", value]); state.setVolume(value); },
    toggleMute: () => state.setMuted(!state.muted), setPlaybackRate: value => { playback.activeBackend.playbackRate = value; state.setPlaybackRate(value); },
    toggleRepeat: () => state.setRepeatMode("all"), toggleShuffle: () => state.setShuffle(!state.shuffle),
    togglePlayPause: () => state.setStatus(state.status === "playing" ? "paused" : "playing"),
    pause: () => state.setStatus("paused"), playTrack: async source => { state.setTrack({ sourceUri: source }); state.setStatus("playing"); },
    seek: seconds => { playback.activeBackend.currentTime = seconds; state.setPosition(seconds); }, seekRelative: delta => playback.seek(state.position + delta)
  };
  const workspace = new MediaWorkspaceController({ workspaceState, playbackController: playback });
  return { contract: mediaContract({ playbackController: playback, workspaceController: workspace, workspaceState }), state, queue, workspaceState, calls, playback };
}

test("stop acknowledges already-ended media without relying on a second pause event", async () => {
  const state = new MediaPlaybackState();
  state.currentTrack = { isLive: false };
  state.setStatus("ended");
  const controller = Object.create(MediaPlaybackController.prototype);
  controller.state = state;
  controller.activeBackend = { currentTime: 5, pause: async () => {}, seek: async function(time) { this.currentTime = time; } };
  controller.resumeSaveTimer = null;
  await controller.stop();
  assert.equal(state.status, "paused");
  assert.equal(state.position, 0);
});

test("natural completion of an exhausted queue retains the ended state", async () => {
  const state = new MediaPlaybackState();
  state.setStatus("ended");
  state.setPosition(5);
  const controller = Object.create(MediaPlaybackController.prototype);
  controller.state = state;
  controller.queue = new MediaQueueController();
  controller._saveCurrentResumePoint = () => {};
  controller.next = () => { throw new Error("Must not rewind at natural completion"); };
  await controller._handleTrackEnded();
  assert.equal(state.status, "ended");
  assert.equal(state.position, 5);
});

test("Media feature scenarios reuse model methods, expose backend-driven changes and bounded queues", async () => {
  const { contract, state, queue, calls } = media();
  await contract.execute("playback.volume.set", 0.6);
  assert.deepEqual(calls, [["volume", 0.6]]);
  await assert.rejects(contract.execute("playback.volume.set", 2), { code: "INVALID_COMMAND_INPUT" });
  await contract.execute("workspace.view.select", "queue");
  assert.equal(contract.read("workspace.state").value.view, "queue");
  await assert.rejects(contract.execute("workspace.view.select", "/media/queue"), { code: "INVALID_COMMAND_INPUT" });
  state.setStatus("stalled");
  assert.equal(contract.read("playback.state").value.status, "stalled");
  assert.ok(contract.events().events.some(event => event.stateId === "playback.state"));
  const sequence = contract.sequence; state.setPosition(10);
  assert.equal(contract.sequence, sequence, "position updates must not flood notifications");
  queue.setQueue(Array.from({ length: 80 }, (_, index) => ({ id: index, title: String(index) })));
  assert.equal(contract.read("queue.state", { limit: 5 }).value.items.length, 5);
  await contract.execute("playback.open", "/tmp/fixture.wav");
  await contract.execute("playback.pause");
  assert.equal(state.status, "paused");
  await contract.execute("playback.play");
  assert.equal(state.status, "playing");
  contract.destroy();
  assert.equal(state.stateListeners.size, 0); assert.equal(queue.listeners.size, 0);
});

test("Media seek verifies backend position rather than optimistic UI state", async () => {
  const { contract, state, playback } = media();
  state.setTrack({ sourceUri: "/tmp/test.wav" }); state.setDuration(60);
  playback.seek = seconds => state.setPosition(seconds); // broken backend
  await assert.rejects(contract.execute("playback.seek", 20), { code: "VERIFICATION_FAILED" });
  assert.equal(state.position, 20);
  await assert.rejects(contract.execute("playback.seek", 70), { code: "INVALID_COMMAND_INPUT" });
});

test("Media rate verifies the backend's acknowledged rate, not the model", async () => {
  const { contract, state, playback } = media();
  state.setTrack({ sourceUri: "/tmp/test.wav" });
  await contract.execute("playback.rate.set", 1.5);
  assert.equal(playback.activeBackend.playbackRate, 1.5);
  playback.setPlaybackRate = value => state.setPlaybackRate(value); // decoder never applied it
  await assert.rejects(contract.execute("playback.rate.set", 2), { code: "VERIFICATION_FAILED" });
  assert.equal(state.playbackRate, 2, "only the model moved");
});

test("existing UiController adapter gets the same command handlers and schemas, and unregisters", async () => {
  const { contract } = media();
  const commands = new Map();
  contract.connectUi({ registerCommand: descriptor => { commands.set(descriptor.id, descriptor); return () => commands.delete(descriptor.id); } });
  const outcome = await commands.get("playback.volume.set").run(0.3);
  assert.equal(outcome.verification.passed, true);
  assert.equal(commands.get("playback.volume.set").inputSchema.maximum, 1);
  assert.equal(commands.get("app.state.read").run({ id: "playback.state" }).value.volume, 0.3);
  contract.destroy(); assert.equal(commands.size, 0);
});

test("Media queue rejects stale record positions and internal detail selection survives navigation", async () => {
  const { contract, queue } = media();
  await contract.execute("queue.append", ["/tmp/first.wav", "/tmp/second.wav"]);
  const revision = queue.revision;
  await contract.execute("queue.move", { index: 0, to: 1, revision });
  await assert.rejects(contract.execute("queue.remove", { index: 0, revision }), { code: "STALE_QUEUE" });
  await contract.execute("queue.remove", { index: 0, revision: queue.revision });
  assert.equal(queue.items.length, 1);
  await contract.execute("workspace.album.open", "Album");
  assert.equal(contract.read("workspace.state").value.view, "music");
  assert.equal(contract.read("workspace.state").value.selectedRecord.name, "Album");
  await contract.execute("workspace.music.select", "artists");
  assert.equal(contract.read("workspace.state").value.musicSubview, "artists");
  contract.destroy();
});

test("Media hotkey goes through the same validated feature command", async () => {
  const { contract, calls } = media();
  const errors = [];
  const shortcuts = new MediaShortcutManager(contract, error => errors.push(error));
  shortcuts._onKeyDown({ code: "ArrowDown", target: { tagName: "DIV" }, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1); assert.equal(errors.length, 0);
});

test("reusable Media scenario executes commands and verifies through the public contract", async () => {
  const { contract } = media();
  const outcome = await runContractScenario(contract, [
    { command: "workspace.view.select", input: "queue", requireVerification: true },
    { state: "workspace.state", path: "view", equals: "queue" },
    { command: "playback.volume.set", input: 0.4, requireVerification: true },
    { state: "playback.state", path: "volume", near: 0.4, tolerance: 0.001 }
  ]);
  assert.equal(outcome.passed, true);
  await assert.rejects(runContractScenario(contract, [{ state: "workspace.state", path: "view", equals: "wrong" }]), { code: "SCENARIO_ASSERTION_FAILED" });
});

test("static Media extraction derives IDs/schemas from component fields without executing app code", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const metadata = await extractComponentCapabilities(path.join(root, "subsystems/web-runtime/apps/media/src/client/components/OsMediaApp.js"), root, { packageRoot: path.join(root, "subsystems/web-runtime/apps/media/src/client") });
  const command = metadata.commands.find(item => item.id === "playback.volume.set");
  assert.deepEqual(command.inputSchema, { type: "number", minimum: 0, maximum: 1 });
  assert.equal(command.verification, true);
  assert.equal(metadata.states.length, 4);
  assert.ok(metadata.commands.every(item => item.schemaCoverage === "source-derived"));
});

test("delegated markup binding invokes the same capability and reports failures", async () => {
  const { contract, state } = media();
  let click; let removed = 0; const errors = [];
  const root = { contains: () => true, addEventListener: (_type, listener) => { click = listener; }, removeEventListener: () => removed++ };
  contract.bind(root, { onError: error => errors.push(error) });
  const button = { dataset: { command: "playback.volume.set", commandInput: "0.2" }, disabled: false };
  click({ target: { closest: () => button }, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.volume, 0.2);
  button.dataset.commandInput = "3";
  click({ target: { closest: () => button }, preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors[0].code, "INVALID_COMMAND_INPUT");
  contract.destroy(); assert.equal(removed, 1);
});
