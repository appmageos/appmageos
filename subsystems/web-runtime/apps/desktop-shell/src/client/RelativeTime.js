/** "5 minutes ago", "yesterday", in the person's language (Intl); justNow under a minute; "" for no time. */
export function relativeTime(iso, locale, now = Date.now(), justNow = "") {
  const at = Date.parse(iso || "");
  if (!Number.isFinite(at)) return "";
  const seconds = Math.round((at - now) / 1000);
  if (Math.abs(seconds) < 60 && justNow) return justNow;
  const steps = [["second", 60], ["minute", 60], ["hour", 24], ["day", 7], ["week", 4.35], ["month", 12], ["year", Infinity]];
  let value = seconds;
  for (const [unit, size] of steps) {
    if (Math.abs(value) < size) {
      if (unit === "second") value = 0;
      try { return new Intl.RelativeTimeFormat(locale || undefined, { numeric: "auto" }).format(Math.round(value), unit === "second" ? "minute" : unit); }
      catch { return ""; }
    }
    value /= size;
  }
  return "";
}
