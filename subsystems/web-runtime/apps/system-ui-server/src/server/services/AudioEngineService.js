import { BaseService, childEnvironment, childInput } from "../../../../user-session-server/src/runtime-kit/index.js";
import { spawn, execFile } from "child_process";
import { promisify } from "node:util";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import { MediaDecoder } from "./MediaDecoder.js";
import { EVENT_NAME, INSTALLED_SOUND_SET_DIR, SOUND_SETTINGS_DEFAULTS, eventKind, loadDefaultSoundSet, resolveEventSound, soundGate } from "../helpers/sound-events.js";

const execFileAsync = promisify(execFile);
const AUDIO_CATEGORIES = ["media", "notification", "communication", "voice"];
function checkedCategorySettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("Audio category settings are invalid"), { code: "INVALID_AUDIO_SETTINGS" });
  }
  for (const category of AUDIO_CATEGORIES) {
    if (value[category] !== undefined && (!Number.isInteger(value[category]) || value[category] < 0 || value[category] > 100)) {
      throw Object.assign(new Error("Audio category settings are invalid"), { code: "INVALID_AUDIO_SETTINGS" });
    }
  }
  return Object.fromEntries(AUDIO_CATEGORIES.filter(category => value[category] !== undefined).map(category => [category, value[category]]));
}

// The old playSound names, now events of the default sound set (helpers/sound-events.js).
// New code calls playEvent(event): that one follows the theme and the person's sound settings.
const SOUND_ALIAS_EVENTS = {
  ringtone: "phone-incoming-call",
  "ringtone-classic": "appmage-ringtone-classic",
  "ringtone-chime": "appmage-ringtone-chime",
  "ringtone-pulse": "appmage-ringtone-pulse",
  "wake-chime": "appmage-assistant-wake",
  alert: "dialog-warning",
  notification: "message-new-instant",
  complete: "complete"
};
const DEFAULT_SOUNDS = Object.fromEntries(Object.entries(SOUND_ALIAS_EVENTS)
  .map(([alias, event]) => [alias, path.join(INSTALLED_SOUND_SET_DIR, "stereo", `${event}.oga`)]));
// The player role and the volume category of a system sound.
const CATEGORY_ROLES = { notification: "Notification", communication: "Communication", voice: "Voice", media: "Music" };
// One sound per event this often at most; the volume tick plays once the slider stops.
const EVENT_MIN_INTERVAL_MS = 100;
const EVENT_TRAILING_MS = { "audio-volume-change": 150 };

/**
 * Universal Audio Engine Service for AppMageOS.
 * Provides low-latency, system-level audio playback with native PipeWire/WirePlumber
 * role attribution (Notification, Alert, Voice, Music, Communication), background play,
 * and audio session tracking.
 */
/**
 * The player for a spoken line: paplay through pipewire-pulse. It buffers the line in the server (a native client
 * on a VM drops whole quanta under load), and with --verbose it says "Stream started." when the server starts playing
 * the stream, so the speaker knows when its voice is heard (the avatar's mouth follows from then, not from the
 * request: gst-play-1.0 took 0.6-1 s to start on the default VM and the mouth moved before the voice, 2026-12-11).
 */
export const VOICE_STARTED_LINE = "Stream started.";
export function voicePlayerArgs({ filePath, volume = 1, nodeName = "appmage-assistant-voice" }) {
  // pulse volumes are cubic: this keeps the linear level pw-play and gst-play were given
  const level = Math.round(Math.cbrt(Math.max(0, Number(volume) || 0)) * 65536);
  return ["--verbose", "--latency-msec=200", `--volume=${level}`, `--client-name=${nodeName}`, `--stream-name=${nodeName}`,
    "--property=media.role=Voice", `--property=node.name=${nodeName}`, filePath];
}

export default class AudioEngineService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.spawn = spawn;
    this.activeSessions = new Map();
    this.soundAliases = new Map(Object.entries(DEFAULT_SOUNDS));

    // Decoupled background media player state
    this.mediaProcess = null;
    this.currentTrack = null;
    this.currentStreamUrl = null;
    this.playbackStatus = "idle"; // "idle" | "playing" | "paused" | "loading"
    this.mediaVolume = 1.0;
    this.mediaDecoder = null;
    this.decoderVolume = 1;
    this.mediaTimeline = { position: 0, duration: 0, playbackRate: 1 };

    // Android-style audio categories (0-100 scale)
    this.categoryVolumes = {
      media: 75,
      notification: 80,
      communication: 90,
      voice: 85
    };
    this._categoryConfigFile = "/var/lib/appmage/settings/audio-categories.json";
    this._categoryQueue = Promise.resolve();
    this.duckReasons = new Map();
  }

  // Each conversation owns its reason and an unlinked PipeWire node. WirePlumber
  // sees the node disappear even if this session server dies without cleanup.
  beginVoiceDucking() {
    const reason = Symbol("assistant-voice");
    this.duckMedia(reason, 0.25);
    let marker;
    try {
      marker = this.spawn("setpriv", [
        "--pdeathsig", "KILL", "--", "pw-cat", "--playback", "--raw", "--target=0",
        "--media-role", "Voice", "-P", "node.name=appmage-voice-duck node.passive=true node.hidden=true", "-",
      ], { stdio: "ignore", env: childEnvironment() });
      marker.once("error", error => this.log.warn("Voice ducking marker unavailable", { code: error.code }));
    } catch (error) {
      this.log.warn("Voice ducking marker unavailable", { code: error.code });
    }
    return () => {
      if (!this.duckReasons.has(reason)) return;
      marker?.kill();
      this.unduckMedia(reason);
    };
  }

  /**
   * Ducks background media volume when a higher-priority stream (voice, call, notification) is active.
   * @param {string|symbol} reason Unique identifier for the ducking source (e.g. "assistant-voice", "phone-call", "notification")
   * @param {number} duckRatio Target volume ratio (e.g. 0.25 for 25% volume)
   */
  duckMedia(reason, duckRatio = 0.25) {
    if (!this.duckReasons) this.duckReasons = new Map();
    this.duckReasons.set(reason, Math.max(0.0, Math.min(1.0, duckRatio)));
    this._applyMediaDucking();
  }

  /**
   * Removes a ducking reason and restores media volume if no other higher-priority streams are active.
   * @param {string|symbol} reason
   */
  unduckMedia(reason) {
    if (!this.duckReasons) return;
    this.duckReasons.delete(reason);
    this._applyMediaDucking();
  }

  /**
   * Applies the minimum ducking factor across all active ducking reasons to the running background media process.
   * @private
   */
  _applyMediaDucking() {
    if (this.mediaDecoder) {
      const ratio = Math.min(1, ...this.duckReasons.values());
      this.mediaDecoder.request("volume", this.decoderVolume * ratio).catch(error => {
        this.log.warn("Media ducking update failed", { message: error.message });
      });
      return;
    }
    if (!this.mediaProcess || this.mediaProcess.killed || !this.mediaProcess.pid) return;

    let targetRatio = 1.0;
    if (this.duckReasons && this.duckReasons.size > 0) {
      for (const ratio of this.duckReasons.values()) {
        if (ratio < targetRatio) targetRatio = ratio;
      }
    }

    try {
      const effectiveVol = (this.mediaVolume * targetRatio).toFixed(2);
      const child = spawn("wpctl", ["set-volume", "-p", String(this.mediaProcess.pid), effectiveVol], {
        stdio: ["ignore", "ignore", "ignore"],
        env: childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() || 1000}` })
      });
      child.on("error", (err) => {
        this.log.debug("wpctl duck media error:", err);
      });
    } catch (err) {
      this.log.debug("wpctl duck execution error:", err);
    }
  }

  async initialize() {
    this.log.info("AudioEngineService initialized with role-based PipeWire engine.");
    await this._loadCategoryVolumes();
  }

  async _loadCategoryVolumes() {
    try {
      const settings = await this.appServer.getService("OSConfigurationService");
      const stored = checkedCategorySettings(await settings.getSettingsStrict("audio-categories"));
      if (Object.keys(stored).length) {
        this.categoryVolumes = { ...this.categoryVolumes, ...stored };
      } else {
        // Read-only compatibility for old images. New writes are always user-owned.
        const data = await fs.readFile(this._categoryConfigFile, "utf-8").catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (data) this.categoryVolumes = { ...this.categoryVolumes, ...checkedCategorySettings(JSON.parse(data)) };
      }
    } catch (error) {
      this.log.warn("Audio category settings load failed", { code: error.code || "AUDIO_SETTINGS_UNAVAILABLE" });
    }

    // Initialize media category from current PipeWire sink volume
    try {
      execFile("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], { env: childEnvironment() }, (err, stdout) => {
        if (!err && stdout) {
          const match = stdout.match(/Volume:\s+([\d.]+)/i);
          if (match) {
            const vol = Math.round(parseFloat(match[1]) * 100);
            this.categoryVolumes.media = vol;
            this.mediaVolume = parseFloat(match[1]);
          }
        }
      });
    } catch {}
  }

  getCategoryVolumes() {
    return { ...this.categoryVolumes };
  }

  async setCategoryVolume(category, value) {
    if (!AUDIO_CATEGORIES.includes(category)) {
      throw new Error(`Invalid audio category: ${category}`);
    }
    if (!Number.isInteger(value) || value < 0 || value > 100) {
      throw Object.assign(new Error("Audio category volume must be an integer from 0 to 100"), { code: "INVALID_AUDIO_VOLUME" });
    }
    const operation = this._categoryQueue.then(async () => {
      const settings = await this.appServer.getService("OSConfigurationService");
      const stored = await settings.updateSettingsStrict("audio-categories", current => {
        const previous = checkedCategorySettings(current);
        return { ...current, ...this.categoryVolumes, ...previous, media: this.categoryVolumes.media, [category]: value };
      });
      const next = { ...this.categoryVolumes, ...checkedCategorySettings(stored) };
      if (next[category] !== value) throw Object.assign(new Error("Audio category readback differs"), { code: "VERIFICATION_FAILED" });
      // Persistence failure above leaves live state/events untouched. Native failure
      // below remains a typed partial failure, not a false successful sink write.
      if (category === "media") {
        try { await this._setCategorySinkVolume(value); }
        catch (error) {
          throw Object.assign(new Error("Audio category was saved but the speaker update failed"), {
            code: "AUDIO_SINK_FAILED", persisted: true, cause: error
          });
        }
        this.mediaVolume = value / 100;
      }
      this.categoryVolumes = next;
      if (category === "media") this._applyMediaDucking();
      this.appServer.io?.emit("system-controls-changed", {
        type: "categoryVolume", category, value, categoryVolumes: this.getCategoryVolumes()
      });
      return { success: true, category, value, categoryVolumes: this.getCategoryVolumes() };
    });
    this._categoryQueue = operation.catch(() => {});
    return operation;
  }

  async _setCategorySinkVolume(value) {
    await execFileAsync("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", (value / 100).toFixed(2)], {
      timeout: 5000, maxBuffer: 65536,
      env: childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}` })
    });
  }

  /**
   * Resolve a sound alias or absolute path
   */
  resolveSoundPath(sound) {
    if (!sound) return null;
    if (this.soundAliases.has(sound)) {
      return this.soundAliases.get(sound);
    }
    if (path.isAbsolute(sound)) {
      return sound;
    }
    return null;
  }

  /**
   * Play a sound effect or notification sound
   */
  async playSound({ sound, role = "Notification", volume = 1.0, loop = false } = {}) {
    const resolvedPath = this.resolveSoundPath(sound);
    if (!resolvedPath) {
      throw new Error(`Sound not found or invalid: ${sound}`);
    }

    let factor = 1.0;
    if (role === "Notification" || role === "Alert") {
      factor = (this.categoryVolumes.notification ?? 80) / 100;
    } else if (role === "Voice") {
      factor = (this.categoryVolumes.voice ?? 85) / 100;
    } else if (role === "Communication") {
      factor = (this.categoryVolumes.communication ?? 90) / 100;
    } else if (role === "Music") {
      factor = (this.categoryVolumes.media ?? 75) / 100;
    }

    const scaledVolume = Math.max(0.0, Math.min(1.5, volume * factor));

    return this.playFile({
      filePath: resolvedPath,
      role,
      volume: scaledVolume,
      loop,
      nodeName: `appmage-${role.toLowerCase()}-sound`
    });
  }

  /**
   * The one player for system sounds. Plays an event (freedesktop sound name, ours start
   * with "appmage-") from the active theme, else the default AppMage set, else nothing; honours the
   * category volume, the speaker's mute, the focus mode, and Settings › Sound (event sounds,
   * feedback sounds, Reduce Sounds). Speech is not a system sound: it plays through playVoice.
   * Returns { played: true, sessionId, event, file, source } or { played: false, reason }.
   */
  async playEvent(event, { category, volume = 1.0, loop = false, preview = false, focusChecked = false, waitForEnd = false, maxWaitMs = 3000 } = {}) {
    if (typeof event !== "string" || !EVENT_NAME.test(event) || event.length > 80) {
      throw Object.assign(new Error(`Invalid sound event: ${event}`), { code: "INVALID_SOUND_EVENT" });
    }
    const defaultSet = await loadDefaultSoundSet();
    const kind = eventKind(event, defaultSet);
    const cat = CATEGORY_ROLES[category] ? category : (event.startsWith("phone-incoming") || event.startsWith("appmage-ringtone") ? "communication" : "notification");
    const role = cat === "notification" && kind === "alert" ? "Alert" : CATEGORY_ROLES[cat];
    const now = Date.now();
    this._eventLast = this._eventLast || new Map();
    if (!preview && !loop && now - (this._eventLast.get(event) || 0) < EVENT_MIN_INTERVAL_MS) return { played: false, event, reason: "too-soon" };
    const trailing = EVENT_TRAILING_MS[event];
    if (trailing && !preview) {
      // The volume tick: once, after the last change of a slider drag or a held key.
      this._eventTimers = this._eventTimers || new Map();
      clearTimeout(this._eventTimers.get(event));
      const timer = setTimeout(() => {
        this._eventTimers.delete(event);
        this._playEventNow(event, { kind, cat, role, volume, loop, preview, focusChecked }).catch((error) => this.log.debug("Event sound failed", { event, message: error.message }));
      }, trailing);
      timer.unref?.();
      this._eventTimers.set(event, timer);
      return { played: false, event, reason: "scheduled" };
    }
    const result = await this._playEventNow(event, { kind, cat, role, volume, loop, preview, focusChecked });
    if (result.played) this._eventLast.set(event, now);
    if (!waitForEnd || !result.played) return result;
    const proc = this.activeSessions.get(result.sessionId)?.process;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return result;
    let timer;
    await Promise.race([new Promise((resolve) => proc.once("exit", resolve)), new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs); })]);
    clearTimeout(timer);
    return result;
  }

  async _playEventNow(event, { kind, cat, role, volume, loop, preview, focusChecked }) {
    const [settings, focusOn, muted] = await Promise.all([this._soundSettings(), this._focusOn(), this._sinkMuted()]);
    const gate = soundGate({ kind, settings, focusOn, focusChecked, muted, categoryVolume: this.categoryVolumes[cat] ?? 80, preview });
    if (!gate.play) {
      this.log.debug("Event sound not played", { event, reason: gate.reason });
      return { played: false, event, kind, reason: gate.reason };
    }
    const sound = await resolveEventSound(event, { themeSound: await this._themeSoundLookup(), defaultSet: await loadDefaultSoundSet() });
    if (sound.silent) return { played: false, event, kind, reason: sound.source === "theme" ? "theme-silent" : "no-sound" };
    const factor = (this.categoryVolumes[cat] ?? 80) / 100;
    const res = await this.playFile({ filePath: sound.path, role, loop, volume: Math.max(0, Math.min(1.5, (Number(volume) || 1) * factor)), nodeName: `appmage-${cat}-sound` });
    return { played: true, sessionId: res.sessionId, event, kind, file: sound.path, source: sound.source, matched: sound.event };
  }

  /**
   * An event that belongs to the login itself (desktop-login): played once per login, not again
   * when the session server restarts. The marker lives in the login's runtime directory (tmpfs).
   */
  async playEventOncePerLogin(event, options = {}) {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
    const marker = path.join(runtimeDir, "appmage", `sound-${event}.played`);
    try {
      await fs.mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
      await (await fs.open(marker, "wx", 0o600)).close();
    } catch (error) {
      if (error?.code === "EEXIST") return { played: false, event, reason: "already-played" };
      this.log.debug("Login sound marker unavailable", { event, message: error?.message });
    }
    return this.playEvent(event, options);
  }

  /** Every event of the default set with the file it resolves to now (theme or default) and its kind. */
  async listEventSounds() {
    const defaultSet = await loadDefaultSoundSet();
    const themeSound = await this._themeSoundLookup();
    const settings = await this._soundSettings();
    const events = [];
    for (const sound of defaultSet.manifest.sounds) {
      const resolved = await resolveEventSound(sound.event, { themeSound, defaultSet });
      events.push({ event: sound.event, title: sound.title, kind: sound.kind, file: resolved.path || null, source: resolved.source, silent: Boolean(resolved.silent) });
    }
    return { settings, events };
  }

  async _soundSettings() {
    try {
      const config = await this.appServer.getService("OSConfigurationService");
      return { ...SOUND_SETTINGS_DEFAULTS, ...((await config?.getSettings?.("sounds")) || {}) };
    } catch (error) {
      this.log.debug("Sound settings unreadable; defaults used", { message: error?.message });
      return { ...SOUND_SETTINGS_DEFAULTS };
    }
  }

  async _focusOn() {
    try {
      const notifications = await this.appServer.getService("OSNotificationService");
      return Boolean(notifications?.isDndEnabled?.());
    } catch { return false; }
  }

  /** The theme's side of the lookup (ThemeService.themeSound, theme manifest v2), when it has one. */
  async _themeSoundLookup() {
    try {
      const themes = await this.appServer.getService("ThemeService");
      if (typeof themes?.themeSound !== "function") return null;
      // ThemeService.themeSound (specs/themes.md §5): { file, source: theme | silent | default }.
      return async (name) => {
        const found = await themes.themeSound(name);
        if (found === null || found === undefined || typeof found === "string") return found;
        if (found.source === "theme" && found.file) return found.file;
        return found.source === "silent" ? null : undefined;
      };
    } catch { /* no theme service in this session: the default set alone */ }
    return null;
  }

  /** Whether the speaker is muted (wpctl), read at most once a second; unknown counts as not muted. */
  async _sinkMuted() {
    const now = Date.now();
    if (this._muteCache && now - this._muteCache.at < 1000) return this._muteCache.muted;
    let muted = false;
    try {
      const { stdout } = await execFileAsync("wpctl", ["get-volume", "@DEFAULT_AUDIO_SINK@"], {
        timeout: 1000, maxBuffer: 4096,
        env: childEnvironment({ XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}` })
      });
      muted = /\[MUTED\]/u.test(String(stdout));
    } catch { /* no PipeWire answer: play, the person hears or not */ }
    this._muteCache = { at: now, muted };
    return muted;
  }

  /**
   * Play synthesized voice or speech audio with PipeWire Voice role attribution
   */
  async playVoice({ audioBase64, mimeType = "audio/wav", volume = 1.0, waitForEnd = false, maxWaitMs = 120000 } = {}) {
    if (!audioBase64) return null;
    const ext = mimeType.includes("mp3") ? "mp3" : (mimeType.includes("ogg") ? "ogg" : "wav");
    const tmpFile = `/tmp/appmage-voice-${crypto.randomUUID()}.${ext}`;
    const buffer = Buffer.from(audioBase64, "base64");
    await fs.writeFile(tmpFile, buffer);

    const factor = (this.categoryVolumes.voice ?? 85) / 100;
    const scaledVolume = Math.max(0.0, Math.min(1.5, volume * factor));

    try {
      const res = await this.playFile({
        filePath: tmpFile,
        role: "Voice",
        volume: scaledVolume,
        loop: false,
        nodeName: "appmage-assistant-voice"
      });
      const session = this.activeSessions.get(res.sessionId);
      const proc = session?.process;
      const ended = proc && proc.exitCode === null && proc.signalCode === null
        ? new Promise(resolve => proc.once("exit", () => resolve(true)))
        : Promise.resolve(true);
      ended.then(() => fs.unlink(tmpFile).catch(() => {}));
      if (!waitForEnd) return res;
      // Speakers that must act after the line (an avatar's next move, a recording's next step) wait for it to end.
      let timer;
      const finished = await Promise.race([ended, new Promise(resolve => { timer = setTimeout(() => resolve(false), maxWaitMs); })]);
      clearTimeout(timer);
      return { ...res, ended: finished, startedAt: session?.startedAt ?? null };
    } catch (err) {
      await fs.unlink(tmpFile).catch(() => {});
      throw err;
    }
  }

  /**
   * Play an audio file with PipeWire role tagging
   */
  async playFile({ filePath, role = "Music", volume = 1.0, loop = false, nodeName = "appmage-audio-playback" } = {}) {
    const isUrl = filePath.startsWith("http://") || filePath.startsWith("https://");
    if (!isUrl) {
      try {
        await fs.access(filePath);
      } catch {
        throw new Error(`Audio file does not exist: ${filePath}`);
      }
    }

    const sessionId = crypto.randomUUID();
    const clampedVolume = Math.max(0.0, Math.min(1.5, Number(volume) || 1.0));

    const startProcess = () => {
      let child;
      let onStarted = null;
      if (role === "Voice" && !isUrl) {
        child = this.spawn("paplay", voicePlayerArgs({ filePath, volume: clampedVolume, nodeName }), {
          stdio: ["ignore", "ignore", "pipe"],
          env: childEnvironment()
        });
        onStarted = () => {
          const s = this.activeSessions.get(sessionId);
          if (!s || s.startedAt) return;
          s.startedAt = Date.now();
          // The line is now being played: whoever animates to it (the avatar's mouth) starts from here.
          this.appServer.io?.emit("audio-voice-started", { sessionId, role, startedAt: s.startedAt });
        };
      } else if (isUrl || filePath.endsWith(".mp3") || filePath.endsWith(".ogg") || filePath.endsWith(".flac") || filePath.endsWith(".aac") || filePath.endsWith(".m4a")) {
        // Use gst-play-1.0 for streaming and compressed audio
        const args = [
          "--no-interactive",
          "--videosink", "fakesink",
          `--volume=${clampedVolume.toFixed(2)}`,
          filePath
        ];
        child = spawn("gst-play-1.0", args, {
          stdio: ["ignore", "ignore", "pipe"],
          env: childEnvironment({ PIPEWIRE_MEDIA_ROLE: role, PIPEWIRE_NODE_NAME: nodeName })
        });
      } else {
        // Use native pw-play for uncompressed/WAV
        const args = [
          "--media-role", role,
          "--volume", clampedVolume.toFixed(3),
          "-P", `{ node.name = "${nodeName}" }`,
          filePath
        ];
        child = spawn("pw-play", args, {
          stdio: ["ignore", "ignore", "pipe"],
          env: childEnvironment()
        });
      }

      const session = {
        sessionId,
        filePath,
        role,
        volume: clampedVolume,
        loop,
        process: child,
        startTime: Date.now(),
        stopping: false
      };

      this.activeSessions.set(sessionId, session);

      if (role === "Notification" || role === "Alert") {
        this.duckMedia(`sound-${sessionId}`, 0.45);
      } else if (role === "Voice") {
        this.duckMedia(`voice-${sessionId}`, 0.25);
      } else if (role === "Communication") {
        this.duckMedia(`call-${sessionId}`, 0.15);
      }

      const cleanupDucking = () => {
        if (role === "Notification" || role === "Alert") {
          this.unduckMedia(`sound-${sessionId}`);
        } else if (role === "Voice") {
          this.unduckMedia(`voice-${sessionId}`);
        } else if (role === "Communication") {
          this.unduckMedia(`call-${sessionId}`);
        }
      };

      let stderrTail = "";
      child.stderr?.on("data", (chunk) => {
        const text = chunk.toString();
        if (onStarted) {
          stderrTail = (stderrTail + text).slice(-256);
          if (stderrTail.includes(VOICE_STARTED_LINE)) { onStarted(); onStarted = null; }
        }
        this.log.debug(`[playback:${sessionId}] ${text.trim()}`);
      });

      child.once("exit", (code) => {
        cleanupDucking();
        const s = this.activeSessions.get(sessionId);
        if (!s) return;
        if (s.loop && !s.stopping) {
          startProcess();
        } else {
          this.activeSessions.delete(sessionId);
          this.appServer.io?.emit("audio-playback-ended", { sessionId, role, code });
        }
      });

      child.once("error", (err) => {
        cleanupDucking();
        this.log.warn(`[playback:${sessionId}] playback error: ${err.message}`);
        this.activeSessions.delete(sessionId);
        this.appServer.io?.emit("audio-playback-ended", { sessionId, role, error: err.message });
      });

      return session;
    };

    const session = startProcess();
    this.appServer.io?.emit("audio-playback-started", { sessionId, role, filePath });
    return { sessionId, role, status: "playing" };
  }

  /**
   * Universal Background Media Daemon: Play Track (Local File or HTTP Radio/Podcast)
   */
  async playTrack({ track, streamUrl, volume = 1.0 } = {}) {
    const source = streamUrl || track?.streamUrl || track?.sourceUri || track?.uri || track?.path;
    if (typeof source !== "string" || !source || source.length > 4096) throw new Error("Invalid media source");
    this.mediaDecoder?.close();
    this.currentTrack = track || { title: path.basename(source), streamUrl: source };
    this.currentStreamUrl = source;
    this.decoderVolume = Math.max(0, Math.min(1.5, Number.isFinite(volume) ? volume : 1));
    this.playbackStatus = "loading";
    this.mediaTimeline = { position: 0, duration: 0, playbackRate: 1 };
    const decoder = new MediaDecoder({ log: this.log,
      onState: state => {
        if (this.mediaDecoder !== decoder) return;
        this.mediaTimeline = state; this.playbackStatus = state.status;
        this._broadcastMediaState();
      },
      onError: error => {
        if (this.mediaDecoder !== decoder) return;
        this.playbackStatus = "error";
        this.log.warn("Media decoder failed", { message: error.message });
        this._broadcastMediaState();
      }
    });
    this.mediaDecoder = decoder;
    this.mediaProcess = decoder.child;
    try {
      await decoder.request("volume", this.decoderVolume * Math.min(1, ...this.duckReasons.values()));
      await decoder.request("load", source);
      return { success: true, ...this.getPlaybackState() };
    } catch (error) {
      decoder.close(error);
      if (this.mediaDecoder === decoder) { this.playbackStatus = "error"; this._broadcastMediaState(); }
      throw error;
    }
  }


  /**
   * Pause the decoder without suspending its event loop or PipeWire connection.
   */
  pauseTrack() {
    if (this.mediaDecoder) return this.mediaDecoder.request("pause").then(state => ({ success: true, ...state }));
    this.playbackStatus = "paused";
    this._broadcastMediaState("paused");
    return { success: true, status: "paused" };
  }

  /**
   * Resume the acknowledged native decoder.
   */
  resumeTrack() {
    if (this.mediaDecoder) return this.mediaDecoder.request("play").then(state => ({ success: true, ...state }));

    if (this.currentStreamUrl) {
      return this.playTrack({
        track: this.currentTrack,
        streamUrl: this.currentStreamUrl,
        volume: this.decoderVolume
      });
    }

    return { success: false, status: this.playbackStatus };
  }

  /**
   * Stop background media playback
   */
  stopTrack() {
    this.mediaDecoder?.close();
    this.mediaDecoder = null;
    this.mediaTimeline = { position: 0, duration: 0, playbackRate: 1 };
    if (this.mediaProcess && !this.mediaProcess.killed) {
      try { this.mediaProcess.kill("SIGTERM"); } catch {}
      this.mediaProcess = null;
    }
    this.playbackStatus = "idle";
    this.currentTrack = null;
    this.currentStreamUrl = null;
    this._broadcastMediaState("idle");
    return { success: true, status: "idle" };
  }

  /**
   * Get current background media playback state
   */
  getPlaybackState() {
    return {
      status: this.playbackStatus,
      track: this.currentTrack,
      streamUrl: this.currentStreamUrl,
      volume: this.mediaVolume,
      position: this.mediaTimeline.position,
      duration: this.mediaTimeline.duration,
      playbackRate: this.mediaTimeline.playbackRate,
      error: this.mediaTimeline.error || null
    };
  }

  async seekTrack({ position }) {
    if (!this.mediaDecoder) throw new Error("No active media decoder");
    return { success: true, ...await this.mediaDecoder.request("seek", position) };
  }

  async setPlaybackRate({ rate }) {
    if (!this.mediaDecoder) throw new Error("No active media decoder");
    return { success: true, ...await this.mediaDecoder.request("rate", rate) };
  }

  _broadcastMediaState(status) {
    const payload = this.getPlaybackState();
    payload.status = status || this.playbackStatus;
    this.appServer.io?.emit("media-state-changed", payload);
    this.appServer.eventManager?.emit("media-state-changed", payload);
  }

  /**
   * Create a raw PCM audio streaming session (for Assistant/Avatar speech, TTS, or voice engine)
   */
  createPcmStream({ sampleRate = 16000, channels = 1, format = "s16", role = "Voice", nodeName = "appmage-assistant-voice" } = {}) {
    const sessionId = crypto.randomUUID();
    const args = [
      "--raw",
      "--rate", String(sampleRate),
      "--channels", String(channels),
      "--format", format,
      "--media-role", role,
      "-P", `{ node.name = "${nodeName}" }`,
      "-"
    ];

    const child = spawn("pw-play", args, {
      stdio: ["pipe", "ignore", "pipe"],
      env: childEnvironment()
    });

    const input = childInput(child);
    const session = {
      sessionId,
      role,
      sampleRate,
      channels,
      process: child,
      write: (chunk) => {
        if (input && !input.destroyed) {
          input.write(chunk);
        }
      },
      end: () => {
        if (input && !input.destroyed) {
          input.end();
        }
      },
      destroy: () => {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
        this.activeSessions.delete(sessionId);
      }
    };

    this.activeSessions.set(sessionId, session);

    child.once("exit", () => {
      this.activeSessions.delete(sessionId);
    });

    child.once("error", (err) => {
      this.log.warn(`PCM Stream error: ${err.message}`);
      this.activeSessions.delete(sessionId);
    });

    return session;
  }

  /**
   * Stop an active playback session
   */
  stopPlay({ sessionId } = {}) {
    const session = this.activeSessions.get(sessionId);
    if (!session) return { sessionId, stopped: false };

    session.stopping = true;
    if (session.process && !session.process.killed) {
      session.process.kill("SIGTERM");
    }
    this.unduckMedia(`sound-${sessionId}`);
    this.unduckMedia(`voice-${sessionId}`);
    this.unduckMedia(`call-${sessionId}`);
    this.activeSessions.delete(sessionId);
    this.appServer.io?.emit("audio-playback-ended", { sessionId, role: session.role });
    return { sessionId, stopped: true };
  }

  /**
   * Stop all active sessions, optionally filtered by role
   */
  stopAll({ role } = {}) {
    let count = 0;
    for (const [id, session] of this.activeSessions.entries()) {
      if (!role || session.role === role) {
        session.stopping = true;
        if (session.process && !session.process.killed) {
          session.process.kill("SIGTERM");
        }
        this.unduckMedia(`sound-${id}`);
        this.unduckMedia(`voice-${id}`);
        this.unduckMedia(`call-${id}`);
        this.activeSessions.delete(id);
        count++;
      }
    }
    if (!role || role === "Music") {
      this.stopTrack();
    }
    return { count };
  }

  /**
   * Get active playback status
   */
  getStatus() {
    const active = [];
    for (const [id, s] of this.activeSessions.entries()) {
      active.push({
        sessionId: id,
        role: s.role,
        filePath: s.filePath,
        volume: s.volume,
        loop: s.loop,
        duration: Math.round((Date.now() - s.startTime) / 1000)
      });
    }
    return {
      activeCount: active.length,
      sessions: active,
      mediaDaemon: this.getPlaybackState(),
      soundPresets: Object.keys(DEFAULT_SOUNDS)
    };
  }

  onDestroy() {
    for (const timer of this._eventTimers?.values() || []) clearTimeout(timer);
    this.stopAll();
    this.stopTrack();
  }
}
