import { describe, expect, test, mock, beforeEach, afterEach } from "bun:test";
import AudioEngineService, { voicePlayerArgs } from "../src/server/services/AudioEngineService.js";
import { EventEmitter } from "node:events";
import OSConfigurationService from "../src/server/services/OSConfigurationService.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "path";

function createMockAppServer() {
  const events = [];
  return {
    io: {
      emit(event, payload) {
        events.push({ transport: "io", event, payload });
      }
    },
    getEventManager() {
      return {
        local: {
          emit(event, payload) {
            events.push({ transport: "local", event, payload });
          }
        }
      };
    },
    getService(name) {
      if (name === "AudioEngineService") return this._audioEngine;
      if (name === "OSConfigurationService") return this._settings;
      return null;
    },
    events
  };
}

describe("AudioEngineService", () => {
  let appServer;
  let service;
  let directory;
  let settingsPath;

  beforeEach(async () => {
    appServer = createMockAppServer();
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "appmage-audio-unit-"));
    settingsPath = path.join(directory, "audio-categories.json");
    const settings = new OSConfigurationService(appServer, { systemConfigDir: path.join(directory, "defaults") });
    settings.identity = { requireCurrentUser: () => ({ username: "audio-test", home: directory }) };
    settings.getCurrentUserConfigDir = () => directory;
    settings.chownToUser = () => {};
    settings.watchSettingsFile = () => {};
    settings.announceSettings = () => {};
    appServer._settings = settings;
    service = new AudioEngineService(appServer);
    service._setCategorySinkVolume = async () => {};
    appServer._audioEngine = service;
  });

  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  test("initializes sound presets cleanly", () => {
    expect(service.soundAliases.has("ringtone")).toBe(true);
    expect(service.soundAliases.has("alert")).toBe(true);
    expect(service.soundAliases.has("notification")).toBe(true);
    expect(service.soundAliases.has("wake-chime")).toBe(true);

    const status = service.getStatus();
    expect(status.activeCount).toBe(0);
    expect(status.soundPresets).toContain("ringtone");
    expect(status.soundPresets).toContain("notification");
  });

  test("resolves aliases and absolute file paths correctly", () => {
    const ringtone = service.resolveSoundPath("ringtone");
    expect(ringtone).toBe("/usr/share/sounds/appmage/stereo/phone-incoming-call.oga");

    const custom = service.resolveSoundPath("/tmp/custom.wav");
    expect(custom).toBe("/tmp/custom.wav");

    const invalid = service.resolveSoundPath("unknown_sound_foo");
    expect(invalid).toBeNull();
  });

  test("rejects non-existent sound names or paths", async () => {
    expect(service.playSound({ sound: "non_existent_preset" })).rejects.toThrow("Sound not found or invalid");
    expect(service.playFile({ filePath: "/non/existent/path.wav" })).rejects.toThrow("Audio file does not exist");
  });

  test("manages session lifecycle and stopPlay", () => {
    const fakeSessionId = "test-session-123";
    let killed = false;
    service.activeSessions.set(fakeSessionId, {
      sessionId: fakeSessionId,
      role: "Music",
      filePath: "/fake/test.wav",
      volume: 0.8,
      loop: false,
      startTime: Date.now(),
      stopping: false,
      process: {
        killed: false,
        kill(signal) {
          killed = true;
          this.killed = true;
        }
      }
    });

    expect(service.getStatus().activeCount).toBe(1);

    const result = service.stopPlay({ sessionId: fakeSessionId });
    expect(result.stopped).toBe(true);
    expect(killed).toBe(true);
    expect(service.getStatus().activeCount).toBe(0);

    const notFound = service.stopPlay({ sessionId: "fake-id" });
    expect(notFound.stopped).toBe(false);
  });

  test("stopAll stops active sessions filtered by role", () => {
    let killedMusic = false;
    let killedVoice = false;

    service.activeSessions.set("sess-music", {
      sessionId: "sess-music",
      role: "Music",
      process: { kill() { killedMusic = true; } }
    });
    service.activeSessions.set("sess-voice", {
      sessionId: "sess-voice",
      role: "Voice",
      process: { kill() { killedVoice = true; } }
    });

    const stoppedVoice = service.stopAll({ role: "Voice" });
    expect(stoppedVoice.count).toBe(1);
    expect(killedVoice).toBe(true);
    expect(killedMusic).toBe(false);
    expect(service.activeSessions.has("sess-music")).toBe(true);
    expect(service.activeSessions.has("sess-voice")).toBe(false);

    const stoppedAll = service.stopAll();
    expect(stoppedAll.count).toBe(1);
    expect(killedMusic).toBe(true);
    expect(service.getStatus().activeCount).toBe(0);
  });

  test("manages media daemon track lifecycle and pause/resume/stop", async () => {
    let killed = false;
    let stopped = false;
    let continued = false;

    service.mediaProcess = {
      killed: false,
      kill(signal) {
        if (signal === "SIGSTOP") stopped = true;
        else if (signal === "SIGCONT") continued = true;
        else if (signal === "SIGTERM") killed = true;
      }
    };
    service.currentTrack = { title: "Test Track", isLive: false };
    service.playbackStatus = "playing";
    service.mediaDecoder = {
      request: async op => {
        stopped = op === "pause"; continued = op === "play";
        service.playbackStatus = op === "pause" ? "paused" : "playing";
        return { status: service.playbackStatus, position: 12, duration: 60, playbackRate: 1 };
      }, close() {}
    };

    expect(service.getPlaybackState().status).toBe("playing");
    expect(service.getPlaybackState().track.title).toBe("Test Track");

    const paused = await service.pauseTrack();
    expect(paused.success).toBe(true);
    expect(paused.status).toBe("paused");
    expect(stopped).toBe(true);

    const resumed = await service.resumeTrack();
    expect(resumed.success).toBe(true);
    expect(resumed.status).toBe("playing");
    expect(continued).toBe(true);

    const stoppedTrack = service.stopTrack();
    expect(stoppedTrack.success).toBe(true);
    expect(stoppedTrack.status).toBe("idle");
    expect(killed).toBe(true);
    expect(service.getPlaybackState().track).toBeNull();
  });

  test("manages Android-style audio categories and scales role volumes", async () => {
    const cats = service.getCategoryVolumes();
    expect(cats.media).toBeDefined();
    expect(cats.notification).toBeDefined();
    expect(cats.communication).toBeDefined();
    expect(cats.voice).toBeDefined();

    const updated = await service.setCategoryVolume("notification", 40);
    expect(updated.success).toBe(true);
    expect(updated.value).toBe(40);
    expect(service.getCategoryVolumes().notification).toBe(40);

    const mediaUpdated = await service.setCategoryVolume("media", 60);
    expect(mediaUpdated.value).toBe(60);
    expect(service.mediaVolume).toBe(0.6);
    expect(JSON.parse(await fs.readFile(settingsPath, "utf8"))).toEqual(service.getCategoryVolumes());

    expect(service.setCategoryVolume("invalid_category", 50)).rejects.toThrow("Invalid audio category");
  });

  test("category persistence failure leaves live values and success events unchanged", async () => {
    const before = service.getCategoryVolumes();
    await fs.writeFile(settingsPath, "broken json");
    await expect(service.setCategoryVolume("notification", 41)).rejects.toThrow();
    expect(service.getCategoryVolumes()).toEqual(before);
    expect(appServer.events.length).toBe(0);
    expect(await fs.readFile(settingsPath, "utf8")).toBe("broken json");
    appServer._settings.updateSettingsStrict = async () => { throw Object.assign(new Error("owned fault"), { code: "EACCES" }); };
    await expect(service.setCategoryVolume("voice", 20)).rejects.toThrow("owned fault");
    expect(service.getCategoryVolumes()).toEqual(before);
    expect(appServer.events.length).toBe(0);
  });

  test("mixed category requests preserve unrelated values through actual atomic settings updates", async () => {
    await fs.writeFile(settingsPath, JSON.stringify({ custom: "kept", notification: 65 }));
    await Promise.all([service.setCategoryVolume("notification", 25), service.setCategoryVolume("communication", 35), service.setCategoryVolume("voice", 45)]);
    const stored = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    expect(stored).toEqual({ custom: "kept", media: 75, notification: 25, communication: 35, voice: 45 });
    expect(service.getCategoryVolumes()).toEqual({ media: 75, notification: 25, communication: 35, voice: 45 });
  });

  test("invalid categories, values and saved settings refuse before writes or sink effects", async () => {
    for (const value of ["50", NaN, -1, 101, 3.5]) await expect(service.setCategoryVolume("media", value)).rejects.toThrow();
    await expect(service.setCategoryVolume("unknown", 50)).rejects.toThrow();
    expect(appServer.events.length).toBe(0);
    await fs.writeFile(settingsPath, JSON.stringify({ voice: "bad" }));
    await expect(service.setCategoryVolume("notification", 40)).rejects.toThrow("settings are invalid");
    expect(appServer.events.length).toBe(0);
  });

  test("category setter awaits sink completion and reports native partial failure without success publication", async () => {
    service._setCategorySinkVolume = async () => { throw new Error("owned sink failure"); };
    await expect(service.setCategoryVolume("media", 30)).rejects.toMatchObject({ code: "AUDIO_SINK_FAILED", persisted: true });
    expect(service.getCategoryVolumes().media).toBe(75);
    expect(JSON.parse(await fs.readFile(settingsPath, "utf8")).media).toBe(30);
    expect(appServer.events.length).toBe(0);
    service._setCategorySinkVolume = async () => {};
    expect((await service.setCategoryVolume("media", 75)).success).toBe(true);
    expect(JSON.parse(await fs.readFile(settingsPath, "utf8")).media).toBe(75);
  });

  test("pausing internet radio awaits decoder acknowledgement without freezing its process", async () => {
    let killedSignal = null;
    service.currentStreamUrl = "http://icecast.example.com/radio.mp3";
    service.currentTrack = { title: "Radio FM", isLive: true };
    service.playbackStatus = "playing";
    service.mediaDecoder = { request: async op => {
      expect(op).toBe("pause"); service.playbackStatus = "paused";
      return { status: "paused", position: 5, duration: 0, playbackRate: 1 };
    } };

    service.mediaProcess = {
      killed: false,
      kill(signal) {
        killedSignal = signal;
        this.killed = true;
      }
    };

    const paused = await service.pauseTrack();
    expect(paused.success).toBe(true);
    expect(paused.status).toBe("paused");
    expect(killedSignal).toBeNull();
    expect(service.playbackStatus).toBe("paused");
    expect(service.mediaProcess).not.toBeNull();
  });

  test("each conversation releases only its own marker and decoder reason", () => {
    const children = [];
    service.spawn = (bin, args) => {
      expect(bin).toBe("setpriv");
      expect(args).toContain("--pdeathsig");
      expect(args).toContain("--target=0");
      const child = Object.assign(new EventEmitter(), { kill: mock(() => {}) });
      children.push(child);
      return child;
    };
    const levels = [];
    service.mediaDecoder = { request: async (_, level) => levels.push(level) };
    const first = service.beginVoiceDucking();
    const second = service.beginVoiceDucking();
    first();
    first();
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    expect(children[1].kill).not.toHaveBeenCalled();
    service.duckMedia("phone-call", 0.15);
    second();
    service.unduckMedia("phone-call");
    expect(levels).toEqual([0.25, 0.25, 0.25, 0.15, 0.15, 1]);
    expect(service.duckReasons.size).toBe(0);
  });

  test("duckMedia and unduckMedia calculate minimum duck ratio across active reasons", () => {
    service.mediaVolume = 1.0;
    service.duckReasons.clear();

    // No ducking: ratio is 1.0
    expect(service.duckReasons.size).toBe(0);

    // Notification ducks to 0.45
    service.duckMedia("sound-notification-1", 0.45);
    expect(service.duckReasons.get("sound-notification-1")).toBe(0.45);

    // Voice assistant starts and ducks to 0.25
    service.duckMedia("assistant-voice", 0.25);
    expect(service.duckReasons.size).toBe(2);

    // Phone call connects and ducks to 0.15 (highest priority attenuation)
    service.duckMedia("phone-call", 0.15);
    expect(service.duckReasons.size).toBe(3);

    // When phone call finishes, unduckMedia("phone-call") leaves assistant 0.25 as minimum
    service.unduckMedia("phone-call");
    expect(service.duckReasons.has("phone-call")).toBe(false);
    expect(service.duckReasons.get("assistant-voice")).toBe(0.25);

    // When assistant finishes, notification 0.45 remains
    service.unduckMedia("assistant-voice");
    expect(service.duckReasons.get("sound-notification-1")).toBe(0.45);

    // When notification finishes, all reasons are cleared and volume restores
    service.unduckMedia("sound-notification-1");
    expect(service.duckReasons.size).toBe(0);
  });
  // 2026-12-11 (default VM, ch-apps take): a spoken line played through gst-play-1.0 started 0.6-1 s after it was
  // asked for, and nothing said when, so Spark's mouth moved that much before its voice. A voice line is played by
  // paplay, which buffers it in pipewire-pulse and says when the server starts playing it; that moment is announced.
  test("a voice line plays through paplay and announces when it starts playing", async () => {
    const spawned = [];
    service.spawn = (cmd, args) => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.exitCode = null; child.signalCode = null; child.kill = () => {};
      spawned.push({ cmd, args, child });
      return child;
    };
    service.duckMedia = () => {}; service.unduckMedia = () => {};
    const playing = service.playVoice({ audioBase64: Buffer.from("ID3").toString("base64"), mimeType: "audio/mp3", waitForEnd: true });
    for (let i = 0; i < 200 && !spawned.length; i++) await new Promise(r => setTimeout(r, 5));
    expect(spawned.length).toBe(1);
    const { cmd, args, child } = spawned[0];
    expect(cmd).toBe("paplay");
    expect(args).toContain("--verbose");
    expect(args).toContain("--property=media.role=Voice");
    expect(args.at(-1)).toMatch(/\.mp3$/);
    expect(appServer.events.some(e => e.event === "audio-voice-started")).toBe(false);
    child.stderr.emit("data", Buffer.from("Connection established.\nStream successfully created.\n"));
    expect(appServer.events.some(e => e.event === "audio-voice-started")).toBe(false);
    child.stderr.emit("data", Buffer.from("Stream sta"));
    child.stderr.emit("data", Buffer.from("rted.\n"));
    const started = appServer.events.filter(e => e.event === "audio-voice-started");
    expect(started.length).toBe(1);
    expect(started[0].payload.role).toBe("Voice");
    child.stderr.emit("data", Buffer.from("Stream started.\n"));
    expect(appServer.events.filter(e => e.event === "audio-voice-started").length).toBe(1);
    child.exitCode = 0; child.emit("exit", 0);
    const res = await playing;
    expect(res.ended).toBe(true);
    expect(res.startedAt).toBe(started[0].payload.startedAt);
  });

  test("voice player volume is pulse's cubic scale of the linear level", () => {
    const level = v => Number(voicePlayerArgs({ filePath: "/tmp/x.wav", volume: v }).find(a => a.startsWith("--volume=")).slice(9));
    expect(level(1)).toBe(65536);
    expect(level(0.125)).toBe(32768);
    expect(level(0)).toBe(0);
  });
});
