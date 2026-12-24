// The control channel (this computer's link to its AppMage Account) in words a person reads, the
// same in Quick Settings, Settings, os-cfg and the Assistant. The connection keeps a cause code;
// close codes, refusals and raw network errors stay in its log. The words here are the translation
// keys, and AgentConnectionService and OSSupernet read the same table.

export const CONTROL_CHANNEL_TEXT = Object.freeze({
  connecting: "Trying to connect…",
  "waiting-ack": "Waiting for the portal to acknowledge this computer.",
  offline: "There is no internet connection. This computer reconnects by itself when the internet is back.",
  "network-sign-in": "This network needs you to sign in. This computer reconnects by itself after that.",
  interrupted: "The connection was interrupted.",
  unreachable: "The portal can't be reached right now.",
  silent: "The portal stopped acknowledging this computer.",
  busy: "The portal is busy right now.",
  refused: "The portal does not know this computer. It may have been removed from the account.",
  lost: "This computer was reported lost by its account.",
  "agent-down": "The service that keeps this connection is not running. If this stays, restart the computer.",
});

const CODE_OF_STATE = { connecting: "connecting", "awaiting-ack": "waiting-ack", rejected: "refused", offline: "offline", lost: "lost", down: "agent-down" };

/** The cause code of a link that is not up: its own, else what its state means. Never raw text. */
export function controlChannelCode(link) {
  if (link?.code && Object.hasOwn(CONTROL_CHANNEL_TEXT, link.code)) return link.code;
  return CODE_OF_STATE[link?.state] || "unreachable";
}

/** Why the link is not up and when it tries again by itself, as one text; "" while it is up. */
export function controlChannelText(link, t = (s) => s, { up = false, now = Date.now(), lang = "en" } = {}) {
  if (up) return "";
  const why = t(CONTROL_CHANNEL_TEXT[controlChannelCode(link)]);
  const at = Number(link?.nextAttemptAt) || 0;
  if (!at) return why;
  // A clock time stays right while the panel is open; under a minute it is simply soon.
  const next = at - now < 60_000
    ? t("It tries again in a moment.")
    : t("It tries again at {time}.", { time: new Intl.DateTimeFormat(lang, { timeStyle: "short" }).format(new Date(at)) });
  return `${why} ${next}`;
}

/** Whether "Try again" makes sense: joined, not up, and not reported lost. */
export function controlChannelCanRetry(status) {
  return Boolean(status?.enrolled) && status.agentConnected !== true && status.agentLink?.state !== "lost";
}
