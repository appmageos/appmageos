// AssistantVoiceSurface -- where the Assistant's voice opens (design: mini-mode-and-one-assistant-surface.md §2).
//
// Voice is a part of the desktop's system overlay, contributed by the Assistant app
// (AssistantVoiceOverlay, host "shell:system_overlay"): an orb and a compact voice panel above every
// window. Opening it is one event to the overlay page that is already running, so nothing is created
// and nothing is launched. The wake word, the avatar, the voice shortcut and any launch of the
// Assistant with a voice intent come here (DesktopAppRegistryService.launchApp routes them).

import { sessionLocked, sessionLockedError } from "./SessionLock.js";

export const ASSISTANT_APP_ID = "org.appmage.Agent";
export const VOICE_OVERLAY_EVENT = "assistant:voice-overlay";
export const VOICE_OVERLAY_ACTIONS = Object.freeze(["open", "toggle", "close", "cancel"]);
export const VOICE_OVERLAY_VIEWS = Object.freeze(["panel", "orb"]);

/** The launcher's entry for it: an action on the Assistant's search result (AppsSearchProvider). */
export const VOICE_LAUNCH_ACTION = Object.freeze({ id: "voice", label: "Talk to the Assistant (voice)", icon: "bi bi-mic-fill" });

/** The launch options of that entry: a voice launch, which DesktopAppRegistryService routes here. */
export function voiceLaunchOptions(source = "launcher") {
  return { intent: { type: "voice", view: "panel", source, timestamp: Date.now() } };
}

/** True for a launch that means "talk to the Assistant", which the overlay serves instead of a window. */
export function isAssistantVoiceLaunch(appId, options = {}) {
  return appId === ASSISTANT_APP_ID && options?.intent?.type === "voice";
}

/**
 * Sends the open/toggle/close request to the system overlay page. Fails with VOICE_SURFACE_UNAVAILABLE
 * when no desktop overlay is registered (no desktop session): there is no window fallback any more.
 */
export async function openAssistantVoice(appServer, { action = "open", view = "panel", source = "shortcut", activationId = null, modelId = null, requestId = null, anchor = null, surface = null, notice = null } = {}) {
  if (!VOICE_OVERLAY_ACTIONS.includes(action)) throw Object.assign(new Error(`Unknown voice overlay action "${action}"`), { code: "INVALID_INPUT" });
  if (!VOICE_OVERLAY_VIEWS.includes(view)) throw Object.assign(new Error(`Unknown voice overlay view "${view}"`), { code: "INVALID_INPUT" });
  // The wake word, the key, the launcher, the avatar and os-cfg all open it here.
  if ((action === "open" || action === "toggle") && await sessionLocked(appServer) !== false) throw sessionLockedError();
  const windows = await appServer?.getService?.("DesktopWindowService");
  const target = windows?.transientTarget?.("system_overlay") || await windows?.awaitTransientTarget?.("system_overlay", 1500);
  if (!target) {
    throw Object.assign(new Error("The desktop overlay is not running, so the Assistant's voice panel cannot open."), { code: "VOICE_SURFACE_UNAVAILABLE" });
  }
  // requestId: the panel orb sends each press both over its local bus and through here; the overlay acts on an id
  // once. anchor: where the orb is at that press (the pill never opens at a remembered place).
  // A press on the avatar is on the overlay itself, which is where the pill opens.
  const opens = (action === "open" || action === "toggle") && source !== "avatar";
  const place = opens ? await windows?.overlayPlace?.({ surface }) || null : null;
  const request = { action, view, source, activationId: activationId || null, modelId: modelId || null, requestedAt: Date.now(),
    ...(requestId ? { requestId } : {}), ...(anchor ? { anchor } : {}), ...(place ? { place } : {}),
    // The Assistant can't answer (AssistantReadiness): the pill shows why and what to do; no call starts.
    ...(notice?.message ? { notice: notice.message, noticeAction: notice.action || null, readiness: notice.readiness || null } : {}) };
  // events: assistant:voice-overlay
  target.emit(VOICE_OVERLAY_EVENT, request);
  return { success: true, surface: "overlay", action, view, source, activationId: request.activationId };
}

/**
 * Escape for the pill (AssistantEscapeKey): the overlay holds it while the pill is out and lets go when it
 * closes, while typing or under a menu. One per session server; the binding lives on its own IPC connection.
 */
let escapeKey = null;
export async function holdAssistantEscape(appServer, on) {
  if (!escapeKey) {
    const { AssistantEscapeKey } = await import("./AssistantEscapeKey.js");
    escapeKey = new AssistantEscapeKey({
      socketPath: async () => (await appServer?.getService?.("AppMageCompositorService"))?.ensureSocketPath?.() || null,
      emit: async (event, payload) => {
        const windows = await appServer?.getService?.("DesktopWindowService");
        // events: assistant:voice-overlay
        windows?.transientTarget?.("system_overlay")?.emit(event, payload);
      },
      log: appServer?.log || null,
    });
  }
  return escapeKey.hold(Boolean(on));
}

/** What the pill and the orb tell each other (state: the pill's, anchor: the orb's place), relayed to every page of
 * the session: the server path never depends on a page's storage (2026-12-10: WebKit localStorage stopped persisting). */
export const VOICE_PILL_EVENT = "assistant:voice-pill";
export function relayVoicePill(appServer, { kind, value }) {
  // events: assistant:voice-pill
  appServer?.io?.emit?.(VOICE_PILL_EVENT, { kind, value, at: Date.now() });
  return { relayed: true };
}
