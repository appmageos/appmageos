// What the Assistant may dial, and when (Assistant phone calls design §8.2,
// 2026-12-12). Enforced in code at VoipService.dial for every Assistant-owned call, never only in
// a prompt. The person can still dial any of these themselves: none of this applies to a call
// the person places.
//
//  - Never: emergency numbers, short codes, premium-rate and shared-cost numbers.
//  - International numbers only when the line allows them (agentAllowInternational).
//  - Only inside the callee's local calling hours (default 08:00-21:00 at the callee).
//  - Per-call and daily minute caps, and at most two attempts to one number per day.
import fs from "node:fs/promises";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { extractAddressUser, regionFromLocale } from "../contacts/PhoneIdentity.js";

/** Emergency numbers blocked everywhere (the configured local set is added per line). */
export const EMERGENCY_NUMBERS = Object.freeze(["112", "911", "999", "000", "100", "101", "102", "108", "110", "113", "118", "119", "15", "17", "18", "061", "1122", "997", "998"]);

export const DIAL_DEFAULTS = Object.freeze({
  callingHours: { start: "08:00", end: "21:00" },
  maxCallSeconds: 600,
  dailyMinutes: 60,
  attemptsPerNumberPerDay: 2,
});

const ZONE_TABLES = ["/usr/share/zoneinfo/zone1970.tab", "/usr/share/zoneinfo/zone.tab"];
let zonesByCountry = null;

/** Country code -> IANA zones, from the system's tz database (read once, async). */
export async function loadCountryZones(paths = ZONE_TABLES) {
  if (zonesByCountry) return zonesByCountry;
  const map = new Map();
  for (const file of paths) {
    let text;
    try { text = await fs.readFile(file, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line || line.startsWith("#")) continue;
      const [codes, , zone] = line.split("\t");
      for (const code of String(codes || "").split(",")) {
        if (!code || !zone) continue;
        if (!map.has(code)) map.set(code, []);
        if (!map.get(code).includes(zone)) map.get(code).push(zone);
      }
    }
    if (map.size) break;
  }
  zonesByCountry = map;
  return map;
}

/** Test seam: forget the cached zone table. */
export function resetCountryZones() { zonesByCountry = null; }

/**
 * What a dial target is: { kind: "emergency"|"short-code"|"premium"|"phone"|"sip"|"invalid",
 * e164?, country?, countryCallingCode? }.
 */
export function classifyTarget(target, { region = "US", emergencyNumbers = [] } = {}) {
  const raw = String(target ?? "").trim();
  const user = extractAddressUser(raw) || raw;
  // A SIP address whose user part is not a number (sip:reception@pbx, the loopback simulator) is
  // not a phone-network call: none of the number rules apply.
  if (!/^[+\d\s().\-]+$/u.test(user)) return /^sips?:/iu.test(raw) || user.includes("@") ? { kind: "sip" } : { kind: "invalid" };
  const digits = user.replace(/[^\d+]/gu, "");
  const bare = digits.replace(/^\+/u, "");
  if (!bare) return { kind: "invalid" };
  const emergency = new Set([...EMERGENCY_NUMBERS, ...emergencyNumbers.map((n) => String(n).replace(/\D/gu, ""))]);
  if (!digits.startsWith("+") && emergency.has(bare)) return { kind: "emergency" };
  // Short codes and service numbers (3-6 digits) are never a person or a business line.
  if (!digits.startsWith("+") && bare.length <= 6) return { kind: "short-code" };
  const phone = parsePhoneNumberFromString(digits.replace(/^00(?=\d)/u, "+"), region);
  if (!phone) return { kind: "invalid" };
  if (emergency.has(String(phone.nationalNumber))) return { kind: "emergency" };
  const type = phone.getType?.();
  if (type === "PREMIUM_RATE" || type === "SHARED_COST") return { kind: "premium", e164: phone.number, country: phone.country || null, countryCallingCode: phone.countryCallingCode };
  return { kind: "phone", e164: phone.number, country: phone.country || null, countryCallingCode: phone.countryCallingCode, valid: phone.isValid() };
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/u.exec(String(hhmm || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Minutes past midnight at `now` in an IANA zone (the system's zone when none). */
export function localMinutes(now, timeZone = undefined) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  return get("hour") * 60 + get("minute");
}

function offsetMinutes(now, timeZone) {
  const local = new Date(now.toLocaleString("en-US", { timeZone }));
  const utc = new Date(now.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((local - utc) / 60000);
}

/**
 * The zones whose local time decides a callee's calling hours. A country with several zones and
 * no finer location (a phone number does not carry one) is checked in all of its main zones: the
 * ones within two hours of the country's median offset (the US: Eastern to Pacific; remote
 * territories such as Hawaii are left out). Unknown country: the person's own zone.
 */
export function calleeZones(country, zones, now) {
  const list = (country && zones?.get?.(country)) || [];
  if (list.length <= 1) return list.length ? list : [undefined];
  const offsets = list.map((zone) => ({ zone, offset: offsetMinutes(now, zone) })).sort((a, b) => a.offset - b.offset);
  const median = offsets[Math.floor(offsets.length / 2)].offset;
  return offsets.filter((o) => Math.abs(o.offset - median) <= 120).map((o) => o.zone);
}

/** Whether `now` is within [start, end) in every zone. */
export function withinHours(now, zonesToCheck, hours = DIAL_DEFAULTS.callingHours) {
  const start = minutesOf(hours?.start) ?? minutesOf(DIAL_DEFAULTS.callingHours.start);
  const end = minutesOf(hours?.end) ?? minutesOf(DIAL_DEFAULTS.callingHours.end);
  return zonesToCheck.every((zone) => {
    const m = localMinutes(now, zone);
    return start <= end ? m >= start && m < end : m >= start || m < end;
  });
}

/** The line's own country, for "international": its caller ID number, else the locale. */
export function homeRegion(callerIdNumber, locale = process.env.LANG) {
  const own = callerIdNumber ? parsePhoneNumberFromString(String(callerIdNumber)) : null;
  return own?.country || regionFromLocale(locale);
}

/** The line's dial settings with the defaults filled in (Settings > Phone stores them per line). */
export function dialSettings(config = {}) {
  const num = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : fallback;
  };
  return {
    allowInternational: config.agentAllowInternational === true,
    callingHours: { ...DIAL_DEFAULTS.callingHours, ...(config.agentCallingHours || {}) },
    maxCallSeconds: num(config.agentMaxCallSeconds, DIAL_DEFAULTS.maxCallSeconds, 30, 3600),
    dailyMinutes: num(config.agentDailyMinutes, DIAL_DEFAULTS.dailyMinutes, 1, 1440),
    attemptsPerNumberPerDay: num(config.agentAttemptsPerNumberPerDay, DIAL_DEFAULTS.attemptsPerNumberPerDay, 1, 10),
    emergencyNumbers: Array.isArray(config.emergencyNumbers) ? config.emergencyNumbers : [],
  };
}

/**
 * May the Assistant dial `target` now? Returns { allowed, code?, reason?, target?, limitSeconds? }.
 * usage: { assistantSecondsToday, attemptsToNumberToday }.
 */
export async function checkAssistantDial(target, { config = {}, callerIdNumber = null, now = new Date(), usage = {}, zones = null, locale } = {}) {
  const settings = dialSettings(config);
  const region = homeRegion(callerIdNumber, locale);
  const info = classifyTarget(target, { region, emergencyNumbers: settings.emergencyNumbers });
  const refuse = (code, reason) => ({ allowed: false, code, reason, target: info });
  if (info.kind === "emergency") return refuse("EMERGENCY_NUMBER", "The Assistant never dials emergency numbers. The person can call them directly.");
  if (info.kind === "short-code") return refuse("SHORT_CODE", "The Assistant never dials short codes or service numbers.");
  if (info.kind === "premium") return refuse("PREMIUM_NUMBER", "The Assistant never dials premium-rate or shared-cost numbers.");
  if (info.kind === "invalid") return refuse("INVALID_NUMBER", "That is not a number the Assistant can dial.");
  if (info.kind === "phone" && info.country && region && info.country !== region && !settings.allowInternational) {
    return refuse("INTERNATIONAL", `International calls (${info.country}) are off for the Assistant on this line. The person can allow them in Settings > Phone.`);
  }
  if (info.kind === "phone") {
    const zoneTable = zones || await loadCountryZones();
    const checked = calleeZones(info.country, zoneTable, now);
    if (!withinHours(now, checked, settings.callingHours)) {
      return refuse("OUTSIDE_CALLING_HOURS", `It is outside calling hours (${settings.callingHours.start}-${settings.callingHours.end}) where this number is. Try again later.`);
    }
    if (Number(usage.attemptsToNumberToday || 0) >= settings.attemptsPerNumberPerDay) {
      return refuse("ATTEMPTS_TODAY", `The Assistant already called this number ${usage.attemptsToNumberToday} times today.`);
    }
  }
  const remaining = settings.dailyMinutes * 60 - Number(usage.assistantSecondsToday || 0);
  if (remaining < 30) return refuse("DAILY_MINUTES", `The Assistant's ${settings.dailyMinutes} call minutes for today on this line are used up.`);
  return { allowed: true, target: info, limitSeconds: Math.floor(Math.min(settings.maxCallSeconds, remaining)) };
}

/** The local midnight that starts "today" (for the daily caps). */
export function startOfToday(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d;
}
