// Studio's sound library (STUDIO-sound): licence-clean sounds only.
//
// Built-in: UI sound effects and ambient music beds synthesised by ffmpeg from the recipes in
// library/sounds/manifest.json. Nothing is downloaded: each sound is made on this machine from its recipe, so
// its source is the recipe and its licence is CC0-1.0 (dedicated by the AppMageOS project). Made once per
// recipe into a cache and imported into a document by content hash like any media.
//
// Local: the person's own tracks in <Studio library>/sound-library/manifest.json, each with a licence. Only
// licences that allow use in a published video without asking are listed (CC0-1.0, CC-BY-4.0 with its
// attribution, the person's own recordings, Studio's own generated audio); a file without a clean licence is
// reported and never offered.
//
// Beds are loops: every frequency is a whole number of cycles per loop and every envelope repeats with it, so
// a bed plays seamlessly with `loop: true`. The reverb's tail is made steady by rendering two loops and
// keeping the second.
import path from "node:path";
import { createHash } from "node:crypto";
import { access, readFile, rename, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ensureDir } from "@appmage/app-sdk/server";

export const SOUNDS_DIR = fileURLToPath(new URL("../library/sounds/", import.meta.url));
export const CLEAN_LICENSES = Object.freeze(["CC0-1.0", "CC-BY-4.0", "own-recording", "generated"]);
/** The import licence ids for the same licences (`studio import --license own|CC0`): the person's own work and CC0. */
const LICENSE_ALIASES = Object.freeze({ own: "own-recording", "CC0": "CC0-1.0", "cc0": "CC0-1.0", "cc0-1.0": "CC0-1.0", "cc-by-4.0": "CC-BY-4.0" });
/** A licence id as the clean list names it ("own" from an import is own-recording). */
export function cleanLicense(id) { return LICENSE_ALIASES[id] ?? id; }

const NOTE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
/** Frequency of a note name like "C3", "Bb2", "F#4" (A4 = 440 Hz). */
export function noteHz(name) {
  const m = /^([A-G])([b#]?)(-?\d)$/.exec(name);
  if (!m) throw new Error(`not a note: ${name}`);
  const semis = NOTE[m[1]] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0) + (Number(m[3]) + 1) * 12 - 69;
  return 440 * 2 ** (semis / 12);
}
const n6 = v => Number(v.toFixed(6)).toString();
/** A frequency rounded to whole cycles per loop, so the loop is seamless. */
export const loopHz = (hz, period) => Math.max(1, Math.round(hz * period)) / period;

/** One chord's weight: fades in over `xf` around its slot start, out around its end, repeating every period. */
function chordWeight(k, slot, period, xf) {
  const u = `mod(t-${n6(k * slot - xf / 2)}+${period},${period})`;
  // equal-power: sin/cos quarter waves, so two chords sum to the same loudness through the crossfade
  return `sin(PI/2*clip(${u}/${n6(xf)},0,1))*sin(PI/2*clip((${n6(slot + xf)}-${u})/${n6(xf)},0,1))`;
}

/**
 * aevalsrc expressions (left|right) for a bed: sustained chords crossfading every `slot` seconds; each note a
 * pair of sines a little apart (left/right), so it breathes and has width. `pulse` adds a soft plucked
 * arpeggio in eighths and a low heartbeat on the beat.
 */
export function bedExpression({ chords, slot, period, xf = 2, gain = 0.06, detune = 3, pulse = null }) {
  const chans = [0, 1].map(ch => {
    const parts = chords.map((notes, k) => {
      const tones = notes.map((note, i) => {
        const f = loopHz(noteHz(note), period);
        const f2 = loopHz(noteHz(note) + (ch ? detune : -detune) / period, period);
        const amp = gain / (1 + i * 0.35);
        return `${n6(amp)}*(sin(2*PI*${n6(f)}*t)+0.35*sin(2*PI*${n6(f2)}*t))`;
      });
      // only the chords sounding now are computed (ffmpeg's if() evaluates one branch)
      return `if(gt(st(0,${chordWeight(k, slot, period, xf)}),0.0001),ld(0)*(${tones.join("+")}),0)`;
    });
    // a slow swell every half loop, so the pad is never static
    let expr = `(1+0.12*sin(2*PI*t/${n6(period / 2)}))*(${parts.join("+")})`;
    if (pulse) {
      const step = 60 / pulse.bpm / 2; // eighths
      const ph = `mod(t,${n6(step)})`;
      const env = `(1-exp(-${ph}*300))*exp(-${ph}*${n6(pulse.decay ?? 18)})`;
      const pick = notesFor => notesFor.reduceRight((acc, note, j) => `if(eq(mod(floor(t/${n6(step)}),${notesFor.length}),${j}),${n6(loopHz(noteHz(note), period))},${acc})`, "0");
      const freq = chords.map((_, k) => k).reduceRight((acc, k) => `if(eq(floor(mod(t,${period})/${slot}),${k}),${pick(pulse.arp[k])},${acc})`, "0");
      expr += `+${n6(pulse.gain)}*${env}*sin(2*PI*${freq}*t)`;
      const beat = 60 / pulse.bpm;
      const bp = `mod(t,${n6(beat)})`;
      expr += `+${n6(pulse.gain * 0.9)}*(1-exp(-${bp}*400))*exp(-${bp}*9)*sin(2*PI*${n6(loopHz(55, period))}*t)`;
    }
    return expr;
  });
  return chans.join("|");
}

/** The ffmpeg arguments that make one built-in sound from its manifest recipe. */
export function recipeArgs(entry, out) {
  const r = entry.recipe;
  const base = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];
  if (r.type === "bed") {
    const expr = bedExpression(r);
    // Everything that has memory (resampler, filters, echo) runs over both loops; the second is cut out last, so
    // its end flows into its start exactly and the seam is inaudible.
    const chain = ["aresample=48000", `lowpass=f=${r.lowpass ?? 2200}`, `aecho=0.8:0.6:${r.echo ?? "70|111"}:${r.echoDecay ?? "0.28|0.22"}`,
      `atrim=start_sample=${r.period * 48000}:end_sample=${2 * r.period * 48000}`, "asetpts=PTS-STARTPTS", "aformat=sample_rates=48000:channel_layouts=stereo"];
    return [...base, "-f", "lavfi", "-i", `aevalsrc=exprs='${expr}':s=${r.rate ?? 24000}:d=${2 * r.period}`, "-af", chain.join(","), "-c:a", "flac", out];
  }
  if (r.type === "eval") {
    return [...base, "-f", "lavfi", "-i", `aevalsrc=exprs='${r.expr}':s=48000:d=${r.duration}`, "-af", [...(r.filters ?? []), "aformat=sample_rates=48000:channel_layouts=stereo"].join(","), "-c:a", "flac", out];
  }
  if (r.type === "noise") {
    return [...base, "-f", "lavfi", "-i", `anoisesrc=d=${r.duration}:c=${r.color ?? "pink"}:r=48000:a=${r.amplitude ?? 0.5}:seed=${r.seed ?? 1}`,
      "-af", [...(r.filters ?? []), "aformat=sample_rates=48000:channel_layouts=stereo"].join(","), "-c:a", "flac", out];
  }
  throw new Error(`sound ${entry.id}: unknown recipe type ${r.type}`);
}

/** Built-in manifest: every entry has an id, a kind, a licence and a source. */
export async function builtinSounds({ dir = SOUNDS_DIR } = {}) {
  const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
  return manifest.sounds.map(s => ({ ...s, builtin: true }));
}

/** Problems with one library entry's licence (empty = clean). */
export function licenseProblems(entry) {
  const l = entry.license ?? {};
  const problems = [];
  if (!CLEAN_LICENSES.includes(l.id)) problems.push(`licence '${l.id ?? "none"}' is not one Studio uses without asking (${CLEAN_LICENSES.join(", ")})`);
  if (l.id === "CC-BY-4.0" && !String(l.attribution ?? "").trim()) problems.push("CC-BY-4.0 needs its attribution text");
  if (!String(l.source ?? entry.source ?? "").trim()) problems.push("no source recorded");
  return problems;
}

/** The person's own library: sound-library/manifest.json beside the documents; unclean entries are rejected with reasons. */
export async function localSounds(root) {
  const dir = path.join(root, "sound-library");
  let manifest;
  try { manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")); } catch (err) {
    return { dir, sounds: [], rejected: [], note: err.code === "ENOENT" ? `no local library (add tracks and ${path.join(dir, "manifest.json")})` : `manifest unreadable: ${err.message}` };
  }
  const sounds = [], rejected = [];
  for (const e of manifest.sounds ?? []) {
    const file = path.resolve(dir, String(e.file ?? ""));
    const problems = licenseProblems(e);
    if (!e.id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(e.id)) problems.push("id must be lowercase letters, digits and dashes");
    if (!file.startsWith(dir + path.sep)) problems.push("file must be inside the library folder");
    else if (!(await access(file).then(() => true, () => false))) problems.push(`missing file ${e.file}`);
    if (problems.length) rejected.push({ id: e.id ?? null, file: e.file ?? null, problems });
    else sounds.push({ id: e.id, kind: e.kind === "sfx" ? "sfx" : "music", title: e.title ?? e.id, file, license: e.license, builtin: false, ...(e.loop ? { loop: true } : {}) });
  }
  return { dir, sounds, rejected };
}

/** A recipe's cache key: a sound is made again only when its recipe changes. */
export const recipeKey = entry => createHash("sha256").update(JSON.stringify(entry.recipe)).digest("hex").slice(0, 16);

/** The built-in sound as a file, made from its recipe once (atomic rename) into `cacheDir`. */
export async function renderSound(entry, { cacheDir, run }) {
  await ensureDir(cacheDir);
  const file = path.join(cacheDir, `${entry.id}-${recipeKey(entry)}.flac`);
  if (await access(file).then(() => true, () => false)) return file;
  const tmp = `${file}.partial-${process.pid}.flac`;
  try {
    const res = await run("ffmpeg", recipeArgs(entry, tmp));
    if (res.code !== 0) throw new Error(`making sound ${entry.id} failed: ${res.stderr.trim().slice(-400)}`);
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
  return file;
}
