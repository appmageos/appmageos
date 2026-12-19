// One player for system sounds (AudioEngineService.playEvent), themed with a fallback to
// the default AppMage set, gated by mute, category volume, the focus mode and Settings › Sound.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import AudioEngineService from "../src/server/services/AudioEngineService.js";
import { notificationSoundEvent } from "../src/server/services/OSNotificationService.js";
import { eventFallbacks, eventKind, loadDefaultSoundSet, resolveEventSound, ringtoneEvent, RINGTONE_EVENTS, soundGate } from "../src/server/helpers/sound-events.js";
import { checkSoundSet, RECIPES } from "../../../../../scripts/gen-default-sounds.mjs";

const REPO = path.resolve(import.meta.dirname, "../../../../..");
const APPS = path.join(REPO, "subsystems/web-runtime/apps");

// ---- resolution --------------------------------------------------------------------------------

test("an event resolves to the theme's file, else the default set, else silence; null in the theme silences it", async () => {
  const defaultSet = await loadDefaultSoundSet();
  assert.ok(defaultSet.dir, "the default sound set is found");
  const theme = { "message-new-instant": "/themes/x/sounds/msg.oga", "trash-empty": null };
  const themeSound = (name) => theme[name];

  assert.deepEqual(await resolveEventSound("message-new-instant", { themeSound, defaultSet }), { path: "/themes/x/sounds/msg.oga", event: "message-new-instant", source: "theme" });
  assert.equal((await resolveEventSound("trash-empty", { themeSound, defaultSet })).silent, true);
  const fallback = await resolveEventSound("screen-capture", { themeSound, defaultSet });
  assert.equal(fallback.source, "default");
  assert.equal(fallback.path, path.join(defaultSet.dir, "stereo/screen-capture.oga"));
  // No theme service at all: the default set alone.
  assert.equal((await resolveEventSound("screen-capture", { defaultSet })).source, "default");
  // Unknown everywhere: silent, never an error.
  assert.deepEqual(await resolveEventSound("appmage-nothing-here", { themeSound, defaultSet }), { silent: true, event: "appmage-nothing-here", source: "none" });
});

test("a dashed name falls back to its shorter forms, theme first at each step", async () => {
  assert.deepEqual(eventFallbacks("message-new-instant"), ["message-new-instant", "message-new", "message"]);
  const defaultSet = await loadDefaultSoundSet();
  const viaDefault = await resolveEventSound("device-added-usb", { defaultSet });
  assert.deepEqual([viaDefault.event, viaDefault.source], ["device-added", "default"]);
  const viaTheme = await resolveEventSound("device-added-usb", { themeSound: (n) => (n === "device-added" ? "/t/plug.oga" : undefined), defaultSet });
  assert.deepEqual([viaTheme.event, viaTheme.source, viaTheme.path], ["device-added", "theme", "/t/plug.oga"]);
});

test("each event has a kind from the set: calls and urgent alerts are alerts, UI feedback is feedback", async () => {
  const defaultSet = await loadDefaultSoundSet();
  assert.equal(eventKind("phone-incoming-call", defaultSet), "alert");
  assert.equal(eventKind("battery-low", defaultSet), "alert");
  assert.equal(eventKind("message-new-instant", defaultSet), "event");
  assert.equal(eventKind("audio-volume-change", defaultSet), "feedback");
  assert.equal(eventKind("desktop-login", defaultSet), "feedback");
  // A screenshot made no sound on a fresh install (feedback sounds are off by default)
  assert.equal(eventKind("screen-capture", defaultSet), "event");
  assert.equal(eventKind("appmage-unknown", defaultSet), "event");
  for (const id of Object.values(RINGTONE_EVENTS)) assert.equal(eventKind(id, defaultSet), "alert", id);
  assert.equal(ringtoneEvent("chime"), "appmage-ringtone-chime");
  assert.equal(ringtoneEvent(undefined), "phone-incoming-call");
  assert.equal(ringtoneEvent("no-such"), "phone-incoming-call");
});

// ---- gating ------------------------------------------------------------------------------------

test("mute, a silent category, Reduce Sounds, the focus mode and the feedback switch each silence what they should", () => {
  assert.deepEqual(soundGate({ kind: "event" }), { play: true });
  assert.equal(soundGate({ kind: "alert", muted: true }).reason, "muted");
  assert.equal(soundGate({ kind: "alert", categoryVolume: 0 }).reason, "category-silent");
  // Reduce Sounds: only calls and urgent alerts.
  assert.equal(soundGate({ kind: "event", settings: { reduceSounds: true } }).reason, "reduce-sounds");
  assert.equal(soundGate({ kind: "feedback", settings: { reduceSounds: true, feedbackSounds: true } }).reason, "reduce-sounds");
  assert.deepEqual(soundGate({ kind: "alert", settings: { reduceSounds: true } }), { play: true });
  // Focus mode: unless the caller decided with its own rules (a notification's priority).
  assert.equal(soundGate({ kind: "event", focusOn: true }).reason, "focus");
  assert.deepEqual(soundGate({ kind: "event", focusOn: true, focusChecked: true }), { play: true });
  assert.deepEqual(soundGate({ kind: "alert", focusOn: true }), { play: true });
  // Feedback sounds are off by default; event sounds on.
  assert.equal(soundGate({ kind: "feedback" }).reason, "feedback-off");
  assert.deepEqual(soundGate({ kind: "feedback", settings: { feedbackSounds: true } }), { play: true });
  assert.equal(soundGate({ kind: "event", settings: { eventSounds: false } }).reason, "event-sounds-off");
  // A Settings preview skips the person's choices, never mute.
  assert.deepEqual(soundGate({ kind: "feedback", settings: { reduceSounds: true }, preview: true }), { play: true });
  assert.equal(soundGate({ kind: "feedback", preview: true, muted: true }).reason, "muted");
});

function engine({ settings = {}, dnd = false, muted = false, themeSound } = {}) {
  const services = {
    OSConfigurationService: { getSettings: async (name) => (name === "sounds" ? settings : {}) },
    OSNotificationService: { isDndEnabled: () => dnd },
    ...(themeSound ? { ThemeService: { themeSound } } : {}),
  };
  const appServer = { io: { emit() {} }, getService: async (name) => { if (!services[name]) throw new Error(`no ${name}`); return services[name]; } };
  const service = new AudioEngineService(appServer);
  const plays = [];
  service.playFile = async (args) => { plays.push(args); return { sessionId: `s${plays.length}`, role: args.role, status: "playing" }; };
  service._sinkMuted = async () => muted;
  return { service, plays };
}

test("playEvent plays the theme's file with the category's volume, and the default set without a theme", async () => {
  const { service, plays } = engine({ themeSound: (n) => (n === "message-new-instant" ? "/themes/x/msg.oga" : undefined) });
  service.categoryVolumes.notification = 50;
  const result = await service.playEvent("message-new-instant", { focusChecked: true });
  assert.equal(result.played, true);
  assert.equal(result.source, "theme");
  assert.equal(plays[0].filePath, "/themes/x/msg.oga");
  assert.equal(plays[0].role, "Notification");
  assert.equal(plays[0].volume, 0.5);
  const wake = await service.playEvent("appmage-assistant-wake");
  assert.equal(wake.source, "default");
  assert.match(plays[1].filePath, /stereo\/appmage-assistant-wake\.oga$/u);
});

test("playEvent follows ThemeService.themeSound's answer (specs/themes.md §5): theme file, silent, or the default set", async () => {
  const answers = {
    "message-new-instant": { event: "message-new-instant", file: "/home/p/.local/share/appmage/themes/t/sounds/m.oga", source: "theme" },
    "trash-empty": { event: "trash-empty", file: null, source: "silent" },
  };
  const { service, plays } = engine({ settings: { feedbackSounds: true }, themeSound: async (event) => answers[event] || { event, file: null, source: "default" } });
  assert.equal((await service.playEvent("message-new-instant", { focusChecked: true })).source, "theme");
  assert.equal(plays[0].filePath, answers["message-new-instant"].file);
  assert.equal((await service.playEvent("trash-empty")).reason, "theme-silent");
  const fallback = await service.playEvent("device-added");
  assert.deepEqual([fallback.played, fallback.source], [true, "default"]);
});

test("playEvent: a ringtone loops on the call volume and still rings with Reduce Sounds; ordinary sounds don't", async () => {
  const { service, plays } = engine({ settings: { reduceSounds: true } });
  service.categoryVolumes.communication = 90;
  assert.equal((await service.playEvent("message-new-instant")).reason, "reduce-sounds");
  const ring = await service.playEvent("appmage-ringtone-chime", { category: "communication", loop: true, focusChecked: true });
  assert.equal(ring.played, true);
  assert.deepEqual([plays.length, plays[0].role, plays[0].loop, plays[0].volume], [1, "Communication", true, 0.9]);
});

test("playEvent: a focus mode silences the Assistant chime unless the caller decided, and mute silences everything", async () => {
  const focused = engine({ dnd: true });
  assert.equal((await focused.service.playEvent("dialog-error")).reason, "focus");
  assert.equal((await focused.service.playEvent("dialog-error", { focusChecked: true })).played, true);
  const muted = engine({ muted: true });
  assert.equal((await muted.service.playEvent("phone-incoming-call", { loop: true })).reason, "muted");
  assert.equal(muted.plays.length, 0);
});

test("playEvent: feedback sounds are off by default, a preview still plays, the theme can silence an event", async () => {
  const { service, plays } = engine({ themeSound: (n) => (n === "camera-shutter" ? null : undefined) });
  assert.equal((await service.playEvent("trash-empty")).reason, "feedback-off");
  assert.equal((await service.playEvent("trash-empty", { preview: true })).played, true);
  assert.equal((await service.playEvent("camera-shutter")).reason, "theme-silent");
  assert.equal(plays.length, 1);
  await assert.rejects(service.playEvent("../../etc/passwd"), { code: "INVALID_SOUND_EVENT" });
});

test("the volume tick plays once after the last change", async () => {
  const { service, plays } = engine({ settings: { feedbackSounds: true } });
  for (let i = 0; i < 5; i++) assert.equal((await service.playEvent("audio-volume-change")).reason, "scheduled");
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.equal(plays.length, 1);
  assert.match(plays[0].filePath, /audio-volume-change\.oga$/u);
});

test("a notification names its sound event by urgency and category; a server caller may pick battery-low", () => {
  assert.equal(notificationSoundEvent({}), "message-new-instant");
  assert.equal(notificationSoundEvent({ urgency: "critical" }), "dialog-warning");
  assert.equal(notificationSoundEvent({ category: "mail" }), "message-new-email");
  assert.equal(notificationSoundEvent({ category: "power", soundEvent: "battery-low" }), "battery-low");
  assert.equal(notificationSoundEvent({ soundEvent: "phone-incoming-call" }), "message-new-instant");
});

// ---- every caller goes through playEvent ------------------------------------------------------------

// Who may start an audio player process itself, and why. Everything else plays through the engine.
const PLAYER_ALLOWED = new Map([
  ["system-ui-server/src/server/services/AudioEngineService.js", "the engine itself"],
  ["system-ui-server/src/server/core/voice/SystemSentencePlayer.js", "the Assistant's pre-recorded speech (a voice, not a system sound)"],
  ["system-ui-server/src/server/core/voice/PipeWireVoiceSession.js", "live voice capture and playback"],
  ["system-ui-server/src/server/services/LiveCaptionService.js", "captures audio for captions (records, plays nothing)"],
  ["system-ui-server/src/server/helpers/os-config/Audio.js", "the speaker test tone of Settings › Sound"],
]);
const PLAYER = /["'`](pw-play|pw-cat|paplay|aplay|pacat|gst-play-1\.0|canberra-gtk-play|ffplay)\b/u;

async function sourceFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (["node_modules", "vendor", "tests", "dist"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await sourceFiles(full, out);
    else if (/\.(m?js)$/u.test(entry.name) && !entry.name.endsWith(".transpiled.mjs")) out.push(full);
  }
  return out;
}

/** Problems in an apps tree: a player spawned outside the engine, a playSound caller, in-page synthesis. */
export async function soundCallerProblems(appsDir) {
  const problems = [];
  for (const app of await readdir(appsDir)) {
    for (const file of await sourceFiles(path.join(appsDir, app, "src"))) {
      const rel = path.relative(appsDir, file);
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*)/u.test(line)) return;
        if (PLAYER.test(line) && !PLAYER_ALLOWED.has(rel)) problems.push(`${rel}:${i + 1} starts an audio player itself (use AudioEngineService.playEvent)`);
        if (/AudioEngineRpc\.playSound|\.playSound\(\{/u.test(line) && !/AudioEngine(Service|Rpc)\.js$/u.test(rel)) problems.push(`${rel}:${i + 1} plays a sound by alias (use playEvent with an event name)`);
      });
    }
  }
  const camera = await readFile(path.join(appsDir, "camera/src/client/components/OsCameraApp.js"), "utf8").catch(() => "");
  if (/AudioContext/u.test(camera)) problems.push("camera/src/client/components/OsCameraApp.js synthesises its shutter in the page (use the camera-shutter event)");
  return problems;
}

test("every system sound goes through playEvent: no player spawned outside the engine, no playSound callers", async () => {
  assert.deepEqual(await soundCallerProblems(APPS), []);
});

test("every event named in code exists in the default set", async () => {
  const defaultSet = await loadDefaultSoundSet();
  const named = new Set();
  for (const file of await sourceFiles(APPS)) {
    const text = await readFile(file, "utf8");
    for (const m of text.matchAll(/playEvent(?:OncePerLogin)?\??\.?\(\s*"([a-z0-9-]+)"/gu)) named.add(m[1]);
    for (const m of text.matchAll(/AudioEngineRpc\.playEvent",\s*\{\s*event:\s*"([a-z0-9-]+)"/gu)) named.add(m[1]);
  }
  for (const event of ["appmage-camera-timer", "camera-shutter", "screen-capture", "appmage-avatar-cue", "complete", ...Object.values(RINGTONE_EVENTS)]) named.add(event);
  assert.ok(named.size >= 10, `found ${named.size} events in code`);
  for (const event of named) assert.ok(defaultSet.byEvent.has(event), `${event} is in the default set`);
});

// ---- the default set ---------------------------------------------------------------------------

test("the default sound set's manifest matches its files, licence, limits and recipes", async () => {
  const { problems, manifest } = await checkSoundSet();
  assert.deepEqual(problems, []);
  assert.equal(manifest.sounds.length, RECIPES.length);
  assert.ok(manifest.totalBytes < 600 * 1024, `the whole set is small (${manifest.totalBytes} B)`);
  for (const sound of manifest.sounds) {
    assert.match(sound.file, /^stereo\/[a-z0-9-]+\.oga$/u);
    assert.ok(Math.abs(sound.loudness[sound.loudness.levelledBy === "integrated" ? "integrated" : "momentaryMax"] - sound.loudness.target) <= 1.5, `${sound.event} is levelled to its target`);
  }
  const licence = await readFile(path.join(REPO, "mkosi.extra/usr/share/sounds/appmage/LICENSE"), "utf8");
  assert.match(licence, /CC0 1\.0/u);
  assert.match(await readFile(path.join(REPO, "mkosi.extra/usr/share/sounds/appmage/index.theme"), "utf8"), /^\[Sound Theme\]/mu);
});

// ---- settings ----------------------------------------------------------------------------------

test("the sounds settings group: schema, defaults (feedback off) and the Settings › Sound rows agree", async () => {
  const schema = JSON.parse(await readFile(path.join(APPS, "system-ui-server/src/server/helpers/os-config/settings-schema.json"), "utf8"));
  const defaults = JSON.parse(await readFile(path.join(APPS, "system-ui-server/src/server/defaults/sounds.json"), "utf8"));
  const group = schema.groups.sounds;
  assert.deepEqual(Object.keys(group.settings).sort(), Object.keys(defaults).sort());
  assert.deepEqual(defaults, { eventSounds: true, feedbackSounds: false, reduceSounds: false });
  for (const spec of Object.values(group.settings)) assert.ok(spec.type === "boolean" && spec.intents.length >= 3);
  const { SYSTEM_SOUND_ROWS } = await import("../../settings/src/client/components/panels/AudioPanel.js");
  assert.deepEqual(SYSTEM_SOUND_ROWS.map((r) => r.key).sort(), Object.keys(defaults).sort());
  for (const lang of ["en", "es", "hi", "ta", "ar"]) {
    const dict = JSON.parse(await readFile(path.join(APPS, `system-ui-server/src/client/i18n/${lang}.json`), "utf8"));
    for (const text of [...SYSTEM_SOUND_ROWS.flatMap((r) => [r.label, r.desc]), "System sounds", "Play a sample", "The style's ringtone"]) {
      assert.ok(dict[text], `${lang}: ${text}`);
    }
  }
});

// Taking a screenshot made no sound on a fresh install. The tool plays "screen-capture",
// which was a feedback sound, and feedback sounds are off by default. It confirms the capture the person asked for.
test("regression: a screenshot plays its sound with the default settings", async () => {
  const { service, plays } = engine();
  const result = await service.playEvent("screen-capture");
  assert.equal(result.played, true, JSON.stringify(result));
  assert.equal(plays.length, 1);
});
