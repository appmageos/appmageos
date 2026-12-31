// Tells logind that the person's session is locked (LockedHint), for everything outside this session that asks.
// Only a hint: our own windows follow the lock screen itself, and nothing here holds up locking or unlocking.
//
// Set when the compositor has confirmed the lock (the lock screen's unit is then active), cleared when no lock
// screen runs and the lock is not marked as held any more (ScreenLockMark.js), which only the right password does.
// A lock screen that crashed or was stopped leaves the screen covered, and the hint as it was.
import { systemInterface } from "../helpers/system-bus.js";

const LOGIN1 = "org.freedesktop.login1";
const DEADLINE_MS = 5_000;
const RETRY_MS = [1_000, 2_000, 5_000, 15_000];
const GRAPHICAL = new Set(["wayland", "x11", "mir"]);

/**
 * What the lock screen's unit says about the lock: true, false, or null for "no change".
 * `mark` is ScreenLockMark.js; a damaged one counts as locked here, though not for the person's own windows.
 */
export function lockedByUnit({ state, mark = "none" } = {}) {
  if (state === "active") return true;
  if (state === "inactive" || state === "failed") return mark !== "none";
  return null;
}

/** Whether these properties of a logind session are a person's desktop: no remote shell and not the login screen. */
export function isDesktop(session) {
  const value = (name) => String(session[name]?.value ?? session[name] ?? "");
  return GRAPHICAL.has(value("Type")) && /^user(?:-|$)/u.test(value("Class"));
}

export class LockedHint {
  /** @param {{ log?: object, uid?: number, open?: typeof systemInterface, deadlineMs?: number, retryMs?: number[] }} options */
  constructor({ log = null, uid = process.getuid?.() ?? 0, open = systemInterface, deadlineMs = DEADLINE_MS, retryMs = RETRY_MS } = {}) {
    Object.assign(this, { log, uid, open, deadlineMs, retryMs });
    this.wanted = null;
    this.running = null;
  }

  /** The lock screen's unit changed, or was read at the start. Returns at once. */
  unitChanged(unit) {
    const locked = lockedByUnit(unit);
    if (locked !== null) this.set(locked);
  }

  /** Until logind has it, or something newer is wanted. One call at a time, so an older answer never comes last. */
  set(locked) {
    this.wanted = locked;
    this.wake?.();
    this.running ||= this._deliver();
    return this.running;
  }

  stop() {
    this.stopped = true;
    this.wake?.();
  }

  async _deliver() {
    for (let tries = 0, last = null; !this.stopped;) {
      const locked = this.wanted;
      if (locked !== last) { tries = 0; last = locked; }
      try {
        await this._send(locked);
        if (this.wanted === locked) { this.running = null; return; }
      } catch (error) {
        if (this.wanted !== locked) continue;
        const wait = this.retryMs[Math.min(tries++, this.retryMs.length - 1)];
        this.log?.warn?.("logind was not told about the screen lock, trying again", { locked, waitMs: wait, error: error?.message });
        await this._pause(wait);
      }
    }
  }

  /** A newer value ends the wait. */
  _pause(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => { clearTimeout(timer); resolve(); };
    }).finally(() => { this.wake = null; });
  }

  /** Every call has its own deadline and all share one connection, so logind handles them in this order. */
  async _send(locked) {
    const at = (path, iface) => this.open(LOGIN1, path, iface, { timeoutMs: this.deadlineMs });
    const properties = async (path) => (await at(path, "org.freedesktop.DBus.Properties")).GetAll(`${LOGIN1}.Session`);
    // All graphical sessions of this account, looked up each time: this process and the lock screen run in the user
    // manager, which has no session of its own. Which one logind calls the main one can change in between.
    // The login screen's own session is none: nobody is signed in there, and logind refuses the hint for it.
    const listed = (await (await at("/org/freedesktop/login1", `${LOGIN1}.Manager`)).ListSessions()).filter(([, uid]) => Number(uid) === this.uid);
    let marked = 0, failed = null;
    for (const [, , , , path] of listed) {
      try {
        if (!isDesktop(await properties(path))) continue;
        await (await at(path, `${LOGIN1}.Session`)).SetLockedHint(locked);
        marked++;
      } catch (error) { failed = error; } // one that just ended must not keep the others waiting
    }
    if (failed) throw failed;
    if (locked && !marked) throw new Error("no graphical session");
  }
}
