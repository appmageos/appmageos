// AssistantReadiness (first-run-experience-and-connectivity.md §3): can the Assistant
// answer right now, and if not, why and what the person can do. One state, computed here from the
// connectivity signal (PlatformCapabilityService.getConnectivity, §2), the AppMage Account
// (AppMage Cloud's backend and its health) and the configured backends, pushed to every client on
// change ("assistant-readiness-changed"). The chat window's setup card, the composer, the voice
// pill, the wake word (before the chime), background agents and Settings read it.
//
//   { chat, voice, reason, action, message, voiceMessage, voiceAction, voiceMessageKey, captivePortalUrl, connectivity, at }
//
// voiceMessage / voiceAction: why voice can't start and what to do (null when it can). The wake
// word (before the chime), the voice pill and the Assistant window's voice button show these.
// voiceMessageKey: the pre-recorded clip that says it (ai/systemSentences.js); the same as
// voiceMessage except when the shown sentence has a time in it (the allowance used up).
// Voice comes only from AppMage Cloud, own Deepgram, or on-device when picked (ai/voicePolicy.js).
//
// reason: ready | offline | captive-portal | portal-unreachable | needs-account | local-only
// `unknown` connectivity is never offline.

import { AI_CAPABILITIES } from "./AICapabilities.js";
import { SENTENCES } from "./providerFailure.js";
import { allowanceTextFor, normalizeWindow } from "./aiAllowance.js";
import { VOICE_SENTENCES, allowanceClipKey } from "./systemSentences.js";
import { voiceBackends, localVoicePicked } from "./voicePolicy.js";

export { VOICE_SENTENCES };

export const READINESS_EVENT = "assistant-readiness-changed";
/**
 * While the AppMage Account sign-in is under way (the browser page is open, or the answer is being
 * exchanged) and nothing else can answer yet: this, not "needs your account" or an error
 *. `connecting: true` in the readiness; voice waits for the next readiness.
 */
export const CONNECTING_ACCOUNT = "Connecting your AppMage Account…";
export const CONNECTIVITY_EVENT = "connectivity-changed";
export const READINESS_REASONS = Object.freeze(["ready", "offline", "captive-portal", "portal-unreachable", "needs-account", "local-only"]);

/** What the person can do for each reason (clients map it to a button). */
export const READINESS_ACTIONS = Object.freeze({
  ready: null,
  offline: "network-settings",
  "captive-portal": "network-sign-in",
  "portal-unreachable": "retry",
  "needs-account": "account-sign-in",
  "local-only": null,
});

const APPMAGE_CLOUD = "appmage-cloud";
const isLocal = (b) => b?.type === "local";
const canChat = (b) => (b?.capabilities || []).includes(AI_CAPABILITIES.CHAT);
// An account out of credit still answers the turn (with the reason): it counts as usable.
const usable = (b) => b?.health === "healthy" || (b?.health === "unavailable" && Boolean(b.unavailableReason));
const canVoice = (list) => {
  const caps = new Set(list.flatMap((b) => b.capabilities || []));
  return caps.has(AI_CAPABILITIES.VOICE_REALTIME) || (caps.has(AI_CAPABILITIES.STT_REALTIME) && caps.has(AI_CAPABILITIES.TTS_STREAMING));
};

/** The connectivity state, defensively: anything missing or malformed is `unknown`. */
export function normalizeConnectivity(value) {
  const state = ["available", "degraded", "blocked", "unavailable", "unknown"].includes(value?.state) ? value.state : "unknown";
  return { state, captivePortalUrl: typeof value?.captivePortalUrl === "string" ? value.captivePortalUrl : null, generation: Number.isFinite(value?.generation) ? value.generation : null };
}

/**
 * The readiness from what is known now. Pure: no I/O.
 * @param {{ connectivity?: object|null, backends?: object[] }} input backends from AIBackendManager.listBackends({})
 */
export function computeAssistantReadiness({ connectivity = null, backends = [], localVoice = false, accountPending = false } = {}) {
  const net = normalizeConnectivity(connectivity);
  const all = Array.isArray(backends) ? backends : [];
  const cloud = all.filter((b) => !isLocal(b) && canChat(b));
  const local = all.filter((b) => isLocal(b) && b.health === "healthy");
  const localChat = local.some(canChat);
  const appMage = cloud.find((b) => b.providerId === APPMAGE_CLOUD) || null;

  let reason;
  let serving; // the backends that can answer for this reason
  if (cloud.length === 0) {
    // Signing in needs the internet: while offline or behind a network sign-in page, that comes first.
    reason = localChat ? "local-only"
      : net.state === "unavailable" ? "offline"
      : net.state === "blocked" ? "captive-portal"
      : "needs-account";
    serving = local;
  } else if (net.state === "unavailable" || net.state === "blocked") {
    reason = localChat ? "local-only" : net.state === "blocked" ? "captive-portal" : "offline";
    serving = local;
  } else if (!cloud.some(usable)) {
    reason = localChat ? "local-only" : "portal-unreachable";
    serving = local;
  } else {
    reason = "ready";
    serving = [...all.filter((b) => !isLocal(b) && usable(b)), ...local];
  }
  const chat = reason === "ready" || reason === "local-only";
  const voice = chat && canVoice(voiceBackends(serving, { localPicked: localVoice }));
  const message = reason === "offline" ? SENTENCES.offline
    : reason === "captive-portal" ? SENTENCES.captivePortal
    : reason === "portal-unreachable" ? (appMage ? SENTENCES.portalUnreachable : SENTENCES.providerUnreachable)
    : reason === "needs-account" ? SENTENCES.needsAccount
    : null;
  // On the on-device model only because nothing else is set up: signing in is still the way up.
  const action = reason === "local-only" && cloud.length === 0 ? "account-sign-in" : READINESS_ACTIONS[reason];
  // Signing in to the AppMage Account right now, with nothing that answers yet: say so, with no
  // sign-in button and no error (the account-changed event recomputes this when it ends).
  const connecting = Boolean(accountPending) && reason === "needs-account";
  const { voiceMessage, voiceAction } = connecting ? { voiceMessage: CONNECTING_ACCOUNT, voiceAction: null }
    : voiceNotice({ voice, reason, message, action, signedIn: Boolean(appMage), cloudConfigured: cloud.length > 0, net: net.state });
  return {
    chat,
    voice,
    reason,
    action: connecting ? null : action,
    message: connecting ? CONNECTING_ACCOUNT : message,
    voiceMessage,
    voiceAction,
    voiceMessageKey: voiceMessage,
    connecting,
    captivePortalUrl: reason === "captive-portal" ? net.captivePortalUrl : null,
    connectivity: net.state,
  };
}

/**
 * Why voice can't start, and the one thing to do (first-run spec §3): not signed in says voice
 * needs the AppMage Account or one's own Deepgram account; offline, a network sign-in or AppMage Cloud unreachable say their own
 * sentence; chat on an AI account of one's own whose provider has no voice says so. Null when voice works.
 */
function voiceNotice({ voice, reason, message, action, signedIn = false, cloudConfigured = false, net = "unknown" }) {
  if (voice) return { voiceMessage: null, voiceAction: null };
  if (reason === "needs-account") return { voiceMessage: VOICE_SENTENCES.needsAccount, voiceAction: "account-sign-in" };
  if (reason === "local-only") {
    if (!cloudConfigured) return { voiceMessage: VOICE_SENTENCES.localOnly, voiceAction: "account-sign-in" };
    // An account is set up but can't be reached: the network (or the service) is the problem.
    if (net === "unavailable") return { voiceMessage: SENTENCES.offline, voiceAction: READINESS_ACTIONS.offline };
    if (net === "blocked") return { voiceMessage: SENTENCES.captivePortal, voiceAction: READINESS_ACTIONS["captive-portal"] };
    return { voiceMessage: signedIn ? SENTENCES.portalUnreachable : SENTENCES.providerUnreachable, voiceAction: "retry" };
  }
  if (reason === "ready") {
    // Signed in, yet no voice: AppMage Cloud is not serving voice right now (nothing to sign in to).
    // An AI account of one's own that isn't Deepgram: voice needs a Deepgram account.
    return signedIn ? { voiceMessage: VOICE_SENTENCES.cloudNoVoice, voiceAction: null } : { voiceMessage: VOICE_SENTENCES.needsDeepgram, voiceAction: "account-sign-in" };
  }
  return { voiceMessage: message, voiceAction: action };
}

const RECHECK_MIN_MS = 30_000;
const VOICE_ALLOWANCE_RETRY_MS = 15 * 60_000;
const RECHECK_MAX_MS = 5 * 60_000;

const sameReadiness = (a, b) => Boolean(a && b) && a.chat === b.chat && a.voice === b.voice && a.reason === b.reason
  && a.action === b.action && a.message === b.message && a.captivePortalUrl === b.captivePortalUrl
  && a.voiceMessage === b.voiceMessage && a.voiceAction === b.voiceAction && a.voiceMessageKey === b.voiceMessageKey
  && a.connecting === b.connecting;

/**
 * Keeps the current readiness for one session server and pushes it to clients when it changes.
 * Recomputed on connectivity, AppMage Account and Online Accounts changes, and after a turn (a
 * failed or recovered call changes AppMage Cloud's health). One computation at a time.
 */
export class AssistantReadinessTracker {
  /** @param {{ appServer?: any, listBackends: () => Promise<object[]>, connectivity?: () => Promise<object|null>, log?: any }} deps */
  constructor({ appServer = null, listBackends, connectivity = null, settings = null, accountPending = null, log = null } = {}) {
    this.appServer = appServer;
    // The Assistant settings (is on-device voice the person's pick? ai/voicePolicy.js).
    this.readSettings = settings || (async () => {
      const agent = await Promise.resolve(appServer?.getService?.("AIAgentService")).catch(() => null);
      return agent?.settingsStore?.read ? agent.settingsStore.read() : null;
    });
    this.listBackends = listBackends;
    // Is an AppMage Account sign-in under way (AppMageAccountService.signInPending)? A state, no request.
    this.readAccountPending = accountPending || (async () => {
      const accounts = await Promise.resolve(appServer?.getService?.("AppMageAccountService")).catch(() => null);
      return accounts?.signInPending?.() === true;
    });
    this.readConnectivity = connectivity || (() => defaultConnectivity(appServer));
    this.log = log;
    this.current = null;
    this._inflight = null;
    this._again = false;
    this._handlers = null;
    this._recheck = null;
    this._recheckMs = RECHECK_MIN_MS;
    this.voiceAllowance = null; // { window, resetsAt, until } while AppMage Cloud refuses voice
    this._voiceAllowanceTimer = null;
  }

  /**
   * AppMage Cloud refused listening or speech because the allowance is used up: until it opens
   * again (its reset time; 15 minutes when unknown, then voice is tried again) readiness says
   * voice is unavailable, with when it's back, so the wake word shows that instead of chiming.
   */
  noteVoiceAllowance(refusal, { now = Date.now() } = {}) {
    if (!refusal) return this.refresh();
    const resetsAt = Number.isFinite(Date.parse(refusal.resetsAt || "")) && Date.parse(refusal.resetsAt) > now ? new Date(Date.parse(refusal.resetsAt)).toISOString() : null;
    const until = resetsAt ? Date.parse(resetsAt) : now + VOICE_ALLOWANCE_RETRY_MS;
    this.voiceAllowance = { window: normalizeWindow(refusal.window) || null, resetsAt, until };
    clearTimeout(this._voiceAllowanceTimer);
    this._voiceAllowanceTimer = setTimeout(() => { this.voiceAllowance = null; this._voiceAllowanceTimer = null; this.refresh().catch(() => {}); }, Math.min(until - now, 2 ** 31 - 1));
    this._voiceAllowanceTimer.unref?.();
    return this.refresh();
  }

  /** The last computed readiness, computing it first when there is none. */
  async get() {
    return this.current || this.refresh();
  }

  /** Recompute now (coalesced: callers during a computation share the next result). */
  refresh() {
    if (this._inflight) {
      this._again = true;
      return this._inflight;
    }
    this._inflight = (async () => {
      let next;
      do {
        this._again = false;
        next = await this._compute();
      } while (this._again);
      return next;
    })().finally(() => { this._inflight = null; });
    return this._inflight;
  }

  async _compute() {
    const [connectivity, backends] = await Promise.all([
      Promise.resolve().then(this.readConnectivity).catch(() => null),
      Promise.resolve().then(this.listBackends).catch((error) => {
        this.log?.warn?.("AssistantReadiness: backends not read", { error: error?.message });
        return [];
      }),
    ]);
    const settings = await Promise.resolve().then(this.readSettings).catch(() => null);
    const accountPending = await Promise.resolve().then(this.readAccountPending).catch(() => false);
    const next = { ...computeAssistantReadiness({ connectivity, backends, localVoice: localVoicePicked(settings, backends), accountPending }), at: Date.now() };
    const used = this.voiceAllowance && this.voiceAllowance.until > Date.now() ? this.voiceAllowance : null;
    if (used && next.voice) {
      // Voice is used up (chat may still work): the voice sentence says which window and when.
      next.voice = false;
      next.voiceMessage = (await allowanceTextFor(this.appServer, used).catch(() => null)) || SENTENCES.generic;
      next.voiceAction = null;
      next.voiceMessageKey = allowanceClipKey(used);
    }
    const changed = !sameReadiness(this.current, next);
    this.current = next;
    // Signed in, but the account offers no chat model right now (its plan was being changed on the
    // portal, seen on a test VM 2026-12-18): no event says it is back, so it is asked again too.
    const noChatModel = next.reason !== "ready" && backends.some((b) => b.providerId === APPMAGE_CLOUD && !canChat(b));
    this._scheduleRecheck(next, noChatModel);
    if (changed) {
      this.log?.info?.("Assistant readiness", { reason: next.reason, chat: next.chat, voice: next.voice, connecting: next.connecting, connectivity: next.connectivity });
      // events: assistant-readiness-changed
      this.appServer?.io?.emit?.(READINESS_EVENT, next);
    }
    return next;
  }

  /**
   * AppMage Cloud unreachable while the network is up: asked again with back-off (30 s up to
   * 5 min), since no event says the portal is back. Offline waits for connectivity-changed
   * instead (spec §2: pause, don't retry, while offline).
   */
  _scheduleRecheck(readiness, noChatModel = false) {
    if (readiness.reason !== "portal-unreachable" && !noChatModel) {
      clearTimeout(this._recheck);
      this._recheck = null;
      this._recheckMs = RECHECK_MIN_MS;
      return;
    }
    if (this._recheck || !this._handlers) return;
    const wait = this._recheckMs;
    this._recheckMs = Math.min(this._recheckMs * 2, RECHECK_MAX_MS);
    this._recheck = setTimeout(() => { this._recheck = null; this.refresh().catch(() => {}); }, wait);
    this._recheck.unref?.();
  }

  /** Follow the events that change readiness. */
  start() {
    if (this._handlers) return;
    // A model download finishing (or failing) can make the on-device engine ready; progress can't.
    const refresh = (event) => { if (event?.state !== "downloading") this.refresh().catch(() => {}); };
    this._handlers = { refresh };
    const topics = [CONNECTIVITY_EVENT, "appmage-account-changed", "online-accounts-changed", "agent:settings-changed", "local-ai:model-download-status"];
    const local = this.appServer?.getEventManager?.()?.local;
    for (const topic of topics) {
      this.appServer?.io?.on?.(topic, refresh);
      local?.on?.(topic, refresh);
    }
    this._topics = topics;
  }

  stop() {
    clearTimeout(this._voiceAllowanceTimer);
    this._voiceAllowanceTimer = null;
    clearTimeout(this._recheck);
    this._recheck = null;
    if (!this._handlers) return;
    const local = this.appServer?.getEventManager?.()?.local;
    for (const topic of this._topics || []) {
      this.appServer?.io?.off?.(topic, this._handlers.refresh);
      local?.off?.(topic, this._handlers.refresh);
    }
    this._handlers = null;
  }
}

/** PlatformCapabilityService.getConnectivity(), when there is one; null (unknown) otherwise. */
export async function defaultConnectivity(appServer) {
  const service = await Promise.resolve(appServer?.getService?.("PlatformCapabilityService")).catch(() => null);
  if (typeof service?.getConnectivity !== "function") return null;
  // A state, not a probe: it never holds the Assistant up (unknown after 2 s).
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), CONNECTIVITY_DEADLINE_MS); timer.unref?.(); });
  try {
    return await Promise.race([Promise.resolve(service.getConnectivity()).catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

const CONNECTIVITY_DEADLINE_MS = 2000;
