// The freedesktop Desktop Notifications contract (spec 1.3,
// https://specifications.freedesktop.org/notification/latest/) as the notification centre needs it.
//
// The D-Bus server itself is appmage-dbus-daemon.py (it owns org.freedesktop.Notifications on the
// person's session bus). It forwards each Notify to OSNotificationService, which keeps the record,
// and it emits the signals a sender listens for when this module asks it to, through the daemon's
// own org.appmage.NotificationControl interface: a signal has to come from the name owner, or
// libnotify clients (notify-send --wait, GApplication) never see it.
//
// - Clicking a notification invokes its "default" action: ActionInvoked(id, "default"), after an
//   ActivationToken(id, token) when one is available. Without a default action the sending app is
//   focused or opened (desktop-entry hint, else the app name).
// - Unless the sender set "resident", an invoked notification is closed: NotificationClosed(id, 2).
// - A dismissal by the person is reason 2, CloseNotification is reason 3, a record dropped because
//   the centre is full is reason 1 (expired).
import dbus from "../helpers/dbus.js";
import { closeBus, openBus, sessionBus } from "../helpers/system-bus.js";

export const CLOSE_REASON = Object.freeze({ EXPIRED: 1, DISMISSED: 2, CLOSED_BY_CALL: 3, UNDEFINED: 4 });
export const DEFAULT_ACTION = "default";

const CONTROL_PATH = "/org/freedesktop/Notifications";
const CONTROL_DEST = "org.freedesktop.Notifications";
const CONTROL_IFACE = "org.appmage.NotificationControl";

const clip = (value, max) => String(value ?? "").replace(/[\u0000-\u001f]/gu, " ").slice(0, max);

/** The record id the centre uses for a D-Bus notification (first-party ids are numbers or other strings). */
export function dbusRecordId(dbusId) {
  return `dbus-${dbusId}`;
}

/**
 * What the daemon forwarded for one Notify call, made safe to keep: the uint32 id, the action pairs
 * as {id, label}, and the hints the centre acts on.
 */
export function normalizeDbusNotify(data = {}) {
  const dbusId = Number(data.dbusId ?? data.id);
  if (!Number.isInteger(dbusId) || dbusId <= 0 || dbusId > 0xffffffff) return null;
  const hints = data.hints && typeof data.hints === "object" ? data.hints : {};
  const pairs = Array.isArray(data.actions) ? data.actions.slice(0, 32) : [];
  const actions = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const id = clip(pairs[i], 128);
    if (id && !actions.some((action) => action.id === id)) actions.push({ id, label: clip(pairs[i + 1], 120) || id });
  }
  const urgency = Number(hints.urgency);
  const desktopEntry = clip(hints["desktop-entry"], 200).replace(/\.desktop$/u, "");
  return {
    dbusId,
    expireTimeout: Number.isInteger(data.expireTimeout) && data.expireTimeout >= 0 && data.expireTimeout <= 0x7fffffff
      ? data.expireTimeout : -1,
    title: clip(data.title ?? data.summary, 300),
    text: String(data.text ?? data.body ?? "").slice(0, 2000),
    appName: clip(data.appName, 120) || desktopEntry,
    icon: clip(data.icon, 300),
    actions,
    desktopEntry: desktopEntry || null,
    resident: hints.resident === true || hints.resident === 1,
    transient: hints.transient === true || hints.transient === 1,
    urgency: urgency === 0 ? "low" : urgency === 2 ? "critical" : "normal",
    category: clip(hints.category, 80) || "general",
  };
}

/** Emits ActionInvoked / ActivationToken / NotificationClosed through the daemon that owns the name. */
export class DbusNotificationSignals {
  constructor({ busFactory = null, log = null } = {}) {
    this.log = log;
    this.busFactory = busFactory || (() => sessionBus());
    this.bus = this.opening = null;
  }

  async _bus() {
    if (this.bus) return this.bus;
    // Signals sent at the same moment share the connection that is being opened.
    const opening = this.opening ||= openBus(this.busFactory, () => { if (this.opening === opening) this.disconnect(); });
    const bus = await opening;
    if (this.opening !== opening) { closeBus(bus); throw new Error("disconnected"); }
    return this.bus = bus;
  }

  async _call(member, signature, body) {
    try {
      await (await this._bus()).call(new dbus.Message({ destination: CONTROL_DEST, path: CONTROL_PATH, interface: CONTROL_IFACE, member, signature, body }));
      return true;
    } catch (error) {
      // A dead bus connection is dropped so the next signal reconnects.
      this.disconnect();
      this.log?.warn?.("Notification signal not delivered", { member, error: error?.message });
      return false;
    }
  }

  /** The person clicked the notification (key "default") or one of its buttons. */
  actionInvoked(dbusId, actionKey, activationToken = "") {
    return this._call("InvokeAction", "uss", [dbusId >>> 0, String(actionKey), String(activationToken || "")]);
  }

  closed(dbusId, reason) {
    return this._call("Close", "uu", [dbusId >>> 0, reason >>> 0]);
  }

  disconnect() {
    closeBus(this.bus);
    this.bus = this.opening = null;
  }
}
