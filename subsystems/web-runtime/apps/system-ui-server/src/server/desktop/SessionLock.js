// Is the screen locked? One event-driven watcher for the desktop (D-Bus signals, nothing polled).
// While it is, the compositor shows only the lock screen and gives it all input (ext-session-lock,
// shell/src/lock.rs). This keeps the session's own side quiet: no panel, dialog or shortcut opens behind it.
import { SessionPresenceSource } from "../ai/notify/SessionPresenceSource.js";

const FIRST_READ_MS = 1500;

/** What a key may still do on a locked screen: nothing that shows, starts, closes or ends anything. */
const WHILE_LOCKED = new Set([
  "lock", "screen_reader", "power_button", "idle_suspend",
  "volume_up", "volume_down", "volume_mute",
  "media_play_pause", "media_stop", "media_next", "media_prev", "media_seek_forward", "media_seek_backward",
]);
export const allowedWhileLocked = (action) => WHILE_LOCKED.has(action);

/**
 * The keys of wayfire.ini that act on a locked screen. The compositor runs none of its own bindings there, so the
 * session holds these while it is locked (CompositorKeys.js): [{ binding, repeat, action }].
 */
export function lockedKeys(ini) {
  const section = /^\s*\[command\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/mu.exec(String(ini || ""))?.[1] || "";
  const options = new Map([...section.matchAll(/^\s*([\w-]+)\s*=\s*(.*?)\s*$/gmu)].map((match) => [match[1], match[2]]));
  const keys = [];
  for (const [option, value] of options) {
    const name = /^binding_(.+)$/u.exec(option)?.[1];
    const action = name && /\baction=(\w+)/u.exec(options.get(`command_${name}`) || "")?.[1];
    // The lock page has Super+L itself, and nobody presses the idle suspend.
    if (!action || !allowedWhileLocked(action) || action === "lock" || action === "idle_suspend" || !/\b(?:KEY|BTN)_/u.test(value)) continue;
    keys.push({ binding: value, repeat: /\bKEY_/u.test(options.get(`repeatable_binding_${name}`) || ""), action });
  }
  return keys;
}

export const sessionLockedError = () => Object.assign(new Error("The screen is locked. Unlock it first."), { code: "SESSION_LOCKED" });

export class SessionLock {
  constructor({ log = null, onChange = () => {}, onLockUnit = null, createSource = (options) => new SessionPresenceSource(options) } = {}) {
    this.locked = false;
    this.source = createSource({ log, onLockUnit, presence: {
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
