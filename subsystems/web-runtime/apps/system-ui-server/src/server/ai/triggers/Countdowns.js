// A running timer is visible. "Set a 10 minute timer" is a one-time schedule trigger
// (agent triggers create); nothing on screen showed it (2026-12-09 showcase s04b). Its countdown is
// shown in the panel clock (ClockApplet) until it goes off, and going off alerts the person.

/** One-time wake-ups due within this window count as timers and reminders shown counting down. */
export const COUNTDOWN_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Whether a trigger is a one-time scheduled wake-up (a timer or a reminder), not a repeat or a watcher. */
export function isOneTime(trigger) {
  return trigger?.type === "schedule" && !trigger.config?.repeatEveryMs && !trigger.config?.repeatEveryMsec;
}

/** What a timer is called on screen: its label, else the start of its instruction. */
export function countdownLabel(trigger) {
  const label = String(trigger?.label || "").trim();
  if (label) return label.slice(0, 60);
  const text = String(trigger?.instruction || "").replace(/\s+/gu, " ").trim();
  return text.length > 40 ? `${text.slice(0, 39)}…` : text;
}

/**
 * The running countdowns, soonest first: enabled one-time schedule triggers due within the window.
 * @returns {{ id: string, label: string, dueAt: number, startedAt: number|null }[]}
 */
export function countdownsOf(triggers = [], now = Date.now()) {
  return (Array.isArray(triggers) ? triggers : [])
    .filter((t) => t?.enabled && isOneTime(t))
    .map((t) => ({ id: t.id, label: countdownLabel(t), dueAt: Date.parse(t.config?.atISO), startedAt: Date.parse(t.createdAt) || null }))
    .filter((c) => Number.isFinite(c.dueAt) && c.dueAt - now <= COUNTDOWN_WINDOW_MS && c.dueAt > now - 60_000)
    .sort((a, b) => a.dueAt - b.dueAt);
}
