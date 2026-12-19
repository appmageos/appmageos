/** Local calendar-date helpers shared by the sidebar and views. */
export function isoLocalDate(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The same day-of-month in the month `delta` away, clamped so Jan 31 + 1 month is Feb 28/29, never March 3. */
export function shiftMonth(date, delta) {
  const d = new Date(date);
  const target = new Date(d.getFullYear(), d.getMonth() + delta, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(d.getDate(), last), 12, 0, 0);
}
