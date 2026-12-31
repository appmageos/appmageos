// What a first-party page's address may say (app-spec.md, "Launch addresses and launch tickets").
//
// Anyone can write an address, so an address only says what to show: which window this is, which page
// of the app, which conversation. What the app should do or open (a command, a file, a recipient)
// travels as a launch intent: DesktopAppRegistryService.launchApp keeps it on the server and the
// address carries a one-time ticket, which ApplicationClient exchanges for it before the app starts.
//
// scripts/check-shell-bridge.mjs fails on client code that reads any other name from an address.

/** Every address parameter a page may read, and what it says. */
export const DISPLAY_PARAMETERS = Object.freeze({
  windowInstanceId: "which window this page is",
  startup: "a new, restored, default or warm start",
  mode: "the window's mode (mini, normal)",
  resident: "the window is kept ready when closed",
  warm: "started hidden",
  incognito: "a private Browser window",
  browserProfileId: "the Browser profile the window belongs to",
  initialUrl: "the website a Browser window starts on (the tab's own policy decides what it may show)",
  overlay: "which shell surface this page is (a declared one)",
  panelId: "which panel this page is",
  output: "the monitor a panel's page is on, when it is not the main one",
  tab: "which page of the app to show, as a plain name or path (Settings: display)",
  category: "which group of a page to show",
  provider: "which entry of a page to show",
  threadId: "which conversation to show",
  conversationId: "which conversation to show",
  contactId: "which contact to show",
  messageId: "which mail to show",
  eventId: "which calendar event to show",
  scene: "a listing picture's scene the app declares",
  openerView: "the window a dialog is centred over",
  openerWindow: "the window a dialog is centred over",
  intent: "how the Assistant was opened (voice)",
  activationId: "which wake-word activation opened the Assistant",
  source: "what opened the Assistant",
  t: "the playback position of a Studio preview",
  launchTicket: "the one-time ticket for this window's launch intent",
});

/** The plain names and paths `tab` and the item targets may have in an address; never JSON or a command. */
const PLAIN_TARGET = /^[A-Za-z0-9][A-Za-z0-9._%@:/+~-]{0,511}$/u;

/** A launch ticket exactly as LaunchTickets.issue() writes it: 32 random bytes as base64url, any character first. */
const LAUNCH_TICKET = /^[A-Za-z0-9_-]{43}$/u;

/** How long a window waits for its launch intent while the session is not answering. */
export const LAUNCH_INTENT_WAIT_MS = 60_000;
const RETRY_FIRST_MS = 250;
const RETRY_MOST_MS = 4_000;
/** One request's own limit, so a request that got lost is asked again within the wait. */
const ATTEMPT_MS = 10_000;

/** Whether a launch value may be in the address; otherwise it goes with the launch ticket. */
export function addressMayCarry(name, value) {
  if (!Object.hasOwn(DISPLAY_PARAMETERS, name)) return false;
  if (name === "launchTicket") return LAUNCH_TICKET.test(String(value));
  return name === "initialUrl" || PLAIN_TARGET.test(String(value));
}

/** A display parameter of this page's address, or null. Throws for a name that is not one. */
export function displayParameter(name, search = globalThis.location?.search || "") {
  if (!Object.hasOwn(DISPLAY_PARAMETERS, name)) throw new Error(`"${name}" is not a display parameter: deliver it as a launch intent`);
  const value = new URLSearchParams(search).get(name);
  return value !== null && value !== "" && addressMayCarry(name, value) ? value : null;
}

/**
 * Exchanges the address's launch ticket for this window's launch intent, once; {} without one.
 * A session that is not answering is asked again for LAUNCH_INTENT_WAIT_MS, well inside the ticket's
 * lifetime. When the intent cannot be had, `onUnavailable` tells the person: a window never opens
 * empty without a word.
 */
export async function receiveLaunchIntent({ call, log, onUnavailable, location = globalThis.location, history = globalThis.history,
  now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const ticket = displayParameter("launchTicket", location?.search);
  if (!ticket) return Object.freeze({});
  const params = { ticket, windowInstanceId: displayParameter("windowInstanceId", location.search) || "" };
  const giveUpAt = now() + LAUNCH_INTENT_WAIT_MS;
  let received = {};
  for (let wait = RETRY_FIRST_MS; ; wait = Math.min(wait * 2, RETRY_MOST_MS)) {
    try {
      received = (await call("DesktopAppRegistryRpc.redeemLaunchTicket", params, {}, { silent: true, timeoutMs: ATTEMPT_MS })).intent;
      break;
    } catch (error) {
      // `retryable`: the connection or the session was not there, not an answer about the ticket.
      if (error?.retryable && now() + wait < giveUpAt) { await sleep(wait); continue; }
      log?.warn?.("The launch request was not available; starting normally", { error: error?.message });
      onUnavailable?.();
      break;
    }
  }
  // Only now: a reload before the answer still has its ticket, one after it does not repeat the launch.
  const address = new URL(location.href);
  address.searchParams.delete("launchTicket");
  history?.replaceState?.(history.state ?? null, "", address);
  return Object.freeze({ ...received });
}
