// Time zones as other calendar programs name them: Windows names (Outlook, Exchange, Microsoft Graph), names with a path in front, and
// zones that are only described (VTIMEZONE). Everything here works with IANA names.
import "temporal-polyfill/global";
import { validZone } from "../../helpers/system-time-zone.js";

// Unicode CLDR windowsZones.xml, territory 001.
const WINDOWS = Object.fromEntries(`Dateline Standard Time=Etc/GMT+12|UTC-11=Etc/GMT+11|Aleutian Standard Time=America/Adak|Hawaiian Standard Time=Pacific/Honolulu|Marquesas Standard Time=Pacific/Marquesas|Alaskan Standard Time=America/Anchorage|UTC-09=Etc/GMT+9|Pacific Standard Time (Mexico)=America/Tijuana|UTC-08=Etc/GMT+8|Pacific Standard Time=America/Los_Angeles|US Mountain Standard Time=America/Phoenix|Mountain Standard Time (Mexico)=America/Mazatlan|Mountain Standard Time=America/Denver|Yukon Standard Time=America/Whitehorse|Central America Standard Time=America/Guatemala|Central Standard Time=America/Chicago|Easter Island Standard Time=Pacific/Easter|Central Standard Time (Mexico)=America/Mexico_City|Canada Central Standard Time=America/Regina|SA Pacific Standard Time=America/Bogota|Eastern Standard Time (Mexico)=America/Cancun|Eastern Standard Time=America/New_York|Haiti Standard Time=America/Port-au-Prince|Cuba Standard Time=America/Havana|US Eastern Standard Time=America/Indiana/Indianapolis|Turks And Caicos Standard Time=America/Grand_Turk|Paraguay Standard Time=America/Asuncion|Atlantic Standard Time=America/Halifax|Venezuela Standard Time=America/Caracas|Central Brazilian Standard Time=America/Cuiaba|SA Western Standard Time=America/La_Paz|Pacific SA Standard Time=America/Santiago|Newfoundland Standard Time=America/St_Johns|Tocantins Standard Time=America/Araguaina|E. South America Standard Time=America/Sao_Paulo|SA Eastern Standard Time=America/Cayenne|Argentina Standard Time=America/Buenos_Aires|Greenland Standard Time=America/Godthab|Montevideo Standard Time=America/Montevideo|Magallanes Standard Time=America/Punta_Arenas|Saint Pierre Standard Time=America/Miquelon|Bahia Standard Time=America/Bahia|UTC-02=Etc/GMT+2|Azores Standard Time=Atlantic/Azores|Cape Verde Standard Time=Atlantic/Cape_Verde|UTC=UTC|GMT Standard Time=Europe/London|Greenwich Standard Time=Atlantic/Reykjavik|Sao Tome Standard Time=Africa/Sao_Tome|Morocco Standard Time=Africa/Casablanca|W. Europe Standard Time=Europe/Berlin|Central Europe Standard Time=Europe/Budapest|Romance Standard Time=Europe/Paris|Central European Standard Time=Europe/Warsaw|W. Central Africa Standard Time=Africa/Lagos|Jordan Standard Time=Asia/Amman|GTB Standard Time=Europe/Bucharest|Middle East Standard Time=Asia/Beirut|Egypt Standard Time=Africa/Cairo|E. Europe Standard Time=Europe/Chisinau|Syria Standard Time=Asia/Damascus|West Bank Standard Time=Asia/Hebron|South Africa Standard Time=Africa/Johannesburg|FLE Standard Time=Europe/Kiev|Israel Standard Time=Asia/Jerusalem|South Sudan Standard Time=Africa/Juba|Kaliningrad Standard Time=Europe/Kaliningrad|Sudan Standard Time=Africa/Khartoum|Libya Standard Time=Africa/Tripoli|Namibia Standard Time=Africa/Windhoek|Arabic Standard Time=Asia/Baghdad|Turkey Standard Time=Europe/Istanbul|Arab Standard Time=Asia/Riyadh|Belarus Standard Time=Europe/Minsk|Russian Standard Time=Europe/Moscow|E. Africa Standard Time=Africa/Nairobi|Volgograd Standard Time=Europe/Volgograd|Iran Standard Time=Asia/Tehran|Arabian Standard Time=Asia/Dubai|Astrakhan Standard Time=Europe/Astrakhan|Azerbaijan Standard Time=Asia/Baku|Russia Time Zone 3=Europe/Samara|Mauritius Standard Time=Indian/Mauritius|Saratov Standard Time=Europe/Saratov|Georgian Standard Time=Asia/Tbilisi|Caucasus Standard Time=Asia/Yerevan|Afghanistan Standard Time=Asia/Kabul|West Asia Standard Time=Asia/Tashkent|Qyzylorda Standard Time=Asia/Qyzylorda|Ekaterinburg Standard Time=Asia/Yekaterinburg|Pakistan Standard Time=Asia/Karachi|India Standard Time=Asia/Kolkata|Sri Lanka Standard Time=Asia/Colombo|Nepal Standard Time=Asia/Kathmandu|Central Asia Standard Time=Asia/Bishkek|Bangladesh Standard Time=Asia/Dhaka|Omsk Standard Time=Asia/Omsk|Myanmar Standard Time=Asia/Yangon|SE Asia Standard Time=Asia/Bangkok|Altai Standard Time=Asia/Barnaul|W. Mongolia Standard Time=Asia/Hovd|North Asia Standard Time=Asia/Krasnoyarsk|N. Central Asia Standard Time=Asia/Novosibirsk|Tomsk Standard Time=Asia/Tomsk|China Standard Time=Asia/Shanghai|North Asia East Standard Time=Asia/Irkutsk|Singapore Standard Time=Asia/Singapore|W. Australia Standard Time=Australia/Perth|Taipei Standard Time=Asia/Taipei|Ulaanbaatar Standard Time=Asia/Ulaanbaatar|Aus Central W. Standard Time=Australia/Eucla|Transbaikal Standard Time=Asia/Chita|Tokyo Standard Time=Asia/Tokyo|North Korea Standard Time=Asia/Pyongyang|Korea Standard Time=Asia/Seoul|Yakutsk Standard Time=Asia/Yakutsk|Cen. Australia Standard Time=Australia/Adelaide|AUS Central Standard Time=Australia/Darwin|E. Australia Standard Time=Australia/Brisbane|AUS Eastern Standard Time=Australia/Sydney|West Pacific Standard Time=Pacific/Port_Moresby|Tasmania Standard Time=Australia/Hobart|Vladivostok Standard Time=Asia/Vladivostok|Lord Howe Standard Time=Australia/Lord_Howe|Bougainville Standard Time=Pacific/Bougainville|Russia Time Zone 10=Asia/Srednekolymsk|Magadan Standard Time=Asia/Magadan|Norfolk Standard Time=Pacific/Norfolk|Sakhalin Standard Time=Asia/Sakhalin|Central Pacific Standard Time=Pacific/Guadalcanal|Russia Time Zone 11=Asia/Kamchatka|New Zealand Standard Time=Pacific/Auckland|UTC+12=Etc/GMT-12|Fiji Standard Time=Pacific/Fiji|Chatham Islands Standard Time=Pacific/Chatham|UTC+13=Etc/GMT-13|Tonga Standard Time=Pacific/Tongatapu|Samoa Standard Time=Pacific/Apia|Line Islands Standard Time=Pacific/Kiritimati`
  .split("|").map((pair) => pair.split("=")));

/** The IANA name of a zone another program named, "" when it isn't known. */
export function zoneNamed(name) {
  const text = String(name || "").trim().replace(/^"|"$/gu, "");
  if (!text) return "";
  const own = WINDOWS[text] || validZone(text);
  if (own) return own;
  // "/mozilla.org/20050126_1/Europe/Berlin", "/freeassociation.sourceforge.net/America/Argentina/Salta"
  const parts = text.split("/").filter(Boolean);
  return [3, 2].map((count) => (parts.length > count ? validZone(parts.slice(-count).join("/")) : "")).find(Boolean) || "";
}

const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const two = (value) => String(value).padStart(2, "0");
const offsetText = (ns) => { const minutes = Math.round(ns / 6e10), size = Math.abs(minutes); return `${minutes < 0 ? "-" : "+"}${two(Math.floor(size / 60))}${two(size % 60)}`; };
const wallText = (wall) => `${String(wall.year).padStart(4, "0")}${two(wall.month)}${two(wall.day)}T${two(wall.hour)}${two(wall.minute)}${two(wall.second)}`;

/** The clock changes of a zone in a year: [{ wall (the clock before), from, to, rule }]. */
function changesOf(zone, year) {
  const out = [];
  let at = Temporal.ZonedDateTime.from({ year, month: 1, day: 1, timeZone: zone });
  for (let found = 0; found < 6; found += 1) {
    const next = at.getTimeZoneTransition("next");
    if (!next || next.year !== year) break;
    const before = next.subtract({ seconds: 1 }), wall = next.toInstant().toZonedDateTimeISO("UTC").toPlainDateTime().add({ nanoseconds: before.offsetNanoseconds });
    const nth = wall.day + 7 > wall.daysInMonth ? -1 : Math.ceil(wall.day / 7);
    out.push({ wall, from: before.offsetNanoseconds, to: next.offsetNanoseconds, rule: `FREQ=YEARLY;BYMONTH=${wall.month};BYDAY=${nth}${DAYS[wall.dayOfWeek - 1]}` });
    at = next;
  }
  return out;
}

/** The lines of a VTIMEZONE for a zone, as the clocks change in `year`. */
export function zoneDefinition(zone, year) {
  const changes = changesOf(zone, year);
  const part = (name, from, to, start, rule) => [`BEGIN:${name}`, `DTSTART:${start}`, `TZOFFSETFROM:${offsetText(from)}`, `TZOFFSETTO:${offsetText(to)}`, ...(rule ? [`RRULE:${rule}`] : []), `END:${name}`];
  // Two changes a year repeat; anything else is written as the one offset the year begins with.
  const own = Temporal.ZonedDateTime.from({ year, month: 1, day: 1, timeZone: zone }).offsetNanoseconds;
  const parts = changes.length === 2 ? changes.flatMap(({ wall, from, to, rule }) => part(to > from ? "DAYLIGHT" : "STANDARD", from, to, wallText(wall), rule)) : part("STANDARD", own, own, "19700101T000000");
  return ["BEGIN:VTIMEZONE", `TZID:${zone}`, ...parts, "END:VTIMEZONE"];
}

/** How a zone's clocks go this year, as text: its offsets and the rules of its changes. */
const signature = (standard, daylight, rules) => [standard, daylight, ...[...rules].sort()].join(" ");
function signatureOf(zone) {
  const year = new Date().getUTCFullYear(), changes = changesOf(zone, year), offset = Temporal.ZonedDateTime.from({ year, month: 1, day: 1, timeZone: zone }).offsetNanoseconds;
  if (changes.length !== 2) return signature(offsetText(offset), offsetText(offset), []);
  const [low, high] = changes.map(({ to }) => to).sort((a, b) => a - b);
  return signature(offsetText(low), offsetText(high), changes.map(({ rule }) => rule));
}

let known = null;
/** Signature → [Windows name, IANA name] of the first zone that has it. */
function zonesBySignature() {
  if (!known) {
    known = new Map();
    for (const pair of Object.entries(WINDOWS).sort(([, a], [, b]) => a.startsWith("Etc/") - b.startsWith("Etc/"))) {
      if (!validZone(pair[1])) continue;
      const key = signatureOf(pair[1]);
      if (!known.has(key)) known.set(key, pair);
    }
  }
  return known;
}

/** The zone a described one behaves like: { standard, daylight } are "+0100" offsets, `rules` the RRULEs of its changes. "" when none does. */
export function zoneLike({ standard, daylight = standard, rules = [] }) {
  const plain = (rule) => { const part = Object.fromEntries(rule.toUpperCase().split(";").map((item) => item.split("="))); return `FREQ=YEARLY;BYMONTH=${Number(part.BYMONTH)};BYDAY=${String(part.BYDAY).replace(/^\+/u, "")}`; };
  return zonesBySignature().get(signature(standard, daylight, daylight === standard ? [] : rules.map(plain)))?.[1] || "";
}

/** The Windows name of a zone, for Microsoft: its own, else that of one whose clocks go the same. */
export function windowsZone(zone) {
  if (["UTC", "Etc/UTC", "GMT", "Etc/GMT"].includes(zone)) return "UTC";
  return Object.keys(WINDOWS).find((name) => WINDOWS[name] === zone) || zonesBySignature().get(signatureOf(zone))?.[0] || zone;
}
