// One local player for the Assistant's pre-recorded system sentences (ai/systemSentences.js),
// shared by the wake word, the voice session (CustomRealtimeVoiceEngine, PipeWireVoiceSession)
// and the voice pill (AiAgentRpc.saySystemSentence). It plays the clip of a sentence in the
// person's language through PipeWire (pw-play, the wake chime's path, role Notification), so the
// output's own mute and volume apply, and not at all with Settings › Sound "Reduce sounds". No clip for the language, or a stale one: it plays nothing
// and says so (false); the caller then shows the sentence only, or speaks it with live TTS.
import path from "node:path";
import { spawn } from "node:child_process";
import { readFile, access } from "node:fs/promises";
import { Logger, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { serverText } from "../../desktop/serverText.js";
import { CLIPS_DIR, CLIPS_MANIFEST, I18N_DIR, clipText, textHash } from "../../ai/systemSentences.js";

const log = Logger.getLogger("SystemSentencePlayer");
const UNDER_TEST = process.env.NODE_ENV === "test" || Boolean(process.env.NODE_TEST_CONTEXT) || Boolean(process.env.BUN_TEST);

export class SystemSentencePlayer {
  /**
   * @param {{ appServer?: object, manifestPath?: string, clipsDir?: string, i18nDir?: string, spawnPlayer?: Function, language?: string|null }} options
   */
  constructor({ appServer = null, manifestPath = CLIPS_MANIFEST, clipsDir = CLIPS_DIR, i18nDir = I18N_DIR, spawnPlayer = null, language = null } = {}) {
    this.appServer = appServer;
    this.manifestPath = manifestPath;
    this.clipsDir = clipsDir;
    this.i18nDir = i18nDir;
    this.language = language;
    // Under a test runner nothing is played on the machine running the tests (a test injects
    // spawnPlayer to see what would be played).
    this.spawnPlayer = spawnPlayer || (UNDER_TEST ? null : (file) => {
      const child = spawn("pw-play", ["--media-role", "Notification", file], { stdio: "ignore", detached: true, env: childEnvironment() });
      child.on("error", (error) => log.warn("System sentence not played", { error: error?.message }));
      child.unref();
      return child;
    });
    this._manifest = null;
    this._dicts = new Map();
  }

  async _manifestData() {
    this._manifest ||= readFile(this.manifestPath, "utf8").then(JSON.parse).catch(() => ({ clips: {} }));
    return this._manifest;
  }

  async _language() {
    if (this.language) return this.language;
    return (await serverText(this.appServer).catch(() => null))?.language || "en";
  }

  async _dictionary(language) {
    if (language === "en") return {};
    if (!this._dicts.has(language)) {
      this._dicts.set(language, readFile(path.join(this.i18nDir, `${language}.json`), "utf8").then(JSON.parse).catch(() => ({})));
    }
    return this._dicts.get(language);
  }

  /** The clip file for a sentence key in the person's language, or null (none, stale, untranslated). */
  async clipFor(key, { language = null } = {}) {
    if (!key) return null;
    const lang = language || await this._language();
    const entry = (await this._manifestData())?.clips?.[key]?.[lang];
    if (!entry?.file) return null;
    const text = clipText(key, lang, { [lang]: await this._dictionary(lang) });
    if (!text || entry.hash !== textHash(text)) return null; // the words changed since it was recorded
    const file = path.join(this.clipsDir, lang, path.basename(entry.file));
    try { await access(file); } catch { return null; }
    return { file, durationMs: Number(entry.durationMs) || null, language: lang };
  }

  async _reduceSounds() {
    try {
      const config = await this.appServer?.getService?.("OSConfigurationService");
      return (await config?.getSettings?.("sounds"))?.reduceSounds === true;
    } catch {
      return false;
    }
  }

  /** True when this sentence has a clip in the person's language (so live TTS isn't needed). */
  async has(key, options = {}) {
    return Boolean(await this.clipFor(key, options));
  }

  /**
   * Plays a sentence's clip. Resolves to { played, durationMs } (played false when there is no
   * clip: the caller shows the text only, or speaks it with live TTS).
   */
  async play(key, options = {}) {
    const clip = await this.clipFor(key, options);
    if (!clip || !this.spawnPlayer) return { played: false, durationMs: 0 };
    // Settings › Sound "Reduce sounds" (settings group "sounds"): no clip; the sentence is shown.
    if (await this._reduceSounds()) return { played: false, durationMs: 0, reason: "reduce-sounds" };
    try {
      this.spawnPlayer(clip.file);
      return { played: true, durationMs: clip.durationMs || 0 };
    } catch (error) {
      log.warn("System sentence not played", { error: error?.message });
      return { played: false, durationMs: 0 };
    }
  }
}

const shared = new WeakMap();
/** The one player of an appServer. */
export function systemSentencePlayer(appServer) {
  if (!appServer || typeof appServer !== "object") return new SystemSentencePlayer({ appServer });
  if (!shared.has(appServer)) shared.set(appServer, new SystemSentencePlayer({ appServer }));
  return shared.get(appServer);
}
