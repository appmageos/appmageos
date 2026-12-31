const WORDS = { DAILY: ["Daily", "Every {count} days"], WEEKLY: ["Weekly", "Every {count} weeks"], MONTHLY: ["Monthly", "Every {count} months"], YEARLY: ["Yearly", "Every {count} years"] };
const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** The parts of an event's (first) repeat rule by name, or null when it doesn't repeat. */
export function ruleParts(event) {
  const rule = [event?.recurrence?.rrule || []].flat()[0];
  return rule ? Object.fromEntries(String(rule).replace(/^RRULE:/iu, "").toUpperCase().split(";").filter(Boolean).map((part) => part.split("="))) : null;
}

/** What the editor shows of a rule: { recurrence, every, ends: "never" | "date" | "count", until (YYYY-MM-DD), count }. */
export function repeatChoice(event) {
  const rule = ruleParts(event), every = Number(rule?.INTERVAL) || 1, until = rule && lastDay(event, rule);
  if (!rule || !WORDS[rule.FREQ]) return { recurrence: "none", every: 1, ends: "never", until: "", count: "" };
  return { recurrence: rule.FREQ === "WEEKLY" && rule.BYDAY === "MO,TU,WE,TH,FR" && every === 1 ? "weekdays" : rule.FREQ.toLowerCase(), every, ends: until ? "date" : rule.COUNT ? "count" : "never", until: until || "", count: rule.COUNT || "" };
}

/** The inputs of a save for what was changed in it; Repeat itself is always named. */
export function repeatInputs(now, was) {
  if (now.recurrence === "none") return { recurrence: "none" };
  const ended = now.ends !== was.ends || (now.ends !== "never" && String(now[END[now.ends]]) !== String(was[END[now.ends]]));
  return { recurrence: now.recurrence, ...(now.every !== was.every ? { repeatEvery: now.every } : {}),
    ...(!ended ? {} : now.ends === "date" ? { repeatUntil: now.until } : now.ends === "count" ? { repeatCount: Number(now.count) } : { repeatForever: true }) };
}
const END = { date: "until", count: "count" };

/** The last day of a rule where the event is: UNTIL is a moment in UTC there. */
function lastDay(event, rule) {
  const [, year, month, day, time] = /^(\d{4})(\d{2})(\d{2})(T\d{6}Z)?/u.exec((rule.UNTIL || "").replaceAll("-", "")) || [];
  if (!year) return null;
  if (!time || event.allDay) return `${year}-${month}-${day}`;
  const moment = new Date(`${year}-${month}-${day}T${time.slice(1, 3)}:${time.slice(3, 5)}:${time.slice(5, 7)}Z`);
  try { return moment.toLocaleDateString("en-CA", { timeZone: event.startTimezone || undefined }); } catch { return moment.toLocaleDateString("en-CA"); }
}

/** How an event repeats, in words: "Every 2 weeks, Mon, Wed, until March 28, 2031". */
export function repeatText(event, { t, language }) {
  const rule = ruleParts(event);
  if (!rule || !WORDS[rule.FREQ]) return t(rule ? "Repeats" : "Does not repeat");
  const [once, every] = WORDS[rule.FREQ], count = Number(rule.INTERVAL) || 1, out = [count > 1 ? t(every, { count }) : t(once)];
  const day = (code) => { const at = DAYS.indexOf(code.slice(-2)), nth = code.slice(0, -2); return at < 0 ? code : `${nth ? `${nth}. ` : ""}${new Date(Date.UTC(2023, 0, 1 + at)).toLocaleDateString(language, { weekday: "short", timeZone: "UTC" })}`; };
  if (repeatChoice(event).recurrence === "weekdays") out[0] = t("Every weekday");
  else if (rule.BYDAY) out.push(...rule.BYDAY.split(",").map(day));
  const until = lastDay(event, rule);
  if (until) out.push(t("until {date}", { date: new Date(`${until}T00:00:00Z`).toLocaleDateString(language, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }) }));
  else if (rule.COUNT) out.push(t("{count} times", { count: rule.COUNT }));
  return out.join(", ");
}
