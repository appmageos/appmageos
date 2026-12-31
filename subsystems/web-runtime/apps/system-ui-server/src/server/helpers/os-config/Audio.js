import { execFile, spawn } from "child_process";
import os from "node:os";
import { childEnvironment, childInput } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { sessionCommand } from "../session-command.js";
import { notInForce } from "../settings-apply.js";

/** The name appmage-streamd's recording mode gives itself when it opens a microphone (record.rs). */
const RECORDER_CLIENT_NAME = "AppMageOS recorder";
const SOUND_CHECK_CLIENT_NAME = "AppMageOS sound check";   // the bars of the recording options: nothing is recorded

export default class Audio {
  constructor(service) {
    this.service = service;
    this.boundSettingsName = "audio";
    this.micProcess = null;
    this.micPrivacyProcess = null;
    this.microphoneInUse = false;
    this.microphoneCaptureSources = [];
    this.remoteStreamingActive = false;
    this.micPrivacyRefreshTimer = null;
    this.micPrivacyOffTimer = null;
    this._startMicPrivacyMonitor();
  }

  /** [program, arguments] that run ARGV in the person's session, with its sound server. */
  runCmd(user, argv) {
    return sessionCommand(user, argv, { pulse: true });
  }

  _startMicPrivacyMonitor() {
    if (this.micPrivacyProcess || this._destroyed) return;
    try {
      const user = this.service.identity?.getCurrentUser?.({ allowFallback: true })
        || { username: process.env.USER || os.userInfo().username, uid: process.getuid?.() ?? 1000 };
      if (!user.uid || user.uid <= 0) return; // Only root/installer automation (uid <= 0) is excluded

      // pactl subscribe receives instant source-output events without triggering
      // feedback loops with PipeWire clients.
      const [file, args] = this.runCmd(user, ["pactl", "subscribe"]);
      this.micPrivacyProcess = execFile(file, args, { env: childEnvironment() });
      this.micPrivacyProcess.stdout?.on("data", (chunk) => {
        const text = chunk.toString();
        if (/on (sink|source|card|server) #/.test(text) && /'(new|change|remove)'/.test(text)) {
          this._scheduleStateBroadcast();
        }
        if (text.includes("source-output") || text.includes("server")) {
          this.micPrivacyReconnectAttempts = 0;
          clearTimeout(this.micPrivacyRefreshTimer);
          this.micPrivacyRefreshTimer = setTimeout(() => this._refreshMicPrivacy(), 40);
        }
      });
      this.micPrivacyProcess.once("error", error => {
        this.service.log?.warn?.(`Audio Helper: microphone privacy monitor unavailable: ${error.message}`);
        this.micPrivacyProcess = null;
        this._scheduleMicPrivacyReconnect();
      });
      this.micPrivacyProcess.once("exit", () => {
        this.micPrivacyProcess = null;
        this._scheduleMicPrivacyReconnect();
      });
      this._refreshMicPrivacy();
    } catch (err) {
      this.service.log?.debug?.(`Microphone privacy monitor deferred: ${err.message}`);
      this._scheduleMicPrivacyReconnect();
    }
  }

  _scheduleMicPrivacyReconnect() {
    if (this._destroyed || this.micPrivacyReconnectTimer) return;
    this.micPrivacyReconnectAttempts = (this.micPrivacyReconnectAttempts || 0) + 1;
    const delay = Math.min(1000 * Math.pow(1.5, this.micPrivacyReconnectAttempts - 1), 10000);
    this.micPrivacyReconnectTimer = setTimeout(() => {
      this.micPrivacyReconnectTimer = null;
      this._startMicPrivacyMonitor();
    }, delay);
  }

  _refreshMicPrivacy() {
    try {
      const user = this.service.identity?.getCurrentUser?.({ allowFallback: true })
        || { username: process.env.USER || os.userInfo().username, uid: process.getuid?.() ?? 1000 };
      if (!user.uid || user.uid <= 0) return;
      if (this._isRefreshingMicPrivacy) return;
      this._isRefreshingMicPrivacy = true;
      const [file, args] = this.runCmd(user, ["pactl", "list", "source-outputs"]);
      execFile(file, args, { env: childEnvironment(), maxBuffer: 1024 * 1024 }, (err, stdout) => {
        this._isRefreshingMicPrivacy = false;
        if (err || !stdout) {
          this._fallbackRefreshMicPrivacy(user);
          return;
        }
        const sources = parsePactlSourceOutputs(stdout);
        this._applySources(sources);
      });
    } catch (err) {
      this._isRefreshingMicPrivacy = false;
      this.service.log?.debug?.(`Microphone privacy refresh deferred: ${err.message}`);
    }
  }

  _fallbackRefreshMicPrivacy(user) {
    const [file, args] = this.runCmd(user, ["pw-dump"]);
    execFile(file, args, { env: childEnvironment(), maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return;
      const trimmed = stdout.trim();
      if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return;
      let sources;
      try {
        sources = getRunningCaptureSources(JSON.parse(trimmed));
      } catch (error) {
        return;
      }
      this._applySources(sources);
    });
  }

  _applySources(sources) {
    const micSources = sources.filter(s => s.purpose !== "remote-streaming" && s.purpose !== "monitor-playback");
    const remoteStreamingActive = sources.some(s => s.purpose === "remote-streaming");
    const inUse = micSources.length > 0;
    const changed =
      inUse !== this.microphoneInUse ||
      remoteStreamingActive !== this.remoteStreamingActive ||
      micSources.length !== this.microphoneCaptureSources.length ||
      JSON.stringify(micSources) !== JSON.stringify(this.microphoneCaptureSources);

    this.microphoneInUse = inUse;
    this.microphoneCaptureSources = micSources;
    this.remoteStreamingActive = remoteStreamingActive;

    if (changed) {
      const event = {
        inUse,
        active: inUse,
        count: micSources.length,
        sources: micSources,
        remoteStreamingActive,
      };
      this.service.appServer.io?.emit("microphone-privacy-changed", event);
      this.service.appServer.eventManager?.emit("microphone-privacy-changed", event);
      this.service.emitToAllSessions?.("microphone-privacy-changed", event);
    }
  }

  getMicrophoneInUse() {
    if (!this.micPrivacyProcess && !this.micPrivacyReconnectTimer) {
      this._startMicPrivacyMonitor();
    }
    return this.microphoneInUse;
  }

  getMicrophoneCaptureSources() {
    if (!this.micPrivacyProcess && !this.micPrivacyReconnectTimer) {
      this._startMicPrivacyMonitor();
    }
    return this.microphoneCaptureSources.map(source => ({ ...source }));
  }

  getRemoteStreamingActive() {
    if (!this.micPrivacyProcess && !this.micPrivacyReconnectTimer) {
      this._startMicPrivacyMonitor();
    }
    return Boolean(this.remoteStreamingActive);
  }

  _publishMicPrivacy(sources) {
    clearTimeout(this.micPrivacyOffTimer);
    const publish = () => {
      const micSources = sources.filter(s => s.purpose !== "remote-streaming" && s.purpose !== "monitor-playback");
      const remoteStreamingActive = sources.some(s => s.purpose === "remote-streaming");
      const active = micSources.length > 0;
      const unchanged = active === this.microphoneInUse
        && remoteStreamingActive === this.remoteStreamingActive
        && JSON.stringify(micSources) === JSON.stringify(this.microphoneCaptureSources);
      if (unchanged) return;
      this.microphoneInUse = active;
      this.microphoneCaptureSources = micSources;
      this.remoteStreamingActive = remoteStreamingActive;
      const event = { active, inUse: active, count: micSources.length, sources: micSources, remoteStreamingActive };
      this.service.appServer.io?.emit("microphone-privacy-changed", event);
      this.service.appServer.eventManager?.emit("microphone-privacy-changed", event);
    };
    if (sources.length > 0) publish();
    else this.micPrivacyOffTimer = setTimeout(publish, 180);
  }

  onDestroy() {
    this._destroyed = true;
    this.micProcess?.kill("SIGTERM");
    clearTimeout(this.micPrivacyRefreshTimer);
    clearTimeout(this.stateBroadcastTimer);
    clearTimeout(this.micPrivacyOffTimer);
    clearTimeout(this.micPrivacyReconnectTimer);
    this.micPrivacyProcess?.kill("SIGTERM");
    this.micPrivacyProcess = null;
  }

  _run(user, argv) {
    const [file, args] = this.runCmd(user, argv);
    return new Promise(resolve => {
      execFile(file, args, { env: childEnvironment(), timeout: 10_000 }, (err, stdout) => resolve(err ? null : String(stdout || "")));
    });
  }

  async _readState(user) {
    const stdout = await this._run(user, ["wpctl", "status"]);
    if (stdout === null) return null;
    const state = parseWpctlStatus(stdout);
    // Filter nodes (a Bluetooth headset's microphone) carry no volume in
    // `wpctl status`; read theirs directly.
    for (const node of [...state.sinks, ...state.sources]) {
      if (node.volume !== null) continue;
      const out = await this._run(user, ["wpctl", "get-volume", String(Number(node.id))]);
      const match = out?.match(/Volume:\s+([\d.]+)(\s+\[MUTED\])?/);
      node.volume = match ? Math.round(parseFloat(match[1]) * 100) : 100;
      node.muted = Boolean(match?.[2]);
    }
    return state;
  }

  // Applies only what differs from the live state, one command at a time.
  // Settings arrive as a whole object (the panel saves everything), so
  // blindly re-applying every field raced `set-default` against
  // `set-volume @DEFAULT_AUDIO_SINK@` and could push the previous device's
  // level (often 100%) onto a newly chosen Bluetooth headset. Choosing a
  // device now never changes any volume: each device keeps its own.
  async onSettingsChanged(settings, context) {
    if (!settings) return;
    const user = context?.user || this.service.identity.requireCurrentUser();
    const state = await this._readState(user);
    if (!state) throw notInForce("SOUND_NOT_CHANGED", "wpctl status gave no answer");
    const sink = state.sinks.find(node => node.isDefault);
    const source = state.sources.find(node => node.isDefault);
    const steps = [];

    const sinkSwitch = settings.defaultSinkId !== undefined && settings.defaultSinkId !== null
      && Number(settings.defaultSinkId) !== sink?.id;
    const sourceSwitch = settings.defaultSourceId !== undefined && settings.defaultSourceId !== null
      && Number(settings.defaultSourceId) !== source?.id;

    if (sinkSwitch) {
      steps.push(["wpctl", "set-default", String(Number(settings.defaultSinkId))]);
    } else {
      if (settings.volume !== undefined && Number(settings.volume) !== sink?.volume) {
        steps.push(["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", (Number(settings.volume) / 100).toFixed(2)]);
      }
      if (settings.muted !== undefined && Boolean(settings.muted) !== Boolean(sink?.muted)) {
        steps.push(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", settings.muted ? "1" : "0"]);
      }
    }
    if (sourceSwitch) {
      steps.push(["wpctl", "set-default", String(Number(settings.defaultSourceId))]);
    } else {
      if (settings.inputVolume !== undefined && Number(settings.inputVolume) !== source?.volume) {
        steps.push(["wpctl", "set-volume", "@DEFAULT_AUDIO_SOURCE@", (Number(settings.inputVolume) / 100).toFixed(2)]);
      }
      if (settings.inputMuted !== undefined && Boolean(settings.inputMuted) !== Boolean(source?.muted)) {
        steps.push(["wpctl", "set-mute", "@DEFAULT_AUDIO_SOURCE@", settings.inputMuted ? "1" : "0"]);
      }
    }
    const refused = [];
    for (const step of steps) if (await this._run(user, step) === null) refused.push(step.join(" "));
    if (steps.length) this._scheduleStateBroadcast(0);
    if (refused.length) throw notInForce("SOUND_NOT_CHANGED", `Refused: ${refused.join("; ")}`);
  }

  async getAudioState() {
    const user = this.service.identity.requireCurrentUser();
    const state = await this._readState(user);
    if (!state) {
      this.service.log.error("Audio Helper: wpctl status failed");
      // Never an invented volume: a page showed it as real, and saved it.
      throw Object.assign(new Error("The sound system did not answer."), { code: "AUDIO_STATE_UNREADABLE" });
    }
    const defaultSink = state.sinks.find(s => s.isDefault);
    const defaultSource = state.sources.find(s => s.isDefault);
    return {
      volume: defaultSink ? defaultSink.volume : 50,
      muted: defaultSink ? defaultSink.muted : false,
      inputVolume: defaultSource ? defaultSource.volume : 50,
      inputMuted: defaultSource ? defaultSource.muted : false,
      sinks: state.sinks,
      sources: state.sources,
      defaultSinkId: defaultSink ? defaultSink.id : null,
      defaultSourceId: defaultSource ? defaultSource.id : null
    };
  }

  // Devices appear, disappear and change volume outside the Sound panel
  // (a headset connecting, hardware keys, Quick Settings). The same
  // `pactl subscribe` stream used for microphone privacy reports those
  // as sink/source/card/server events; coalesce them and publish the
  // fresh state as "audio-state-changed".
  _scheduleStateBroadcast(delay = 250) {
    if (this._destroyed) return;
    clearTimeout(this.stateBroadcastTimer);
    this.stateBroadcastTimer = setTimeout(async () => {
      try {
        const state = await this.getAudioState();
        this.service.appServer?.io?.emit?.("audio-state-changed", state);
        this.service.appServer?.eventManager?.emit?.("audio-state-changed", state);
        this.service.emitToAllSessions?.("audio-state-changed", state);
      } catch (err) {
        this.service.log?.debug?.(`Audio state broadcast skipped: ${err.message}`);
      }
    }, delay);
  }

  testSpeaker(channel, user) {
    return new Promise((resolve) => {
      const sampleRate = 44100;
      const duration = 0.5;
      const numSamples = sampleRate * duration;
      const buffer = Buffer.alloc(numSamples * 4);

      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const sample = Math.sin(2 * Math.PI * 440 * t) * 16384;
        const val = Math.floor(sample);
        
        if (channel === "left") {
          buffer.writeInt16LE(val, i * 4);
          buffer.writeInt16LE(0, i * 4 + 2);
        } else {
          buffer.writeInt16LE(0, i * 4);
          buffer.writeInt16LE(val, i * 4 + 2);
        }
      }

      const [file, args] = this.runCmd(user, ["pw-play", "--raw", "--rate", "44100", "--channels", "2", "--format", "s16", "-"]);
      const proc = execFile(file, args, { env: childEnvironment() }, (err) => {
        if (err) {
          this.service.log.error(`Audio Helper: Speaker test via pw-play failed: ${err.message}`);
          resolve(false);
        } else {
          resolve(true);
        }
      });
      
      childInput(proc).end(buffer);
    });
  }

  /**
   * The microphone test: records and publishes how loud it is, until stopped. OWNER is the connection of the window
   * that asked. Resolves once the recorder runs; a recorder that ends by itself is published as MIC_LEVEL { ended }.
   */
  async startMicMonitoring(user, owner = null) {
    this.stopMicMonitoring();

    const [file, args] = this.runCmd(user, ["pw-record", "--raw", "--format", "s16", "--rate", "8000", "--channels", "1", "-"]);
    const proc = spawn(file, args, { env: childEnvironment(), stdio: ["ignore", "pipe", "pipe"] });

    this.micProcess = proc;
    this.micOwner = owner;
    let lastEmitTime = 0;
    let currentPeak = 0;

    proc.stdout.on("data", (chunk) => {
      let max = 0;
      for (let i = 0; i < chunk.length; i += 2) {
        if (i + 1 < chunk.length) {
          const val = Math.abs(chunk.readInt16LE(i));
          if (val > max) max = val;
        }
      }
      if (max > currentPeak) currentPeak = max;

      const now = Date.now();
      if (now - lastEmitTime >= 35) {
        // Perceptual VU meter scaling (0 - 4096 peak mapped across 0 - 100%)
        const normalized = Math.min(1.0, currentPeak / 4096);
        const level = Math.min(100, Math.round(Math.pow(normalized, 0.6) * 100));
        lastEmitTime = now;
        currentPeak = 0;

        this.service.appServer.io?.emit("MIC_LEVEL", { level });
        this.service.appServer.eventManager?.emit("MIC_LEVEL", { level });
      }
    });

    proc.stderr?.on("data", (errChunk) => {
      this.service.log.debug(`pw-record stderr: ${errChunk.toString().trim()}`);
    });

    proc.once("exit", (code) => {
      proc.ended = true;
      if (this.micProcess !== proc) return; // stopped
      this.micProcess = null;
      this.service.log.warn("Audio Helper: the microphone test ended by itself", { code });
      this.service.appServer.io?.emit("MIC_LEVEL", { level: 0, ended: true });
      this._refreshMicPrivacy();
    });
    await new Promise((resolve, reject) => { proc.once("spawn", resolve); proc.once("error", reject); }).catch((error) => {
      if (this.micProcess === proc) this.micProcess = null;
      this.service.log.error("Audio Helper: the microphone test did not start", { error: error.message });
      throw Object.assign(new Error("The microphone could not be recorded."), { code: "MIC_TEST_FAILED" });
    });
    this._refreshMicPrivacy();
    return { ok: true };
  }

  /** Stops the microphone test; with OWNER only if that connection started it. */
  stopMicMonitoring(owner = null) {
    const proc = this.micProcess;
    if (!proc || (owner && this.micOwner !== owner)) return;
    this.micProcess = null;
    proc.kill("SIGTERM");
    setTimeout(() => { if (!proc.ended) proc.kill("SIGKILL"); }, 100).unref?.();
    this._refreshMicPrivacy();
  }
}

export function getRunningCaptureSources(graph) {
  if (!Array.isArray(graph)) return [];
  return graph.flatMap(object => {
    const info = object?.info || {};
    const props = info.props || object?.props || {};
    const mediaClass = String(props["media.class"] || "").toLowerCase();
    const state = String(info.state || object?.state || "").toLowerCase();
    if (mediaClass !== "stream/input/audio" || state !== "running") return [];

    let applicationName = String(
      props["application.name"] || props["application.process.binary"] || "Unknown application"
    );
    const appLower = applicationName.toLowerCase();
    if (appLower === "chrome" || appLower === "google-chrome") applicationName = "Google Chrome";
    else if (appLower === "firefox") applicationName = "Firefox";
    else if (appLower === "chromium") applicationName = "Chromium";

    const mediaName = String(props["media.name"] || props["node.description"] || props["node.name"] || "Microphone capture");
    const searchable = `${applicationName} ${mediaName} ${props["node.name"] || ""}`.toLowerCase();
    if (searchable.includes("echo_cancel") || searchable.includes("echo-cancel")) return [];

    // A stream that records an output's monitor (stream.capture.sink, e.g. live captions of the
    // computer's own sound) hears what is playing, not the microphone.
    const capturesSink = props["stream.capture.sink"] === true || String(props["stream.capture.sink"] || "").toLowerCase() === "true";
    const isMonitor = capturesSink || searchable.includes(".monitor") || searchable.includes("monitor of sink") || searchable.includes("sink.monitor") || props["device.class"] === "monitor";
    // The remote session's mic relay (appmage_remote_mic) only carries the viewer's browser mic; an app recording it shows as itself.
    const isSoundCheck = applicationName === SOUND_CHECK_CLIENT_NAME;
    const isRecorder = isSoundCheck || applicationName === RECORDER_CLIENT_NAME;
    const isRemoteStreaming = !isRecorder && (searchable.includes("streamd") || searchable.includes("remote-stream") || searchable.includes("remotestream") || searchable.includes("appmage_remote_mic"));

    let purpose = "unknown";
    if (isRemoteStreaming) purpose = "remote-streaming";
    else if (isMonitor) purpose = "monitor-playback";
    else if (isRecorder) purpose = isSoundCheck ? "sound-check" : "recording";
    else if (searchable.includes("wakeword") || searchable.includes("wake-word")) purpose = "wake-word";
    else if (searchable.includes("live-captions")) purpose = "captions";
    else if (searchable.includes("avatar")) purpose = "avatar";
    else if (searchable.includes("assistant")) purpose = "assistant";
    else if (searchable.includes("baresip") || searchable.includes("voip") || searchable.includes("call")) purpose = "call";
    else if (searchable.includes("record")) purpose = "recording";
    else if (applicationName === "AppMageOS") purpose = "wake-word";
    else if (applicationName !== "Unknown application") purpose = "app";

    return [{
      nodeId: Number(object.id),
      applicationName,
      mediaName,
      mediaRole: String(props["media.role"] || ""),
      purpose,
      localOnly: purpose === "wake-word"
    }];
  }).sort((a, b) => a.nodeId - b.nodeId);
}

// Parses the Audio block of `wpctl status`. Besides real Sinks/Sources it
// reads Audio/Sink and Audio/Source nodes from the Filters section: that is
// where WirePlumber puts a Bluetooth headset's microphone
// ("bluez_input.<MAC>", a loopback that switches the headset to its call
// profile when recorded from) and where it marks it as the default input.
// Our own echo-cancel nodes are internal and never offered as devices.
// Filter lines carry no "[vol: …]", so their volume is null until read.
export function parseWpctlStatus(stdout) {
  const sinks = [];
  const sources = [];
  const devices = [];
  let section = "";
  const audio = String(stdout || "").split(/\nVideo\b/)[0];

  for (const line of audio.split("\n")) {
    const header = line.match(/^\s*[├└]─\s+([A-Za-z]+):/);
    if (header) {
      section = header[1].toLowerCase();
      continue;
    }
    const match = line.match(/^[\s│]*(\*)?\s*(\d+)\.\s+(.+?)\s*(?:\[([^\]]+)\])?\s*$/);
    if (!match) continue;
    const [, star, idText, rawName, tag] = match;
    const id = Number(idText);
    const name = rawName.trim();
    const volumeMatch = tag?.match(/^vol:\s+([\d.]+)(\s+MUTED)?$/);
    const item = {
      id,
      name,
      isDefault: Boolean(star),
      volume: volumeMatch ? Math.round(parseFloat(volumeMatch[1]) * 100) : null,
      muted: Boolean(volumeMatch?.[2])
    };

    if (section === "devices") {
      devices.push({ id, name, api: tag || null });
    } else if (section === "sinks") {
      sinks.push({ ...item, volume: item.volume ?? 100 });
    } else if (section === "sources") {
      sources.push({ ...item, volume: item.volume ?? 100 });
    } else if (section === "filters" && !name.startsWith("echo-cancel")) {
      if (tag === "Audio/Source") sources.push(item);
      else if (tag === "Audio/Sink") sinks.push(item);
    }
  }

  // "bluez_input.8C:64:…" -> "<headset name> microphone" when the headset is
  // the only Bluetooth audio device; otherwise keep a readable generic name.
  const bluetooth = devices.filter(device => device.api === "bluez5");
  for (const source of sources) {
    const mac = source.name.match(/^bluez_input\.([0-9A-Fa-f:_]{17})/)?.[1];
    if (!mac) continue;
    source.name = bluetooth.length === 1
      ? `${bluetooth[0].name} microphone`
      : `Bluetooth microphone (${mac.replace(/_/g, ":")})`;
  }

  return { sinks, sources };
}

export function parsePactlSourceOutputs(stdout) {
  if (!stdout) return [];
  const blocks = stdout.split(/Source Output #\d+/);
  const sources = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const corked = /Corked:\s*yes/i.test(block);
    if (corked) continue; // Stream is corked/paused

    const appMatch = block.match(/application\.name\s*=\s*"([^"]+)"/);
    const nodeMatch = block.match(/node\.name\s*=\s*"([^"]+)"/);
    const roleMatch = block.match(/media\.role\s*=\s*"([^"]+)"/);
    const mediaNameMatch = block.match(/media\.name\s*=\s*"([^"]+)"/);
    const idMatch = block.match(/object\.id\s*=\s*"([^"]+)"/);

    let applicationName = appMatch ? appMatch[1] : "Unknown application";
    const appLower = applicationName.toLowerCase();
    if (appLower === "chrome" || appLower === "google-chrome") applicationName = "Google Chrome";
    else if (appLower === "firefox") applicationName = "Firefox";
    else if (appLower === "chromium") applicationName = "Chromium";

    const mediaName = mediaNameMatch ? mediaNameMatch[1] : (nodeMatch ? nodeMatch[1] : "Microphone capture");
    const searchable = `${applicationName} ${mediaName} ${nodeMatch ? nodeMatch[1] : ""}`.toLowerCase();
    if (searchable.includes("echo_cancel") || searchable.includes("echo-cancel")) continue;

    const isMonitor = searchable.includes(".monitor") || searchable.includes("monitor of sink") || searchable.includes("sink.monitor") || /Source:\s*\d+.*monitor/i.test(block);
    // The remote session's mic relay (appmage_remote_mic) only carries the viewer's browser mic; an app recording it shows as itself.
    const isSoundCheck = applicationName === SOUND_CHECK_CLIENT_NAME;
    const isRecorder = isSoundCheck || applicationName === RECORDER_CLIENT_NAME;
    const isRemoteStreaming = !isRecorder && (searchable.includes("streamd") || searchable.includes("remote-stream") || searchable.includes("remotestream") || searchable.includes("appmage_remote_mic"));

    let purpose = "unknown";
    if (isRemoteStreaming) purpose = "remote-streaming";
    else if (isMonitor) purpose = "monitor-playback";
    else if (isRecorder) purpose = isSoundCheck ? "sound-check" : "recording";
    else if (searchable.includes("wakeword") || searchable.includes("wake-word")) purpose = "wake-word";
    else if (searchable.includes("live-captions")) purpose = "captions";
    else if (searchable.includes("avatar")) purpose = "avatar";
    else if (searchable.includes("assistant")) purpose = "assistant";
    else if (searchable.includes("baresip") || searchable.includes("voip") || searchable.includes("call")) purpose = "call";
    else if (searchable.includes("record")) purpose = "recording";
    else if (applicationName === "AppMageOS") purpose = "wake-word";
    else if (applicationName !== "Unknown application") purpose = "app";

    sources.push({
      nodeId: idMatch ? Number(idMatch[1]) : 0,
      applicationName,
      mediaName,
      mediaRole: roleMatch ? roleMatch[1] : "",
      purpose,
      localOnly: purpose === "wake-word",
    });
  }
  return sources;
}
