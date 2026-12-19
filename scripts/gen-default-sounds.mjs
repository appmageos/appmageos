#!/usr/bin/env node
// The default AppMage sound set (Orion's sounds, the fallback for every theme): synthesised here,
// from the recipes below, into mkosi.extra/usr/share/sounds/appmage/ as a freedesktop sound theme
// (index.theme + stereo/<event>.oga) with manifest.json (event -> file, kind, loudness, sha256)
// and LICENSE. Nothing is sampled or downloaded: every sound is additive synthesis (soft marimba,
// glass and sine-bell partials, filtered seeded noise) with a short room, written by this script.
// The AppMageOS project dedicates the recipes and the sounds made from them to the public domain
// (CC0-1.0), like Studio's sound library.
//
//   just sounds-default            regenerate the set (needs ffmpeg with libvorbis on the host)
//   just sounds-default --check    the manifest matches the files (no ffmpeg; also run by the tests)
//
// Loudness: measured with ffmpeg's EBU R128 filter (ebur128=peak=true). An event sound shorter than
// a second is levelled by its loudest momentary value (400 ms window), a longer one by integrated
// loudness; true peak is kept at or below -1 dBTP. Targets per kind are in TARGETS.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOUND_SET_DIR = path.join(ROOT, "mkosi.extra/usr/share/sounds/appmage");
const SR = 48000;
const TRUE_PEAK_MAX = -1;
// LUFS. UI sounds about -20; small ticks quieter; ringtones louder so a call is heard across a room.
const TARGETS = { tick: -25, ui: -20, ring: -16 };

// ---- synthesis ---------------------------------------------------------------------------------

const NOTE = (name) => {
  const m = /^([A-G])(#|b)?(\d)$/u.exec(name);
  const semis = { C: -9, D: -7, E: -5, F: -4, G: -2, A: 0, B: 2 }[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + (Number(m[3]) - 4) * 12;
  return 440 * 2 ** (semis / 12);
};

// Partials: [frequency ratio, level, decay multiplier]. A soft attack (raised cosine) on every
// note, so nothing starts with a click.
const TIMBRES = {
  marimba: { partials: [[1, 1, 1], [3.93, 0.22, 3.2], [9.2, 0.045, 7]], tau: 0.32, attack: 0.006 },
  glass: { partials: [[1, 1, 1], [2.756, 0.3, 1.9], [5.404, 0.1, 3.6], [8.933, 0.03, 6]], tau: 0.55, attack: 0.004 },
  bell: { partials: [[1, 1, 1], [2.0, 0.28, 1.4], [3.0, 0.1, 2.2], [4.2, 0.035, 3.5]], tau: 0.75, attack: 0.008 },
  sine: { partials: [[1, 1, 1], [2, 0.06, 2]], tau: 0.5, attack: 0.01 },
};

function seededNoise(seed) {
  let s = seed >>> 0 || 1;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2147483648 - 1; };
}

function addNote(buf, { at, note, timbre = "marimba", amp = 0.5, tau, len, bend = 0 }) {
  const t = TIMBRES[timbre];
  const f0 = typeof note === "number" ? note : NOTE(note);
  const decay = tau ?? t.tau;
  const n = Math.min(buf.length - Math.round(at * SR), Math.round((len ?? decay * 7) * SR));
  const start = Math.round(at * SR);
  const phases = t.partials.map(() => 0);
  for (let i = 0; i < n; i++) {
    const x = i / SR;
    const env = (x < t.attack ? 0.5 - 0.5 * Math.cos(Math.PI * x / t.attack) : 1);
    const f = f0 * (1 + bend * Math.min(1, x / 0.08));
    let v = 0;
    t.partials.forEach(([ratio, level, dm], k) => {
      phases[k] += 2 * Math.PI * f * ratio / SR;
      v += level * Math.sin(phases[k]) * Math.exp(-x * dm / decay);
    });
    buf[start + i] += amp * env * v;
  }
}

// Filtered noise: a soft "tk" (shutter, capture) or a breath (trash). Band-passed (biquad), with a
// short raised-cosine attack.
function addNoise(buf, { at, len, amp = 0.3, centre = 2500, q = 1.2, attack = 0.002, tau = 0.02, seed = 7 }) {
  const rnd = seededNoise(seed);
  const w = 2 * Math.PI * centre / SR, alpha = Math.sin(w) / (2 * q);
  const b0 = alpha, b2 = -alpha, a0 = 1 + alpha, a1 = -2 * Math.cos(w), a2 = 1 - alpha;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const start = Math.round(at * SR), n = Math.min(buf.length - start, Math.round(len * SR));
  for (let i = 0; i < n; i++) {
    const x = i / SR, input = rnd();
    const y = (b0 * input + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = input; y2 = y1; y1 = y;
    const env = (x < attack ? 0.5 - 0.5 * Math.cos(Math.PI * x / attack) : 1) * Math.exp(-(x - Math.min(x, attack)) / tau);
    buf[start + i] += amp * env * y;
  }
}

// A small room (Schroeder: four combs and two all-passes per side, different per side for width).
function room(mono, { wet = 0.14, size = 1 } = {}) {
  const side = (delays, aps) => {
    const out = new Float32Array(mono.length);
    for (const d of delays) {
      const len = Math.round(d * size * SR / 1000), line = new Float32Array(len);
      let idx = 0, lp = 0;
      for (let i = 0; i < mono.length; i++) {
        const y = line[idx];
        lp = y * 0.6 + lp * 0.4; // damping: highs fade first, like a soft room
        line[idx] = mono[i] + lp * 0.78;
        out[i] += y / delays.length;
        idx = (idx + 1) % len;
      }
    }
    for (const d of aps) {
      const len = Math.round(d * SR / 1000), line = new Float32Array(len);
      let idx = 0;
      for (let i = 0; i < out.length; i++) {
        const b = line[idx], y = -out[i] + b;
        line[idx] = out[i] + b * 0.5;
        out[i] = y;
        idx = (idx + 1) % len;
      }
    }
    return out.map((v, i) => mono[i] * (1 - wet) + v * wet);
  };
  return [side([29.7, 37.1, 41.1, 43.7], [5.0, 1.7]), side([30.9, 36.3, 40.3, 44.9], [5.3, 1.9])];
}

function finish(mono, opts) {
  // Highpass at 70 Hz (no rumble), then the room, then a 25 ms fade so nothing ends in a click.
  let prevX = 0, prevY = 0;
  const r = Math.exp(-2 * Math.PI * 70 / SR);
  for (let i = 0; i < mono.length; i++) { const y = mono[i] - prevX + r * prevY; prevX = mono[i]; prevY = y; mono[i] = y; }
  const [l, rr] = room(mono, opts);
  const fade = Math.round(0.025 * SR);
  for (let i = 0; i < fade; i++) { const g = i / fade; l[l.length - 1 - i] *= g; rr[rr.length - 1 - i] *= g; }
  const out = new Float32Array(mono.length * 2);
  for (let i = 0; i < mono.length; i++) { out[2 * i] = l[i]; out[2 * i + 1] = rr[i]; }
  return out;
}

const make = (seconds, draw, roomOpts) => { const buf = new Float32Array(Math.round(seconds * SR)); draw(buf); return finish(buf, roomOpts); };

// A ring cycle: the phrase, then quiet; the player loops the file while the call rings.
const phrase = (buf, notes, { timbre, step, amp = 0.42, at = 0.02 }) => notes.forEach((n, i) => n && addNote(buf, { at: at + i * step, note: n, timbre, amp }));

// ---- the set ------------------------------------------------------------------------------------

// kind: alert (plays with Reduce Sounds and in a focus mode unless the caller decided otherwise),
// event (notifications, the Assistant, captures), feedback (UI clicks; off unless turned on).
export const RECIPES = [
  { event: "message-new-instant", kind: "event", level: "ui", title: "New message or notification", seconds: 0.7,
    draw: (b) => { addNote(b, { at: 0.01, note: "E5", amp: 0.5 }); addNote(b, { at: 0.11, note: "B5", amp: 0.42 }); } },
  { event: "message-new-email", kind: "event", level: "ui", title: "New email", seconds: 0.9,
    draw: (b) => { addNote(b, { at: 0.01, note: "A5", timbre: "glass", amp: 0.45 }); addNote(b, { at: 0.14, note: "E6", timbre: "glass", amp: 0.3 }); } },
  { event: "dialog-warning", kind: "alert", level: "ui", title: "Warning or urgent notification", seconds: 1.0,
    draw: (b) => { addNote(b, { at: 0.01, note: "B5", timbre: "bell", amp: 0.45 }); addNote(b, { at: 0.2, note: "F#5", timbre: "bell", amp: 0.45 }); } },
  { event: "dialog-error", kind: "event", level: "ui", title: "Something went wrong", seconds: 0.65,
    draw: (b) => { addNote(b, { at: 0.01, note: "D5", amp: 0.5, tau: 0.22 }); addNote(b, { at: 0.12, note: "A4", amp: 0.55, tau: 0.25 }); } },
  { event: "complete", kind: "event", level: "ui", title: "Task complete", seconds: 0.95,
    draw: (b) => ["D5", "F#5", "A5"].forEach((n, i) => addNote(b, { at: 0.01 + i * 0.075, note: n, timbre: "glass", amp: 0.36 })) },
  // an event, not feedback: it confirms the capture the person asked for, like the camera shutter
  { event: "screen-capture", kind: "event", level: "ui", title: "Screenshot taken", seconds: 0.4,
    draw: (b) => { addNoise(b, { at: 0.0, len: 0.08, amp: 0.5, centre: 3200, tau: 0.012, seed: 11 }); addNote(b, { at: 0.03, note: "A6", timbre: "glass", amp: 0.16, tau: 0.18 }); } },
  { event: "camera-shutter", kind: "event", level: "tick", title: "Camera shutter", seconds: 0.3,
    draw: (b) => { addNoise(b, { at: 0.0, len: 0.07, amp: 0.55, centre: 1900, q: 0.9, attack: 0.004, tau: 0.014, seed: 3 }); addNoise(b, { at: 0.08, len: 0.09, amp: 0.4, centre: 1300, q: 0.9, attack: 0.005, tau: 0.018, seed: 5 }); } },
  { event: "appmage-camera-timer", kind: "event", level: "tick", title: "Camera timer tick", seconds: 0.18,
    draw: (b) => addNote(b, { at: 0.005, note: "E6", amp: 0.4, tau: 0.05 }), room: { wet: 0.06 } },
  { event: "audio-volume-change", kind: "feedback", level: "tick", title: "Volume changed", seconds: 0.2,
    draw: (b) => addNote(b, { at: 0.005, note: "A5", amp: 0.45, tau: 0.06 }), room: { wet: 0.06 } },
  { event: "appmage-avatar-cue", kind: "event", level: "tick", title: "Avatar step", seconds: 0.25,
    draw: (b) => addNote(b, { at: 0.005, note: "C#6", timbre: "glass", amp: 0.3, tau: 0.08 }), room: { wet: 0.1 } },
  { event: "appmage-assistant-wake", kind: "event", level: "ui", title: "Assistant listening", seconds: 0.75,
    draw: (b) => { addNote(b, { at: 0.01, note: "E5", timbre: "glass", amp: 0.38 }); addNote(b, { at: 0.08, note: "B5", timbre: "glass", amp: 0.34 }); addNote(b, { at: 0.15, note: "E6", timbre: "glass", amp: 0.18, tau: 0.3 }); } },
  { event: "desktop-login", kind: "feedback", level: "ui", title: "Signed in", seconds: 2.0,
    draw: (b) => ["D4", "A4", "D5", "F#5", "A5"].forEach((n, i) => addNote(b, { at: 0.02 + i * 0.11, note: n, timbre: "bell", amp: 0.3, tau: 0.9 })), room: { wet: 0.2, size: 1.2 } },
  { event: "desktop-logout", kind: "feedback", level: "ui", title: "Signing out", seconds: 1.4,
    draw: (b) => ["A5", "F#5", "D5"].forEach((n, i) => addNote(b, { at: 0.02 + i * 0.12, note: n, timbre: "bell", amp: 0.34, tau: 0.6 })), room: { wet: 0.2, size: 1.2 } },
  { event: "device-added", kind: "feedback", level: "ui", title: "Device connected", seconds: 0.55,
    draw: (b) => { addNote(b, { at: 0.01, note: "G5", amp: 0.45, tau: 0.2 }); addNote(b, { at: 0.09, note: "D6", amp: 0.38, tau: 0.22 }); } },
  { event: "device-removed", kind: "feedback", level: "ui", title: "Device disconnected", seconds: 0.55,
    draw: (b) => { addNote(b, { at: 0.01, note: "D6", amp: 0.38, tau: 0.2 }); addNote(b, { at: 0.09, note: "G5", amp: 0.45, tau: 0.22 }); } },
  { event: "power-plug", kind: "feedback", level: "ui", title: "Charger connected", seconds: 0.7,
    draw: (b) => { addNote(b, { at: 0.01, note: "D5", timbre: "sine", amp: 0.45, tau: 0.25, bend: 0.03 }); addNote(b, { at: 0.12, note: "A5", timbre: "glass", amp: 0.32, tau: 0.3 }); } },
  { event: "power-unplug", kind: "feedback", level: "ui", title: "Charger disconnected", seconds: 0.7,
    draw: (b) => { addNote(b, { at: 0.01, note: "A5", timbre: "glass", amp: 0.32, tau: 0.25 }); addNote(b, { at: 0.12, note: "D5", timbre: "sine", amp: 0.45, tau: 0.3, bend: -0.03 }); } },
  { event: "battery-low", kind: "alert", level: "ui", title: "Battery low", seconds: 1.3,
    draw: (b) => ["A5", "F#5", "D5"].forEach((n, i) => addNote(b, { at: 0.02 + i * 0.22, note: n, timbre: "bell", amp: 0.4, tau: 0.45 })) },
  { event: "trash-empty", kind: "feedback", level: "ui", title: "Bin emptied", seconds: 0.6,
    draw: (b) => { addNoise(b, { at: 0.0, len: 0.45, amp: 0.35, centre: 900, q: 0.7, attack: 0.06, tau: 0.12, seed: 21 }); addNote(b, { at: 0.18, note: "D5", amp: 0.2, tau: 0.15 }); } },
  // Ringtones: one cycle each (phrase, then quiet), looped while the call rings.
  { event: "phone-incoming-call", kind: "alert", level: "ring", title: "Incoming call (AppMage)", seconds: 3.4, loop: true,
    draw: (b) => phrase(b, ["D5", "F#5", "A5", "F#5", "B5", null, "A5"], { timbre: "marimba", step: 0.17 }), room: { wet: 0.16 } },
  { event: "appmage-ringtone-classic", kind: "alert", level: "ring", title: "Ringtone: Classic", seconds: 3.0, loop: true,
    draw: (b) => { for (let i = 0; i < 6; i++) addNote(b, { at: 0.02 + i * 0.1, note: i % 2 ? "C#6" : "A5", timbre: "bell", amp: 0.3, tau: 0.25 }); } },
  { event: "appmage-ringtone-chime", kind: "alert", level: "ring", title: "Ringtone: Chime", seconds: 3.2, loop: true,
    draw: (b) => phrase(b, ["C5", "E5", "G5", "C6"], { timbre: "glass", step: 0.2, amp: 0.36 }) },
  { event: "appmage-ringtone-pulse", kind: "alert", level: "ring", title: "Ringtone: Pulse", seconds: 2.6, loop: true,
    draw: (b) => [0, 0.16, 0.7, 0.86].forEach((at) => addNote(b, { at: 0.02 + at, note: "E5", timbre: "sine", amp: 0.5, tau: 0.09 })) },
];

// The account's ringtone choice (Settings › Phone) -> its event.
export const RINGTONE_EVENTS = { classic: "appmage-ringtone-classic", chime: "appmage-ringtone-chime", pulse: "appmage-ringtone-pulse" };

// ---- render, measure, write ---------------------------------------------------------------------

async function ffmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile("ffmpeg", ["-hide_banner", "-nostdin", ...args], { maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => error ? reject(Object.assign(error, { stderr })) : resolve(stderr));
    if (input) { child.stdin.end(Buffer.from(input.buffer, input.byteOffset, input.byteLength)); }
  });
}

async function measure(args, input) {
  const log = await ffmpeg([...args, "-af", "apad=pad_dur=0.5,ebur128=peak=true:framelog=info", "-f", "null", "-"], input);
  const integrated = Number(/I:\s+(-?[\d.]+) LUFS\s+\n\s+Threshold/u.exec(log)?.[1] ?? /Integrated loudness:\s+I:\s+(-?[\d.]+)/u.exec(log)?.[1]);
  const momentary = [...log.matchAll(/ M:\s*(-?[\d.]+)/gu)].map((m) => Number(m[1])).filter(Number.isFinite);
  const truePeak = Number(/True peak:\s+Peak:\s+(-?[\d.inf]+) dBFS/u.exec(log)?.[1]);
  return { integrated, momentaryMax: Math.max(...momentary), truePeak };
}

const raw = ["-f", "f32le", "-ar", String(SR), "-ac", "2", "-i", "pipe:0"];
const round1 = (n) => Math.round(n * 10) / 10;

async function render(recipe) {
  const pcm = make(recipe.seconds, recipe.draw, recipe.room);
  const before = await measure(raw, pcm);
  const levelBy = recipe.seconds < 1 ? "momentaryMax" : "integrated";
  const gain = Math.min(TARGETS[recipe.level] - before[levelBy], TRUE_PEAK_MAX - 0.3 - before.truePeak);
  const file = `stereo/${recipe.event}.oga`;
  const out = path.join(SOUND_SET_DIR, file);
  await ffmpeg([...raw, "-af", `volume=${gain.toFixed(2)}dB`, "-c:a", "libvorbis", "-q:a", recipe.level === "ring" ? "3" : "4",
    "-fflags", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1", "-serial_offset", "1", "-y", out], pcm);
  const after = await measure(["-i", out]);
  const bytes = await readFile(out);
  return {
    event: recipe.event, file, kind: recipe.kind, title: recipe.title, ...(recipe.loop ? { loop: true } : {}),
    seconds: recipe.seconds, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    loudness: { levelledBy: levelBy, target: TARGETS[recipe.level], integrated: round1(after.integrated), momentaryMax: round1(after.momentaryMax), truePeak: round1(after.truePeak) },
  };
}

const LICENSE = `AppMage default sound set
=========================

Every file in this directory (stereo/*.oga) was synthesised by scripts/gen-default-sounds.mjs in
the AppMageOS repository from the recipes in that script: additive synthesis and seeded noise,
no samples, recordings or third-party sounds. The recipes and the sounds are the AppMageOS
project's own work, dedicated to the public domain under CC0 1.0 Universal:
https://creativecommons.org/publicdomain/zero/1.0/

manifest.json lists every file with its event name, sha256, length and measured loudness.
`;

const INDEX_THEME = `[Sound Theme]
Name=AppMage
Comment=The default AppMage sound set (CC0, synthesised by scripts/gen-default-sounds.mjs)
Directories=stereo

[stereo]
OutputProfile=stereo
`;

export async function checkSoundSet(dir = SOUND_SET_DIR) {
  const problems = [];
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  const listed = new Set();
  for (const sound of manifest.sounds) {
    listed.add(sound.file);
    const bytes = await readFile(path.join(dir, sound.file)).catch(() => null);
    if (!bytes) { problems.push(`${sound.file}: missing`); continue; }
    if (createHash("sha256").update(bytes).digest("hex") !== sound.sha256) problems.push(`${sound.file}: sha256 differs from manifest`);
    if (!RECIPES.some((r) => r.event === sound.event)) problems.push(`${sound.event}: no recipe`);
    if (sound.loudness.truePeak > TRUE_PEAK_MAX) problems.push(`${sound.file}: true peak ${sound.loudness.truePeak} dBTP above ${TRUE_PEAK_MAX}`);
    if (!sound.loop && (sound.seconds > 3 || bytes.length > 512 * 1024)) problems.push(`${sound.file}: an event sound is at most 3 s and 512 KB`);
    if (sound.loop && sound.seconds > 30) problems.push(`${sound.file}: a ringtone is at most 30 s`);
  }
  for (const recipe of RECIPES) if (!manifest.sounds.some((s) => s.event === recipe.event)) problems.push(`${recipe.event}: recipe not rendered`);
  for (const file of await readdir(path.join(dir, "stereo")).catch(() => [])) if (!listed.has(`stereo/${file}`)) problems.push(`stereo/${file}: not in the manifest`);
  if (manifest.license?.id !== "CC0-1.0") problems.push("manifest: licence must be CC0-1.0");
  return { problems, manifest };
}

async function main() {
  if (process.argv.includes("--check")) {
    const { problems, manifest } = await checkSoundSet();
    if (problems.length) { process.stderr.write(`Default sound set: ${problems.join("\n")}\n`); process.exit(1); }
    process.stdout.write(`Default sound set: ${manifest.sounds.length} sounds, ${manifest.totalBytes} bytes, consistent\n`);
    return;
  }
  await run("ffmpeg", ["-hide_banner", "-h", "encoder=libvorbis"]).catch(() => { throw new Error("ffmpeg with libvorbis is needed to render the sound set"); });
  await rm(path.join(SOUND_SET_DIR, "stereo"), { recursive: true, force: true });
  await mkdir(path.join(SOUND_SET_DIR, "stereo"), { recursive: true });
  const sounds = [];
  for (const recipe of RECIPES) {
    const sound = await render(recipe);
    sounds.push(sound);
    process.stdout.write(`${sound.event.padEnd(26)} ${String(sound.seconds).padStart(4)} s ${String(sound.bytes).padStart(6)} B  M max ${sound.loudness.momentaryMax} I ${sound.loudness.integrated} LUFS  TP ${sound.loudness.truePeak} dBTP\n`);
  }
  const manifest = {
    schemaVersion: 1,
    id: "appmage",
    about: "The default AppMage sound set: Orion's sounds and the fallback for every theme (AudioEngineService.playEvent). Event names follow the freedesktop sound naming spec; non-standard ones start with appmage-. kind: alert plays with Reduce Sounds; event is notifications, the Assistant and captures; feedback is UI feedback, off unless turned on (Settings › Sound).",
    generator: "scripts/gen-default-sounds.mjs",
    license: { id: "CC0-1.0", source: "self-synthesised by AppMageOS (recipes in scripts/gen-default-sounds.mjs)", attribution: null },
    format: { codec: "vorbis", container: "ogg", sampleRate: SR, channels: 2 },
    ringtones: RINGTONE_EVENTS,
    totalBytes: sounds.reduce((sum, s) => sum + s.bytes, 0),
    sounds,
  };
  await writeFile(path.join(SOUND_SET_DIR, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(path.join(SOUND_SET_DIR, "LICENSE"), LICENSE);
  await writeFile(path.join(SOUND_SET_DIR, "index.theme"), INDEX_THEME);
  process.stdout.write(`${sounds.length} sounds, ${manifest.totalBytes} bytes in ${path.relative(ROOT, SOUND_SET_DIR)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`${error.message}\n${error.stderr || ""}\n`); process.exit(1); });
}
