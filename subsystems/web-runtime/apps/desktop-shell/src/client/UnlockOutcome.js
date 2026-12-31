// What the lock screen says when the password did not open it. Only an answer of "no" says the password is wrong:
// a wait and a check that gave no answer are neither the person's mistake nor an error text of the system.

/** "1:05". */
export const clockText = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** {text, waitSeconds} for AuthRpc.unlock's answer (false) or its error. `t` translates. */
export function unlockOutcome(error, t) {
  if (!error) return { text: t("Incorrect password. Please try again."), waitSeconds: 0 };
  if (error.code !== "TOO_MANY_ATTEMPTS") return { text: t("The password couldn't be checked. Try again."), waitSeconds: 0 };
  const waitSeconds = Math.max(0, Math.ceil(Number(error.retryAfterSeconds) || 0));
  return { text: waitSeconds ? t("Too many attempts. Try again in {time}.", { time: clockText(waitSeconds) }) : t("Too many attempts. Wait a few minutes, then try again."), waitSeconds };
}

/** Counts a wait down. The clock of the day includes a suspend, the page's own time can't be set by anyone: the one
 * that is further decides, so a clock set back never keeps the field closed. The server decides when a password is
 * checked again. Returns a function that stops it. */
export function countDown(seconds, { onTick, onEnd, now = Date.now, elapsed = () => performance.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) }) {
  const end = now() + seconds * 1000, endElapsed = elapsed() + seconds * 1000;
  let timer = null;
  const step = () => {
    const left = Math.ceil(Math.min(end - now(), endElapsed - elapsed()) / 1000);
    if (left <= 0) { timer = null; onEnd(); return; }
    onTick(left);
    timer = setTimer(step, 1000);
  };
  step();
  return () => { if (timer !== null) clearTimer(timer); timer = null; };
}
