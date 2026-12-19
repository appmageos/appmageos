import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { systemInterface } from "../helpers/system-bus.js";
import { followSystemTimeZone, readSystemTimeZone } from "../helpers/system-time-zone.js";

/** Native systemd configuration APIs; systemd remains the policy owner. */
export default class SystemBusSettingsService extends BaseService {
  async interface(busName, objectPath, interfaceName) {
    return systemInterface(busName, objectPath, interfaceName);
  }

  async setTimezone(timezone) {
    const manager = await this.interface(
      "org.freedesktop.timedate1",
      "/org/freedesktop/timedate1",
      "org.freedesktop.timedate1"
    );
    await manager.SetTimezone(String(timezone), false);
    return { success: true, timezone: String(timezone) };
  }

  /**
   * This process follows the system's time zone from now on (helpers/system-time-zone.js): the
   * zone now, then every change timedated announces, whoever made it. Idempotent.
   */
  async followTimezone() {
    if (this._timezoneProperties) return;
    const zone = await readSystemTimeZone();
    if (zone) followSystemTimeZone(zone);
    try {
      const properties = await this.interface("org.freedesktop.timedate1", "/org/freedesktop/timedate1", "org.freedesktop.DBus.Properties");
      this._onTimezoneChanged = (interfaceName, changed) => {
        if (interfaceName !== "org.freedesktop.timedate1") return;
        if (Object.prototype.hasOwnProperty.call(changed || {}, "Timezone")) {
          const value = changed.Timezone?.value ?? changed.Timezone;
          if (followSystemTimeZone(value)) this.log.info("system.timezone.followed", { timezone: String(value) });
        } else {
          // timedated may announce only that Timezone changed (invalidated): read the link again.
          readSystemTimeZone().then(followSystemTimeZone).catch(() => {});
        }
      };
      properties.on("PropertiesChanged", this._onTimezoneChanged);
      this._timezoneProperties = properties;
    } catch (error) {
      this.log.warn("system.timezone.watch_failed", { error: error?.message });
    }
  }

  async destroy() {
    if (this._timezoneProperties && this._onTimezoneChanged) this._timezoneProperties.off?.("PropertiesChanged", this._onTimezoneChanged);
    this._timezoneProperties = null;
  }

  async getTimeSettings() {
    const properties = await this.interface(
      "org.freedesktop.timedate1",
      "/org/freedesktop/timedate1",
      "org.freedesktop.DBus.Properties"
    );
    const values = await properties.GetAll("org.freedesktop.timedate1");
    const unwrap = value => value?.value ?? value;
    return {
      timezone: String(unwrap(values.Timezone) || "UTC"),
      ntp: Boolean(unwrap(values.NTP)),
      ntpSynchronized: Boolean(unwrap(values.NTPSynchronized))
    };
  }

  async setNtp(enabled) {
    const manager = await this.interface(
      "org.freedesktop.timedate1",
      "/org/freedesktop/timedate1",
      "org.freedesktop.timedate1"
    );
    await manager.SetNTP(Boolean(enabled), false);
    return { success: true, ntp: Boolean(enabled) };
  }

  async setHostname(hostname) {
    const manager = await this.interface(
      "org.freedesktop.hostname1",
      "/org/freedesktop/hostname1",
      "org.freedesktop.hostname1"
    );
    await manager.SetStaticHostname(String(hostname), false);
    return { success: true, hostname: String(hostname) };
  }
}
