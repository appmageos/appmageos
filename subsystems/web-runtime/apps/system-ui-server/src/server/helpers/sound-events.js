// System sounds by event: which file an event plays, and whether it may play now.
// One player, AudioEngineService.playEvent, uses both. Event names follow the freedesktop sound
// naming spec (message-new-instant, phone-incoming-call ...); our own start with "appmage-".
//
// Lookup per event: the active theme's sound, then the default AppMage set (Orion's sounds,
// /usr/share/sounds/appmage, made by scripts/gen-default-sounds.mjs), then silence. A theme may
// name an event null: it is silent in that theme. A dashed name falls back to its shorter forms
// (message-new-instant, then message-new, then message), each tried in the theme then the set.
//
// The theme's side is a function `themeSound(event)` (ThemeService, theme manifest v2): an
// absolute file path, null for "silent here", undefined for "this theme has nothing to say".
import { readFile } from "node:fs/promises";
import path from "node:path";

export const DEFAULT_SOUND_SET_DIRS = [
  "/usr/share/sounds/appmage",
  path.join(import.meta.dirname, "../../../../../../../mkosi.extra/usr/share/sounds/appmage"),
];
/** Where the default set is installed: aliases of the old playSound names point here. */
export const INSTALLED_SOUND_SET_DIR = DEFAULT_SOUND_SET_DIRS[0];

// kind: alert plays with Reduce Sounds and in a focus mode (calls and urgent notifications are
// decided by their caller first); event is notifications, the Assistant and captures (Settings ›
// Sound › "Notification and Assistant sounds"); feedback is UI feedback (off unless turned on).
export const SOUND_KINDS = ["alert", "event", "feedback"];
export const EVENT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/** message-new-instant -> [message-new-instant, message-new, message]. */
export function eventFallbacks(event) {
  const parts = String(event || "").split("-");
  return parts.map((_, i) => parts.slice(0, parts.length - i).join("-")).filter(Boolean);
}

let cachedSet = null;
/** The default set: { dir, manifest, byEvent }. Read once (the set is part of the image). */
export async function loadDefaultSoundSet({ dirs = DEFAULT_SOUND_SET_DIRS, reload = false } = {}) {
  if (cachedSet && !reload) return cachedSet;
  for (const dir of dirs) {
    const manifest = await readFile(path.join(dir, "manifest.json"), "utf8").then(JSON.parse).catch(() => null);
    if (!manifest?.sounds) continue;
    const byEvent = new Map(manifest.sounds.map((s) => [s.event, { ...s, path: path.join(dir, s.file) }]));
    cachedSet = { dir, manifest, byEvent };
    return cachedSet;
  }
  cachedSet = { dir: null, manifest: { sounds: [], ringtones: {} }, byEvent: new Map() };
  return cachedSet;
}

/**
 * The file for an event: { path, event, source: "theme" | "default" } or { silent: true, source }
 * (the theme silences it, or nothing anywhere has it).
 */
export async function resolveEventSound(event, { themeSound = null, defaultSet } = {}) {
  for (const name of eventFallbacks(event)) {
    const fromTheme = typeof themeSound === "function" ? await themeSound(name) : undefined;
    if (fromTheme === null) return { silent: true, event: name, source: "theme" };
    if (typeof fromTheme === "string" && path.isAbsolute(fromTheme)) return { path: fromTheme, event: name, source: "theme" };
    const fromSet = defaultSet?.byEvent?.get(name);
    if (fromSet) return { path: fromSet.path, event: name, source: "default" };
  }
  return { silent: true, event, source: "none" };
}

/** An event's kind (from the default set's manifest; an unknown event is an ordinary event). */
export function eventKind(event, defaultSet) {
  for (const name of eventFallbacks(event)) {
    const kind = defaultSet?.byEvent?.get(name)?.kind;
    if (SOUND_KINDS.includes(kind)) return kind;
  }
  return "event";
}

export const SOUND_SETTINGS_DEFAULTS = Object.freeze({ eventSounds: true, feedbackSounds: false, reduceSounds: false });

/**
 * Whether a sound may play now: { play: true } or { play: false, reason }. `preview` (Settings ›
 * Sound ▶) skips the person's sound choices, never the volume or mute. `focusChecked`: the caller
 * already applied the focus mode with its own rules (a notification's priority, a call from
 * someone the mode lets through).
 */
export function soundGate({ kind = "event", settings = {}, focusOn = false, focusChecked = false, muted = false, categoryVolume = 100, preview = false } = {}) {
  if (muted) return { play: false, reason: "muted" };
  if (!(categoryVolume > 0)) return { play: false, reason: "category-silent" };
  if (preview) return { play: true };
  const s = { ...SOUND_SETTINGS_DEFAULTS, ...(settings || {}) };
  if (kind === "alert") return { play: true };
  if (s.reduceSounds) return { play: false, reason: "reduce-sounds" };
  if (focusOn && !focusChecked) return { play: false, reason: "focus" };
  if (kind === "feedback" && !s.feedbackSounds) return { play: false, reason: "feedback-off" };
  if (kind === "event" && !s.eventSounds) return { play: false, reason: "event-sounds-off" };
  return { play: true };
}

// A phone account's ringtone (Settings › Phone): "theme" is the style's phone-incoming-call; the
// named ones are ringtones of the default set (a theme may replace them too).
export const RINGTONE_EVENTS = Object.freeze({
  theme: "phone-incoming-call",
  classic: "appmage-ringtone-classic",
  chime: "appmage-ringtone-chime",
  pulse: "appmage-ringtone-pulse",
});
export function ringtoneEvent(choice) {
  return RINGTONE_EVENTS[choice] || RINGTONE_EVENTS.theme;
}
