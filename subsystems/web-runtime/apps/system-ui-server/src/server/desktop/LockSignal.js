// Requirement: `loginctl lock-session` locks the screen. logind sends "Lock" for a session and leaves the locking to it.
//
// Only locking. logind's "Unlock" is never listened to: root, or another program of the account, can send it without
// the password, and only the password opens the screen (scripts/check-screen-lock.mjs keeps it so).
// logind sends each request once and keeps none: one that comes while the bus is lost or this server restarts is gone.
import dbus from "../helpers/dbus.js";
import { holdBus, systemBus, systemInterface } from "../helpers/system-bus.js";
import { isDesktop } from "./LockedHint.js";

const LOGIN1 = "org.freedesktop.login1";
const SESSION = `${LOGIN1}.Session`;
const DEADLINE_MS = 5_000;

export class LockSignal {
  /** @param {{ lock: () => Promise<{accepted?: boolean, reason?: string}>, log?: object, uid?: number, hold?: typeof holdBus, open?: typeof systemInterface }} options */
  constructor({ lock, log = null, uid = process.getuid?.() ?? 0, hold = holdBus, open = systemInterface }) {
    Object.assign(this, { lock, log, uid, hold, open });
  }

  start() {
    this.held ||= this.hold(systemBus, (bus) => this._watch(bus), { name: "lock request" });
    return this.held.ready;
  }

  stop() { this.held?.close(); this.held = null; }

  async _watch(bus) {
    bus.on("message", (message) => {
      if (message.interface === SESSION && message.member === "Lock") void this.asked(message.path);
    });
    // The bus delivers it only from logind. Every session: which of them are this desktop is looked up when one is locked.
    await bus.call(new dbus.Message({
      destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch",
      signature: "s", body: [`type='signal',sender='${LOGIN1}',interface='${SESSION}',member='Lock'`],
    }));
  }

  /** logind wants the session at `path` locked. Another account's, a remote shell's and the login screen's are not ours. */
  async asked(path) {
    try {
      const properties = await (await this.open(LOGIN1, path, "org.freedesktop.DBus.Properties", { timeoutMs: DEADLINE_MS })).GetAll(SESSION);
      const owner = properties.User?.value ?? properties.User;
      if (Number(owner?.[0]) !== this.uid || !isDesktop(properties)) return;
      const result = await this.lock();
      if (result?.accepted === false) throw new Error(result.reason || "refused");
    } catch (error) {
      this.log?.error?.("The screen was not locked for logind", { path, error: error?.message });
    }
  }
}
