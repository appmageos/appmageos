// A field for a time of day, typed as people write it: "9", "930", "1130p", "11:30 pm", "14.30". The engine's own time field stays in
// the part it is in, so a time typed as digits ends up as another one. Used by Calendar, Settings and the schedule picker.
import { sessionFormatsTag } from "./OsRegionFormats.js";

const STEP = 15;
const ZEROS = [0x0660, 0x06F0, 0x0966, 0x0BE6]; // Arabic, Persian, Devanagari and Tamil digits
const plain = (text) => String(text ?? "").replace(/\p{Nd}/gu, (char) => { const zero = ZEROS.find((first) => char.codePointAt(0) >= first && char.codePointAt(0) < first + 10); return zero ? String(char.codePointAt(0) - zero) : char; })
  .toLowerCase().replace(/[\s\u200e\u200f.]+/gu, (gap) => (gap.includes(".") ? "." : " ")).trim();
const two = (number) => String(number).padStart(2, "0");
const formatter = ({ hour12, language } = {}) => new Intl.DateTimeFormat(language || sessionFormatsTag() || globalThis.document?.documentElement?.lang || undefined, { hour: "numeric", minute: "2-digit", numberingSystem: "latn", ...(typeof hour12 === "boolean" ? { hourCycle: hour12 ? "h12" : "h23" } : {}) });
const at = (hour, minute = 0) => new Date(2000, 0, 1, hour, minute);
const bare = (word) => plain(word).replace(/[\s.]/gu, "");

/** "HH:MM" of what was typed, "" when it is no time. `afternoon`: a time without am or pm is meant after noon. */
export function readTime(text, { language, afternoon = false } = {}) {
  const typed = plain(text), found = /^(\d{1,2})(?:\s?[:.h]\s?)?(\d{2})?\s?(\D*)$/u.exec(typed) || /^(\D+?)\s?(\d{1,2})[:.h]?(\d{2})?$/u.exec(typed);
  if (!found) return "";
  const [digits, minutes, mark] = /^\d/u.test(typed) ? found.slice(1) : [found[2], found[3], found[1]];
  const word = bare(mark), hour = Number(digits), minute = Number(minutes || 0);
  if (hour > 23 || minute > 59) return "";
  if (!word || word === "h") return `${two(afternoon && hour > 0 && hour < 12 && !digits.startsWith("0") ? hour + 12 : hour)}:${two(minute)}`;
  const named = (moment) => bare(formatter({ hour12: true, language }).formatToParts(moment).find((part) => part.type === "dayPeriod")?.value);
  const late = ["p", "pm", named(at(21))].includes(word);
  if (!late && !["a", "am", named(at(9))].includes(word)) return "";
  if (hour > 12) return late ? `${two(hour)}:${two(minute)}` : "";
  return `${two((hour % 12) + (late ? 12 : 0))}:${two(minute)}`;
}

/** "HH:MM" as the person reads times. */
export function showTime(time, options = {}) {
  const [, hour, minute] = /^(\d{2}):(\d{2})/u.exec(time || "") || [];
  if (!hour) return "";
  // Only what readTime understands: some languages write words around the time.
  const parts = formatter(options).formatToParts(at(Number(hour), Number(minute))), find = (type) => parts.findIndex((part) => part.type === type);
  const shown = `${parts[find("hour")].value}:${minute}`, period = parts[find("dayPeriod")]?.value;
  return !period ? shown : find("dayPeriod") < find("hour") ? `${period} ${shown}` : `${shown} ${period}`;
}

/**
 * Makes a text input a time field. Attach it before the page's own change handler, which then sees the time that was understood.
 * @param {HTMLInputElement} input its value is "HH:MM" at first
 * @param {{ hour12?: boolean, language?: string, rpc?: Function }} [options] without hour12 the person's clock setting, read with `rpc`
 * @returns {{ value: string, example: () => string, refuse: () => void }} value: "HH:MM", "" for what is no time; refuse() marks the field and goes to it
 */
export function timeField(input, { rpc = null, ...options } = {}) {
  const twelve = () => (typeof options.hour12 === "boolean" ? options.hour12 : formatter(options).resolvedOptions().hour12 === true);
  let last = readTime(input.value, options);
  const mark = (wrong) => { input.setAttribute("aria-invalid", String(wrong)); input.style.boxShadow = wrong ? "0 0 0 1px var(--os-danger)" : ""; };
  /** The time in the field: one without am or pm stays in the half of the day the field was in. */
  const typed = () => readTime(input.value, { ...options, afternoon: twelve() && last >= "12:00" });
  const show = (time) => { last = time; input.value = showTime(time, options); mark(false); };
  if (last) show(last);
  if (rpc && typeof options.hour12 !== "boolean") Promise.resolve(rpc("OSConfigurationRpc.getSettings", { name: "locale" })).then((settings) => {
    if (typeof settings?.use24h !== "boolean") return;
    const untouched = input.value === showTime(last, options);
    options.hour12 = !settings.use24h;
    if (untouched) show(last);
  }).catch(() => {}); // the region's way stays
  input.autocomplete = "off";
  input.addEventListener("focus", () => setTimeout(() => input.select()));
  input.addEventListener("change", () => {
    const time = typed();
    if (time) show(time); else mark(true);
  });
  input.addEventListener("keydown", (event) => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const [hour, minute] = (typed() || last || "00:00").split(":").map(Number), now = hour * 60 + minute;
    const next = ((event.key === "ArrowUp" ? Math.floor(now / STEP) + 1 : Math.ceil(now / STEP) - 1) * STEP + 1440) % 1440;
    show(`${two(Math.floor(next / 60))}:${two(next % 60)}`);
    for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true }));
  });
  return { get value() { return typed(); }, set value(time) { show(time); }, example: () => showTime("09:30", options), refuse() { mark(true); input.focus(); } };
}
