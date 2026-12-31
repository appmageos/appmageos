import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { MediaShortcutManager } from "../src/client/MediaShortcutManager.js";
import { mediaContract } from "./helpers/media-component-fixture.js";
import { HUMAN_SELECTORS, STORAGE_PREFIX, chooseTestVolume, humanBatches, planStorageRestore, preflightDecision, systemMatches } from "../../../../../scripts/test/media-live-contract.mjs";
import { semanticResult } from "../../../../../scripts/test/appmage-live-lib.mjs";

const repo = new URL("../../../../../", import.meta.url);
const source = relative => fs.readFileSync(fileURLToPath(new URL(relative, repo)), "utf8");
const media = relative => source(`subsystems/web-runtime/apps/media/src/client/${relative.replace(/^media\/(core|playback)\//, "").replace(/^media\//, "components/")}`);
const script = source("scripts/test/media-live-contract.mjs");
const wrapper = source("scripts/just/test-media-live.sh");
const shared = source("scripts/lib/live-contract-run.sh");
const idle = { daemon: { status: "idle", track: null }, controls: { volume: 40, isMuted: false }, mediaWindows: [], mediaControllers: [] };

// ---- preflight fails closed ---------------------------------------------------------------------------------------------------
test("preflight allows only an idle daemon, a readable system volume and no other Media window or controller", () => {
  assert.deepEqual(preflightDecision(idle), { safe: true, problems: [] });
  for (const status of ["playing", "paused", "loading", "buffering"]) assert.match(preflightDecision({ ...idle, daemon: { status, track: null } }).problems[0], /USER_PLAYBACK_ACTIVE/u, status);
  assert.match(preflightDecision({ ...idle, daemon: { status: "idle", track: { title: "x" } } }).problems[0], /USER_TRACK_LOADED/u);
  assert.match(preflightDecision({ ...idle, daemon: null }).problems[0], /UNREADABLE_DAEMON_PLAYBACK/u);
  assert.match(preflightDecision({ ...idle, daemon: { track: null } }).problems[0], /UNREADABLE_DAEMON_PLAYBACK/u);
  assert.match(preflightDecision({ ...idle, controls: null }).problems[0], /UNREADABLE_SYSTEM_VOLUME/u);
  assert.match(preflightDecision({ ...idle, controls: { volume: NaN, isMuted: false } }).problems[0], /UNREADABLE_SYSTEM_VOLUME/u);
  assert.match(preflightDecision({ ...idle, controls: { volume: 40 } }).problems[0], /UNREADABLE_SYSTEM_VOLUME/u);
  assert.match(preflightDecision({ ...idle, mediaWindows: [{ id: "w1" }] }).problems[0], /MEDIA_WINDOW_OPEN/u);
  assert.match(preflightDecision({ ...idle, mediaControllers: [{ controllerInstanceId: "c" }] }).problems[0], /MEDIA_CONTROLLER_CONNECTED/u);
  assert.equal(preflightDecision({ daemon: null, controls: null, mediaWindows: [{}], mediaControllers: [{}] }).problems.length, 4, "every problem is reported, none short-circuits");
});

test("the test volume is never louder than the user's and is skipped when it cannot differ safely", () => {
  for (const original of [0.1, 0.25, 0.5, 0.8, 1, 1.5]) {
    const chosen = chooseTestVolume(original);
    assert.ok(chosen === null || (chosen <= original - 0.05 && chosen >= 0.05), `volume ${original} -> ${chosen}`);
  }
  for (const unsafe of [0, 0.05, 0.09, NaN, undefined, "loud"]) assert.equal(chooseTestVolume(unsafe), null, String(unsafe));
});

test("storage restoration plans set what changed, remove what the fixture added, and are empty when equal", () => {
  const before = { [`${STORAGE_PREFIX}volume`]: "0.4", [`${STORAGE_PREFIX}session_state`]: "{\"queue\":[1]}" };
  assert.deepEqual(planStorageRestore(before, before), { set: {}, remove: [] });
  const after = { ...before, [`${STORAGE_PREFIX}volume`]: "0.2", [`${STORAGE_PREFIX}visualizerMode`]: "off" };
  assert.deepEqual(planStorageRestore(before, after), { set: { [`${STORAGE_PREFIX}volume`]: "0.4" }, remove: [`${STORAGE_PREFIX}visualizerMode`] });
  const deleted = { [`${STORAGE_PREFIX}volume`]: "0.4" };
  assert.deepEqual(planStorageRestore(before, deleted).set, { [`${STORAGE_PREFIX}session_state`]: "{\"queue\":[1]}" }, "a key the fixture deleted is written back");
});

test("system comparison needs both the volume (within tolerance) and the mute flag to match", () => {
  const expected = { volume: 40, isMuted: false };
  assert.equal(systemMatches(expected, { volume: 41, isMuted: false }), true);
  assert.equal(systemMatches(expected, { volume: 43, isMuted: false }), false);
  assert.equal(systemMatches(expected, { volume: 40, isMuted: true }), false);
  assert.equal(systemMatches(expected, { volume: NaN, isMuted: false }), false);
  assert.equal(systemMatches(expected, undefined), false);
});

// ---- the human phases target controls that really exist in production --------------------------------------------------------
test("every human-control selector appears exactly once in the production playback bar template", () => {
  const bar = media("media/shell/MediaPlaybackBar.js");
  for (const [name, selector] of Object.entries(HUMAN_SELECTORS)) {
    const className = selector.slice(1);
    const occurrences = [...bar.matchAll(new RegExp(`class="[^"]*\\b${className}\\b`, "gu"))].length;
    assert.equal(occurrences, 1, `${name} (${selector}) must be defined once in MediaPlaybackBar.js`);
  }
});

test("human batches are exact file-based steps: clicks on those controls, real shortcut codes, and a seek that fires input and change", () => {
  const batches = humanBatches();
  assert.deepEqual(batches.inspect.map(step => step.selector), Object.values(HUMAN_SELECTORS));
  assert.ok(batches.inspect.every(step => step.action === "inspect"));
  for (const name of ["shuffleClick", "repeatClick", "queueClick", "muteClick", "playPauseClick", "rateClick"]) assert.equal(batches[name][0].action, "click", name);
  const shortcuts = media("media/core/MediaShortcutManager.js");
  for (const step of [...batches.muteKey, ...batches.volumeDownKey, ...batches.volumeUpKey, ...batches.spaceKey]) {
    assert.equal(step.action, "key");
    assert.match(shortcuts, new RegExp(`e\\.code === "${step.code}"`, "u"), `${step.code} is handled by MediaShortcutManager`);
  }
  assert.notEqual(batches.spaceKey[0].key, " ", "a literal space would be converted into a click by the batch runner and bypass the shortcut manager");
  const seek = batches.seekSlider(5)[0];
  assert.equal(seek.action, "eval");
  assert.ok(seek.code.includes("'input'") && seek.code.includes("'change'") && seek.code.includes("String(5)"));
  // run the generated step against a minimal DOM: it must set the value and then fire input before change, like a human drag
  const fired = [];
  const slider = { value: "0", dispatchEvent: event => fired.push([event.type, slider.value]) };
  class FakeEvent { constructor(type) { this.type = type; } }
  const value = new Function("document", "Event", `return (() => { ${seek.code} })();`)({ querySelector: selector => (selector === HUMAN_SELECTORS.seek ? slider : null) }, FakeEvent);
  assert.equal(value, "5");
  assert.deepEqual(fired, [["input", "5"], ["change", "5"]]);
  assert.throws(() => new Function("document", "Event", `return (() => { ${seek.code} })();`)({ querySelector: () => null }, FakeEvent), /seek slider missing/u);
});

test("the real shortcut manager runs the commands the fixture relies on, ignores text inputs and modified keys, and detaches", () => {
  const dispatched = [];
  const registry = { execute: async (id, input) => { dispatched.push([id, input]); } };
  const manager = new MediaShortcutManager(registry, () => assert.fail("no command error expected"));
  const listeners = new Map();
  const target = { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); } };
  manager.attach(target);
  const press = (code, extra = {}) => listeners.get("keydown")({ code, target: { tagName: "BODY" }, preventDefault() {}, ...extra });
  press("Space"); press("ArrowDown"); press("ArrowUp"); press("KeyM");
  assert.deepEqual(dispatched, [["playback.toggle", {}], ["playback.volume.adjust", -0.05], ["playback.volume.adjust", 0.05], ["playback.muted.toggle", {}]]);
  press("KeyM", { ctrlKey: true });
  press("Space", { target: { tagName: "INPUT" } });
  assert.equal(dispatched.length, 4, "modified keys and text inputs do not trigger shortcuts");
  press("Space", { key: " ", target: { tagName: "BUTTON" } });
  assert.equal(dispatched.length, 4, "Space presses the button that was reached with Tab");
  manager.detach(target);
  assert.equal(listeners.size, 0);
});

// ---- production registration: the real controller, no permissive duplicate-register mock --------------------------------------
function fakeMedia() {
  const listeners = new Set();
  const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const state = { status: "idle", position: 0, duration: 0, volume: 0.5, muted: false, playbackRate: 1, repeatMode: "off", shuffle: false, currentTrack: null, subscribeState: subscribe };
  const queue = { items: [], revision: 0, currentIndex: -1, getCurrent: () => null, hasNext: () => false, hasPrevious: () => false, subscribe, clear() {} };
  const playback = { state, queue, stop: async () => {} };
  const workspace = { playback, inspectView: undefined };
  const workspaceState = { activeTab: "home", subscribe, activeMusicSubtab: "songs", activeRadioSubtab: "explore", searchQuery: "", activeModal: null, isVideoFullscreen: false, sidebarCollapsed: false, viewDetailContext: null };
  return { playbackController: playback, workspaceController: workspace, workspaceState };
}
const realController = () => { const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map(); return controller; };

test("connecting the Media contract registers every command once on the real controller; a second connection is rejected, not tolerated", () => {
  const registry = mediaContract(fakeMedia());
  const controller = realController();
  const disconnect = registry.connectUi(controller);
  const ids = registry.describe().commands.map(item => item.id);
  assert.ok(ids.length >= 30, `expected the full Media command set, got ${ids.length}`);
  for (const id of ids) assert.ok(controller.commands.has(id), `${id} registered`);
  assert.ok(controller.commands.has("app.state.read") && controller.commands.has("app.events.read"));
  assert.equal(new Set(controller.commands.keys()).size, controller.commands.size);
  assert.throws(() => registry.connectUi(controller), /Duplicate agent command id/u);
  assert.deepEqual([...controller.commands.keys()].sort(), [...ids, "app.events.read", "app.state.read"].sort(), "a failed second connection leaves the first intact");
  disconnect();
  assert.equal(controller.commands.size, 0, "disconnecting removes every command it registered");
  assert.doesNotThrow(() => registry.connectUi(controller), "a clean reconnect works after disconnect");
  registry.destroy();
  assert.equal(controller.commands.size, 0, "destroy releases everything");
});

test("the playback bar's data-command bindings name commands that exist in the registry", () => {
  const bar = media("media/shell/MediaPlaybackBar.js");
  const block = bar.slice(bar.indexOf("const bindings = {"), bar.indexOf("};", bar.indexOf("const bindings = {")));
  const bound = [...block.matchAll(/"([a-z]+\.[a-z.]+)"/gu)].map(match => match[1]);
  const known = new Set(mediaContract(fakeMedia()).describe().commands.map(item => item.id));
  assert.ok(bound.length >= 6);
  for (const id of bound) assert.ok(known.has(id), `${id} is bound in the UI but unknown to the contract`);
  for (const selector of ["play-pause", "shuffle", "repeat", "volume"]) assert.ok(block.includes(`.media-btn-${selector}`), selector);
});

test("unsupported verification is never converted into a pass by the live adapter", () => {
  const target = { controllerInstanceId: "c", generation: 1 };
  const response = result => ({ ok: true, results: [{ ok: true, value: { result, after: target, verification: { supported: true, passed: true } } }] });
  const unsupported = semanticResult(response({ result: { done: true }, verification: { supported: false } }), target, "playback.stop");
  assert.equal(unsupported.verification.supported, false);
  assert.equal(unsupported.verification.passed, undefined);
  assert.throws(() => semanticResult(response({ result: {}, verification: { supported: true, passed: false } }), target, "playback.stop"));
  assert.throws(() => semanticResult(response({ done: true }), target, "playback.stop"), /ApplicationContract outcome/u);
});

// ---- static gates on the installed scenario itself ----------------------------------------------------------------------------
test("the live fixture is wired to the production adapter and never unwraps results by hand", () => {
  assert.match(script, /import \{ semanticResult \} from "\.\/appmage-live-lib\.mjs"/u);
  assert.match(script, /semanticResult\(response, target, id\)/u);
  assert.ok(!/step\.value\.result/u.test(script), "no hand-rolled unwrapping of the controller result");
  assert.ok(!/console\./u.test(script), "structured stdout/stderr only");
});

test("mutation is gated behind the preflight, and the window is owned, locked and unique", () => {
  const firstMutation = Math.min(script.indexOf("DesktopAppRegistryRpc.launchApp"), script.indexOf('await command("workspace.'));
  const gate = script.indexOf("const decision = preflightDecision(");
  assert.ok(gate > 0 && gate < firstMutation, "preflight must come before the first launch or command");
  assert.match(script, /startupIntent: "new", windowInstanceId: instance/u);
  assert.match(script, /AMBIGUOUS_TARGET/u);
  assert.match(script, /target = Object\.fromEntries\(\["appId", "surface", "windowInstanceId", "controllerInstanceId", "generation"\]/u);
  assert.match(script, /error\.code = "UNSAFE_TO_MUTATE"/u);
  const decisionBlock = script.slice(gate, script.indexOf("systemBefore = controls;"));
  assert.ok(!/command\(|launchApp|setSystemControl|setItem/u.test(decisionBlock), "the decision block performs no mutation");
});

test("every human-input phase is a file-based batch against the exact controller instance, after a live DOM inspection", () => {
  assert.match(script, /"ui", "batch", file, "--surface", target\.controllerInstanceId/u);
  assert.match(script, /writeFile\(file, JSON\.stringify\(\{ steps \}\)\)/u);
  assert.ok(script.indexOf('batch("inspect"') > 0 && script.indexOf('batch("inspect"') < script.indexOf('batch("queue-open"'), "inspection precedes the first click");
  assert.match(script, /Each human control selector must match exactly one element/u);
  for (const phase of ["queue-open", "shuffle-click", "repeat-click", "mute-click", "mute-key", "volume-down-key", "playpause-pause", "space-pause", "seek-slider", "rate-click"]) assert.ok(script.includes(`batch(\`${phase}`) || script.includes(`batch("${phase}"`), `phase ${phase}`);
  assert.match(script, /result\.results\.every\(step => step\.ok === true\)/u, "per-step results are asserted, not just the top-level ok");
});

test("human effects are verified against independent backends, not just app state", () => {
  assert.match(script, /await daemon\(\)\)\.status === "paused"/u);
  assert.match(script, /\(await system\(\)\)\.isMuted/u);
  assert.match(script, /Math\.abs\(\(await daemon\(\)\)\.position - 5\)/u);
  assert.match(script, /playbackRate === 1\.25/u);
});

test("cleanup restores everything, observes disconnection, and passing evidence is printed only after it", () => {
  const finallyAt = script.indexOf("} finally {");
  const pass = script.indexOf("passed: true");
  assert.ok(finallyAt > 0 && pass > finallyAt, "the only success output is inside finally, after the cleanup steps");
  assert.equal([...script.matchAll(/passed: true/gu)].length, 1);
  const cleanupBlock = script.slice(finallyAt);
  const order = ["stopTrack", "deletePlaylist", "_handleWindowClose", "localStorage.setItem(key, value)", "_mediaClosed = true", "owned controller disconnect", "closeOwnedAppFixture", "verify pre-launch storage", "SystemRpc.setSystemControl", "remove fixture directory", "passed: true"].map(marker => cleanupBlock.indexOf(marker));
  assert.ok(order.every(index => index > 0), `missing cleanup marker: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, "cleanup steps run in the documented order");
  assert.match(script, /process\.exitCode = 1/u);
  assert.match(script, /cleanupProblems: problems/u);
  assert.match(script, /recoveryFile: storageBefore \? backupFile : null/u);
  const afterFinally = script.slice(script.indexOf("passed: true"));
  assert.ok(!/outcomes\.push/u.test(afterFinally));
});

test("persisted settings are snapshotted before the first state change and compared exactly after restoration", () => {
  assert.ok(script.indexOf('storageDiagnostic("snapshot"') < script.indexOf('rpc("DesktopAppRegistryRpc.launchApp"'));
  assert.ok(script.indexOf('writeFile(backupFile') < script.indexOf('rpc("DesktopAppRegistryRpc.launchApp"'));
  assert.match(script, /mode: 0o600, flag: "wx"/u);
  assert.match(script, /assert\.equal\(origin, storageOrigin/u);
  assert.match(script, /assert\.equal\(result\.generation, storageTarget\.generation/u);
  assert.match(script, /Persisted Media settings were not restored exactly/u);
  assert.match(script, /key\.startsWith\(\$\{JSON\.stringify\(STORAGE_PREFIX\)\}\)/u);
});

test("the fixture opens no network or radio source and plays only a generated tone it owns", () => {
  assert.ok(!/https?:\/\//u.test(script.replace(/^\s*\/\/.*$/gmu, "")), "no URL literals");
  const code = script.replace(/^\s*\/\/.*$/gmu, "").replace(/\s\/\/ .*$/gmu, "");
  assert.ok(!/radio|stream|workspace\.url|workspace\.radio/u.test(code), "no radio, stream or URL commands");
  assert.match(script, /Fixture mode must be 'synthetic' or omitted/u);
  assert.ok(script.includes("path.join(directory, \"contract-test.wav\")"), "the only played file lives in the owned temporary directory");
});

test("the wrapper ships the shared adapter, accepts only its own modes, and refuses before touching the instance", () => {
  assert.match(wrapper, /run_live_contract "\$instance" "\$script" "\$more" "\$uid" \$mode/u);
  assert.match(shared, /mktemp -d/u);
  assert.match(shared, /rm -rf "\$made"/u);
  assert.ok(wrapper.indexOf("Unsupported fixture") > 0 && wrapper.indexOf("Unsupported fixture") < wrapper.indexOf("run_live_contract"), "argument validation precedes any instance access");
  assert.match(wrapper, /\[\[ -n "\$mode" && "\$mode" != "synthetic" && "\$mode" != "jobs" && "\$mode" != "person" \]\]/u);
  assert.match(wrapper, /exit 2/u);
  assert.ok(!/ssh|scp|qga/iu.test(wrapper + shared), "no direct SSH/QGA");
});

test("Media cleanup has one close authority and requires observed batch generations", () => {
  assert.match(script, /import \{ closeOwnedAppFixture \} from "\.\/owned-app-fixture\.mjs"/u);
  assert.equal([...script.matchAll(/closeOwnedAppFixture\(\{/gu)].length, 1);
  assert.ok(!/AppMageWindow\.close|performAction|result\.generation \?\? target\.generation/u.test(script));
});

// ---- the static gates are falsifiable: degraded copies of the scenario are rejected ---------------------------------------------
function gateViolations(code) {
  const problems = [];
  const stripped = code.replace(/^\s*\/\/.*$/gmu, "").replace(/\s\/\/ .*$/gmu, "");
  if (!/import \{ semanticResult \} from "\.\/appmage-live-lib\.mjs"/u.test(code)) problems.push("adapter-import");
  const gate = code.indexOf("const decision = preflightDecision(");
  const launch = code.indexOf("DesktopAppRegistryRpc.launchApp");
  if (gate < 0 || launch < 0 || gate > launch) problems.push("preflight-before-launch");
  if (!/startupIntent: "new", windowInstanceId: instance/u.test(code)) problems.push("owned-window");
  const finallyAt = code.indexOf("} finally {");
  const passes = [...code.matchAll(/passed: true/gu)].map(match => match.index);
  if (passes.length !== 1 || finallyAt < 0 || passes[0] < finallyAt) problems.push("evidence-after-cleanup");
  if (!code.includes("_mediaClosed = true")) problems.push("storage-restore-race");
  if (!code.includes("owned controller disconnect")) problems.push("controller-disconnect");
  if (/https?:\/\//u.test(stripped)) problems.push("network-literal");
  if (!/"ui", "batch", file, "--surface", target\.controllerInstanceId/u.test(code)) problems.push("exact-instance-batches");
  if (/step\.value\.result/u.test(code)) problems.push("hand-unwrapped-results");
  return problems;
}

test("the real scenario passes every static gate and each degraded copy trips exactly the matching gate", () => {
  assert.deepEqual(gateViolations(script), []);
  const degraded = {
    "adapter-import": script.replace('import { semanticResult } from "./appmage-live-lib.mjs";', ""),
    "preflight-before-launch": script.replace("const decision = preflightDecision(", "const decision = await rpc(\"DesktopAppRegistryRpc.launchApp\", {}) && preflightDecision("),
    "owned-window": script.replace('startupIntent: "new", windowInstanceId: instance', 'startupIntent: "existing"'),
    "evidence-after-cleanup": script.replace("} finally {", "process.stdout.write(JSON.stringify({ passed: true }));\n  } finally {"),
    "storage-restore-race": script.replace("_mediaClosed = true", "_noop = true"),
    "controller-disconnect": script.replaceAll("owned controller disconnect", "skipped"),
    "network-literal": `${script}\nconst station = "https://radio.example/live";`,
    "exact-instance-batches": script.replace('"batch", file, "--surface", target.controllerInstanceId', '"batch", file, "--surface", "media"'),
    "hand-unwrapped-results": `${script}\nconst leaked = step.value.result;`
  };
  for (const [gate, variant] of Object.entries(degraded)) {
    assert.ok(gateViolations(variant).includes(gate), `degrading the scenario must trip the "${gate}" gate`);
  }
});

test("every job has a host check and a live check, and the live script knows it", () => {
  const plan = JSON.parse(source("subsystems/web-runtime/apps/media/tests/qualification.json"));
  const live = source("scripts/test/media-jobs-live-contract.mjs");
  const jobs = plan.operationInventory.jobs.map(job => job.id).sort(), of = kind => [...new Set(plan.qualification.checks.filter(check => check.kind === kind).flatMap(check => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs);
  assert.deepEqual(of("live"), jobs);
  for (const job of jobs) assert.ok(live.includes(`"${job}"`), job);
});
