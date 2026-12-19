#!/usr/bin/env node
// Renders the Assistant's pre-recorded system sentences (ai/systemSentences.js)
// with Deepgram Aura-2 into small Ogg/Opus clips and their manifest. Re-runnable: only missing or
// stale clips (their words changed) are rendered; `--all` renders every clip again.
//
// The Deepgram key is read here from the AppBuilder secrets file (global.core.shared.DEEPGRAM_API_KEY)
// and sent only in the Authorization header: never printed, logged or passed on a command line.
//
// Output: system-ui-server/src/server/assets/voice-clips/<lang>/<hash>.ogg + manifest.json
//   { version, voices: { lang: model }, clips: { "<message key>": { lang: { file, hash, bytes, durationMs } } } }
// Opus is 48 kHz inside (Deepgram's Opus output is fixed at 48 kHz, mono, ~12 kbps).
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import {
  CLIPS_DIR, CLIPS_MANIFEST, CLIP_KEYS, CLIP_VOICES, clipFileName, clipText, loadClipDictionaries, textHash,
} from "../subsystems/web-runtime/apps/system-ui-server/src/server/ai/systemSentences.js";

// The yaml parser the session server already ships (the repo root has no node_modules).
const { parse: parseYaml } = createRequire(path.resolve(import.meta.dirname, "../subsystems/web-runtime/apps/system-ui-server/package.json"))("yaml");
// The key file: APPMAGE_DEEPGRAM_SECRETS_FILE, else appbuilder.secrets.yaml in $APPBUILDER_DIR (default: a sibling
// AppBuilder checkout next to this repository).
const APPBUILDER_DIR = process.env.APPBUILDER_DIR || path.resolve(import.meta.dirname, "..", "..", "AppBuilder");
const SECRETS = process.env.APPMAGE_DEEPGRAM_SECRETS_FILE || path.join(APPBUILDER_DIR, "appbuilder.secrets.yaml");
const all = process.argv.includes("--all");
const run = promisify(execFile);

async function deepgramKey() {
  const doc = parseYaml(await readFile(SECRETS, "utf8"));
  const key = doc?.global?.core?.shared?.DEEPGRAM_API_KEY;
  if (typeof key !== "string" || !key.trim()) throw new Error(`No Deepgram key at global.core.shared.DEEPGRAM_API_KEY in ${SECRETS}`);
  return key.trim();
}

async function render(key, text, model) {
  const url = `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(model)}&encoding=opus&container=ogg`;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) throw new Error(`Deepgram refused ${model} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

async function durationMs(file) {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
    const seconds = Number.parseFloat(stdout);
    return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
  } catch { return null; }
}

const manifest = await readFile(CLIPS_MANIFEST, "utf8").then(JSON.parse).catch(() => ({ clips: {} }));
manifest.version = 1;
manifest.voices = { ...CLIP_VOICES };
manifest.clips ||= {};
const dictionaries = await loadClipDictionaries();
let apiKey = null;
let rendered = 0;
const skipped = [];

for (const clipKey of CLIP_KEYS) {
  for (const [language, model] of Object.entries(CLIP_VOICES)) {
    const text = clipText(clipKey, language, dictionaries);
    if (!text) { skipped.push(`${language}: untranslated "${clipKey.slice(0, 50)}…"`); continue; }
    const hash = textHash(text);
    const file = clipFileName(clipKey);
    const target = path.join(CLIPS_DIR, language, file);
    const entry = manifest.clips[clipKey]?.[language];
    if (!all && entry?.hash === hash && entry.file === file && existsSync(target)) continue;
    apiKey ||= await deepgramKey();
    const audio = await render(apiKey, text, model);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, audio);
    (manifest.clips[clipKey] ||= {})[language] = { file, hash, bytes: audio.length, durationMs: await durationMs(target) };
    rendered += 1;
    process.stdout.write(`rendered ${language}/${file} (${audio.length} bytes)\n`);
  }
}

// Drop entries (and files) of sentences no longer in the list.
for (const clipKey of Object.keys(manifest.clips)) {
  if (CLIP_KEYS.includes(clipKey)) continue;
  for (const [language, entry] of Object.entries(manifest.clips[clipKey])) await rm(path.join(CLIPS_DIR, language, entry.file), { force: true });
  delete manifest.clips[clipKey];
}

const sorted = Object.fromEntries(CLIP_KEYS.filter((k) => manifest.clips[k]).map((k) => [k, manifest.clips[k]]));
await writeFile(CLIPS_MANIFEST, `${JSON.stringify({ ...manifest, clips: sorted }, null, 2)}\n`);
const total = Object.values(sorted).flatMap((byLang) => Object.values(byLang)).reduce((sum, e) => sum + (e.bytes || 0), 0);
process.stdout.write(`Voice clips: ${rendered} rendered, ${Object.values(sorted).reduce((n, byLang) => n + Object.keys(byLang).length, 0)} in the manifest, ${total} bytes.\n`);
if (skipped.length) process.stdout.write(`Not rendered:\n- ${skipped.join("\n- ")}\n`);
