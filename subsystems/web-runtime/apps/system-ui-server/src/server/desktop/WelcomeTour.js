// The first-run welcome tour. A hello, then a few short steps, each a "show me how" caption card
// (AssistantActionOverlay) pointing at the real control on the panel or dock, which the panel
// itself outlines (OsDesktopPanel: payload.targets / payload.also). Shown once per user after the
// first login, never while someone is connected remotely, and again on request (Settings > About,
// or asking the Assistant "show me the welcome tour"). Nothing in it acts: Next, Back and Skip
// only move through it; the last step's "Try asking the Assistant" chips start a conversation.
//
// "Seen" and the step reached are the tour's own per-user state (helpers/app-state-store.js, app
// id below), so it follows the user, resumes where it was left after a logout, and never touches
// the greeter, which has no desktop overlay at all.
// Design: project/docs/architecture/design/ui/settings-history-and-privacy-indicators.md (Welcome tour)

export const TOUR_APP_ID = "org.appmage.WelcomeTour";
// 2 (2026-12-17): Spark hosts it, a hello and a wake-word step, the person clicks the real control.
export const TOUR_VERSION = 2;

/**
 * The steps. Captions are English source strings; the overlay translates them (i18n keys).
 * targets: where each panel looks, first match on that panel wins -- "applet:<id>" (an applet in
 * the layout), "dock:<appId>" (an app's dock icon) or "dock:apps" (the dock's show-apps button).
 * also: further controls outlined too when the panel has them (every match, not just the first).
 */
export const TOUR_STEPS = Object.freeze([
  {
    id: "hello",
    title: "Welcome to AppMageOS",
    caption: "Hi, I'm Spark. Let me show you around; it takes about a minute. Each step points at the real control, so you can try it right away.",
    targets: [],
    hello: true,
  },
  {
    id: "launcher",
    title: "Find anything",
    caption: "Open the launcher, or press Super, to start apps and search everything: files, open windows, settings and what you copied.",
    targets: ["applet:launcher", "dock:apps"],
    advanceOnClick: true,
  },
  {
    id: "panel",
    title: "Dock and tray",
    caption: "The dock holds your pinned and open apps; click one to open it or switch to it. The tray shows background apps, and a light when an app uses your microphone, camera or screen.",
    targets: ["applet:dock", "applet:tray"],
    also: ["applet:tray"],

    advanceOnClick: true,
  },
  {
    id: "quicksettings",
    title: "Quick Settings",
    caption: "Sound, Wi-Fi, Bluetooth, brightness and Do Not Disturb are one click away here, with a button to open Settings.",
    targets: ["applet:quicksettings"],
    advanceOnClick: true,
  },
  {
    id: "assistant",
    title: "Your Assistant",
    caption: "Press this button to talk or type. The Assistant can change settings, arrange windows and work in your apps, and shows each step it takes. It asks before anything risky, and Settings shows what it may use.",
    targets: ["applet:agenttrigger"],
    advanceOnClick: true,
  },
  {
    // Shown only when the wake word is off and the Assistant can use voice (tourStepSkipped).
    id: "wakeword",
    title: "Call me hands-free",
    caption: "Turn on the wake word and say \u201cHey AppMage\u201d whenever you need me. Listening for those words stays on this computer; nothing is sent until you say them.",
    targets: ["applet:agenttrigger"],
    wake: true,
  },
  {
    id: "settings",
    title: "Settings and your account",
    caption: "Changes that affect the whole computer stay locked until an administrator unlocks Settings. Sign in to your AppMage Account there for the store, sync and AI. Most changes can be undone from Recent changes.",
    targets: ["dock:org.appmage.Settings", "applet:quicksettings"],
  },
  {
    id: "apps",
    title: "Get more apps",
    caption: "The App Center has apps, themes, widgets and Android and Windows software. Find it in the launcher.",
    targets: ["dock:org.appmage.AppCenter", "applet:launcher", "dock:apps"],
    chips: ["capabilities", "wallpaper", "shortcuts"],
  },
]);

/**
 * The last step's "Try asking the Assistant" chips. Only these fixed requests can be sent from the
 * tour (by id); each is a question or a "show me how", so nothing changes unless the person then
 * asks for it.
 */
export const TOUR_CHIPS = Object.freeze({
  capabilities: "What can you do?",
  wallpaper: "Show me how to change the wallpaper",
  shortcuts: "Which keyboard shortcuts should I know?",
});

const clampIndex = (index) => Math.max(0, Math.min(Number.isInteger(index) ? index : 0, TOUR_STEPS.length - 1));

/** The wake phrase the wake-word step teaches (WakeWordRpc's default "hey_appmage"). */
export const TOUR_WAKE_PHRASE = "Hey AppMage";

/**
 * Whether a step is left out for this person right now. ctx: { wakeEnabled, voiceReady } -- the wake
 * word's saved setting and AssistantReadiness.voice (first-run spec §3). The wake-word step is only
 * for someone who can use it and has not turned it on; unknown (null) leaves it out too.
 */
export function tourStepSkipped(step, ctx = {}) {
  if (step?.wake) return ctx.wakeEnabled !== false || ctx.voiceReady !== true;
  return false;
}

/** The step to show for a requested index: the next one shown in the direction of travel (-1 back). */
export function shownIndex(index, direction = 1, ctx = {}) {
  let at = clampIndex(index);
  const dir = direction < 0 ? -1 : 1;
  while (tourStepSkipped(TOUR_STEPS[at], ctx)) {
    const next = at + dir;
    if (next < 0 || next >= TOUR_STEPS.length) return clampIndex(at - dir);
    at = next;
  }
  return at;
}

/**
 * The overlay payload for one step: a show-me-how card with the tour's controls. ctx (optional):
 * { wakeEnabled, voiceReady, voiceWhy, mic: "ok" | "missing" | "muted" } -- the dots and "n / m"
 * count only the steps this person sees; voice tells the card whether Spark can speak.
 */
export function tourStepPayload(index, ctx = {}) {
  const at = clampIndex(index);
  const step = TOUR_STEPS[at];
  const shown = TOUR_STEPS.map((s, i) => i).filter((i) => !tourStepSkipped(TOUR_STEPS[i], ctx) || i === at);
  const count = shown.length;
  const position = shown.indexOf(at);
  const lastShown = shown[count - 1];
  return {
    id: `tour-${TOUR_VERSION}-${step.id}`,
    caption: step.caption,
    title: step.title,
    steps: [],
    targets: [...step.targets],
    ...(step.also ? { also: [...step.also] } : {}),
    ...(step.chips ? { chips: step.chips.map((id) => ({ id, text: TOUR_CHIPS[id] })) } : {}),
    ...(step.hello ? { hello: true } : {}),
    ...(step.advanceOnClick ? { advanceOnClick: true } : {}),
    ...(step.wake ? { wake: { phrase: TOUR_WAKE_PHRASE, enabled: ctx.wakeEnabled === true, mic: ctx.mic || "ok" } } : {}),
    // index: the step's place in TOUR_STEPS (what Next/Back send); position/count: what the person sees.
    tour: { index: at, position, count, step: step.id, first: position === 0, last: at === lastShown },
    // why: the plain reason the welcome gives a newcomer ("sign-in" | "offline" | "unavailable"), not the Settings
    // sentence with provider names: a provider of one's own is set in Settings.
    voice: ctx.voiceReady === true ? { ready: true, why: null } : { ready: false, why: ctx.voiceWhy || "unavailable" },
    translate: true,
  };
}

/**
 * Whether the tour starts by itself after a login: not seen yet (for this version), and nobody is
 * connected remotely (a phone viewing the desktop is not the person sitting at it). A tour left
 * open by a logout resumes at the step it was on.
 */
export function shouldAutoStart({ state = {}, remoteSessions = [], liveMedium = false } = {}) {
  if (Number(state?.seenVersion) >= TOUR_VERSION) return { start: false, reason: "seen" };
  // Running from the install medium, the installer is the one thing on screen; the tour is for
  // the installed system's first login. Asked for by name it still runs (startWelcomeTour, auto off).
  if (liveMedium) return { start: false, reason: "live-medium" };
  if ((remoteSessions || []).some((s) => s && s.state !== "closed")) return { start: false, reason: "remote-session" };
  return { start: true, index: state?.inProgress && savedByThisVersion(state) ? clampIndex(state.step) : 0 };
}

/** Where a requested tour starts: the beginning, or (resume) the step an unfinished tour reached. */
export function startIndex(state = {}, { resume = false } = {}) {
  if (!resume || state?.completed || !savedByThisVersion(state)) return 0;
  const reached = Number.isInteger(state?.step) ? state.step : state?.lastStep;
  return clampIndex(reached);
}

/**
 * Whether the saved step is one of this version's steps. Step numbers change between versions (v2 put a hello
 * step first and a wake-word step in), so an older tour's place is not resumed: "Continue" would land on the
 * wrong step. Such a tour starts over.
 */
function savedByThisVersion(state) {
  return Number(state?.stepVersion) === TOUR_VERSION;
}

/**
 * The tour's state for Settings and agents (seen, finished, where it stopped). position/shown: the stopped
 * step as the card counts it ("Step 3 of 7"), with the steps this person sees (ctx: tourStepSkipped's).
 */
export function tourStatus(state = {}, ctx = {}) {
  const raw = Number.isInteger(state?.step) ? state.step : Number.isInteger(state?.lastStep) ? state.lastStep : null;
  const step = savedByThisVersion(state) ? raw : null;
  const where = Number.isInteger(step) ? tourStepPayload(step, ctx).tour : null;
  return {
    seen: Number(state?.seenVersion) >= TOUR_VERSION,
    completed: Boolean(state?.completed),
    inProgress: Boolean(state?.inProgress),
    step,
    count: TOUR_STEPS.length,
    position: where ? where.position : null,
    shown: where ? where.count : tourStepPayload(0, ctx).tour.count,
    canResume: !state?.completed && Number.isInteger(step) && step > 0,
  };
}
