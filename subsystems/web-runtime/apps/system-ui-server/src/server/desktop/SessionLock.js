// Is the screen locked? One event-driven watcher for the desktop (D-Bus signals, nothing polled).
// The lock screen is an ordinary layer window, so a panel or dialog opened after it would show above it
// (test VM, 2026-12-18: Super+W showed every open window over the lock screen). Nothing may open there.
import { SessionPresenceSource } from "../ai/notify/SessionPresenceSource.js";

const FIRST_READ_MS = 1500;

/** What a key may still do on a locked screen: nothing that shows, starts, closes or ends anything. */
const WHILE_LOCKED = new Set([
  "lock", "screen_reader", "power_button", "idle_suspend",
  "volume_up", "volume_down", "volume_mute",
  "media_play_pause", "media_stop", "media_next", "media_prev", "media_seek_forward", "media_seek_backward",
]);
export const allowedWhileLocked = (action) => WHILE_LOCKED.has(action);

export const sessionLockedError = () => Object.assign(new Error("The screen is locked. Unlock it first."), { code: "SESSION_LOCKED" });

export class SessionLock {
  constructor({ log = null, onChange = () => {}, createSource = (options) => new SessionPresenceSource(options) } = {}) {
    this.locked = false;
    this.source = createSource({ log, presence: {
      setLocked: (locked) => { if (this.locked !== locked) { this.locked = locked; onChange(locked); } },
      state: () => (this.locked ? "locked" : "active"),
    } });
  }

  start() { return (this.ready ||= Promise.resolve(this.source.start()).catch(() => {})); }

  stop() { this.source.stop?.(); }

  /** The current state. Right after a restart of this server it waits for the first reading. */
  async isLocked() {
    let timer;
    await Promise.race([this.start(), new Promise((resolve) => { timer = setTimeout(resolve, FIRST_READ_MS); })]);
    clearTimeout(timer);
    return this.locked;
  }
}
