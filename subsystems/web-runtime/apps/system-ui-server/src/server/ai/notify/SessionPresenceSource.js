// Feeds the notification router's Presence from the session itself: locked when our
// lock screen (os-shell-lock.service, a systemd user unit) is active or logind says the session
// is locked (LockedHint); idle when logind says so (IdleHint). Event-driven: D-Bus signals only,
// one initial read, nothing polled. Anything unavailable (no bus, tests) leaves Presence active.
//
// IdleHint is set by whatever watches input idleness; the desktop shell's ext-idle-notify hookup
// is a follow-up, so until then "idle" only follows logind.

const LOCK_UNIT = "os-shell-lock.service";
const LOGIN1 = "org.freedesktop.login1";
const SYSTEMD = "org.freedesktop.systemd1";
const PROPS = "org.freedesktop.DBus.Properties";

/** Pure: the presence a set of observed facts means. */
export function presenceFrom({ lockUnitActive = false, lockedHint = false, idleHint = false } = {}) {
  return { locked: Boolean(lockUnitActive || lockedHint), idle: Boolean(idleHint) };
}

export const lockUnitActive = (activeState) => ["active", "activating", "reloading"].includes(String(activeState || ""));

export class SessionPresenceSource {
  /**
   * @param {{ presence: object, log?: object, loadDbus?: () => Promise<object>,
   *           userBusAddress?: string }} options
   */
  constructor({ presence, log = null, loadDbus = () => import("../../helpers/dbus.js").then((m) => m.default), userBusAddress = null, uid = process.getuid?.() ?? 0 } = {}) {
    this.presence = presence;
    this.uid = uid;
    this.log = log;
    this.loadDbus = loadDbus;
    this.userBusAddress = userBusAddress || process.env.DBUS_SESSION_BUS_ADDRESS || (process.env.XDG_RUNTIME_DIR ? `unix:path=${process.env.XDG_RUNTIME_DIR}/bus` : null);
    this.facts = { lockUnitActive: false, lockedHint: false, idleHint: false };
    this.started = false;
  }

  /** Applies one observed change and updates Presence (only on a real change). */
  apply(change) {
    this.facts = { ...this.facts, ...change };
    const next = presenceFrom(this.facts);
    this.presence.setLocked(next.locked);
    this.presence.setIdle?.(next.idle);
  }

  async start() {
    if (this.started) return;
    this.started = true;
    let dbus;
    try { dbus = await this.loadDbus(); } catch (error) { this.log?.warn?.("SessionPresenceSource: no D-Bus", { error: error?.message }); return; }
    const [lockScreen, logind] = await Promise.all([
      this._watchLockUnit(dbus).then(() => true, (error) => { this.log?.warn?.("SessionPresenceSource: lock screen state unavailable", { error: error?.message }); return false; }),
      this._watchLogind(dbus).then((ok) => ok !== false, (error) => { this.log?.warn?.("SessionPresenceSource: logind session state unavailable", { error: error?.message }); return false; }),
    ]);
    this.log?.info?.("SessionPresenceSource: watching", { lockScreen, logind, state: this.presence.state() });
  }

  stop() {
    for (const bus of [this.userBus, this.systemBus]) { try { bus?.disconnect?.(); } catch { /* gone */ } }
    this.userBus = this.systemBus = null;
    this.started = false;
  }

  async _call(dbus, bus, destination, path, iface, member, signature = "", body = []) {
    return bus.call(new dbus.Message({ destination, path, interface: iface, member, signature, body }));
  }

  async _watchLockUnit(dbus) {
    if (!this.userBusAddress) return;
    const bus = this.userBus = dbus.sessionBus({ busAddress: this.userBusAddress });
    const call = (...args) => this._call(dbus, bus, ...args);
    const unitPath = (await call(SYSTEMD, "/org/freedesktop/systemd1", `${SYSTEMD}.Manager`, "LoadUnit", "s", [LOCK_UNIT])).body[0];
    bus.on("message", (msg) => {
      if (msg.member !== "PropertiesChanged" || msg.path !== unitPath || msg.body?.[0] !== `${SYSTEMD}.Unit`) return;
      const state = msg.body[1]?.ActiveState;
      if (state !== undefined) this.apply({ lockUnitActive: lockUnitActive(state instanceof dbus.Variant ? state.value : state) });
    });
    await call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [`type='signal',interface='${PROPS}',member='PropertiesChanged',path='${unitPath}'`]);
    // The user manager only sends unit change signals to subscribers.
    await call(SYSTEMD, "/org/freedesktop/systemd1", `${SYSTEMD}.Manager`, "Subscribe");
    const state = (await call(SYSTEMD, unitPath, PROPS, "Get", "ss", [`${SYSTEMD}.Unit`, "ActiveState"])).body[0];
    this.apply({ lockUnitActive: lockUnitActive(state?.value ?? state) });
  }

  async _watchLogind(dbus) {
    const bus = this.systemBus = dbus.systemBus();
    const call = (...args) => this._call(dbus, bus, ...args);
    // The person's graphical session: the user's Display session. This process runs in
    // user@.service, outside any session, where logind's "user/self" does not resolve (live
    // 2026-12-06): look the user up by uid.
    const userPath = (await call(LOGIN1, "/org/freedesktop/login1", `${LOGIN1}.Manager`, "GetUser", "u", [this.uid])).body[0];
    const display = (await call(LOGIN1, userPath, PROPS, "Get", "ss", [`${LOGIN1}.User`, "Display"])).body[0];
    const sessionPath = (display?.value ?? display)?.[1];
    if (!sessionPath || sessionPath === "/") return false;
    bus.on("message", (msg) => {
      if (msg.member !== "PropertiesChanged" || msg.path !== sessionPath || msg.body?.[0] !== `${LOGIN1}.Session`) return;
      const changed = msg.body[1] || {};
      const value = (v) => (v instanceof dbus.Variant ? v.value : v);
      const patch = {};
      if (changed.LockedHint !== undefined) patch.lockedHint = Boolean(value(changed.LockedHint));
      if (changed.IdleHint !== undefined) patch.idleHint = Boolean(value(changed.IdleHint));
      if (Object.keys(patch).length) this.apply(patch);
    });
    await call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [`type='signal',sender='${LOGIN1}',interface='${PROPS}',member='PropertiesChanged',path='${sessionPath}'`]);
    const all = (await call(LOGIN1, sessionPath, PROPS, "GetAll", "s", [`${LOGIN1}.Session`])).body[0] || {};
    const value = (v) => (v instanceof dbus.Variant ? v.value : v);
    this.apply({ lockedHint: Boolean(value(all.LockedHint)), idleHint: Boolean(value(all.IdleHint)) });
  }
}
