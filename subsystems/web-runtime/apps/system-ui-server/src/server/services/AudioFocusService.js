import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import crypto from "crypto";

export const FocusType = Object.freeze({
  PHONE: "PHONE",                     // Priority 4 (Human/Agent SIP call - can preempt local voice)
  ASSISTANT_VOICE: "ASSISTANT_VOICE", // Priority 3 (Assistant local voice session)
  AVATAR_VOICE: "AVATAR_VOICE",       // Priority 3 (Avatar local voice session)
  EXTERNAL_CAPTURE: "EXTERNAL_CAPTURE", // Priority 2 (Browser / foreign app mic capture)
  WAKE_WORD: "WAKE_WORD",             // Priority 1 (Background keyword spotter)
});

export const FOCUS_PRIORITY = Object.freeze({
  [FocusType.PHONE]: 4,
  [FocusType.ASSISTANT_VOICE]: 3,
  [FocusType.AVATAR_VOICE]: 3,
  [FocusType.EXTERNAL_CAPTURE]: 2,
  [FocusType.WAKE_WORD]: 1,
});

// A call the Assistant owns (it talks; the person's mic is not on the line, design §3.4 / §5.3)
// does not block the person's own voice session: they can say "Hey AppMage, take over the call"
// (design defect 11). Such a voice session runs beside the call's focus, in `sideFocus`.
export const ASSISTANT_OWNED_MEDIA = Object.freeze(["agent", "monitor"]);
export const SESSION_LOCKED = "SESSION_LOCKED";
const VOICE_TYPES = new Set([FocusType.ASSISTANT_VOICE, FocusType.AVATAR_VOICE]);

/**
 * Authoritative coordinator for mutually exclusive audio communication,
 * microphone capture, and wake-word listening activities in AppMageOS.
 */
export default class AudioFocusService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.activeFocus = null;
    this.sideFocus = null; // a voice session beside an Assistant-owned call
    this.inhibitors = new Set();
    this.preemptionHandlers = new Map();
    this.unlockWaiters = [];
  }

  async initialize() {
    // Locked until the lock says otherwise: the Assistant never listens behind a lock nobody could read.
    this.setSessionLocked(null);
    try {
      const windows = await this.appServer.getService("DesktopWindowService");
      this._offLock = windows.onSessionLock((locked) => this.setSessionLocked(locked));
    } catch (error) {
      this.log.error("AudioFocusService: nothing tells about the screen lock; the Assistant's voice stays off", { error: error?.message });
    }
  }

  isSessionLocked() { return this.inhibitors.has("locked"); }

  /**
   * The screen lock (DesktopWindowService.onSessionLock): only a clear false unlocks. Locking ends the Assistant's
   * own voice session; a call with people keeps its focus.
   */
  setSessionLocked(locked) {
    if (locked === false) {
      if (!this.isSessionLocked()) return;
      this.removeInhibitor("locked");
      for (const waiting of this.unlockWaiters.splice(0)) waiting();
      return;
    }
    if (this.isSessionLocked()) return;
    this.addInhibitor("locked");
    if (this.sideFocus) this._preemptSideFocus(SESSION_LOCKED);
    if (VOICE_TYPES.has(this.activeFocus?.focusType)) this._preemptActiveFocus(SESSION_LOCKED);
  }

  /** Runs `then` once, at the next unlocking (now when the screen is not locked). */
  whenUnlocked(then) {
    if (this.isSessionLocked()) this.unlockWaiters.push(then); else then();
  }

  /**
   * Evaluates whether wake activation for the given target is permitted
   * before starting any UI launch or voice session.
   *
   * @param {"assistant"|"avatar"} target
   * @param {{ activationId?: string, generation?: number }} options
   * @returns {{ allowed: boolean, reason?: string, isDuplicate?: boolean }}
   */
  requestActivation(target, { activationId, generation } = {}) {
    if (this.inhibitors.has("locked")) {
      return { allowed: false, reason: "SESSION_LOCKED" };
    }
    if (this.inhibitors.has("suspending")) {
      return { allowed: false, reason: "SYSTEM_SUSPENDING" };
    }
    if (this.activeFocus) {
      if (this.activeFocus.focusType === FocusType.PHONE) {
        if (!this._assistantOwnsCall()) return { allowed: false, reason: "PHONE_CALL_ACTIVE" };
        if (!this.sideFocus) return { allowed: true, besideCall: this.activeFocus.ownerId };
        if (activationId && this.sideFocus.metadata?.activationId === activationId) return { allowed: true, isDuplicate: true };
        return { allowed: false, reason: "VOICE_SESSION_ACTIVE" };
      }
      if (activationId && this.activeFocus.metadata?.activationId === activationId) {
        return { allowed: true, isDuplicate: true };
      }
      if (this.activeFocus.focusType === FocusType.ASSISTANT_VOICE || this.activeFocus.focusType === FocusType.AVATAR_VOICE) {
        return { allowed: false, reason: "VOICE_SESSION_ACTIVE" };
      }
      if (this.activeFocus.focusType === FocusType.EXTERNAL_CAPTURE) {
        return { allowed: false, reason: "EXTERNAL_CAPTURE_ACTIVE" };
      }
    }
    return { allowed: true };
  }

  /**
   * Acquires audio focus for an owner and focus type.
   *
   * @param {string} ownerId Unique owner identifier (e.g. callId, threadId, "assistant", "avatar")
   * @param {string} focusType One of FocusType
   * @param {Object} metadata Optional metadata (e.g. activationId)
   * @param {Function} onPreempted Callback if this focus is preempted by a higher-priority owner
   * @returns {{ success: boolean, focusId?: string, reason?: string, isExisting?: boolean }}
   */
  acquire(ownerId, focusType, metadata = {}, onPreempted = null) {
    if (!FocusType[focusType]) {
      throw new Error(`Invalid audio focus type: ${focusType}`);
    }

    const priority = FOCUS_PRIORITY[focusType] || 0;
    if (VOICE_TYPES.has(focusType) && this.isSessionLocked()) return { success: false, reason: SESSION_LOCKED };

    // The person's voice beside a call the Assistant owns (and the call the voice session placed
    // keeps that session instead of ending it).
    if (VOICE_TYPES.has(focusType) && this.activeFocus?.focusType === FocusType.PHONE && this._assistantOwnsCall()) {
      if (this.sideFocus && this.sideFocus.ownerId !== ownerId) return { success: false, reason: "AUDIO_FOCUS_BUSY" };
      if (this.sideFocus) { this.sideFocus.metadata = { ...this.sideFocus.metadata, ...metadata }; return { success: true, focusId: this.sideFocus.focusId, isExisting: true }; }
      return this._grantSide(ownerId, focusType, priority, metadata, onPreempted);
    }
    if (focusType === FocusType.PHONE && this.activeFocus && VOICE_TYPES.has(this.activeFocus.focusType) && ASSISTANT_OWNED_MEDIA.includes(metadata.mediaOwner)) {
      this.sideFocus = this.activeFocus;
      this.activeFocus = null;
    }

    // Idempotency check: if the exact same owner already holds this focus
    if (this.activeFocus && this.activeFocus.ownerId === ownerId && this.activeFocus.focusType === focusType) {
      if (metadata.activationId && this.activeFocus.metadata?.activationId === metadata.activationId) {
        return { success: true, focusId: this.activeFocus.focusId, isExisting: true };
      }
      // Update metadata and return existing
      this.activeFocus.metadata = { ...this.activeFocus.metadata, ...metadata };
      return { success: true, focusId: this.activeFocus.focusId, isExisting: true };
    }

    // Check if current active focus blocks this acquisition
    if (this.activeFocus) {
      const activePriority = FOCUS_PRIORITY[this.activeFocus.focusType] || 0;

      // Phone calls have preemption rights over local voice and wake-word
      if (focusType === FocusType.PHONE && activePriority < priority) {
        this.log.info(`AudioFocusService: Preempting ${this.activeFocus.focusType} (${this.activeFocus.ownerId}) for PHONE focus (${ownerId})`);
        this._preemptActiveFocus("PREEMPTED_BY_PHONE");
      } else if (activePriority >= priority) {
        // Equal or higher priority active owner blocks acquisition
        const reason = this.activeFocus.focusType === FocusType.PHONE ? "PHONE_CALL_ACTIVE" : "AUDIO_FOCUS_BUSY";
        this.log.warn(`AudioFocusService: Focus request ${focusType} (${ownerId}) rejected; ${this.activeFocus.focusType} is active (${this.activeFocus.ownerId})`);
        return { success: false, reason };
      } else {
        // Lower priority active focus (e.g. WakeWord or ExternalCapture) is displaced
        this.log.info(`AudioFocusService: Displacing ${this.activeFocus.focusType} for ${focusType}`);
        this._preemptActiveFocus("DISPLACED_BY_HIGHER_PRIORITY");
      }
    }

    const focusId = `focus-${crypto.randomUUID()}`;
    this.activeFocus = {
      focusId,
      ownerId,
      focusType,
      priority,
      metadata: { ...metadata },
      acquiredAt: Date.now(),
    };

    if (typeof onPreempted === "function") {
      this.preemptionHandlers.set(focusId, onPreempted);
    }

    this._broadcastStateChange("acquired");
    return { success: true, focusId };
  }

  /**
   * Releases an acquired audio focus.
   *
   * @param {string} focusIdOrOwnerId
   * @param {string} [focusType]
   * @returns {boolean}
   */
  release(focusIdOrOwnerId, focusType = null) {
    const side = this.sideFocus;
    if (side && (side.focusId === focusIdOrOwnerId || (side.ownerId === focusIdOrOwnerId && (!focusType || side.focusType === focusType)))) {
      this.sideFocus = null;
      this.preemptionHandlers.delete(side.focusId);
      this.log.info(`AudioFocusService: Released focus ${side.focusType} by ${side.ownerId} (beside a call)`);
      this._broadcastStateChange("released");
      return true;
    }
    if (!this.activeFocus) return false;

    const matchesId = this.activeFocus.focusId === focusIdOrOwnerId;
    const matchesOwner = this.activeFocus.ownerId === focusIdOrOwnerId && (!focusType || this.activeFocus.focusType === focusType);

    if (matchesId || matchesOwner) {
      const released = this.activeFocus;
      this.preemptionHandlers.delete(released.focusId);
      this.activeFocus = null;
      // The call ended: the voice session beside it carries on as the active focus.
      if (released.focusType === FocusType.PHONE && this.sideFocus) {
        this.activeFocus = this.sideFocus;
        this.sideFocus = null;
      }
      this.log.info(`AudioFocusService: Released focus ${released.focusType} by ${released.ownerId}`);
      this._broadcastStateChange("released");
      return true;
    }
    return false;
  }

  /**
   * Who owns a call's media now (VoipService: the Assistant took it, or the person took it back).
   * When the person takes the call, their mic is on the line again, so a voice session beside it
   * ends.
   */
  setPhoneOwner(callId, mediaOwner) {
    const focus = this.activeFocus;
    if (!focus || focus.focusType !== FocusType.PHONE || focus.ownerId !== callId) return false;
    focus.metadata = { ...focus.metadata, mediaOwner };
    if (!this._assistantOwnsCall() && this.sideFocus) this._preemptSideFocus("PHONE_TAKEN_BY_PERSON");
    this._broadcastStateChange("phone-owner-changed");
    return true;
  }

  _assistantOwnsCall() {
    const focus = this.activeFocus;
    return focus?.focusType === FocusType.PHONE && ASSISTANT_OWNED_MEDIA.includes(focus.metadata?.mediaOwner);
  }

  _grantSide(ownerId, focusType, priority, metadata, onPreempted) {
    const focusId = `focus-${crypto.randomUUID()}`;
    this.sideFocus = { focusId, ownerId, focusType, priority, metadata: { ...metadata }, acquiredAt: Date.now() };
    if (typeof onPreempted === "function") this.preemptionHandlers.set(focusId, onPreempted);
    this.log.info(`AudioFocusService: ${focusType} (${ownerId}) granted beside the Assistant's call ${this.activeFocus.ownerId}`);
    this._broadcastStateChange("acquired");
    return { success: true, focusId, besideCall: this.activeFocus.ownerId };
  }

  _preemptSideFocus(reason) {
    const focus = this.sideFocus;
    if (!focus) return;
    this.sideFocus = null;
    const handler = this.preemptionHandlers.get(focus.focusId);
    this.preemptionHandlers.delete(focus.focusId);
    if (typeof handler === "function") {
      try { handler(reason); } catch (err) { this.log.error(`AudioFocusService: Error in preemption handler for ${focus.focusId}:`, err); }
    }
  }

  /**
   * Preempts the currently active focus and triggers its preemption callback.
   * @private
   */
  _preemptActiveFocus(reason) {
    if (!this.activeFocus) return;
    const focus = this.activeFocus;
    const handler = this.preemptionHandlers.get(focus.focusId);
    this.preemptionHandlers.delete(focus.focusId);
    this.activeFocus = null;

    if (typeof handler === "function") {
      try {
        handler(reason);
      } catch (err) {
        this.log.error(`AudioFocusService: Error in preemption handler for ${focus.focusId}:`, err);
      }
    }
  }

  /**
   * Adds an environmental or lifecycle inhibitor to wake-word listening.
   * @param {string} reason
   */
  addInhibitor(reason) {
    if (!reason) return;
    if (!this.inhibitors.has(reason)) {
      this.inhibitors.add(reason);
      this.log.info(`AudioFocusService: Added inhibitor '${reason}'. Total active: ${this.inhibitors.size}`);
      this._broadcastStateChange("inhibitor-added");
    }
  }

  /**
   * Removes an environmental or lifecycle inhibitor.
   * @param {string} reason
   */
  removeInhibitor(reason) {
    if (this.inhibitors.delete(reason)) {
      this.log.info(`AudioFocusService: Removed inhibitor '${reason}'. Total active: ${this.inhibitors.size}`);
      this._broadcastStateChange("inhibitor-removed");
    }
  }

  getInhibitors() {
    return Array.from(this.inhibitors);
  }

  hasInhibitors() {
    return this.inhibitors.size > 0;
  }

  isWakeWordAllowed() {
    if (this.inhibitors.size > 0 || this.sideFocus) return false;
    return !this.activeFocus || this._assistantOwnsCall();
  }

  getCurrentFocus() {
    return this.activeFocus ? { ...this.activeFocus } : null;
  }

  getState() {
    return {
      activeFocus: this.getCurrentFocus(),
      besideCall: this.sideFocus ? { ...this.sideFocus } : null,
      inhibitors: this.getInhibitors(),
      wakeWordAllowed: this.isWakeWordAllowed(),
    };
  }

  _broadcastStateChange(trigger) {
    const state = this.getState();
    if (this.appServer?.io) {
      this.appServer.io.emit("audio-focus:changed", { trigger, ...state });
    }
    const localBus = this.appServer?.getEventManager?.()?.local;
    if (localBus) {
      localBus.emit("audio-focus:changed", { trigger, ...state });
    }
  }

  async onServerStop() {
    this._offLock?.();
    this._preemptSideFocus("SERVER_STOPPING");
    if (this.activeFocus) {
      this._preemptActiveFocus("SERVER_STOPPING");
    }
    this.inhibitors.clear();
    this.preemptionHandlers.clear();
  }
}
