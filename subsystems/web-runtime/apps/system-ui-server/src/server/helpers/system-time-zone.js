// The session server's time zone follows the system's: Node and Bun read
// /etc/localtime once at start, so a zone set later (the installer's Language, region and time
// page, Settings › Date & Time, timedatectl) left the Assistant, notifications and allowance
// times in the old zone. Whoever learns of a change calls followSystemTimeZone(zone): it sets
// process.env.TZ, which both runtimes apply at once to Date and Intl, and systemTimeZone()
// returns it for code that passes an explicit timeZone. Sources: OSConfigurationService.saveSettings
// (after timedated accepted the zone) and SystemBusSettingsService.followTimezone (timedated's
// own PropertiesChanged, for changes made elsewhere).
import { readlink } from "node:fs/promises";

let current = "";

/** An IANA zone the runtime knows, else "". */
export function validZone(zone) {
  const name = String(zone || "").trim();
  if (!name || name.length > 100) return "";
  try { return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone ? name : ""; } catch { return ""; }
}

/** The system's time zone as this process knows it now. */
export function systemTimeZone() {
  return current || validZone(process.env.TZ) || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Make this process use `zone` from now on. Returns true when it changed. */
export function followSystemTimeZone(zone) {
  const name = validZone(zone);
  if (!name || name === current) return false;
  current = name;
  process.env.TZ = name;
  return true;
}

/** The zone /etc/localtime points at ("" when it is not a link into zoneinfo). */
export async function readSystemTimeZone(link = "/etc/localtime") {
  const target = await readlink(link).catch(() => "");
  return validZone(target.includes("zoneinfo/") ? target.split("zoneinfo/").pop() : "");
}

/** Tests only. */
export function resetSystemTimeZone() { current = ""; }

/** The moment (epoch ms) of a date and time in the system's zone; null when there is none, as in the hour that summer time skips. */
export function clockMoment(date, time) {
  const [year, month, day] = date.split("-").map(Number), [hour, minute] = time.split(":").map(Number);
  const at = new Date(year, month - 1, day, hour, minute);
  const same = at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day && at.getHours() === hour && at.getMinutes() === minute;
  return same && year >= 2020 && year < 2100 ? at.getTime() : null;
}
