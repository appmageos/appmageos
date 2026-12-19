// A workflow's own schedule ("every Monday at 09:00"): part of the workflow, so the person's one
// approval covers when it runs as well as what it does, `workflow list` shows it with the next
// run, and deleting the workflow deletes its schedule. Before this a standing job was a workflow
// plus a separate Assistant wake-up that ran it (2026-12-10 s07b on default): the wake-up was set
// while the workflow was never approved, it did not show in the workflow list, and it outlived
// the workflow when that was deleted.
//
// Times are the machine's local time. A time missed while the computer was off is not caught up:
// the next one runs.

export const DAYS = Object.freeze(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]);
const EVERY = Object.freeze(["day", "weekday", "week", "month"]);
const AT = /^([01]\d|2[0-3]):([0-5]\d)$/u;
export const SCHEDULE_EXAMPLE = '"schedule": {"every": "week", "on": "monday", "at": "09:00"}';

/** Errors in a workflow's `schedule`, through the validator's err(at, code, message, expected). */
export function checkSchedule(schedule, err) {
  if (schedule === undefined) return;
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    err("schedule", "BAD_SCHEDULE", '"schedule" is an object: every (day, weekday, week or month), at ("HH:MM", local time), and on for week (a day name) or month (1-28)', SCHEDULE_EXAMPLE);
    return;
  }
  for (const key of Object.keys(schedule)) {
    if (!["every", "at", "on"].includes(key)) err(`schedule.${key}`, "UNKNOWN_KEY", `Unknown schedule key "${key}"`, "every, at, on");
  }
  if (!EVERY.includes(schedule.every)) err("schedule.every", "BAD_SCHEDULE", '"every" is day, weekday (Monday to Friday), week or month', SCHEDULE_EXAMPLE);
  if (typeof schedule.at !== "string" || !AT.test(schedule.at)) err("schedule.at", "BAD_SCHEDULE", '"at" is the local time as "HH:MM" (24-hour)', '"at": "09:00"');
  if (schedule.every === "week" && !DAYS.includes(String(schedule.on).toLowerCase())) err("schedule.on", "BAD_SCHEDULE", 'A weekly schedule names its day in "on"', '"on": "monday"');
  if (schedule.every === "month" && !(Number.isInteger(schedule.on) && schedule.on >= 1 && schedule.on <= 28)) err("schedule.on", "BAD_SCHEDULE", 'A monthly schedule names its day of the month in "on" (1-28)', '"on": 1');
  if ((schedule.every === "day" || schedule.every === "weekday") && schedule.on !== undefined) err("schedule.on", "BAD_SCHEDULE", `"on" is only for "every": "week" or "month"`, '"every": "day", "at": "08:00"');
}

const valid = (schedule) => {
  const errors = [];
  checkSchedule(schedule, () => errors.push(1));
  return schedule && !errors.length;
};

/** The first time the schedule fires strictly after `after` (local time), or null. */
export function nextRunAfter(schedule, after = new Date()) {
  if (!valid(schedule)) return null;
  const [hours, minutes] = schedule.at.split(":").map(Number);
  const start = new Date(after.getFullYear(), after.getMonth(), after.getDate());
  for (let offset = 0; offset <= 62; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hours, minutes, 0, 0);
    if (day <= after) continue;
    const weekday = day.getDay();
    if (schedule.every === "weekday" && (weekday === 0 || weekday === 6)) continue;
    if (schedule.every === "week" && DAYS[weekday] !== String(schedule.on).toLowerCase()) continue;
    if (schedule.every === "month" && day.getDate() !== schedule.on) continue;
    return day;
  }
  return null;
}

/** "every Monday at 09:00": how the schedule is said back to the person. */
export function describeSchedule(schedule) {
  if (!valid(schedule)) return null;
  const day = String(schedule.on).toLowerCase();
  if (schedule.every === "week") return `every ${day[0].toUpperCase()}${day.slice(1)} at ${schedule.at}`;
  if (schedule.every === "month") return `on day ${schedule.on} of every month at ${schedule.at}`;
  if (schedule.every === "weekday") return `every weekday at ${schedule.at}`;
  return `every day at ${schedule.at}`;
}
