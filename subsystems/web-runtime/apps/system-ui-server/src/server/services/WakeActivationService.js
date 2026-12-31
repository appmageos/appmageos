import { sessionOwner } from "../helpers/session-owner.js";
import net from "node:net";
import { systemSentencePlayer } from "../core/voice/SystemSentencePlayer.js";
import path from "node:path";
import { sessionLocked } from "../desktop/SessionLock.js";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";

/**
 * WakeActivationService coordinates with the standalone appmage-wakeword-server daemon
 * over a local Unix domain socket ($XDG_RUNTIME_DIR/appmage-wakeword.sock).
 * It manages daemon lifecycle, validates persisted configuration across logins,
 * checks AudioFocusService permissions, and executes the programmatic activation
 * contract for the Assistant or Avatar surfaces.
 */
export default class WakeActivationService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.processedActivations = new Set();
    this.currentGeneration = 0;
    this._socket = null;
    this._socketBuffer = "";
    this._reconnectTimer = null;
    this._wakeWatcherDestroyed = false;
    this._statusWaiters = new Set();
    this._audioFocusChangedHandler = null;
  }

  /** The Assistant's wake chime: a system sound event (theme, else the default set), so it follows
   * the notification volume, mute, the focus mode and Settings › Sound. */
  async playActivationSound() {
    try {
      const audio = await this.appServer.getService("AudioEngineService");
      // The person just spoke to the computer: a focus mode (about interruptions) does not hide the answer.
      await audio?.playEvent?.("appmage-assistant-wake", { category: "notification", focusChecked: true });
    } catch (e) {
      this.log.warn("WakeActivationService: Failed to play activation chime", { error: e?.message });
    }
  }

  getSocketPath() {
    const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid ? process.getuid() : 1000}`;
    return path.join(runtimeDir, "appmage-wakeword.sock");
  }

  async initialize() {
    this.audioFocus = await this.appServer.getService("AudioFocusService");
    this.appRegistry = await this.appServer.getService("DesktopAppRegistryService");
    this.osConfig = await this.appServer.getService("OSConfigurationService");

    const registerEndpoints = (targetApp) => {
      if (!targetApp) return;

      if (typeof targetApp.post === "function") {
        targetApp.post("/api/wake-detected", async (req, res) => {
          try {
            const result = await this.handleWakeDetected(req.body);
            res.json(result);
          } catch (err) {
            this.log.error("Failed to handle /api/wake-detected POST", err);
            res.status(500).json({ success: false, reason: err.message });
          }
        });
      }

      if (typeof targetApp.get === "function") {
        targetApp.get("/api/wake-config", async (req, res) => {
          try {
            const osConfig = await this.appServer.getService("OSConfigurationService");
            const aiSettings = await osConfig?.getSettings?.("ai").catch(() => ({})) || {};
            const audioFocus = await this.appServer.getService("AudioFocusService");
            const wakeConfig = aiSettings?.wakeWord || { enabled: false };
            res.json({
              enabled: Boolean(wakeConfig.enabled),
              modelId: wakeConfig.modelId || "sherpa-kws-en-v1",
              routes: wakeConfig.routes || { assistant: { enabled: true }, avatar: { enabled: false } },
              generation: this.currentGeneration,
              isAllowed: Boolean(wakeConfig.enabled && audioFocus?.isWakeWordAllowed?.()),
            });
          } catch (err) {
            res.status(500).json({ error: err.message });
          }
        });
      }
    };

    if (this.appServer?.expressApp) {
      registerEndpoints(this.appServer.expressApp);
    }
    const fileServer = this.appServer?.getFileServer?.();
    if (fileServer?.app) {
      registerEndpoints(fileServer.app);
    }

    // The live session counts too: it is a desktop in use. Only the login screen and root have no business listening.
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    this._runtimeEligible = Boolean(sessionOwner());
    if (!this._runtimeEligible) {
      this.log.info("WakeActivationService: Native detector disabled for non-desktop session", { uid });
      return;
    }

    const enabled = await this.isEnabled();
    if (enabled) {
      this.startWakeWatcher();
      this._ensureDaemonRunning();
    } else {
      this._ensureDaemonStopped();
    }
    this.notifyShellConfig();

    const localBus = this.appServer?.getEventManager?.()?.local;
    if (localBus?.on) {
      this._audioFocusChangedHandler = () => {
        this._tellLock();
        this.notifyShellConfig().catch((error) => {
          this.log.warn("WakeActivationService: Failed to reconcile audio focus", { error: error?.message });
        });
      };
      localBus.on("audio-focus:changed", this._audioFocusChangedHandler);
    }
  }

  async isEnabled() {
    try {
      const aiService = await this.appServer.getService("AIAgentService").catch(() => null);
      const aiSettings = aiService?.settingsStore
        ? await aiService.settingsStore.read().catch(() => ({}))
        : (await this.osConfig?.getSettings?.("ai").catch(() => ({})) || {});
      return Boolean(aiSettings?.wakeWord?.enabled);
    } catch {
      return false;
    }
  }

  async _ensureDaemonStopped() {
    try {
      if (this._socket) {
        this._socket.destroy();
        this._socket = null;
      }
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      const { execFile } = await import("node:child_process");
      const util = await import("node:util");
      const execFileAsync = util.promisify(execFile);
      await execFileAsync("systemctl", ["--user", "stop", "appmage-wakeword.service"], { timeout: 5000 }).catch(() => {});
    } catch (err) {
      this.log?.debug?.("WakeActivationService: Could not stop appmage-wakeword-server", { error: err?.message });
    }
  }

  async _ensureDaemonRunning() {
    if (this._runtimeEligible === false) return;
    if (!(await this.isEnabled())) return;
    if (this._daemonStarting) return;
    this._daemonStarting = true;
    try {
      const { execFile } = await import("node:child_process");
      const util = await import("node:util");
      const execFileAsync = util.promisify(execFile);
      await execFileAsync("systemctl", ["--user", "start", "appmage-wakeword.service"], { timeout: 5000 }).catch(async () => {
        const { spawn } = await import("node:child_process");
        const child = spawn("/usr/bin/appmage-wakeword-server", [], {
          detached: true,
          stdio: "ignore",
          env: childEnvironment(),
        });
        child.on("error", (error) => {
          this.log.debug("WakeActivationService: Standalone fallback could not start", { error: error?.message });
        });
        child.unref();
      });
    } catch (err) {
      this.log?.debug?.("WakeActivationService: Could not auto-start appmage-wakeword-server", { error: err?.message });
    } finally {
      setTimeout(() => { this._daemonStarting = false; }, 2000);
    }
  }

  async startWakeWatcher() {
    if (this._wakeWatcherDestroyed) return;
    if (!(await this.isEnabled())) return;

    const socketPath = this.getSocketPath();
    try {
      const socket = net.connect({ path: socketPath });
      this._socket = socket;
      this._socketBuffer = "";

      socket.on("connect", () => {
        this.log.info(`WakeActivationService: connected to appmage-wakeword-server at ${socketPath}`);
        this.notifyShellConfig();
      });

      socket.on("data", (chunk) => {
        this._socketBuffer += chunk.toString("utf8");
        let newlineIdx;
        while ((newlineIdx = this._socketBuffer.indexOf("\n")) !== -1) {
          const line = this._socketBuffer.slice(0, newlineIdx).trim();
          this._socketBuffer = this._socketBuffer.slice(newlineIdx + 1);
          if (!line) continue;

          try {
            const msg = JSON.parse(line);
            if (msg.type === "wake") {
              this.handleWakeDetected(msg);
            } else if (typeof msg.is_listening === "boolean") {
              for (const waiter of [...this._statusWaiters]) waiter(msg);
            }
          } catch (e) {
            this.log.warn("WakeActivationService: Failed to parse line from wakeword socket", { error: e?.message });
          }
        }
      });

      socket.on("close", async () => {
        this._socket = null;
        if (!this._wakeWatcherDestroyed && !this._reconnectTimer && (await this.isEnabled())) {
          this._reconnectTimer = setTimeout(async () => {
            this._reconnectTimer = null;
            if (await this.isEnabled()) {
              this.startWakeWatcher();
            }
          }, 1500);
        }
      });

      socket.on("error", async () => {
        socket.destroy();
        if (await this.isEnabled()) {
          this._ensureDaemonRunning();
        }
      });
    } catch {
      if (await this.isEnabled()) {
        this._ensureDaemonRunning();
        if (!this._wakeWatcherDestroyed && !this._reconnectTimer) {
          this._reconnectTimer = setTimeout(async () => {
            this._reconnectTimer = null;
            if (await this.isEnabled()) {
              this.startWakeWatcher();
            }
          }, 1500);
        }
      }
    }
  }

  /** While locked the daemon has no microphone (spec section 18). Its own inhibitor, so no later message lifts it. */
  _tellLock() {
    if (!this._socket || this._socket.destroyed) return;
    const locked = this._lockUnread || Boolean(this.audioFocus?.isSessionLocked?.());
    this._socket.write(`${JSON.stringify({ type: locked ? "inhibit" : "uninhibit", reason: "locked" })}\n`);
  }

  async notifyShellConfig() {
    try {
      this._lockUnread = await sessionLocked(this.appServer) !== false;
      const aiService = await this.appServer.getService("AIAgentService");
      const aiSettings = aiService?.settingsStore
        ? await aiService.settingsStore.read()
        : (await this.osConfig?.getSettings?.("ai").catch(() => ({})) || {});
      const wakeConfig = aiSettings?.wakeWord || { enabled: false };
      const isAllowed = Boolean(wakeConfig.enabled && !this._lockUnread && this.audioFocus?.isWakeWordAllowed?.());

      if (!wakeConfig.enabled) {
        await this._ensureDaemonStopped();
        return;
      }

      await this._ensureDaemonRunning();
      if (!this._socket || this._socket.destroyed) {
        this.startWakeWatcher();
      }

      const payload = {
        type: "config",
        enabled: Boolean(wakeConfig.enabled && isAllowed),
        confidenceThreshold: Number(wakeConfig.confidenceThreshold ?? 0.20),
        keywordsScore: Number(wakeConfig.keywordsScore ?? 2.8),
        cooldownMs: Number(wakeConfig.cooldownMs ?? 750),
        inferenceStrideMs: Number(wakeConfig.inferenceStrideMs ?? 500),
        vadMode: Number(wakeConfig.vadMode ?? 2),
        vadHangoverFrames: Number(wakeConfig.vadHangoverFrames ?? 18),
        vadMinSpeechFrames: Number(wakeConfig.vadMinSpeechFrames ?? 3),
        vadEnergyThreshold: Number(wakeConfig.vadEnergyThreshold ?? 0.010),
        audioWindowMs: Number(wakeConfig.audioWindowMs ?? 2500),
        inputGain: Number(wakeConfig.inputGain ?? 1.0),
        audioSource: wakeConfig.audioSource || "default",
        defaultTarget: wakeConfig.target || "assistant",
        defaultModelId: "sherpa-kws-en-v1",
        customModelDir: wakeConfig.customModelDir || null,
        keywordRoutes: wakeConfig.keywordRoutes || {
          "hey_appmage": "assistant",
          "hey_app_mage": "assistant",
          "appmage": "assistant",
          "app_mage": "assistant",
          "hey_assistant": "assistant",
          "assistant": "assistant",
          "hey_avatar": "avatar",
          "avatar": "avatar",
          "hey_ava_tar": "avatar",
          "ava_tar": "avatar",
        },
        keywordPhrases: wakeConfig.keywordPhrases || {
          "hey_appmage": "Hey AppMage",
          "hey_app_mage": "Hey App Mage",
          "appmage": "AppMage",
          "app_mage": "App Make",
          "hey_assistant": "Hey Assistant",
          "assistant": "Assistant",
          "hey_avatar": "Hey Avatar",
          "avatar": "Avatar",
          "hey_ava_tar": "Hey Ava Tar",
          "ava_tar": "Ava Tar",
        },
        debugLogging: Boolean(wakeConfig.debugLogging),
      };

      this._tellLock();
      if (this._socket && !this._socket.destroyed) {
        this._socket.write(`${JSON.stringify(payload)}\n`);
      }
    } catch (e) {
      this.log.warn("WakeActivationService: Failed to send config to wakeword server", { error: e?.message });
    }
  }

  async suspend(reason = "voice-session") {
    if (!this._socket || this._socket.destroyed) return false;
    try {
      this._socket.write(`${JSON.stringify({ type: "inhibit", reason })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async suspendAndWait(reason = "voice-session", timeoutMs = 800) {
    if (!this._socket || this._socket.destroyed) {
      return null;
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._statusWaiters.delete(onStatus);
        this.log.info?.(`WakeActivationService: Timed out waiting for wake-word suspend confirmation (${reason}); continuing with shared audio.`);
        resolve(null);
      }, timeoutMs);
      const onStatus = (status) => {
        if (status.is_listening) return;
        clearTimeout(timeout);
        this._statusWaiters.delete(onStatus);
        resolve(status);
      };
      this._statusWaiters.add(onStatus);
      try {
        this._socket.write(`${JSON.stringify({ type: "inhibit", reason })}\n`);
      } catch (e) {
        clearTimeout(timeout);
        this._statusWaiters.delete(onStatus);
        resolve(null);
      }
    });
  }

  async resumeAfterVoice(reason = "voice-session") {
    if (!this._socket || this._socket.destroyed) return;
    this._socket.write(`${JSON.stringify({ type: "uninhibit", reason })}\n`);
    await this.notifyShellConfig();
  }

  /**
   * Authoritative activation gate for wake detections.
   *
   * @param {{ target: "assistant"|"avatar", modelId?: string, confidence?: number, activationId: string, generation?: number }} event
   * @returns {Promise<{ success: boolean, reason?: string, isDuplicate?: boolean, target?: string, activationId?: string }>}
   */
  async handleWakeDetected(event) {
    const { target = "assistant", modelId = null, confidence = 1.0, activationId, generation = 0 } = event || {};

    if (!activationId) {
      this.log.warn("WakeActivationService: Received WakeDetected event with missing activationId");
      return { success: false, reason: "MISSING_ACTIVATION_ID" };
    }

    // 1. Generation Check: If generation has advanced since detection, drop stale event
    if (generation < this.currentGeneration) {
      this.log.info(`WakeActivationService: Dropping stale wake detection from generation ${generation} (current: ${this.currentGeneration})`);
      return { success: false, reason: "STALE_GENERATION" };
    }

    // 2. Local idempotency cache for duplicate events (synchronous reservation)
    if (this.processedActivations.has(activationId)) {
      this.log.info(`WakeActivationService: Duplicate activationId '${activationId}' ignored`);
      return { success: true, isDuplicate: true, activationId };
    }
    this.processedActivations.add(activationId);
    if (this.processedActivations.size > 200) {
      const oldest = Array.from(this.processedActivations).slice(0, 100);
      oldest.forEach(id => this.processedActivations.delete(id));
    }

    // Behind the lock nothing answers: no pill, no chime, no sentence.
    if (await sessionLocked(this.appServer) !== false) return { success: false, reason: "SESSION_LOCKED" };

    // 3. Persisted Configuration Check
    const aiService = await this.appServer.getService("AIAgentService");
    const aiSettings = aiService?.settingsStore
      ? await aiService.settingsStore.read()
      : (await this.osConfig?.getSettings?.("ai").catch(() => ({})) || {});
    const wakeConfig = aiSettings.wakeWord || { enabled: true, routes: { assistant: { enabled: true }, avatar: { enabled: true } } };

    if (!wakeConfig.enabled) {
      this.log.info("WakeActivationService: Wake word is disabled in user settings, ignoring detection");
      return { success: false, reason: "WAKE_WORD_DISABLED" };
    }

    const routeConfig = wakeConfig.routes?.[target];
    if (routeConfig && routeConfig.enabled === false) {
      this.log.info(`WakeActivationService: Wake route for '${target}' is disabled, ignoring detection`);
      return { success: false, reason: "ROUTE_DISABLED" };
    }

    if (target === "avatar" && aiSettings.avatar?.enabled === false) {
      this.log.info("WakeActivationService: Avatar is globally disabled, ignoring avatar wake detection");
      return { success: false, reason: "AVATAR_DISABLED" };
    }

    // The welcome tour's wake-word step shows "Heard you" the moment the phrase is recognised.
    this.appServer?.io?.emit?.("wake-word:heard", { activationId, target });

    // 3b. Can the Assistant answer at all? Checked BEFORE the chime: offline, behind a
    // network sign-in, AppMage Cloud unreachable or not signed in, the wake word opens the pill
    // with why and what to do, and no success chime plays.
    const readiness = await aiService?.backendManager?.getReadiness?.().catch(() => null);
    if (readiness && !readiness.voice) {
      this.log.info(`WakeActivationService: Assistant not ready (${readiness.reason}); showing why instead of starting voice`);
      // The voice sentence (AssistantReadiness.voiceMessage): signed out says voice needs the
      // AppMage Account or one's own Deepgram, with Sign in; an own account without Deepgram says so.
      // It is also said aloud from its pre-recorded clip (no TTS needed: SystemSentencePlayer).
      const message = readiness.voiceMessage || readiness.message || "Voice needs your AppMage Account or your own Deepgram account.";
      const action = readiness.voiceMessage ? (readiness.voiceAction || null) : (readiness.action || null);
      // Said from its clip (live speech may be what is missing); shown only when there is none.
      Promise.resolve(this.sentencePlayer || systemSentencePlayer(this.appServer)).then((player) => player.play(readiness.voiceMessageKey || message))
        .catch((error) => this.log.warn("WakeActivationService: readiness sentence not said", { error: error?.message }));
      await this.appRegistry?.launchApp?.("org.appmage.Agent", {
        intent: { type: "voice", source: target === "avatar" ? "avatar" : "wake-word", activationId, modelId, timestamp: Date.now(),
          notice: { message, action, readiness } },
      })?.catch?.((error) => this.log.warn("WakeActivationService: readiness notice not shown", { error: error?.message }));
      return { success: false, reason: "ASSISTANT_NOT_READY", readiness: readiness.reason, activationId };
    }

    // 4. AudioFocus Authorization Gate
    const focusCheck = this.audioFocus?.requestActivation(target, { activationId, generation }) || { allowed: true };
    if (!focusCheck.allowed) {
      this.log.info(`WakeActivationService: AudioFocus denied activation for '${target}': ${focusCheck.reason}`);
      return { success: false, reason: focusCheck.reason };
    }

    if (focusCheck.isDuplicate) {
      return { success: true, isDuplicate: true, activationId };
    }

    this.log.info(`WakeActivationService: Activating '${target}' for wake event '${activationId}' (confidence: ${confidence})`);

    if (wakeConfig.playActivationChime !== false) {
      await this.playActivationSound();
    }

    // 5. Invoke Programmatic Activation Contract
    if (target === "assistant") {
      const launchResult = await this.appRegistry?.launchApp("org.appmage.Agent", {
        intent: {
          type: "voice",
          source: "wake-word",
          activationId,
          modelId,
          timestamp: Date.now(),
        },
      });
      return { success: true, target: "assistant", activationId, launchResult };
    }

    if (target === "avatar") {
      // One Assistant. The avatar's wake word opens the same voice card; the avatar
      // shows itself and lip-syncs to that voice.
      this.appServer?.io?.emit?.("ai-avatar-wake-activate", { activationId, modelId, source: "wake-word", timestamp: Date.now() });
      const launchResult = await this.appRegistry?.launchApp?.("org.appmage.Agent", {
        intent: { type: "voice", source: "avatar", activationId, modelId, timestamp: Date.now() },
      });
      return { success: true, target: "avatar", activationId, launchResult };
    }

    return { success: false, reason: "UNKNOWN_TARGET" };
  }

  /**
   * Increments generation counter to invalidate all pending/in-flight wake events.
   */
  invalidateGeneration() {
    this.currentGeneration++;
    this.log.info(`WakeActivationService: Advanced generation to ${this.currentGeneration}`);
    return this.currentGeneration;
  }

  destroy() {
    this._wakeWatcherDestroyed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._socket) {
      this._socket.destroy();
      this._socket = null;
    }
    const localBus = this.appServer?.getEventManager?.()?.local;
    if (this._audioFocusChangedHandler) localBus?.off?.("audio-focus:changed", this._audioFocusChangedHandler);
    this._audioFocusChangedHandler = null;
    this._statusWaiters.clear();
  }
}
