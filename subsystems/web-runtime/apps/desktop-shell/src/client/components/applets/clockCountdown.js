// The panel clock's countdown, as plain functions (tested without a DOM).

/** The soonest countdown still running at `now`, or null. */
export function nextCountdown(countdowns = [], now = Date.now()) {
  return (Array.isArray(countdowns) ? countdowns : []).filter((c) => Number.isFinite(c?.dueAt) && c.dueAt > now - 1000).sort((a, b) => a.dueAt - b.dueAt)[0] || null;
}

/** "9:41", "1:05:00", "0:00": what is left, rounded up to the second. */
export function countdownText(ms) {
  const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  const two = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`;
}
