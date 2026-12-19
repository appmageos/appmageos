import { describe, expect, test } from "bun:test";
import AudioFocusService, { FocusType } from "../src/server/services/AudioFocusService.js";

function createMockAppServer() {
  const events = [];
  return {
    io: {
      emit(event, payload) {
        events.push({ transport: "io", event, payload });
      },
    },
    getEventManager() {
      return {
        local: {
          emit(event, payload) {
            events.push({ transport: "local", event, payload });
          },
        },
      };
    },
    events,
  };
}

describe("AudioFocusService", () => {
  test("initial state permits wake-word listening with zero active focus and inhibitors", () => {
    const appServer = createMockAppServer();
    const service = new AudioFocusService(appServer);

    const state = service.getState();
    expect(state.activeFocus).toBeNull();
    expect(state.inhibitors).toEqual([]);
    expect(state.wakeWordAllowed).toBe(true);
    expect(service.isWakeWordAllowed()).toBe(true);
  });

  test("multiple inhibitors are tracked independently and resume only when all clear", () => {
    const appServer = createMockAppServer();
    const service = new AudioFocusService(appServer);

    service.addInhibitor("locked");
    service.addInhibitor("phone-call");
    service.addInhibitor("configured-disabled");

    expect(service.getInhibitors().sort()).toEqual(["configured-disabled", "locked", "phone-call"]);
    expect(service.isWakeWordAllowed()).toBe(false);

    // Remove one inhibitor
    service.removeInhibitor("phone-call");
    expect(service.isWakeWordAllowed()).toBe(false);
    expect(service.getInhibitors().sort()).toEqual(["configured-disabled", "locked"]);

    // Remove remaining
    service.removeInhibitor("locked");
    service.removeInhibitor("configured-disabled");
    expect(service.isWakeWordAllowed()).toBe(true);
    expect(service.getInhibitors()).toEqual([]);
  });

  test("requestActivation gate rejects activation when locked, suspending, or phone active", () => {
    const appServer = createMockAppServer();
    const service = new AudioFocusService(appServer);

    // 1. Clean state
    expect(service.requestActivation("assistant", { activationId: "act-1" })).toEqual({ allowed: true });

    // 2. Locked inhibitor
    service.addInhibitor("locked");
    expect(service.requestActivation("assistant", { activationId: "act-1" })).toEqual({
      allowed: false,
      reason: "SESSION_LOCKED",
    });
    service.removeInhibitor("locked");

    // 3. Phone call active
    service.acquire("call-123", FocusType.PHONE);
    expect(service.requestActivation("assistant", { activationId: "act-1" })).toEqual({
      allowed: false,
      reason: "PHONE_CALL_ACTIVE",
    });
    service.release("call-123", FocusType.PHONE);

    // 4. Voice session active
    service.acquire("assistant", FocusType.ASSISTANT_VOICE, { activationId: "act-1" });
    // Same activationId is permitted as duplicate
    expect(service.requestActivation("assistant", { activationId: "act-1" })).toEqual({
      allowed: true,
      isDuplicate: true,
    });
    // Different activationId is rejected
    expect(service.requestActivation("avatar", { activationId: "act-2" })).toEqual({
      allowed: false,
      reason: "VOICE_SESSION_ACTIVE",
    });
  });

  test("phone focus preempts active Assistant voice and triggers preemption callback", () => {
    const appServer = createMockAppServer();
    const service = new AudioFocusService(appServer);

    let assistantPreempted = false;
    let preemptReason = null;

    const assistantAcquisition = service.acquire(
      "assistant",
      FocusType.ASSISTANT_VOICE,
      { activationId: "act-voice-1" },
      (reason) => {
        assistantPreempted = true;
        preemptReason = reason;
      }
    );

    expect(assistantAcquisition.success).toBe(true);
    expect(service.getCurrentFocus()?.focusType).toBe(FocusType.ASSISTANT_VOICE);
    expect(service.isWakeWordAllowed()).toBe(false);

    // Answering / dialing SIP phone call
    const phoneAcquisition = service.acquire("sip-call-42", FocusType.PHONE, { mediaOwner: "human" });
    expect(phoneAcquisition.success).toBe(true);

    // Assistant must be preempted
    expect(assistantPreempted).toBe(true);
    expect(preemptReason).toBe("PREEMPTED_BY_PHONE");
    expect(service.getCurrentFocus()?.focusType).toBe(FocusType.PHONE);
    expect(service.getCurrentFocus()?.ownerId).toBe("sip-call-42");

    // Releasing phone call restores clean state
    service.release("sip-call-42", FocusType.PHONE);
    expect(service.getCurrentFocus()).toBeNull();
    expect(service.isWakeWordAllowed()).toBe(true);
  });

  test("equal priority voice sessions do not preempt each other", () => {
    const appServer = createMockAppServer();
    const service = new AudioFocusService(appServer);

    const assistantAcq = service.acquire("assistant", FocusType.ASSISTANT_VOICE);
    expect(assistantAcq.success).toBe(true);

    // Avatar attempts to acquire voice focus while Assistant is active
    const avatarAcq = service.acquire("avatar", FocusType.AVATAR_VOICE);
    expect(avatarAcq.success).toBe(false);
    expect(avatarAcq.reason).toBe("AUDIO_FOCUS_BUSY");

    // Assistant remains active
    expect(service.getCurrentFocus()?.ownerId).toBe("assistant");

    // Idempotent re-acquisition by Assistant succeeds
    const assistantRetry = service.acquire("assistant", FocusType.ASSISTANT_VOICE);
    expect(assistantRetry.success).toBe(true);
    expect(assistantRetry.isExisting).toBe(true);
  });
});

// Assistant phone calls, design defect 11: while the Assistant owns a call (the
// person's mic is not on the line), "Hey AppMage, take over the call" must work; during the
// person's own call it stays refused.
describe("AudioFocusService beside a call the Assistant owns", () => {
  test("voice activation is allowed during an Assistant-owned call and refused during a human call", () => {
    const service = new AudioFocusService(createMockAppServer());
    service.acquire("call-1", FocusType.PHONE, { mediaOwner: "agent" });
    expect(service.requestActivation("assistant").allowed).toBe(true);
    expect(service.isWakeWordAllowed()).toBe(true);
    const voice = service.acquire("assistant", FocusType.ASSISTANT_VOICE, {});
    expect(voice.success).toBe(true);
    expect(service.getCurrentFocus().focusType).toBe(FocusType.PHONE);
    expect(service.requestActivation("assistant").reason).toBe("VOICE_SESSION_ACTIVE");

    const human = new AudioFocusService(createMockAppServer());
    human.acquire("call-2", FocusType.PHONE, { mediaOwner: "human" });
    expect(human.requestActivation("assistant")).toEqual({ allowed: false, reason: "PHONE_CALL_ACTIVE" });
    expect(human.acquire("assistant", FocusType.ASSISTANT_VOICE, {}).success).toBe(false);
  });

  test("the person taking the call back ends the voice session beside it; the call ending keeps it", () => {
    const service = new AudioFocusService(createMockAppServer());
    service.acquire("call-1", FocusType.PHONE, { mediaOwner: "agent" });
    let preempted = null;
    service.acquire("assistant", FocusType.ASSISTANT_VOICE, {}, (reason) => { preempted = reason; });
    service.setPhoneOwner("call-1", "human");
    expect(preempted).toBe("PHONE_TAKEN_BY_PERSON");
    expect(service.requestActivation("assistant").reason).toBe("PHONE_CALL_ACTIVE");

    const other = new AudioFocusService(createMockAppServer());
    other.acquire("call-1", FocusType.PHONE, { mediaOwner: "agent" });
    other.acquire("assistant", FocusType.ASSISTANT_VOICE, {});
    other.release("call-1", "PHONE");
    expect(other.getCurrentFocus().ownerId).toBe("assistant");
    expect(other.release("assistant", FocusType.ASSISTANT_VOICE)).toBe(true);
    expect(other.getCurrentFocus()).toBeNull();
  });

  test("the voice session that placed the Assistant's call keeps running", () => {
    const service = new AudioFocusService(createMockAppServer());
    let preempted = null;
    service.acquire("assistant", FocusType.ASSISTANT_VOICE, {}, (reason) => { preempted = reason; });
    service.acquire("call-1", FocusType.PHONE, { mediaOwner: "agent" });
    expect(preempted).toBeNull();
    expect(service.getState().besideCall.ownerId).toBe("assistant");
  });
});
