import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { PipeWireVoiceSession } from "../core/voice/PipeWireVoiceSession.js";
import { FocusType, SESSION_LOCKED } from "./AudioFocusService.js";
import { sessionLocked } from "../desktop/SessionLock.js";
import { serverText } from "../desktop/serverText.js";

const ENDED_BY_LOCK = "assistant-voice-ended-by-lock";

/**
 * Owns the single native microphone/speaker session in this per-user server.
 * Coordinates exclusive audio ownership via AudioFocusService with strict idempotency.
 */
export default class RealtimeVoiceService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.session = null;
    this.sessionContext = null;
    this.startGeneration = 0;
    this.activeFocusId = null;
  }

  createSession(socket, agentConfig, context) {
    if (typeof this.config.sessionFactory === "function") {
      return this.config.sessionFactory(this.appServer, socket, agentConfig, context);
    }
    return new PipeWireVoiceSession(this.appServer, socket, agentConfig, context);
  }

  /** Only a clear "not locked" lets the Assistant use the computer's microphone. */
  async _locked(audioFocus) {
    return await sessionLocked(this.appServer) !== false || Boolean(audioFocus?.isSessionLocked?.());
  }

  /** After unlocking, one line says why the conversation is over. */
  async _sayEndedByLock() {
    const t = await serverText(this.appServer);
    const notifications = await this.appServer.getService("OSNotificationService");
    await notifications?.addNotification?.({
      id: ENDED_BY_LOCK, title: t("The voice conversation ended when the screen was locked."),
      appName: t("Assistant"), appId: "org.appmage.Agent", icon: "bi-mic-mute", category: "assistant", urgency: "low", transient: true,
    });
  }

  async start(socket, agentConfig, context = {}) {
    const audioFocus = await this.appServer.getService("AudioFocusService");
    if (await this._locked(audioFocus)) return { success: false, reason: SESSION_LOCKED };
    const threadId = context.threadId || "assistant";
    const ownerId = context.owner || (threadId === "avatar-live" ? "avatar" : "assistant");
    // Never from the request: another type (a call, a recording) would keep its focus when the screen locks.
    const focusType = threadId === "avatar-live" ? FocusType.AVATAR_VOICE : FocusType.ASSISTANT_VOICE;
    const activationId = context.activationId || null;

    // 1. Idempotency Check: Same session or same activation already in-flight / active
    if (this.session) {
      const isSameActivation = activationId && this.sessionContext?.activationId === activationId;
      const isSameOwner = this.sessionContext?.ownerId === ownerId && this.sessionContext?.threadId === threadId;

      if (isSameActivation || isSameOwner) {
        this.log.info(`RealtimeVoiceService: Idempotent start request for owner '${ownerId}', activationId '${activationId}' (already active).`);
        // The caller's connection is live; the one that first started this session may have closed
        // (app reloaded, server restarted). Voice turns make their RPC calls through it, so adopt it.
        if (context.requestContext) this.session.adoptRequestContext?.(context.requestContext);
        return { success: true, session: this.session, voiceSessionId: this.session.voiceSessionId || null, isExisting: true };
      }
    }

    // 2. Acquire AudioFocus
    let lockedMeanwhile = false;
    const focusResult = audioFocus.acquire(
      ownerId,
      focusType,
      { activationId, threadId },
      async (preemptReason) => {
        this.log.warn(`RealtimeVoiceService: Session for '${ownerId}' preempted: ${preemptReason}`);
        if (preemptReason !== SESSION_LOCKED) return this.stop();
        lockedMeanwhile = true;
        const talking = Boolean(this.session);
        if (talking) audioFocus.whenUnlocked(() => this._sayEndedByLock().catch((error) => this.log.warn("RealtimeVoiceService: the ending was not said", { error: error?.message })));
        await this.stop(true, { reason: "session-locked", finishTurn: true });
      }
    );

    if (!focusResult.success) {
      this.log.warn(`RealtimeVoiceService: Focus acquisition failed for '${ownerId}': ${focusResult.reason}`);
      return { success: false, reason: focusResult.reason };
    }

    this.activeFocusId = focusResult.focusId;
    const generation = ++this.startGeneration;

    const wakeActivation = await Promise.resolve(this.appServer.getService("WakeActivationService")).catch(() => null);
    try {
      await wakeActivation?.suspendAndWait?.("voice-session");
    } catch (error) {
      this.log.warn("RealtimeVoiceService: Wake-word suspension was not confirmed; proceeding with shared microphone capture", { error: error?.message });
    }

    // If a different session is still shutting down, wait for it
    if (this.session) {
      await this.stop(false); // Stop session without releasing our newly acquired focus
    }

    // Locked while this was being prepared: no microphone is opened.
    if (lockedMeanwhile || await this._locked(audioFocus)) {
      audioFocus.release(focusResult.focusId, focusType);
      if (this.activeFocusId === focusResult.focusId) this.activeFocusId = null;
      await wakeActivation?.resumeAfterVoice?.("voice-session");
      return { success: false, reason: SESSION_LOCKED };
    }

    const session = this.createSession(socket, agentConfig, context);
    this.session = session;
    this.sessionContext = { ownerId, focusType, activationId, threadId, focusId: focusResult.focusId };

    session.once("finished", () => {
      if (this.session === session) {
        this.session = null;
        this.sessionContext = null;
        if (this.activeFocusId) {
          audioFocus.release(this.activeFocusId, focusType);
          this.activeFocusId = null;
        }
        wakeActivation?.resumeAfterVoice?.("voice-session").catch((error) => {
          this.log.warn("RealtimeVoiceService: Failed to resume wake-word listening", { error: error?.message });
        });
      }
    });

    if (socket) {
      const onDisconnect = () => {
        if (this.session === session) {
          this.log.info(`RealtimeVoiceService: Client socket disconnected, stopping active voice session for '${ownerId}'.`);
          this.stop().catch((err) => this.log.warn("Error stopping voice session on socket disconnect:", err));
        }
      };
      if (typeof socket.once === "function") {
        socket.once("disconnect", onDisconnect);
      } else if (typeof socket.on === "function") {
        socket.on("disconnect", onDisconnect);
      } else if (typeof socket.addEventListener === "function") {
        socket.addEventListener("disconnect", onDisconnect, { once: true });
        socket.addEventListener("close", onDisconnect, { once: true });
      }
      session.once("finished", () => {
        try {
          if (typeof socket.off === "function") {
            socket.off("disconnect", onDisconnect);
          } else if (typeof socket.removeListener === "function") {
            socket.removeListener("disconnect", onDisconnect);
          } else if (typeof socket.removeEventListener === "function") {
            socket.removeEventListener("disconnect", onDisconnect);
            socket.removeEventListener("close", onDisconnect);
          }
        } catch {
          // Socket might have already closed or been disposed
        }
      });
    }

    try {
      await session.start();
    } catch (error) {
      if (this.session === session) {
        this.session = null;
        this.sessionContext = null;
        if (this.activeFocusId) {
          audioFocus.release(this.activeFocusId, focusType);
          this.activeFocusId = null;
        }
      }
      await session.stop().catch(() => {});
      await wakeActivation?.resumeAfterVoice?.("voice-session");
      if (lockedMeanwhile) return { success: false, reason: SESSION_LOCKED };
      throw error;
    }

    // A newer start may have arrived while the async engine was connecting.
    if (generation !== this.startGeneration) {
      await session.stop();
      return null;
    }

    return { success: true, session, voiceSessionId: session.voiceSessionId || null };
  }

  /** What is running now, so a client that reconnected can tell whether its session survived. */
  status() {
    const session = this.session;
    if (!session) return { active: false };
    return {
      active: true,
      voiceSessionId: session.voiceSessionId || null,
      ownerId: this.sessionContext?.ownerId || null,
      threadId: this.sessionContext?.threadId || null,
    };
  }

  /** True when the caller named a session and it is not the one running: the caller's own
   * session has already ended, and acting would hit someone else's (e.g. the Agent app
   * stopping the avatar's conversation). */
  isOtherSession(voiceSessionId) {
    return Boolean(voiceSessionId && this.session && this.session.voiceSessionId && this.session.voiceSessionId !== voiceSessionId);
  }

  /** finishTurn: what the Assistant was already asked goes on without a voice. */
  async stop(releaseFocus = true, { reason, finishTurn = false } = {}) {
    const session = this.session;
    const focusId = this.activeFocusId;
    const focusType = this.sessionContext?.focusType;

    this.session = null;
    this.sessionContext = null;
    this.activeFocusId = null;

    if (session) {
      await session.stop(reason, { finishTurn });
    }

    if (releaseFocus && focusId) {
      const audioFocus = await this.appServer.getService("AudioFocusService").catch(() => null);
      audioFocus?.release(focusId, focusType);
      const wakeActivation = await Promise.resolve(this.appServer.getService("WakeActivationService")).catch(() => null);
      await wakeActivation?.resumeAfterVoice?.("voice-session");
    }
  }

  setMuted(muted) {
    return this.session?.setMuted(muted) || { muted: Boolean(muted), inactive: true };
  }

  interrupt() {
    this.session?.interrupt();
    return { success: true, active: Boolean(this.session) };
  }

  /** Feeds `text` to the running voice session as if the user had said it, with an
   * optional barge-in first (speech start while the Assistant talks). For automated checks
   * and agents: the same authority as typing into the session's own conversation, and voice
   * never answers approvals. */
  simulateUtterance(text, { bargeIn = true } = {}) {
    const session = this.session;
    const engine = session?.engine;
    const utterance = String(text || "").trim();
    if (!engine || typeof engine._flushUserTurn !== "function") return { success: false, reason: "NO_VOICE_SESSION" };
    if (!utterance) return { success: false, reason: "EMPTY" };
    const wasSpeaking = Boolean(engine.botSpeaking);
    if (bargeIn) {
      engine._recordCut?.();
      engine.emit?.("user_speech_start");
      if (engine.botSpeaking || engine._audioPlaying?.()) engine.stopSpeaking?.();
    }
    engine.pendingUserText = utterance;
    // Same connection as real speech (the session's, not this caller's: a CLI call closes at once,
    // and every RPC the turn made then failed "RPC context no longer available").
    if (typeof engine.runInRequestContext === "function") engine.runInRequestContext(() => engine._flushUserTurn());
    else engine._flushUserTurn();
    return { success: true, wasSpeaking, turnActive: Boolean(engine._turnActive) };
  }

  async onServerStop() {
    await this.stop(true);
  }
}
