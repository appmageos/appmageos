// The lease indicator's model (cloud-try-compute-pool.md §14.4), apart from the DOM so it can be
// tested: the time left, when the warning is due, and the panel's words. Generic: a machine whose
// profile gave it a lease (MachinePolicyRpc.getRestrictions); nothing here knows about trials.

export const WARNING_MS = 5 * 60_000;

/** "mm:ss", or "h:mm:ss" from an hour up; never negative. */
export function remainingText(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Milliseconds left on a lease at `now`, or null when there is no (valid) lease. */
export function leaseRemaining(lease, now = Date.now()) {
  const end = Date.parse(lease?.endsAt || "");
  return Number.isFinite(end) ? Math.max(0, end - now) : null;
}

/** The warning is due once: inside the last 5 minutes, not yet at the end, not shown before. */
export function warningDue(lease, now, warned) {
  const left = leaseRemaining(lease, now);
  return !warned && left !== null && left > 0 && left <= WARNING_MS;
}

/**
 * The panel's words, each through `t` (translation keys): an optional first line (a refusal's own
 * words, or the warning), what is off (each switch's plain words), and that the machine is wiped.
 */
export function panelMessage({ lease, off = [], t = (k) => k, refused = null, warning = false }) {
  const lines = [];
  if (refused) lines.push(t(refused), "");
  else if (warning) lines.push(t("5 minutes left. Save nothing here you want to keep."), "");
  if (off.length) {
    lines.push(t("Turned off on this computer:"));
    for (const item of off) lines.push(`• ${t(item.words)}`);
  }
  if (lease?.wipedAtEnd) lines.push("", t("This computer is wiped when the time is up. Nothing is saved."));
  return lines.join("\n").trim();
}
