// How long something may last is measured from the computer's start, not by the clock of the day: a person, a
// program or network time can set that clock, and a limit would then end years late or at once.
// Rules: project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "How long an approval lasts".
import os from "node:os";

/** Milliseconds since this computer started, its sleep included (CLOCK_BOOTTIME). Only for comparing with another
 * sinceStart() of the same start: never saved, sent to another computer or shown. */
export const sinceStart = () => Math.round(os.uptime() * 1000);

/** The end of a permission that lasts MS from now: `expiresAt` is a time of day to show, `endsAt` counts. */
export const endsIn = (ms) => ({ expiresAt: Date.now() + ms, endsAt: sinceStart() + ms });

/** Milliseconds left of a permission with endsIn()'s two ends. The first of them counts, so a clock set back never
 * makes it longer, and one set forward ends it here when it ends in the parts that only know the time of day. */
export function timeLeft({ expiresAt, endsAt }) {
  const left = Math.min(endsAt - sinceStart(), expiresAt - Date.now());
  return Number.isFinite(left) ? left : 0; // without both ends it is over
}


/** Whether it is over. */
export const hasEnded = (permission) => timeLeft(permission) <= 0;
