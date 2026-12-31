import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { followSystemTimeZone } from "../system-time-zone.js";
import { anyChanged, notInForce } from "../settings-apply.js";

/**
 * The computer's time zone (the "locale" group). systemd-timedated owns it and decides who may change it; it is asked only
 * for what differs from what it has. Network time is the computer's too and only read here: an administrator changes it
 * with SystemRpc.setAutomaticTime, through Root1.
 */
export default class SystemTime extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "locale";
  }

  async onSettingsChanged(settings, { previous } = {}) {
    if (!settings?.timezone) return;
    const wanted = { timezone: settings.timezone, ntp: settings.ntp };
    try {
      const system = await this.appServer.getService("SystemBusSettingsService");
      const now = await system.getTimeSettings().catch(() => ({}));
      // A save of the language carries the stored time too; one that another program changed since stays as it is.
      const onlyTime = previous && !anyChanged(settings, previous, Object.keys({ ...settings, ...previous }).filter((key) => key !== "timezone" && key !== "ntp"));
      const asked = (key) => wanted[key] !== now[key] && (onlyTime || anyChanged(settings, previous, [key]));
      if (typeof wanted.ntp === "boolean" && typeof now.ntp === "boolean" && wanted.ntp !== now.ntp
        && (anyChanged(settings, previous, ["ntp"]) || (onlyTime && !anyChanged(settings, previous, ["timezone"])))) {
        throw notInForce("NETWORK_TIME_NEEDS_ADMINISTRATOR", "Automatic network time is changed with SystemRpc.setAutomaticTime, by an administrator");
      }
      if (asked("timezone")) await system.setTimezone(wanted.timezone);
    } catch (error) {
      if (error?.code === "NETWORK_TIME_NEEDS_ADMINISTRATOR") throw error;
      throw notInForce("CLOCK_NOT_CHANGED", `The time settings were not applied: ${error?.message}`, error);
    }
    if (!anyChanged(settings, previous, ["timezone"])) return;
    // The Assistant, notifications and other server-side times follow at once (no restart).
    followSystemTimeZone(wanted.timezone);
    // A running night light keeps the time zone it started with.
    await this.service.helpers.NightLight?.restart().catch((error) => this.log.warn("Night light keeps the earlier time zone", { error: error?.message }));
  }
}
