// The Assistant's own "can't" sentences, pre-recorded: the voice path never
// depends on live speech (TTS) to say why it can't help. Offline, behind a network sign-in, the
// service unreachable, the allowance used up or speech itself refused, there is no TTS to say it.
//
// One source of words: each clip is keyed by the SAME message key as the text on screen (the
// English sentence the client/i18n dictionaries are keyed by), and its words are that key's text
// in the clip's language. The manifest records a hash of those words, so a changed sentence or
// translation makes its clip stale: scripts/check-voice-clips.mjs fails the build and the
// agent-docs check, and `just voice-clips` renders it again. At run time a stale or missing clip
// is never played (the sentence is then shown only, or spoken by live TTS where that works).
//
// Times can't be pre-recorded: the used-up clips say the time it's back is on the screen, where
// the full sentence (with the time) is shown.
import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { SENTENCES } from "./providerFailure.js";
import { allowanceRefusal, normalizeWindow } from "./aiAllowance.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CLIPS_DIR = path.resolve(HERE, "../assets/voice-clips");
export const CLIPS_MANIFEST = path.join(CLIPS_DIR, "manifest.json");
export const I18N_DIR = path.resolve(HERE, "../../client/i18n");

/**
 * Languages with recorded clips and the Deepgram Aura-2 voice that records them. Aura-2 speaks
 * English, Spanish, German, French, Dutch, Italian and Japanese (checked 2026-12-16): Hindi,
 * Tamil and Arabic have no Aura-2 voice, so those stay text-only (or live TTS where it works).
 */
export const CLIP_VOICES = Object.freeze({ en: "aura-2-thalia-en", es: "aura-2-celeste-es" });

/** The voice sentences (readiness, the wake word, the pill; AssistantReadiness.VOICE_SENTENCES). */
export const VOICE_SENTENCES = Object.freeze({
  needsAccount: "Voice needs your AppMage Account or your own Deepgram account.",
  needsDeepgram: "Voice needs a Deepgram account. Add one in Settings, or sign in to your AppMage Account.",
  localOnly: "On-device AI is answering chat. For voice, sign in to your AppMage Account or add your own Deepgram account.",
  cloudNoVoice: "Voice isn't available from AppMage Cloud right now. Chat still works.",
  serviceUnavailable: "The voice service isn't available right now. Please try again in a moment.",
  microphone: "I can't use the microphone. Check that one is connected and allowed.",
  didNotCatch: "Sorry, I didn't catch that. Please say it again.",
  onDeviceNote: "On-device voice is not recommended yet: it's still being improved.",
});

/** The used-up sentences said aloud (the time it's back is shown, not said). */
export const ALLOWANCE_CLIP_SENTENCES = Object.freeze({
  "5h": "You've used this 5-hour window's AI. The time it's back is on your screen.",
  "7d": "You've used this week's AI. The time it's back is on your screen.",
  month: "You've used this month's AI. The time it's back is on your screen.",
  generic: "You've used your AI allowance for now. The time it's back is on your screen.",
});

/** Every sentence with a clip: the message key (the English text) is the clip's key. */
export const CLIP_KEYS = Object.freeze([
  SENTENCES.offline,
  SENTENCES.captivePortal,
  SENTENCES.portalUnreachable,
  SENTENCES.providerUnreachable,
  SENTENCES.needsAccount,
  SENTENCES.generic,
  ...Object.values(ALLOWANCE_CLIP_SENTENCES),
  VOICE_SENTENCES.needsAccount,
  VOICE_SENTENCES.needsDeepgram,
  VOICE_SENTENCES.localOnly,
  VOICE_SENTENCES.cloudNoVoice,
  VOICE_SENTENCES.serviceUnavailable,
  VOICE_SENTENCES.microphone,
  VOICE_SENTENCES.didNotCatch,
]);

/** The clip key said for an allowance refusal (its window, else the generic one), or null. */
export function allowanceClipKey(errorOrRefusal) {
  const refusal = errorOrRefusal && "window" in errorOrRefusal && !(errorOrRefusal instanceof Error) ? errorOrRefusal : allowanceRefusal(errorOrRefusal);
  if (!refusal) return null;
  return ALLOWANCE_CLIP_SENTENCES[normalizeWindow(refusal.window)] || ALLOWANCE_CLIP_SENTENCES.generic;
}

/** The short hash of a clip's words: a different hash in the manifest means the clip is stale. */
export const textHash = (text) => createHash("sha256").update(String(text).normalize("NFC")).digest("hex").slice(0, 16);

/** The file name of a key's clip (stable, short, no words in it). */
export const clipFileName = (key) => `${createHash("sha256").update(key).digest("hex").slice(0, 12)}.ogg`;

/** A key's words in a language: the English key itself, else its translation (null when untranslated). */
export function clipText(key, language, dictionaries = {}) {
  if (language === "en") return key;
  const text = dictionaries[language]?.[key];
  return typeof text === "string" && text.trim() ? text : null;
}

/** The dictionaries of the clip languages (client/i18n/<lang>.json). */
export async function loadClipDictionaries(languages = Object.keys(CLIP_VOICES), dir = I18N_DIR) {
  const out = {};
  for (const language of languages) {
    if (language === "en") continue;
    out[language] = await readFile(path.join(dir, `${language}.json`), "utf8").then(JSON.parse).catch(() => ({}));
  }
  return out;
}

/**
 * What is wrong with the clips: [{ key, language, problem: "missing" | "stale" | "untranslated" }].
 * Every key must have a current clip in every clip language (a missing translation is reported too:
 * that sentence can't be recorded).
 */
export function clipProblems(manifest, dictionaries, { keys = CLIP_KEYS, languages = Object.keys(CLIP_VOICES), exists = () => true } = {}) {
  const problems = [];
  for (const key of keys) {
    for (const language of languages) {
      const text = clipText(key, language, dictionaries);
      if (!text) { problems.push({ key, language, problem: "untranslated" }); continue; }
      const entry = manifest?.clips?.[key]?.[language];
      if (!entry || !exists(path.join(CLIPS_DIR, language, entry.file))) problems.push({ key, language, problem: "missing" });
      else if (entry.hash !== textHash(text)) problems.push({ key, language, problem: "stale" });
    }
  }
  return problems;
}
