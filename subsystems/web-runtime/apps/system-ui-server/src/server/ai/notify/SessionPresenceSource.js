// Feeds the notification router's Presence from the session itself: locked when our
// lock screen (os-shell-lock.service, a systemd user unit) is active, or was stopped while the
// compositor still holds the lock (desktop/ScreenLockMark.js); idle when logind says so
// (IdleHint). logind's LockedHint counts only while the lock screen's own state is unknown: it is
// told afterwards (desktop/LockedHint.js), so a late or missing answer would keep windows shut
// after unlocking. Event-driven: D-Bus signals and
// one read on every new connection. Only a lock without a lock screen is looked at every
// two seconds, because its end sends no signal. No bus (tests) leaves Presence active.
//
// IdleHint is set by swayidle when the screen turns off, or before suspending when it never does
// (desktop/PowerPolicy.js). With both switched off nobody sets it, and only locking counts as away.

import { screenLockMark } from "../../desktop/ScreenLockMark.js";
import { holdBus } from "../../helpers/system-bus.js";

const LOCK_UNIT = "os-shell-lock.service";
const LOGIN1 = "org.freedesktop.login1";
const SYSTEMD = "org.freedesktop.systemd1";
const PROPS = "org.freedesktop.DBus.Properties";
const HELD_MS = 2_000;

/** Pure: the presence a set of observed facts means. */
export function presenceFrom({ lockUnitActive = null, lockedHint = false, idleHint = false } = {}) {
  return { locked: Boolean(lockUnitActive ?? lockedHint), idle: Boolean(idleHint) };
}

export const lockUnitActive = (activeState) => ["active", "activating", "reloading"].includes(String(activeState || ""));

export class SessionPresenceSource {
  /**
   * @param {{ presence: object, log?: object, loadDbus?: () => Promise<object>,
   *           userBusAddress?: string,
   *           onLockUnit?: (unit: { state: string, mark: string }) => void,
   *           readMark?: () => Promise<string>, retryMs?: number, heldMs?: number }} options
   *   onLockUnit: each state of the lock screen's unit, with the lock's mark when none runs.
   *   onLockLost: its state can't be read any more (lockKnown is false until the next onLockUnit).
   */
  constructor({ presence, log = null, loadDbus = () => import("../../helpers/dbus.js").then((m) => m.default), userBusAddress = null, uid = process.getuid?.() ?? 0, onLockUnit = null, onLockLost = null, readMark = screenLockMark, retryMs = undefined, heldMs = HELD_MS } = {}) {
    Object.assign(this, { onLockUnit, onLockLost, readMark, heldMs });
    this.timers = new Set();
    this.presence = presence;
    this.uid = uid;
    this.log = log;
    this.loadDbus = loadDbus;
    this.userBusAddress = userBusAddress || process.env.DBUS_SESSION_BUS_ADDRESS || (process.env.XDG_RUNTIME_DIR ? `unix:path=${process.env.XDG_RUNTIME_DIR}/bus` : null);
    this.facts = { lockUnitActive: null, lockedHint: false, idleHint: false };
    this.started = false;
    this.lockKnown = false; // whether the lock screen's state was read; until then "not locked" is only a default
    this.turn = 0; // counts on over a lost bus, so nothing read before it is applied after it
    this.held = [];
    this.retryMs = retryMs;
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
      this.userBusAddress ? this._hold("lock screen", () => dbus.sessionBus({ busAddress: this.userBusAddress }), (bus) => this._watchLockUnit(dbus, bus), () => this._lockLost()) : false,
      this._hold("logind", () => dbus.systemBus(), (bus) => this._watchLogind(dbus, bus)),
    ]);
    this.log?.info?.("SessionPresenceSource: watching", { lockScreen, logind, state: this.presence.state() });
  }

  _later(ms, run) {
    if (!this.started) return;
    const timer = setTimeout(() => { this.timers.delete(timer); if (this.started) run(); }, ms);
    timer.unref?.();
    this.timers.add(timer);
  }

  stop() {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const held of this.held) held.close();
    this.held = [];
    this.started = false;
  }

  /** The lock screen can't be seen any more: what was read last stays, but nobody may rely on "not locked". */
  _lockLost() {
    this.turn += 1; // nothing read before the loss is applied after it
    this.lockKnown = false;
    this.onLockLost?.();
  }

  /** While a bus is lost the last known state stays; the next connection reads it again. */
  _hold(what, open, watch, onLost = null) {
    const held = holdBus(open, watch, { name: `presence: ${what}`, retryMs: this.retryMs, onLost });
    this.held.push(held);
    return held.ready;
  }

  async _call(dbus, bus, destination, path, iface, member, signature = "", body = []) {
    return bus.call(new dbus.Message({ destination, path, interface: iface, member, signature, body }));
  }

  async _watchLockUnit(dbus, bus) {
    const call = (...args) => this._call(dbus, bus, ...args);
    const unitPath = (await call(SYSTEMD, "/org/freedesktop/systemd1", `${SYSTEMD}.Manager`, "LoadUnit", "s", [LOCK_UNIT])).body[0];
    const seen = async (state) => {
      const turn = ++this.turn;
      const running = lockUnitActive(state);
      const mark = running ? "held" : await this.readMark().catch(() => "damaged");
      if (turn !== this.turn) return; // something newer was seen while the mark was read
      this.apply({ lockUnitActive: mark === "held" });
      this.lockKnown = true;
      this.onLockUnit?.({ state, mark });
      if (!running && mark === "held") this._later(this.heldMs, () => { if (turn === this.turn) void seen(state); });
    };
    bus.on("message", (msg) => {
      if (msg.member !== "PropertiesChanged" || msg.path !== unitPath || msg.body?.[0] !== `${SYSTEMD}.Unit`) return;
      const state = msg.body[1]?.ActiveState;
      if (state !== undefined) void seen(state instanceof dbus.Variant ? state.value : state);
    });
    await call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [`type='signal',interface='${PROPS}',member='PropertiesChanged',path='${unitPath}'`]);
    // The user manager only sends unit change signals to subscribers.
    await call(SYSTEMD, "/org/freedesktop/systemd1", `${SYSTEMD}.Manager`, "Subscribe");
    const state = (await call(SYSTEMD, unitPath, PROPS, "Get", "ss", [`${SYSTEMD}.Unit`, "ActiveState"])).body[0];
    await seen(state?.value ?? state);
  }

  async _watchLogind(dbus, bus) {
    const call = (...args) => this._call(dbus, bus, ...args);
    // The person's graphical session: the user's Display session. This process runs in
    // user@.service, outside any session, where logind's "user/self" does not resolve (live
    // 2026-12-06): look the user up by uid.
    const userPath = (await call(LOGIN1, "/org/freedesktop/login1", `${LOGIN1}.Manager`, "GetUser", "u", [this.uid])).body[0];
    const display = (await call(LOGIN1, userPath, PROPS, "Get", "ss", [`${LOGIN1}.User`, "Display"])).body[0];
    const sessionPath = (display?.value ?? display)?.[1];
    if (!sessionPath || sessionPath === "/") return;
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
