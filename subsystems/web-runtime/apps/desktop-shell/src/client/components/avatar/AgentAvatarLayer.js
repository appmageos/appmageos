// shell/avatar/AgentAvatarLayer.js
//
// Shell composition surface only (spec §6). Creates the avatar DOM layer,
// mounts the transparent WebGL canvas, connects settings, and connects the
// shell overlay lifecycle. Does NOT load VRM, animate bones, lip-sync, play
// sounds, implement movement, or store settings itself — all of that is
// AgentAvatarController's job (and its own sub-controllers).
//
// Instantiated lazily by OsSystemOverlay only once `ai.avatar.enabled` is
// true (spec §123, §166 "render whole-screen WebGL at unnecessary
// resolution" / "let avatar overwrite menu input regions" anti-patterns).
//
// OsSystemOverlay owns native mapping/visibility/keyboard mode. Avatar regions
// go through OverlayInteractionRegionManager, which defers to active popovers.
// First avatar enable must not independently map and hide the shared window.

import { AgentAvatarController } from "./core/AgentAvatarController.js";
import { registerAvatarRegion, clearAvatarRegion } from "../overlays/OverlayInteractionRegionManager.js";
import { DoubleTap } from "./avatarDoubleTap.js";
import { AVATAR_SIZES } from "@appmage/app-sdk/avatar-data";
import { AvatarVisemeTrack } from "./animation/AvatarVisemeTrack.js";
import { avatarStepForLayout, WORK_ALONG_RETURN_MS } from "./avatarWorkAlong.js";
import { AvatarTurnPerformer } from "./avatarTurnCues.js";
import { VOICE_PILL_EVENT } from "@appmage/app-sdk/voice";

// From the audio engine starting to play the line (its "audio-voice-started" event, stamped by the engine) until it
// is heard: the output buffer. Kept small: a picture slightly ahead of the sound reads as in sync, one behind it
// does not.
export const VOICE_OUTPUT_LATENCY_MS = 0;
// How long the mouth waits for that report before moving anyway (an engine that does not send it).
export const VOICE_START_WAIT_MS = 3000;
// Over a full-screen window, how long the avatar stays after what the Assistant had it do.
export const CALLED_LINGER_MS = 4000;

export class AgentAvatarLayer {
  /**
   * @param {{
   *   mountRoot: HTMLElement,
   *   rpc: (method: string, params?: object) => Promise<any>,
   *   socket?: object,
   *   log?: object,
   * }} deps
   */
  constructor({ mountRoot, rpc, socket, log }) {
    this.mountRoot = mountRoot;
    this.rpc = rpc;
    this.socket = socket || null;
    this.log = log || null;

    this.controller = null;
    this._dom = null;
    this._settingsChangedHandler = null;
    this._enabledCached = false;
    this._bubbleEnabled = false; // AvatarSettingsPanel's "Speech Bubble" toggle, off by default (2026-12-04)
    this._disposed = false;
    this._enabledEpoch = 0;
    this._wanted = true; // shown unless hidden on request or stepped out; `_covered` only suspends it
    this._covered = false;
    this._callers = new Set(); // why it shows over a full-screen window: "voice", "show", "action"
    this._actions = 0;
  }

  /** Behind an open menu, panel or question (true), or in front of everything but the notifications. */
  setBehind(behind) {
    this._behind = behind;
    if (this._dom) this._dom.layer.style.zIndex = behind ? "-1" : "15000";
  }

  /** Build the DOM layer (always cheap — no Three.js import happens here). */
  _mountDom() {
    if (this._dom) return this._dom;

    const layer = document.createElement("div");
    layer.className = "agent-avatar-layer";
    layer.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:15000;";

    const canvas = document.createElement("canvas");
    canvas.className = "agent-avatar-canvas";
    // Bounded viewport per spec §12 — not a full-screen 4K render target.
    // Positioned in absolute left/top (not right/bottom) so
    // AvatarRoutineController can actually move it around the desktop --
    // transform (not left/top directly) drives the walk so the browser can
    // composite the move on the GPU instead of relayouting every frame.
    // Starts at the same bottom-right default spot Phase 1/2 always used.
    // pointer-events:auto -- unlike the rest of this overlay, the avatar is
    // meant to be directly interactive (drag, click). This alone doesn't
    // make it clickable by itself: the native "system_overlay" surface's
    // input region is mapped by OsSystemOverlay before this layer mounts, and
    // only becomes hit-testable over the avatar's actual current rect via
    // OverlayInteractionRegionManager's inputRegion push (see
    // _applyPosition) -- so this is safe even before that's wired, and
    // becomes real once it is.
    canvas.style.cssText = "position:absolute;left:0;top:0;width:320px;height:500px;pointer-events:auto;cursor:grab;transition:transform 0s;";
    canvas.width = 320;
    canvas.height = 500;

    const uiLayer = document.createElement("div");
    uiLayer.className = "agent-avatar-ui-layer";
    uiLayer.style.cssText = "position:absolute;inset:0;pointer-events:none;";

    const bubble = this._createBubbleElement();
    uiLayer.appendChild(bubble);

    layer.appendChild(canvas);
    layer.appendChild(uiLayer);
    this.mountRoot.appendChild(layer);

    this._dom = { layer, canvas, uiLayer, bubble };
    this.setBehind(Boolean(this._behind));
    return this._dom;
  }

  _createBubbleElement() {
    // Solid-ish resolved colors, not `inherit`/`color-mix` fallbacks on the
    // tail -- kept the bubble body itself on the theme tokens (so it still
    // matches light/dark), but the tail needs one concrete color to paint
    // itself with, not "whatever the parent's shorthand background resolved
    // to" (confirmed live 2026-08-27: looked visibly wrong/inconsistent).
    const bubble = document.createElement("div");
    bubble.className = "agent-avatar-bubble";
    bubble.style.cssText = `
      position: absolute;
      left: 0; top: 0;
      max-width: 260px;
      min-width: 72px;
      display: flex;
      align-items: flex-start;
      gap: 8px;
      padding: 10px 14px;
      border-radius: var(--os-radius-md);
      background: rgba(24, 26, 32, 0.96);
      color: #f2f3f5;
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 45%, transparent), 0 0 0 1px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
      font-family: var(--os-font-display, -apple-system, sans-serif);
      font-size: var(--os-text-sm);
      font-weight: 450;
      line-height: 1.45;
      opacity: 0;
      transform: translate(0, 0) scale(0.85);
      transform-origin: bottom center;
      transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard), transform var(--os-motion-duration-base) cubic-bezier(0.34, 1.56, 0.64, 1);
      pointer-events: none;
      z-index: 1;
    `;
    const icon = document.createElement("i");
    icon.className = "bi bi-stars";
    icon.style.cssText = "color:#7c9eff;font-size:var(--os-text-base);flex:none;margin-top:1px;";
    const tail = document.createElement("div");
    tail.className = "agent-avatar-bubble-tail";
    tail.style.cssText = `
      position: absolute;
      left: 50%; bottom: -6px;
      width: 12px; height: 12px;
      margin-inline-start: -6px;
      background: rgba(24, 26, 32, 0.96);
      border-right: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      transform: rotate(45deg);
    `;
    const text = document.createElement("span");
    text.className = "agent-avatar-bubble-text";
    // Streaming assistant text has no natural length cap -- without this a long
    // response grows the bubble unboundedly instead of scrolling in place.
    text.style.cssText = "max-height: 220px; overflow-y: auto; display: block; scrollbar-width: none;";
    // No visible scrollbar: it still scrolls with the wheel and touch.
    if (!document.getElementById("agent-avatar-bubble-style")) {
      const style = document.createElement("style");
      style.id = "agent-avatar-bubble-style";
      style.textContent = ".agent-avatar-bubble-text::-webkit-scrollbar { display: none; }";
      document.head.appendChild(style);
    }
    bubble.appendChild(icon);
    bubble.appendChild(text);
    bubble.appendChild(tail);
    return bubble;
  }

  /** Read `ai.avatar.enabled` via the primary AI agent settings RPC with fallback. */
  async _readEnabledSetting() {
    try {
      const agentSettings = await this.rpc("AiAgentRpc.getAgentSettings").catch(() => null);
      if (agentSettings?.avatar?.enabled !== undefined) {
        return Boolean(agentSettings.avatar.enabled);
      }
      const settings = await this.rpc("OSConfigurationRpc.getSettings", { name: "ai" });
      return Boolean(settings?.avatar?.enabled);
    } catch (err) {
      this.log?.warn?.("Failed to read ai.avatar.enabled setting; defaulting to disabled", { operation: "readSettings" });
      return false;
    }
  }

  /** Called once by OsSystemOverlay after it mounts. Cheap when avatar is off. */
  async init() {
    if (this._disposed) return;
    const agentSettings = await this.rpc("AiAgentRpc.getAgentSettings").catch(() => null);
    if (this._disposed) return;
    const osSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "ai" }).catch(() => ({}));
    if (this._disposed) return;
    const effectiveAiSettings = agentSettings || osSettings || {};
    const initialAvatarSettings = effectiveAiSettings.avatar || {};
    this._enabledCached = Boolean(initialAvatarSettings.enabled);

    const applyIfChanged = (avatarSettings) => {
      if (this._disposed) return;
      const nowEnabled = Boolean(avatarSettings?.enabled);
      this.controller?.setSoundEnabled?.(Boolean(avatarSettings?.soundEnabled));
      this.controller?.setWanderEnabled?.(avatarSettings?.wanderEnabled === true);
      this.controller?.setVoiceOverride?.(avatarSettings?.voice);
      if (avatarSettings?.themeId || avatarSettings?.theme) {
        this.controller?.setTheme(avatarSettings.themeId || avatarSettings.theme);
      }
      if (avatarSettings?.patternId || avatarSettings?.pattern) {
        this.controller?.setPattern(avatarSettings.patternId || avatarSettings.pattern);
      }
      if (avatarSettings?.sizeId || avatarSettings?.size) {
        this._applySize(avatarSettings.sizeId || avatarSettings.size);
      }
      this.setBubbleEnabled(avatarSettings?.bubbleEnabled);
      this._assistantAnimates = avatarSettings?.assistantAnimates !== false;
      this._turnPerformer?.setEnabled(this._assistantAnimates);
      if (nowEnabled === this._enabledCached) {
        // Still enabled but the model changed (e.g. from the Avatar Settings
        // panel) -- switch without a redundant full disable/enable cycle
        // from the caller's perspective.
        if (nowEnabled && avatarSettings?.modelId && avatarSettings.modelId !== this.controller?.getState()?.modelId) {
          void this.controller?.setAvatar(avatarSettings.modelId)?.then?.(() => this._refreshVisible());
        }
        return;
      }
      this._enabledCached = nowEnabled;
      void this._applyEnabled(nowEnabled, avatarSettings?.modelId);
    };

    if (this.socket) {
      this._settingsChangedHandler = (data) => {
        if (data?.name === "ai") {
          applyIfChanged(data.settings?.avatar);
        } else if (data?.avatar) {
          applyIfChanged(data.avatar);
        }
      };
      this.socket.on("SETTINGS_CHANGED", this._settingsChangedHandler);
      this.socket.on("agent:settings-changed", this._settingsChangedHandler);

      // Server -> this-user's-desktop broadcast from the agent's `avatar_control`
      // tool (AgentToolRegistry._avatarControl -> appServer.broadcast) -- lets the
      // agent itself speak/gesture/show/hide the avatar mid-conversation, not just
      // the manual popover controls. Auto-enables the avatar first if it's off
      // (same reasoning as AgentTriggerOverlay._ensureAvatarThen: the agent driving
      // it shouldn't silently no-op just because nobody has shown it yet).
      this._avatarControlHandler = (payload) => this._handleAvatarControl(payload);
      this.socket.on("agent:avatar-control", this._avatarControlHandler);
    }

    this._localSettingsHandler = (e) => applyIfChanged(e.detail);
    window.addEventListener("ai-avatar-settings-changed", this._localSettingsHandler);

    this._themeHandler = (e) => this.controller?.setTheme(e.detail?.themeId || e.detail?.values);
    window.addEventListener("ai-avatar-set-theme", this._themeHandler);

    this._patternHandler = (e) => this.controller?.setPattern(e.detail?.patternId);
    window.addEventListener("ai-avatar-set-pattern", this._patternHandler);

    this._sizeHandler = (e) => this._applySize(e.detail?.sizeId || e.detail?.size);
    window.addEventListener("ai-avatar-set-size", this._sizeHandler);

    this._gestureHandler = (e) => this.controller?.playAnimation(e.detail?.name);
    window.addEventListener("ai-avatar-play-gesture", this._gestureHandler);

    this._speakHandler = (e) => this.controller?.speak({ text: e.detail?.text, voice: e.detail?.voice });
    window.addEventListener("ai-avatar-speak", this._speakHandler);

    this._expressionHandler = (e) => this.controller?.setExpression(e.detail?.name, e.detail?.value);
    window.addEventListener("ai-avatar-set-expression", this._expressionHandler);

    this._emotionHandler = (e) => this.controller?.applyEmotion(e.detail?.name);
    window.addEventListener("ai-avatar-set-emotion", this._emotionHandler);

    this._wakeActivateHandler = (data) => {
      this.activateAvatarVoice(data).catch((err) => this.log.warn("Failed wake activate avatar:", err));
    };
    this.socket?.on?.("ai-avatar-wake-activate", this._wakeActivateHandler);
    this._localWakeHandler = (e) => this._wakeActivateHandler(e.detail);
    this._followAssistantVoice();
    window.addEventListener("ai-avatar-wake-activate", this._localWakeHandler);

    if (this._enabledCached) {
      await this._applyEnabled(true, initialAvatarSettings?.modelId);
      if (this._disposed) return;
      this.controller?.setSoundEnabled?.(Boolean(initialAvatarSettings.soundEnabled));
      this.controller?.setWanderEnabled?.(initialAvatarSettings.wanderEnabled === true);
      this.controller?.setVoiceOverride?.(initialAvatarSettings.voice);
      if (initialAvatarSettings.themeId || initialAvatarSettings.theme) {
        this.controller?.setTheme(initialAvatarSettings.themeId || initialAvatarSettings.theme);
      }
      if (initialAvatarSettings.patternId || initialAvatarSettings.pattern) {
        this.controller?.setPattern(initialAvatarSettings.patternId || initialAvatarSettings.pattern);
      }
      if (initialAvatarSettings.sizeId || initialAvatarSettings.size) {
        this._applySize(initialAvatarSettings.sizeId || initialAvatarSettings.size);
      }
      this.setBubbleEnabled(initialAvatarSettings.bubbleEnabled);
      this._assistantAnimates = initialAvatarSettings.assistantAnimates !== false;
      this._turnPerformer?.setEnabled(this._assistantAnimates);
    } else {
      this.log?.debug?.("Avatar disabled (ai.avatar.enabled=false) — skipping engine bundle load entirely", { operation: "init" });
    }
  }

  async activateAvatarVoice({ activationId, source } = {}) {
    if (this._disposed) return { success: false, reason: "CLOSED" };
    if (!this._enabledCached) {
      this._enabledCached = true;
      await this._applyEnabled(true);
    }
    if (this._disposed) return { success: false, reason: "CLOSED" };
    // The conversation itself is the Assistant's voice card (opened by the server
    // for the wake word); the avatar shows itself and lip-syncs to it.
    this.controller?.lifecycle?.wake?.();
    return { success: true, activationId, source: source || "wake-word" };
  }

  /** The avatar follows the Assistant's voice session (it has no chat of its own). */
  _followAssistantVoice() {
    if (!this.socket || this._voiceLevelHandler) return;
    this._voiceLevelHandler = (data) => {
      // Playback only: the avatar's lips follow its own voice, never the user's microphone.
      const level = data?.source === "playback" ? Math.min(1, (Number(data.rms) || 0) * 4.0) : 0;
      this.controller?.lifecycle?.setLipsyncLevel?.(level);
    };
    // The avatar acts out the turn (setting "Let the Assistant animate the avatar").
    this._turnPerformer = new AvatarTurnPerformer({
      controller: {
        getState: () => this.controller?.getState?.() || { visible: false },
        applyEmotion: (emotion) => this.controller?.applyEmotion?.(emotion),
        playAnimation: (gesture) => this.controller?.playAnimation?.(gesture),
      },
      reducedMotion: () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true,
    });
    this._turnPerformer.setEnabled(this._assistantAnimates !== false);
    const perform = (kind) => (data) => {
      try { this._turnPerformer?.handle(kind, data || {}); } catch (error) { this.log?.debug?.("avatar turn cue failed", { error: error?.message }); }
    };
    this._toolActivityHandler = perform("tool-activity");
    this._approvalRequestHandler = perform("approval-request");
    this._turnOutcomeHandler = perform("turn-outcome");
    this.socket.on("agent:tool-activity", this._toolActivityHandler);
    this.socket.on("agent:approval-request", this._approvalRequestHandler);
    this.socket.on("agent:turn-outcome", this._turnOutcomeHandler);
    this._voiceResponseHandler = (data) => {
      if (data?.type === "status") this._turnPerformer?.handle("voice-status", { status: data.status, threadId: "avatar-live" });
      // The voice engine has no "thinking" status: the user's final words start the turn.
      if (data?.type === "voice_transcript" && data.speaker === "user" && data.isFinal) this._turnPerformer?.handle("voice-status", { status: "thinking", threadId: "avatar-live" });
      // A spoken reply's words go in the Assistant's pill (out of the panel orb), never in Spark's bubble too:
      // Spark animates (lip sync, gestures); the words are in one place (design §2, 2026-12-10).
      if (data?.type === "interrupt") this._stopSpeaking();
    };
    this._voiceEndedHandler = () => this.controller?.lifecycle?.setLipsyncLevel?.(0);
    this.socket.on("agent:voice-level", this._voiceLevelHandler);
    this.socket.on("agentResponse", this._voiceResponseHandler);
    this.socket.on("voice_session_ended", this._voiceEndedHandler);
    // Step out of the way while the Assistant works along in arranged windows.
    this._layoutHandler = (event) => this._followWorkAlong(event);
    this.socket.on("desktop-window-layout-changed", this._layoutHandler);
    // The person called the Assistant (wake word, orb, shortcut): its pill is out until the conversation ends.
    this._pillHandler = (event) => { if (event?.kind === "state") this._call("voice", event.value?.open === true); };
    this.socket.on(VOICE_PILL_EVENT, this._pillHandler);
  }

  _applySize(sizeId = "compact") {
    const sizeConfig = AVATAR_SIZES.find(s => s.id === sizeId) || AVATAR_SIZES[0];
    const width = sizeConfig.width;
    const height = sizeConfig.height;
    const canvas = this._dom?.canvas;
    if (canvas) {
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      canvas.width = width;
      canvas.height = height;
    }
    this.controller?.positionController?.setFootprint(width, height);
    this.controller?.lifecycle?.renderer?.resize(width, height);
    this._applyPosition(this.controller?.getState()?.position);
  }

  /**
   * Applies the controller's canonical {x,y} (top-left of the avatar's
   * footprint, per AvatarPositionController) plus a facing sign (1 = facing
   * right/default model orientation, -1 = mirrored) to the canvas via a CSS
   * transform. Transform (not left/top) so AvatarRoutineController's
   * continuous walk updates are pure compositor work, never trigger layout.
   * `_popScale` (see _playPopIn/_playPopOut) rides along in the same
   * transform so a pop animation in flight never fights a position update
   * that lands mid-animation (e.g. the avatar being enabled while it's
   * already mid-walk from a previous session's state).
   */
  _applyPosition(position) {
    if (!this._dom?.canvas || !position) return;
    // No CSS mirror here any more -- `facing` (see AvatarRoutineController)
    // is now a real 3D yaw applied to the model itself
    // (VrmAvatarRenderer.setYaw), not a 2D flip of the whole canvas.
    const pop = this._popScale ?? 1;
    this._dom.canvas.style.transform = `translate(${position.x}px, ${position.y}px) scale(${pop})`;
    // Keep the avatar's hit-region tracking wherever it actually is right
    // now, so drag/click/cycle-animation stay usable while it wanders (see
    // OverlayInteractionRegionManager's native inputRegion push). Only while
    // popped in (pop===1) -- mid pop-out/pop-in the avatar shouldn't be
    // grabbable, and its rect is momentarily meaningless anyway.
    if (this._dom.canvas.width && pop >= 0.8 && this.controller?.getState?.()?.visible !== false) {
      registerAvatarRegion("avatar", {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: this._dom.canvas.clientWidth || 320,
        height: this._dom.canvas.clientHeight || 500,
      });
    } else {
      clearAvatarRegion("avatar");
    }
    this._positionBubble(position);
  }

  /** Keeps the speech bubble anchored dynamically on top of the avatar with guaranteed zero overlap over the avatar and the live chat window */
  _positionBubble(position) {
    const bubble = this._dom?.bubble;
    if (!bubble || !position) return;
    const canvasWidth = this._dom.canvas?.clientWidth || 210;
    const canvasHeight = this._dom.canvas?.clientHeight || 260;
    const bubbleWidth = bubble.offsetWidth || 200;
    const bubbleHeight = bubble.offsetHeight || 48;
    const screenWidth = (typeof window !== "undefined" && window.innerWidth) || 1920;
    const screenHeight = (typeof window !== "undefined" && window.innerHeight) || 1080;
    const margin = 12;

    const avatarBox = {
      left: position.x,
      top: position.y,
      right: position.x + canvasWidth,
      bottom: position.y + canvasHeight,
    };

    // Chat window bounding box (if open)
    const chatBox = null;

    // Helper: test if bubble rect intersects avatar canvas box or chatBox
    const overlaps = (bx, by) => {
      const bRight = bx + bubbleWidth;
      const bBottom = by + bubbleHeight;
      const overlapsAvatar = !(bRight < avatarBox.left || bx > avatarBox.right || bBottom < avatarBox.top || by > avatarBox.bottom);
      if (overlapsAvatar) return true;
      if (chatBox) {
        const overlapsChat = !(bRight < chatBox.left || bx > chatBox.right || bBottom < chatBox.top || by > chatBox.bottom);
        if (overlapsChat) return true;
      }
      return false;
    };

    const tail = bubble.querySelector(".agent-avatar-bubble-tail");

    // Primary Placement: Directly on TOP of the avatar
    let x = Math.round(position.x + (canvasWidth - bubbleWidth) / 2);
    let y = Math.round(position.y - bubbleHeight - 14);

    // Keep horizontally within viewport
    x = Math.max(margin, Math.min(screenWidth - bubbleWidth - margin, x));

    if (y >= margin && !overlaps(x, y)) {
      // Sits cleanly on top of avatar above halo
      if (tail) {
        tail.style.left = `${Math.round(Math.max(16, Math.min(bubbleWidth - 16, position.x + canvasWidth / 2 - x)))}px`;
        tail.style.top = "";
        tail.style.bottom = "-6px";
        tail.style.transform = "rotate(45deg)";
      }
    } else {
      // If top has insufficient clearance (e.g. avatar near top of screen):
      // Try side opposite to chat window or side with most clearance
      const chatIsOnLeft = chatBox && chatBox.left < position.x;
      const tryRightFirst = chatIsOnLeft || (position.x + canvasWidth + bubbleWidth + margin <= screenWidth - margin);

      let placed = false;
      if (tryRightFirst && position.x + canvasWidth + margin + bubbleWidth <= screenWidth - margin) {
        const testX = position.x + canvasWidth + margin;
        const testY = Math.max(margin, Math.min(screenHeight - bubbleHeight - margin, position.y + 16));
        if (!overlaps(testX, testY)) {
          x = testX;
          y = testY;
          placed = true;
          if (tail) {
            tail.style.left = "-6px";
            tail.style.bottom = "";
            tail.style.top = "18px";
            tail.style.transform = "rotate(135deg)";
          }
        }
      }

      if (!placed && (!chatBox || chatBox.right <= position.x - margin) && position.x - bubbleWidth - margin >= margin) {
        const testX = position.x - bubbleWidth - margin;
        const testY = Math.max(margin, Math.min(screenHeight - bubbleHeight - margin, position.y + 16));
        if (!overlaps(testX, testY)) {
          x = testX;
          y = testY;
          placed = true;
          if (tail) {
            tail.style.left = `${bubbleWidth - 6}px`;
            tail.style.bottom = "";
            tail.style.top = "18px";
            tail.style.transform = "rotate(-45deg)";
          }
        }
      }

      if (!placed && position.y + canvasHeight + margin + bubbleHeight <= screenHeight - margin) {
        // Below avatar
        x = Math.max(margin, Math.min(screenWidth - bubbleWidth - margin, position.x + (canvasWidth - bubbleWidth) / 2));
        y = position.y + canvasHeight + margin;
        if (tail) {
          tail.style.left = `${Math.round(Math.max(16, Math.min(bubbleWidth - 16, position.x + canvasWidth / 2 - x)))}px`;
          tail.style.top = "-6px";
          tail.style.bottom = "";
          tail.style.transform = "rotate(225deg)";
        }
      }
    }

    // Viewport boundaries clamp
    x = Math.max(margin, Math.min(screenWidth - bubbleWidth - margin, x));
    y = Math.max(margin, Math.min(screenHeight - bubbleHeight - margin, y));

    bubble.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) scale(${this._bubbleVisible ? 1 : 0.85})`;
  }

  /** Default pop-in on enable: scale+fade up from nothing, matching the
   * "materializing" feel a desktop companion should have rather than just
   * appearing instantly. */
  _playPopIn() {
    const canvas = this._dom?.canvas;
    if (!canvas) return;
    this._popScale = 0.4;
    canvas.style.opacity = "0";
    canvas.style.transition = "none";
    this._applyPosition(this.controller?.getState()?.position);
    requestAnimationFrame(() => {
      if (this._disposed) return;
      requestAnimationFrame(() => {
        if (this._disposed) return;
        canvas.style.transition = "opacity 0.35s ease-out, transform 0.35s cubic-bezier(0.34, 1.56, 0.64, 1)";
        this._popScale = 1;
        canvas.style.opacity = "1";
        this._applyPosition(this.controller?.getState()?.position);
      });
    });
  }

  /** Default pop-out on disable: shrink+fade before the layer actually
   * hides, so disabling never looks like the avatar simply vanished. */
  _playPopOut() {
    this.controller?.playAnimation?.("disappear");
    return new Promise(resolve => {
      const canvas = this._dom?.canvas;
      if (!canvas) { resolve(); return; }
      canvas.style.transition = "opacity 0.35s ease-in, transform 0.35s ease-in";
      this._popScale = 0.4;
      canvas.style.opacity = "0";
      this._applyPosition(this.controller?.getState()?.position);
      setTimeout(resolve, 350);
    });
  }

  /**
   * Pointer interactions:
   * - Left-drag: moves the avatar across the desktop
   * - Left-click (no drag): cycles to the next animation
   * - Right-click: asks avatar to go away for a while (dismiss)
   * - Double-click: toggles the live avatar chat widget
   */
  _bindPointerInteraction() {
    const canvas = this._dom?.canvas;
    if (!canvas || canvas._avatarInteractionBound) return;
    canvas._avatarInteractionBound = true;

    let dragging = false;
    let rotating = false;
    let startX = 0;
    let startY = 0;
    let startFacing = 0;
    let dragOffset = { x: 0, y: 0 };
    const doubleTap = new DoubleTap();

    const onPointerMove = (e) => {
      if (!dragging) return;
      if (rotating || e.ctrlKey || e.metaKey) {
        canvas.style.cursor = "ew-resize";
        const dx = e.clientX - startX;
        const newFacing = startFacing + (dx * 0.02);
        this.controller?.setFacing?.(newFacing);
      } else {
        canvas.style.cursor = "grabbing";
        this.controller?.dragTo({ x: e.clientX - dragOffset.x, y: e.clientY - dragOffset.y });
      }
    };

    const onPointerUp = (e) => {
      if (!dragging) return;
      dragging = false;
      rotating = false;
      canvas.style.cursor = "grab";
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (dist > 6) {
        doubleTap.reset();
        if (!e.ctrlKey && !e.metaKey) {
          this.controller?.dragTo(this.controller.getState().position, { quiet: true });
        }
      } else if (e.button === 0 && !e.ctrlKey && !e.metaKey) {
        // The second tap of a double tap opens voice instead of cycling the animation again.
        if (doubleTap.tap({ x: e.clientX, y: e.clientY, time: Date.now() })) this._openVoice("tap");
        else this.controller?.cycleAnimation();
      }
    };

    const onPointerDown = (e) => {
      if (this._disposed) return;
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      rotating = Boolean(e.ctrlKey || e.metaKey);
      startFacing = this.controller?.getState()?.facing || 0;
      canvas.style.cursor = rotating ? "ew-resize" : "grabbing";
      this.controller?.lifecycle?.wake?.();
      const pos = this.controller?.getState()?.position || { x: 0, y: 0 };
      dragOffset = { x: e.clientX - pos.x, y: e.clientY - pos.y };
      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
    };
    this._pointerCleanup = () => {
      dragging = false;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas._avatarInteractionBound = false;
    };

    // Wake on hover so it responds immediately when pointer enters
    canvas.addEventListener("pointerenter", () => this.controller?.lifecycle?.wake?.());
    canvas.addEventListener("pointerdown", onPointerDown);


    canvas.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.controller?.goAway();
    });

    canvas.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // One Assistant -- the avatar opens its voice. Usually the taps above have already.
      this._openVoice("dblclick");
    });
  }

  /**
   * Opens the Assistant's voice overlay (RealtimeAiRpc.openVoiceCard). A double tap and the browser's
   * dblclick for the same gesture open it once.
   */
  _openVoice(via) {
    const now = Date.now();
    if (now - (this._voiceOpenedAt || 0) < 700) return null;
    this._voiceOpenedAt = now;
    this.log?.info?.(`Avatar opens the Assistant's voice (${via})`);
    return this.rpc?.("RealtimeAiRpc.openVoiceCard", { source: "avatar" })
      ?.catch?.((err) => this.log?.warn?.("Opening the voice card failed", { error: err?.message }));
  }

  _stopSpeaking() {
    try {
      const channel = new BroadcastChannel("appmage_media_bus");
      channel.postMessage({ type: "cmd:cancel_voice" });
      setTimeout(() => channel.close(), 100);
    } catch {}
    if (this._voiceChannel) {
      try {
        this._voiceChannel.postMessage({ type: "cmd:cancel_voice" });
      } catch {}
    }
    this.controller?.lifecycle?.setLipsyncLevel(0);
    this.controller?.hideBubble();
  }

  /**
   * Fetches synthesized speech (AiAgentRpc.synthesizeAvatarSpeech) and hands
   * it to BackgroundMediaDaemon (OsDesktopRoot.js) over the same
   * "appmage_media_bus" BroadcastChannel the music player already uses,
   * rather than building an <audio>/WebAudio graph in this surface.
   *
   * Why (2026-08-27, live-confirmed): this layer lives in the system_overlay
   * surface, which the avatar's own tiered frame scheduler and menu-toggle
   * visibility changes can suspend -- every previous fix attempted here
   * (Blob/ObjectURL instead of data:, explicit ctx.resume(), a parallel
   * analyser tap, a lower render tier during speech, a teardown grace delay)
   * reduced but never eliminated audio cutting off mid-sentence. The
   * background daemon's <audio> element lives on the primary desktop-root
   * surface, which is always fully awake (it's the one surface a
   * zero-gesture autoplay policy was already solved for, and music has
   * played there gapless for a while) -- so speech gets that same, already
   * proven-reliable playback host instead of its own bespoke one. As a
   * bonus this lets speech duck (not just fight with) background music.
   *
   * Lipsync amplitude is computed by the daemon (it owns the actual
   * playback) and broadcast back over the same channel as "state:voice"
   * messages; this method just relays `level` into
   * AvatarLifecycleController.setLipsyncLevel() each time one arrives.
   * Resolves once the daemon reports "ended" (or the RPC/channel errors),
   * so AgentAvatarController.speak() knows when to clear isSpeaking.
   */
  async _speak(text, voice) {
    if (!text || this._disposed) return;

    // Immediately show the text bubble (comfortable visual communication even without TTS keys)
    this.controller?.lifecycle?.wake?.("active"); // full frame rate while speaking: the mouth must move smoothly
    this.controller?.showBubble(text);

    try {
      const res = await this.rpc("AiAgentRpc.synthesizeAvatarSpeech", { text, voiceOverride: voice }).catch(() => null);
      if (this._disposed || !res?.audioBase64) return;

      const { audioBase64, mimeType } = res;
      // Lip sync from the line itself; the generic rhythm only when it cannot be analysed.
      const track = await AvatarVisemeTrack.fromBase64(audioBase64).catch(err => {
        this.log?.debug?.("Viseme analysis unavailable; generic lip movement", { operation: "speak", error: err?.message });
        return null;
      });
      if (this._disposed) return;

      // Play directly via Universal Audio Engine with native Voice role ducking
      // Waits for the line to finish, so lip movement lasts as long as the voice and callers know when it ended.
      // The mouth starts when the engine reports the line playing, not now: starting the player takes from a tenth
      // of a second to a second (2026-12-11, default VM: the mouth moved 0.65-1.06 s before the voice).
      let ended = false;
      const started = this._voiceStarted(VOICE_START_WAIT_MS);
      const playing = this.rpc("AudioEngineRpc.playVoice", { audioBase64, mimeType, waitForEnd: true });
      started.then((at) => {
        if (ended || this._disposed) return;
        if (track) this.controller?.lifecycle?.playVisemeTrack?.(track, at + VOICE_OUTPUT_LATENCY_MS);
        else this.controller?.lifecycle?.setLipsyncLevel(0.6);
      });
      try { await playing; } finally { ended = true; }
    } catch (err) {
      this.log?.debug?.("Avatar speech synthesis audio unavailable; visual bubble shown", { operation: "speak", error: err?.message });
    } finally {
      this.controller?.lifecycle?.stopVisemeTrack?.();
      this.controller?.lifecycle?.setLipsyncLevel(0);
      this.controller?.lifecycle?.wake?.("static");
      // Keep bubble up for a comfortable reading grace period (proportional to text length, min 3.5s)
      const readingGraceMs = Math.max(3500, Math.min(16000, (text?.length || 0) * 75));
      clearTimeout(this._bubbleHideTimer);
      if (!this._disposed) this._bubbleHideTimer = setTimeout(() => this.controller?.hideBubble(), readingGraceMs);
    }
  }

  /**
   * When the audio engine reports a voice line playing ("audio-voice-started"), as a performance.now() time (the
   * engine's own `startedAt`); after `waitMs` without one (an engine that does not send it), now. Without a socket
   * there is nothing to wait for.
   */
  _voiceStarted(waitMs) {
    const socket = this.socket;
    if (!socket?.on) return Promise.resolve(performance.now());
    return new Promise((resolve) => {
      let timer = null;
      const finish = (event) => {
        clearTimeout(timer);
        socket.off?.("audio-voice-started", finish);
        // The engine's own time of the start (same machine clock), not when its message got here: the message
        // trails the start by up to a tenth of a second on a busy machine.
        const now = performance.now();
        const at = Number(event?.startedAt) - (performance.timeOrigin || NaN);
        resolve(Number.isFinite(at) && at <= now && at > now - waitMs ? at : now);
      };
      socket.on("audio-voice-started", finish);
      timer = setTimeout(finish, waitMs);
    });
  }

  /**
   * Shows the speech/thought bubble with the given text, positioned above
   * whatever spot the avatar currently occupies. Togglable
   * (`ai.avatar.bubbleEnabled`, see AvatarSettingsPanel.js) -- a no-op when
   * off, same as any other avatar preference.
   */
  _showBubble(text) {
    const bubble = this._dom?.bubble;
    if (!bubble || !this._bubbleEnabled || !text) return;
    clearTimeout(this._bubbleHideTimer);
    bubble.querySelector(".agent-avatar-bubble-text").textContent = text;
    this._bubbleVisible = true;
    bubble.style.opacity = "1";
    // Recompute position now that the bubble has real content/dimensions
    // (offsetWidth/offsetHeight above were 0 while hidden with no text).
    this._positionBubble(this.controller?.getState()?.position);
  }

  _hideBubble() {
    const bubble = this._dom?.bubble;
    if (!bubble) return;
    this._bubbleVisible = false;
    bubble.style.opacity = "0";
    bubble.style.transform = bubble.style.transform.replace(/scale\([^)]*\)/, "scale(0.85)");
  }

  setBubbleEnabled(enabled) {
    this._bubbleEnabled = enabled === true;
    if (!this._bubbleEnabled) this._hideBubble();
  }

  _cancelSpeech() {
    try {
      const ch = new BroadcastChannel("appmage_media_bus");
      ch.postMessage({ type: "cmd:cancel_voice" });
      ch.close();
    } catch {}
  }

  /** Handles the "agent:avatar-control" broadcast from AgentToolRegistry's
   * `avatar_control` tool -- lets the agent itself drive the avatar mid-conversation
   * (speak/gesture/show/hide/goAway), not just the manual popover controls. */
  _followWorkAlong(event) {
    if (this._disposed || !this.controller) return;
    const step = avatarStepForLayout(event, { steppedOut: Boolean(this._steppedOut) });
    if (step === "step-out") {
      if (!this._wanted) return; // hidden already: nothing to bring back later
      this._steppedOut = true;
      this._setVisible(false);
      clearTimeout(this._stepOutTimer);
      this._stepOutTimer = setTimeout(() => this._followWorkAlong({ layout: "restore" }), WORK_ALONG_RETURN_MS);
    } else if (step === "return") {
      this._steppedOut = false;
      clearTimeout(this._stepOutTimer);
      this._setVisible(true);
    }
  }

  // --- Spark hosting the welcome tour (overlays/tourSpark.js) --------------------
  // Only while the person already has Spark on: the tour never turns it on (unlike the agent's avatar_control).

  /** Spark is on and drawn: it can host the tour. */
  isAvailable() {
    return Boolean(!this._disposed && this._enabledCached && this.controller && this.controller.getState?.()?.visible !== false);
  }

  /** Glide beside a spot (fractions of the desktop), point toward x (a fraction) or wave, and speak text if given. */
  async host({ at = null, pointX = null, wave = false, text = null } = {}) {
    if (!this.isAvailable()) return false;
    const c = this.controller;
    if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) {
      this._hostedFrom ??= c.getState?.()?.position || null;
      this._hosting = Promise.resolve(c.glideTo?.({ x: at.x, y: at.y, holdMs: 90_000 })).catch(() => null);
      this._hostedAt = await this._hosting;
    }
    if (wave) c.playAnimation?.("wave");
    else if (Number.isFinite(pointX)) c.pointAt?.({ x: pointX });
    if (text) await c.speak?.({ text });
    return true;
  }

  /** Spark's size on screen in CSS px (its canvas), so a host can park it in clear space. */
  footprint() {
    return this.controller?.positionController?.footprint || null;
  }

  /** Stop what Spark is saying (the card's Mute, Next, Skip). */
  stopHosting() {
    // Spark's speech plays through the audio engine (AudioEngineRpc.playVoice, role Voice): stop it there, but only
    // while Spark itself is speaking, so the Assistant's own voice is never cut by the tour.
    const speaking = Boolean(this.controller?.getState?.()?.isSpeaking);
    try { this.controller?.cancelSpeech?.(); } catch { /* nothing playing */ }
    if (speaking) this.rpc?.("AudioEngineRpc.stopAll", { role: "Voice" })?.catch?.(() => null);
  }

  /**
   * The host is done: Spark goes back to where it stood before, or it would stay in the middle, over the windows
   * that open there, and take their clicks. Somebody who moved it meanwhile chose its place: then it stays.
   */
  async endHosting() {
    this.stopHosting();
    const from = this._hostedFrom;
    this._hostedFrom = null;
    if (!from) return false;
    await this._hosting;
    const now = this.controller?.getState?.()?.position, at = this._hostedAt;
    // Hosting began again meanwhile: that one's end brings Spark back.
    if (this._hostedFrom) { this._hostedFrom = from; return false; }
    if (!now || (at && Math.hypot(now.x - at.x, now.y - at.y) > 2)) return false;
    const { width, height } = this.footprint() || { width: 0, height: 0 };
    await this.controller.glideTo?.({ x: (from.x + width / 2) / (window.innerWidth || 1920), y: (from.y + height / 2) / (window.innerHeight || 1080), holdMs: 0 })?.catch?.(() => null);
    return true;
  }

  /** Really shows or hides the avatar. The controller's hide() only records the
   * state: the WebGL canvas keeps its last frame and the click region stays registered, so a
   * stepped-out avatar went on standing over the work (seen on a test laptop over an approval card). */
  _setVisible(visible) {
    this._wanted = Boolean(visible);
    this._showNow(this._wanted && !this._suspended());
  }

  /** A full-screen window covers this output (OsSystemOverlay): out of the way until it ends, unless called. */
  setCovered(covered) {
    if (Boolean(covered) === this._covered) return;
    this._covered = Boolean(covered);
    if (!this._covered) this._callers.delete("show");
    this._refreshVisible();
  }

  _suspended() { return this._covered && this._callers.size === 0; }

  _call(who, on) {
    if (on) this._callers.add(who); else this._callers.delete(who);
    this._refreshVisible();
  }

  _refreshVisible() {
    if (this._disposed || !this._enabledCached || !this.controller) return;
    const show = this._wanted && !this._suspended();
    if (show !== (this.controller.getState?.()?.visible !== false)) this._showNow(show);
  }

  _showNow(visible) {
    if (!this.controller) return;
    if (visible) {
      if (this._dom?.layer) this._dom.layer.style.display = "";
      this.controller.show();
      this._applyPosition?.(this.controller.getState?.()?.position);
    } else {
      this.controller.hide();
      this._hideBubble?.();
      clearAvatarRegion("avatar");
      clearAvatarRegion("avatar-bubble");
      if (this._dom?.layer) this._dom.layer.style.display = "none";
    }
  }

  async _handleAvatarControl(payload = {}) {
    const { requestId } = payload;
    let error;
    try { await this._runAvatarControl(payload); } catch (err) { error = err?.message || String(err); }
    // An awaited action (controlAvatar wait: true) is reported done once it has really finished.
    if (requestId) await this.rpc("AiAgentRpc.avatarActionDone", { requestId, ...(error ? { error } : {}) }).catch(() => null);
  }

  async _runAvatarControl({ action, text, voice, gesture, emotion, expression, value, name, x, y, side, durationMs, holdMs } = {}) {
    if (this._disposed) return;
    if (!this._enabledCached) {
      this._enabledCached = true;
      const currentModelId = (await this.rpc("OSConfigurationRpc.getSettings", { name: "ai" }).catch(() => ({})))?.avatar?.modelId;
      if (this._disposed) return;
      await this._applyEnabled(true, currentModelId);
    }
    if (this._disposed) return;
    if (action === "hide" || action === "goAway") { this._callers.delete("show"); return this._performAvatarControl({ action }); }
    if (action === "show" && this._covered) this._callers.add("show"); // asked for by name: stays until the full screen ends
    clearTimeout(this._actionTimer);
    this._actions++;
    this._call("action", true);
    try {
      await this._performAvatarControl({ action, text, voice, gesture, emotion, expression, value, name, x, y, side, durationMs, holdMs });
    } finally {
      if (--this._actions === 0 && !this._disposed) this._actionTimer = setTimeout(() => this._call("action", false), CALLED_LINGER_MS);
    }
  }

  async _performAvatarControl({ action, text, voice, gesture, emotion, expression, value, name, x, y, side, durationMs, holdMs }) {
    const resolvedGesture = gesture || name;
    const resolvedEmotion = emotion || name;
    const resolvedExpression = expression || name;

    switch (action) {
      case "speak":
        if (text) await this.controller?.speak({ text, voice });
        break;
      case "gesture":
        // Resolves when the gesture has played (looping idles never complete: capped at 8 s).
        if (resolvedGesture) await new Promise(resolve => {
          const cap = setTimeout(resolve, 8000);
          const done = () => { clearTimeout(cap); resolve(); };
          // point: toward side, or toward the target x from where the avatar stands (point_left/right: as named)
          const started = resolvedGesture === "point" ? this.controller?.pointAt({ side, x }, done) : this.controller?.playAnimation(resolvedGesture, done);
          if (!started) { clearTimeout(cap); resolve(); }
        });
        break;
      case "emotion":
        if (resolvedEmotion) this.controller?.applyEmotion(resolvedEmotion);
        break;
      case "expression":
        if (resolvedExpression) this.controller?.setExpression(resolvedExpression, value ?? 1.0);
        break;
      case "show":
        this._setVisible(true);
        break;
      case "hide":
        this._setVisible(false);
        break;
      case "goAway":
        this.controller?.goAway();
        break;
      case "moveTo":
        await this.controller?.glideTo({ x, y, durationMs, holdMs });
        break;
      default:
        this.log?.warn?.("AgentAvatarLayer: unknown avatar_control action", { operation: "avatar-control", action });
    }
  }

  async _applyEnabled(enabled, modelId = null) {
    if (this._disposed) return false;
    const epoch = ++this._enabledEpoch;
    if (enabled) {
      const { canvas, layer } = this._mountDom();
      layer.style.display = "";
      if (!this.controller) {
        this.controller = new AgentAvatarController({ canvas, rpc: this.rpc, log: this.log });
        this.controller.onPositionChange = (pos) => this._applyPosition(pos);
        this.controller.onPopOut = () => this._playPopOut();
        this.controller.onPopIn = () => this._playPopIn();
        this.controller.onSpeak = (text, voice) => this._speak(text, voice);
        this.controller.onCancelSpeech = () => this._cancelSpeech();
        this.controller.onShowBubble = (text) => this._showBubble(text);
        this.controller.onHideBubble = () => this._hideBubble();
      }
      const controller = this.controller;
      const ok = await controller.enable(modelId);
      if (this._disposed || epoch !== this._enabledEpoch) {
        if (this._disposed) controller.disable();
        return false;
      }
      if (ok) {
        this._playPopIn();
        this.controller.playAnimation("appear");
        this._bindPointerInteraction();
        this._wanted = true;
        this._refreshVisible();
      }
      // AgentTriggerOverlay's gesture/Say Hello buttons auto-enable the
      // avatar on demand (2026-08-27, live-confirmed: pressing them while
      // the avatar was off silently did nothing, since this.controller was
      // still null at that point) and wait for this event before actually
      // dispatching the action, instead of guessing a fixed delay for VRM
      // load to finish.
      window.dispatchEvent(new CustomEvent("ai-avatar-ready", { detail: { ok } }));
    } else {
      await this._playPopOut();
      if (this._disposed || epoch !== this._enabledEpoch) return false;
      this.controller?.disable();
      clearAvatarRegion("avatar");
      // disable() stops the render loop and releases GL resources, but a
      // WebGL canvas keeps showing whatever pixels it last painted -- it
      // does not blank itself. Without this the avatar would stay frozen
      // on screen forever after being "disabled" (confirmed live: toggling
      // Show Avatar off never actually hid it). Hide the whole layer div,
      // not just the canvas, so the (currently invisible/no-op) hit-region
      // plumbing has nothing left to accidentally cover either.
      if (this._dom?.layer) this._dom.layer.style.display = "none";
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._enabledEpoch++;
    clearTimeout(this._bubbleHideTimer);
    this._pointerCleanup?.(); this._pointerCleanup = null;
    if (this.socket && this._settingsChangedHandler) {
      this.socket.off("SETTINGS_CHANGED", this._settingsChangedHandler);
      this.socket.off("agent:settings-changed", this._settingsChangedHandler);
    }
    if (this.socket && this._avatarControlHandler) {
      this.socket.off("agent:avatar-control", this._avatarControlHandler);
    }
    if (this.socket && this._wakeActivateHandler) {
      this.socket.off("ai-avatar-wake-activate", this._wakeActivateHandler);
    }
    for (const [event, field] of [["ai-avatar-settings-changed", "_localSettingsHandler"], ["ai-avatar-set-theme", "_themeHandler"],
      ["ai-avatar-set-pattern", "_patternHandler"], ["ai-avatar-set-size", "_sizeHandler"], ["ai-avatar-play-gesture", "_gestureHandler"],
      ["ai-avatar-speak", "_speakHandler"], ["ai-avatar-set-expression", "_expressionHandler"], ["ai-avatar-set-emotion", "_emotionHandler"],
      ["ai-avatar-wake-activate", "_localWakeHandler"]]) {
      if (this[field]) window.removeEventListener(event, this[field]);
      this[field] = null;
    }
    this.controller?.disable();
    this.controller = null;
    clearAvatarRegion("avatar");
    clearAvatarRegion("avatar-bubble");
    clearTimeout(this._stepOutTimer);
    clearTimeout(this._actionTimer);
    for (const [event, field] of [[VOICE_PILL_EVENT, "_pillHandler"], ["agent:voice-level", "_voiceLevelHandler"], ["agentResponse", "_voiceResponseHandler"], ["voice_session_ended", "_voiceEndedHandler"], ["desktop-window-layout-changed", "_layoutHandler"], ["agent:tool-activity", "_toolActivityHandler"], ["agent:approval-request", "_approvalRequestHandler"], ["agent:turn-outcome", "_turnOutcomeHandler"]]) {
      if (this[field]) this.socket?.off?.(event, this[field]);
      this[field] = null;
    }
    this._dom?.layer?.remove();
    this._dom = null;
  }
}
