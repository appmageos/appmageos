// Settings > Accessibility. The magnifier and colour filters go to the compositor
// (appmage-a11y over Wayfire IPC), the pointer size to wayfire.ini and GTK, live captions to
// LiveCaptionService; all are settings with intents so the Assistant changes the same things.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import Accessibility, { compositorStateFor, withCursorSize, cursorPixels, COLOR_FILTERS, screenReaderCommand, SCREEN_READER_UNIT } from "../src/server/helpers/os-config/Accessibility.js";
import { schemaDrift } from "../src/server/helpers/os-config/SettingsSchema.js";
import { getRunningCaptureSources } from "../src/server/helpers/os-config/Audio.js";
import LiveCaptionService, { captureArgs, rmsOfS16, CaptionLines } from "../src/server/services/LiveCaptionService.js";

const SERVER = new URL("../src/server/", import.meta.url).pathname;

test("every accessibility setting is described for the Assistant, with words people use", async () => {
  const schema = JSON.parse(await readFile(`${SERVER}helpers/os-config/settings-schema.json`, "utf8"));
  const defaults = JSON.parse(await readFile(`${SERVER}defaults/accessibility.json`, "utf8"));
  const drift = schemaDrift(schema, "accessibility", defaults);
  assert.deepEqual(drift, { undescribed: [], missing: [] });
  const s = schema.groups.accessibility.settings;
  assert.ok(s.magnifier.intents.includes("turn on the magnifier"));
  assert.ok(s.cursorSize.intents.includes("make the cursor bigger"));
  assert.ok(s.liveCaptions.intents.includes("turn on live captions"));
  assert.deepEqual(s.colorFilter.values, COLOR_FILTERS);
  assert.equal(defaults.magnifier, false, "nothing is on until the person turns it on");
  assert.equal(defaults.colorFilter, "none");
  assert.equal(defaults.liveCaptions, false);
});

const MAGNIFIER_DEFAULTS = { follow: "pointer", mode: "full", lensSize: 400 };

test("settings become what the compositor draws", () => {
  assert.deepEqual(compositorStateFor({ magnifier: false, magnifierZoom: 4, colorFilter: "none" }), { zoom: 1, filter: "none", ...MAGNIFIER_DEFAULTS });
  assert.deepEqual(compositorStateFor({ magnifier: true, magnifierZoom: 4, colorFilter: "deuteranopia" }), { zoom: 4, filter: "deuteranopia", ...MAGNIFIER_DEFAULTS });
  assert.deepEqual(compositorStateFor({ magnifier: true, magnifierZoom: 99, colorFilter: "rainbow" }), { zoom: 8, filter: "none", ...MAGNIFIER_DEFAULTS });
  assert.deepEqual(compositorStateFor({ magnifier: true }), { zoom: 2, filter: "none", ...MAGNIFIER_DEFAULTS });
});

test("the magnifier's follow mode, lens and lens size reach the compositor, checked and clamped", async () => {
  assert.deepEqual(compositorStateFor({ magnifier: true, magnifierZoom: 3, magnifierFollow: "focus", magnifierMode: "lens", magnifierLensSize: 600 }),
    { zoom: 3, filter: "none", follow: "focus", mode: "lens", lensSize: 600 });
  assert.deepEqual(compositorStateFor({ magnifier: true, magnifierFollow: "eyes", magnifierMode: "fisheye", magnifierLensSize: 5000 }),
    { zoom: 2, filter: "none", follow: "pointer", mode: "full", lensSize: 800 });
  assert.equal(compositorStateFor({ magnifierLensSize: 10 }).lensSize, 200);
  const schema = JSON.parse(await readFile(`${SERVER}helpers/os-config/settings-schema.json`, "utf8"));
  const defaults = JSON.parse(await readFile(`${SERVER}defaults/accessibility.json`, "utf8"));
  const s = schema.groups.accessibility.settings;
  assert.deepEqual(s.magnifierFollow.values, ["pointer", "focus"]);
  assert.deepEqual(s.magnifierMode.values, ["full", "lens"]);
  assert.deepEqual([s.magnifierLensSize.min, s.magnifierLensSize.max], [200, 800]);
  assert.ok(s.magnifierFollow.intents.includes("make the magnifier follow the keyboard"));
  assert.ok(s.magnifierMode.intents.includes("magnifier lens"));
  assert.ok(s.magnifierLensSize.intents.includes("make the lens bigger"));
  assert.deepEqual([defaults.magnifierFollow, defaults.magnifierMode, defaults.magnifierLensSize], ["pointer", "full", 400]);
});

test("the pointer size lands in wayfire.ini's [input], nothing else in the file changes", () => {
  const ini = "# my comment\n[core]\nplugins = a b\n\n[input]\nxkb_layout = us\ncursor_size = 24\n\n[command]\nbinding_x = <super> KEY_X\n";
  const out = withCursorSize(ini, cursorPixels("larger"));
  assert.equal(out, ini.replace("cursor_size = 24", "cursor_size = 48"));
  assert.equal(withCursorSize(out, 48), out, "unchanged when already right");
  const noKey = withCursorSize("[input]\nxkb_layout = us\n", 64);
  assert.match(noKey, /^\[input\]\ncursor_size = 64\nxkb_layout = us/u);
  assert.match(withCursorSize("[core]\nplugins = a\n", 32), /\[input\]\ncursor_size = 32\n$/u);
  assert.equal(cursorPixels("nonsense"), 24);
});

test("a change is applied: compositor IPC, the ini, GTK's cursor size and the captions service", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "a11y-"));
  const ini = path.join(dir, "wayfire.ini");
  await writeFile(ini, "[input]\ncursor_size = 24\n");
  const calls = [];
  const services = {
    AppMageCompositorService: { call: async (method, data) => { calls.push(["ipc", method, data]); return { result: "ok" }; } },
    OSProcessService: { runUserCommand: async (cmd) => { calls.push(["cmd", cmd]); } },
    LiveCaptionService: { configure: async (opts) => { calls.push(["captions", opts]); } },
  };
  const service = {
    log: { warn() {}, info() {}, debug() {} },
    appServer: { getService: async (name) => services[name] },
    getCurrentUserPath: () => ini,
    chownToUser() {},
  };
  const helper = new Accessibility(service);
  assert.equal(helper.boundSettingsName, "accessibility");
  await helper.onSettingsChanged({ magnifier: true, magnifierZoom: 3, colorFilter: "grayscale", cursorSize: "large", liveCaptions: true, liveCaptionsSource: "microphone" }, { user: { username: "me" } });
  assert.deepEqual(calls.find((c) => c[0] === "ipc"), ["ipc", "appmage-a11y/set", { zoom: 3, filter: "grayscale", ...MAGNIFIER_DEFAULTS }]);
  assert.match(await readFile(ini, "utf8"), /cursor_size = 32/u);
  assert.deepEqual(calls.filter((c) => c[0] === "cmd").slice(0, 2).map((c) => c[1]), [
    ["gsettings", "set", "org.gnome.desktop.interface", "cursor-size", "32"],
    ["systemctl", "--user", "set-environment", "XCURSOR_SIZE=32"],
  ]);
  assert.deepEqual(calls.find((c) => c[0] === "captions"), ["captions", { enabled: true, source: "microphone" }]);
});

test("the screen reader is a setting the Assistant can switch, off until the person turns it on", async () => {
  const schema = JSON.parse(await readFile(`${SERVER}helpers/os-config/settings-schema.json`, "utf8"));
  const defaults = JSON.parse(await readFile(`${SERVER}defaults/accessibility.json`, "utf8"));
  const s = schema.groups.accessibility.settings.screenReader;
  assert.equal(s.type, "boolean");
  assert.ok(s.intents.includes("turn on the screen reader") && s.intents.includes("turn off the screen reader"));
  assert.equal(defaults.screenReader, false);
});

test("turning the screen reader on starts Orca once as a user unit; off stops it", async () => {
  const [shell, flag, on] = screenReaderCommand(true);
  assert.deepEqual([shell, flag], ["sh", "-c"], "a fixed script, no value in it");
  assert.match(on, /command -v orca >\/dev\/null \|\| exit 3/u, "a missing Orca is reported, not ignored");
  assert.match(on, /screen-reader-enabled true/u);
  assert.match(on, new RegExp(`is-active -q ${SCREEN_READER_UNIT}\\.service \\|\\| systemd-run --user .*--unit=${SCREEN_READER_UNIT} .*/usr/bin/orca --replace`, "u"));
  const off = screenReaderCommand(false)[2];
  assert.match(off, /screen-reader-enabled false/u);
  assert.match(off, new RegExp(`systemctl --user stop ${SCREEN_READER_UNIT}\\.service`, "u"));
  assert.doesNotMatch(off, /systemd-run/u);
  assert.match(on, /RestartPreventExitStatus=SIGKILL/u, "an Orca replaced by another is not restarted into a fight");

  const cmds = [];
  let result = { success: true };
  const helper = new Accessibility({ appServer: { getService: async (name) => (name === "OSProcessService" ? { runUserCommand: async (cmd) => { cmds.push(cmd); return result; } } : null) } });
  const warnings = [];
  helper.log = { warn: (m, d) => warnings.push(d), debug() {}, info() {} };
  const user = { username: "me" };
  assert.equal(await helper.applyScreenReader({ screenReader: true }, user), true);
  assert.equal(await helper.applyScreenReader({ screenReader: true, magnifier: true }, user), true);
  assert.equal(cmds.length, 1, "another accessibility change does not restart Orca");
  await helper.applyScreenReader({ screenReader: false }, user);
  assert.equal(cmds.length, 2);
  assert.match(cmds[1].join(" "), /stop appmage-screen-reader/u);

  result = { success: false, code: 3, stderr: "" };
  assert.equal(await helper.applyScreenReader({ screenReader: true }, user), false, "a failed start is reported");
  assert.equal(warnings.at(-1).error, "Orca is not installed");
  result = { success: true };
  assert.equal(await helper.applyScreenReader({ screenReader: true }, user), true, "and is retried on the next change");
  assert.equal(cmds.length, 4);
});

test("a compositor without the plugin is reported, not thrown", async () => {
  const warnings = [];
  const helper = new Accessibility({ appServer: { getService: async () => ({ call: async () => ({ error: "no such method" }) }) } });
  helper.log = { warn: (m) => warnings.push(m), debug() {}, info() {} };
  assert.equal(await helper.applyCompositor({ magnifier: true }), false);
  assert.equal(warnings.length, 1);
});

test("recording an output's monitor is not 'microphone in use'; captions of the mic are", () => {
  const node = (id, props) => ({ id, info: { state: "running", props: { "media.class": "Stream/Input/Audio", ...props } } });
  const sources = getRunningCaptureSources([
    node(5, { "application.name": "appmage-live-captions", "node.name": "appmage-live-captions", "stream.capture.sink": "true" }),
    node(6, { "application.name": "appmage-live-captions", "node.name": "appmage-live-captions" }),
  ]);
  assert.equal(sources.find((s) => s.nodeId === 5).purpose, "monitor-playback");
  assert.equal(sources.find((s) => s.nodeId === 6).purpose, "captions");
});

// --- live captions -------------------------------------------------------------------------
function fakeCapture() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.exitCode = null;
  proc.killed = false;
  proc.kill = () => { proc.killed = true; proc.emit("exit", null, "SIGTERM"); return true; };
  return proc;
}

function captionsHarness() {
  const emitted = [];
  const spawned = [];
  const sent = [];
  let callbacks = null;
  let closed = 0;
  const ai = {
    backendManager: { resolveBackend: async () => ({ providerId: "deepgram", model: "nova-3" }) },
    manager: { startLiveTranscription: async (model, opts) => { callbacks = opts.callbacks; return { sendAudio: (b) => sent.push(b), close: () => { closed += 1; } }; } },
  };
  const appServer = { io: { emit: (e, p) => emitted.push([e, p]) }, getService: async (name) => (name === "AIInferenceService" ? ai : null) };
  const service = new LiveCaptionService(appServer, { spawn: (cmd, args) => { const p = fakeCapture(); spawned.push({ cmd, args, p }); return p; } });
  service.log = { info() {}, warn() {}, debug() {} };
  return { service, emitted, spawned, sent, transcript: (data) => callbacks.onTranscript(data), closed: () => closed };
}

const tone = (amp, samples = 1600) => { const b = Buffer.alloc(samples * 2); for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * amp), i * 2); return b; };

test("captions of the computer's sound record the output's monitor; of the mic, the default input", () => {
  assert.ok(captureArgs("system").join(" ").includes("stream.capture.sink=true"));
  assert.ok(!captureArgs("microphone").join(" ").includes("stream.capture.sink"));
  assert.ok(rmsOfS16(tone(8000)) > 0.1);
  assert.equal(rmsOfS16(Buffer.alloc(3200)), 0);
});

test("turning captions on listens, sends only sound (not silence) and shows the words", async () => {
  const h = captionsHarness();
  const state = await h.service.configure({ enabled: true, source: "system" });
  assert.equal(state.listening, true);
  assert.equal(h.spawned.length, 1);
  assert.equal(h.spawned[0].cmd, "pw-cat");
  h.spawned[0].p.stdout.emit("data", Buffer.alloc(3200));
  assert.equal(h.sent.length, 0, "silence is not sent");
  h.spawned[0].p.stdout.emit("data", tone(8000));
  assert.equal(h.sent.length, 1);
  h.transcript({ text: "hello there", isFinal: false });
  h.transcript({ text: "hello there friend", isFinal: true });
  const last = h.emitted.filter(([e]) => e === "live-captions:text").pop()[1];
  assert.deepEqual(last.lines, ["hello there friend"]);
  assert.equal(last.partial, "");
  assert.ok(h.emitted.some(([e, p]) => e === "live-captions:state" && p.listening === true && p.source === "system"));
});

test("turning captions off stops the recording and the speech-to-text, and clears the text", async () => {
  const h = captionsHarness();
  await h.service.configure({ enabled: true, source: "microphone" });
  h.transcript({ text: "one", isFinal: true });
  const off = await h.service.configure({ enabled: false });
  assert.equal(h.spawned[0].p.killed, true);
  assert.equal(h.closed(), 1);
  assert.deepEqual([off.enabled, off.listening, off.lines], [false, false, []]);
  const again = await h.service.configure({ enabled: false });
  assert.equal(again.enabled, false, "turning off twice is fine");
});

test("switching what captions listen to restarts the recording with the new source", async () => {
  const h = captionsHarness();
  await h.service.configure({ enabled: true, source: "system" });
  await h.service.configure({ enabled: true, source: "system" });
  assert.equal(h.spawned.length, 1, "same settings: nothing restarts");
  await h.service.configure({ enabled: true, source: "microphone" });
  assert.equal(h.spawned.length, 2);
  assert.equal(h.spawned[0].p.killed, true);
  assert.ok(!h.spawned[1].args.join(" ").includes("stream.capture.sink"));
  await h.service.configure({ enabled: false });
});

test("caption lines keep the last few finished lines and the one being spoken", () => {
  const lines = new CaptionLines(2);
  lines.add({ text: "a", isFinal: true });
  lines.add({ text: "b", isFinal: true });
  lines.add({ text: "c", isFinal: true });
  assert.deepEqual(lines.add({ text: "d…", isFinal: false }), { lines: ["b", "c"], partial: "d…" });
});
