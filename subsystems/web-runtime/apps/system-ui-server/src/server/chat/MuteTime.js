/**
 * Until when a chat is muted. Kept as an ISO time, or null for "always". WhatsApp names the end in milliseconds, in its
 * history in seconds, and writes a negative number for "always".
 */
const LENGTHS = Object.freeze({ "8h": 8 * 3600_000, "1w": 7 * 24 * 3600_000 });
/** What 0.3 sent to WhatsApp for every mute without an end, and got back from it: the person meant "always". */
const EARLIER_ALWAYS = 8 * 3600;
const LAST = 8.64e15; // the last time a Date can hold

/** The end as it is kept, from any of the forms above; null when there is none. */
export function muteEnd(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  if (Number.isNaN(number)) { const at = Date.parse(value); return Number.isNaN(at) ? null : new Date(at).toISOString(); }
  if (number === EARLIER_ALWAYS) return null;
  const ms = number > 1e11 ? number : number * 1000;
  return ms > 0 && ms <= LAST ? new Date(ms).toISOString() : null;
}

/** Whether it still holds. */
export const mutedNow = (isMuted, until, now = Date.now()) => Boolean(isMuted) && !(until && Date.parse(until) <= now);

/** The end of a mute of this length ("8h", "1w"), or null for "always". */
export const muteFor = (length, now = Date.now()) => (LENGTHS[length] ? new Date(now + LENGTHS[length]).toISOString() : null);

/** The end as WhatsApp wants it. */
export const muteForWhatsApp = (until) => (until ? Date.parse(until) : -1);
