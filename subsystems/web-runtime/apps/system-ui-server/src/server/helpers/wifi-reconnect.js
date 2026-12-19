// Wi-Fi comes back by itself (first-run spec §2, "Wi-Fi link"; reported 2026-12-16).
//
// iwd owns autoconnect, but it has two states it never leaves on its own and never shows on D-Bus:
//
//  1. Station.Disconnect() turns autoconnect off for the device until the next Network.Connect(),
//     a power cycle or an iwd restart (iwd doc/station-api.txt "Disconnect"; src/station.c
//     station_dbus_disconnect -> station_set_autoconnect(false); only station_connect_network and
//     station_create set it back, iwd 3.12, 2026-03-13). The AutoConnect property that would show
//     it exists only on the developer-mode debug interface. So one tap on the connected network in
//     Quick Settings or Settings kept Wi-Fi off through sleep, a router restart and leaving and
//     coming back in range, until the next reboot.
//  2. A WPA-Personal handshake failure (a router restarting, a weak signal at the edge of range)
//     sets ask_passphrase on the network (src/network.c network_connect_failed), and
//     network_autoconnect() then refuses it (-ENOKEY) while it stays in the scan list.
//
// Both clear with one Network.Connect(). This class decides when to send it, and nothing more:
//  - a disconnect the person asked for (iwd reports "disconnecting" first, or disconnectWifi()) is
//    kept until they connect, change the Wi-Fi power, or the machine wakes from sleep;
//  - after a link loss iwd tries first; if it is still disconnected, a scan and then a Connect to
//    the best visible saved network that allows automatic connection, at RESCUE_DELAYS_MS, then
//    it stops until the next link change or wake (bounded: no reconnect loop, spec §2 rule 2);
//  - on wake: a scan at once (iwd's periodic-scan timer does not count time asleep), then the same
//    rescue if it is still disconnected after RESUME_SETTLE_MS.
// A network the person set to "Manual connection" (KnownNetwork.AutoConnect=false) is never chosen.
import { Logger } from "../../../../user-session-server/src/runtime-kit/index.js";

export const RESCUE_DELAYS_MS = Object.freeze([45_000, 120_000, 300_000]);
export const RESUME_SETTLE_MS = 15_000;
export const SCAN_SETTLE_MS = 5_000;

const ACTIVE = new Set(["connecting", "connected", "roaming"]);

export default class WifiReconnect {
  /**
   * @param {object} o
   * @param {object} o.iwd { status(): {enabled, connected, state}, scan(), candidates(): [{path, ssid}] (visible
   *   saved networks that allow automatic connection, best first), connect(path) }
   */
  constructor({ iwd, log = Logger.getLogger("os-core", "WifiReconnect"), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.iwd = iwd;
    this.log = log;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.previous = null;
    this.held = false;
    this.attempt = 0;
    this.timer = null;
    this.stopped = false;
    this.running = null;
    this.abandoning = false;
  }

  /** Station.State from iwd's PropertiesChanged. */
  stateChanged(state) {
    if (this.stopped || typeof state !== "string") return;
    const previous = this.previous;
    this.previous = state;
    if (state === "connected") {
      this.held = false;
      this.abandoning = false;
      this._reset();
      return;
    }
    // iwd (or the person) is connecting: a held "disconnect" no longer applies. A pending rescue
    // stays armed, because iwd's own attempt can still fail.
    if (state === "connecting" || state === "roaming") {
      this.held = false;
      return;
    }
    if (state === "disconnecting") {
      // NetworkService stopping a join that ran past its deadline is not the person's disconnect.
      if (this.abandoning) { this.previous = "abandoned"; return; }
      this._cancel();
      return;
    }
    if (state === "disconnected") {
      this.abandoning = false;
      // "disconnecting" first means it was asked for here (this or another session), not a lost link.
      if (previous === "disconnecting") {
        this.held = true;
        this._cancel();
        return;
      }
      // Only a fresh loss starts the bounded sequence; a failed attempt inside it, or after it ran
      // out, does not start another one (no reconnect loop).
      if (!this.held && !this.timer && this.attempt === 0) this._schedule(RESCUE_DELAYS_MS[0], "link-lost");
    }
  }

  userDisconnected() {
    this.held = true;
    this.abandoning = false;
    this._reset();
  }

  /** NetworkService is about to stop a join that took too long (Station.Disconnect): the
   *  "disconnecting" that follows is not the person's, so saved networks may still come back. */
  joinAbandoned() {
    this.abandoning = true;
  }

  /** The person connected or changed the Wi-Fi power: their earlier "disconnect" no longer applies. */
  userActed() {
    this.held = false;
    this.abandoning = false;
    this._reset();
  }

  /** login1 PrepareForSleep(false). */
  resumed() {
    if (this.stopped) return;
    this.held = false;
    this._reset();
    this._nudge("resume").catch(() => {});
    this._schedule(RESUME_SETTLE_MS, "resume");
  }

  stop() {
    this.stopped = true;
    this._cancel();
  }

  _reset() {
    this.attempt = 0;
    this._cancel();
  }

  _cancel() {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
  }

  _schedule(delay, cause) {
    this._cancel();
    if (this.stopped) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.running = this.rescue(cause).catch((error) => this.log.warn("Wi-Fi rescue failed", { cause, error: error?.message }));
    }, delay);
    this.timer?.unref?.();
  }

  async _disconnectedAndOn() {
    const status = await this.iwd.status();
    return Boolean(status?.available !== false && status?.enabled && !status.connected && status.state === "disconnected");
  }

  /** A scan: iwd's own autoconnect runs on its results (station_dbus_scan_done). */
  async _nudge(cause) {
    if (!(await this._disconnectedAndOn())) return false;
    this.log.info("Wi-Fi is disconnected; scanning", { cause });
    await this.iwd.scan();
    return true;
  }

  /** One bounded attempt; the next one is scheduled only while still disconnected. */
  async rescue(cause = "scheduled") {
    if (this.stopped || this.held) return { acted: false, reason: "held" };
    if (!(await this._nudge(cause))) return { acted: false, reason: "not-disconnected" };
    await new Promise((resolve) => { const t = this.setTimer(resolve, SCAN_SETTLE_MS); t?.unref?.(); });
    if (this.stopped || this.held) return { acted: false, reason: "held" };
    let result = { acted: false, reason: "no-saved-network-in-range" };
    if (await this._disconnectedAndOn()) {
      const [best] = (await this.iwd.candidates()) || [];
      if (best) {
        this.log.info("Wi-Fi still disconnected; connecting to a saved network", { cause, attempt: this.attempt });
        try {
          await this.iwd.connect(best.path);
          result = { acted: true, ssid: best.ssid };
        } catch (error) {
          result = { acted: true, ssid: best.ssid, error: error?.message };
        }
      }
    } else {
      return { acted: false, reason: "reconnected" };
    }
    // attempt counts up to RESCUE_DELAYS_MS.length and stays there (spent) until "connected",
    // a wake or the person acting resets it.
    this.attempt = Math.min(this.attempt + 1, RESCUE_DELAYS_MS.length);
    const next = RESCUE_DELAYS_MS[this.attempt];
    if (!(await this._disconnectedAndOn())) return result;
    if (next !== undefined && !this.held) this._schedule(next, "retry");
    return result;
  }
}
