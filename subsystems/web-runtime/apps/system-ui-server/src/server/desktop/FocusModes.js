// Focus modes and per-app notification priority. Pure decisions, no I/O: the
// notification service passes in the settings, the time and what is on screen.
// Design: project/docs/architecture/design/ui/focus-modes-and-notification-priority.md
//
// Taken from macOS Focus (allowed people and apps, time-sensitive alerts break through,
// schedules), Windows Focus / Do Not Disturb (priority list, automatic rules for games, full
// screen and screen sharing) and GNOME (one switch, the centre still keeps everything):
// - A focus mode never loses a notification: it only decides whether it pops up and sounds.
// - Allowed apps and allowed people (from Contacts) get through; so do urgent ones where the
//   mode allows them, and critical system alerts always.
// - Which mode is on: a manual choice (optionally until a time) wins, then a schedule, then an
//   automatic rule (a full-screen game or app, or the screen being shared).

export const PRIORITIES = Object.freeze(["urgent", "normal", "quiet"]);

export const BUILTIN_MODES = Object.freeze([
  Object.freeze({ id: "dnd", name: "Do Not Disturb", icon: "bi-moon-fill", builtin: true, allowApps: [], allowPeople: [], allowUrgent: false, schedule: null, auto: { fullscreen: false, screenShare: false } }),
  Object.freeze({ id: "work", name: "Work", icon: "bi-briefcase-fill", builtin: true, allowApps: ["org.appmage.Calendar", "org.appmage.Mail"], allowPeople: [], allowUrgent: true, schedule: null, auto: { fullscreen: false, screenShare: false } }),
  Object.freeze({ id: "gaming", name: "Gaming", icon: "bi-controller", builtin: true, allowApps: [], allowPeople: [], allowUrgent: false, schedule: null, auto: { fullscreen: false, screenShare: false } }),
]);

const DAYS = [0, 1, 2, 3, 4, 5, 6];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/u;

function cleanList(list, max = 200) {
  return [...new Set((Array.isArray(list) ? list : []).map((v) => String(v || "").trim()).filter(Boolean))].slice(0, max);
}

/** A mode definition as stored: bounded, with every field present. Throws on a bad one. */
export function normalizeMode(raw = {}, { builtin = false } = {}) {
  const id = String(raw.id || "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/u.test(id) || id === "off") throw Object.assign(new Error("A focus mode needs a short id of letters, digits and dashes (not \"off\")"), { code: "INVALID_COMMAND_INPUT" });
  const name = String(raw.name || "").trim().slice(0, 60);
  if (!name) throw Object.assign(new Error("A focus mode needs a name"), { code: "INVALID_COMMAND_INPUT" });
  let schedule = null;
  if (raw.schedule && typeof raw.schedule === "object") {
    const { start, end } = raw.schedule;
    if (!TIME.test(String(start)) || !TIME.test(String(end))) throw Object.assign(new Error("A schedule needs start and end times as HH:MM"), { code: "INVALID_COMMAND_INPUT" });
    const days = [...new Set((Array.isArray(raw.schedule.days) ? raw.schedule.days : DAYS).map(Number).filter((d) => DAYS.includes(d)))].sort();
    if (!days.length) throw Object.assign(new Error("A schedule needs at least one day"), { code: "INVALID_COMMAND_INPUT" });
    schedule = { days, start: String(start), end: String(end) };
  }
  return {
    id, name, icon: String(raw.icon || "bi-bullseye").slice(0, 40), builtin,
    allowApps: cleanList(raw.allowApps), allowPeople: cleanList(raw.allowPeople),
    allowUrgent: raw.allowUrgent !== false,
    schedule,
    auto: { fullscreen: Boolean(raw.auto?.fullscreen), screenShare: Boolean(raw.auto?.screenShare) },
  };
}

/** Every mode: the built-ins (with the person's edits applied) then their own. */
export function listModes(settings = {}) {
  const edits = settings.focusModes && typeof settings.focusModes === "object" ? settings.focusModes : {};
  const out = BUILTIN_MODES.map((base) => {
    const edit = edits[base.id];
    if (!edit || typeof edit !== "object") return { ...base, auto: { ...base.auto } };
    try { return normalizeMode({ ...base, ...edit, id: base.id }, { builtin: true }); } catch { return { ...base, auto: { ...base.auto } }; }
  });
  for (const [id, edit] of Object.entries(edits)) {
    if (BUILTIN_MODES.some((b) => b.id === id)) continue;
    try { out.push(normalizeMode({ ...edit, id })); } catch { /* a broken stored mode is skipped, never fatal */ }
  }
  return out;
}

function minutes(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  return h * 60 + m;
}

/** Whether a schedule covers this moment; overnight ranges (22:00-07:00) run past midnight. */
export function inSchedule(schedule, now = new Date()) {
  if (!schedule) return false;
  const at = now.getHours() * 60 + now.getMinutes();
  const start = minutes(schedule.start);
  const end = minutes(schedule.end);
  const day = now.getDay();
  if (start === end) return schedule.days.includes(day);
  if (start < end) return schedule.days.includes(day) && at >= start && at < end;
  // Overnight: the evening part belongs to today, the morning part to the day it started.
  if (at >= start) return schedule.days.includes(day);
  return at < end && schedule.days.includes((day + 6) % 7);
}

/**
 * The mode that is on now: { mode, source: "presentation"|"manual"|"schedule"|"auto"|null, until }.
 * context: { fullscreen: boolean, screenShare: boolean, presenting: boolean }.
 */
export function activeFocus(settings = {}, now = new Date(), context = {}) {
  const modes = listModes(settings);
  // Presentation mode (PowerService): nothing pops up in front of the audience, whatever else is chosen.
  if (context.presenting) return { mode: { ...BUILTIN_MODES[0] }, source: "presentation", until: null };
  const byId = (id) => modes.find((m) => m.id === id) || null;
  const manual = settings.focusMode ?? (settings.dndEnabled ? "dnd" : null);
  const until = settings.focusUntil ? new Date(settings.focusUntil) : null;
  const expired = until && Number.isFinite(until.getTime()) && until.getTime() <= now.getTime();
  // "off" chosen by hand also holds over a schedule until it ends (focusUntil) or for good.
  if (manual === "off" && !expired && until) return { mode: null, source: "manual", until: until.toISOString() };
  if (manual && manual !== "off" && !expired && byId(manual)) {
    // "Focus until 3, only family gets through": for this time only the people named get through
    // (no apps, no urgent ones), whatever the mode itself lets in (2026-12-09 showcase b1).
    const only = settings.focusOnly && Array.isArray(settings.focusOnly.people) ? settings.focusOnly : null;
    const mode = only ? { ...byId(manual), allowPeople: cleanList(only.people), allowApps: [], allowUrgent: false, only: String(only.label || "").slice(0, 120) || null } : byId(manual);
    return { mode, source: "manual", until: until && !expired ? until.toISOString() : null };
  }
  const scheduled = modes.find((m) => inSchedule(m.schedule, now));
  if (scheduled) return { mode: scheduled, source: "schedule", until: null };
  const auto = modes.find((m) => (m.auto.fullscreen && context.fullscreen) || (m.auto.screenShare && context.screenShare));
  if (auto) return { mode: auto, source: "auto", until: null };
  return { mode: null, source: null, until: null };
}

/** An app's priority: urgent, normal (the default) or quiet. */
export function appPriority(settings = {}, appId) {
  const value = settings.appPriority && typeof settings.appPriority === "object" ? settings.appPriority[appId] : null;
  return PRIORITIES.includes(value) ? value : "normal";
}

function personMatches(allowed, person) {
  if (!person) return false;
  const keys = [person.name, person.address, person.phone].map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
  const digits = (v) => String(v).replace(/\D+/gu, "");
  return allowed.some((entry) => {
    const want = String(entry).trim().toLowerCase();
    if (!want) return false;
    if (keys.includes(want)) return true;
    const d = digits(want);
    return d.length >= 7 && keys.some((k) => digits(k).endsWith(d.slice(-9)));
  });
}

/**
 * How one notification is shown: { toast, sound, reason, mode }. The notification centre keeps
 * every notification whatever this says.
 */
export function decide(notification = {}, settings = {}, now = new Date(), context = {}) {
  const focus = activeFocus(settings, now, context);
  const priority = appPriority(settings, notification.appId);
  const critical = notification.urgency === "critical";
  const urgent = critical || priority === "urgent";
  const mode = focus.mode;
  let allowed = true;
  let reason = "no focus mode";
  if (mode) {
    if (critical) reason = "critical alert";
    else if (notification.appId && mode.allowApps.includes(notification.appId)) reason = "allowed app";
    else if (personMatches(mode.allowPeople, notification.person)) reason = "allowed person";
    else if (urgent && mode.allowUrgent) reason = "urgent app";
    else { allowed = false; reason = `held by ${mode.name}`; }
  }
  // A quiet app never pops up or sounds; it waits in the centre.
  if (allowed && priority === "quiet" && !critical) return { toast: false, sound: false, reason: "quiet app", mode: mode?.id || null, priority };
  return { toast: allowed, sound: allowed, reason, mode: mode?.id || null, priority };
}

/**
 * When "until" means, as an ISO time: an ISO time itself, or a time of day ("15:00", "3 pm", "3")
 * at its next occurrence after now. A bare hour without am/pm is whichever of am/pm comes first.
 * Null when it is not a time.
 */
export function untilTime(text, now = new Date()) {
  const said = String(text || "").trim().toLowerCase();
  if (!said) return null;
  if (/^\d{4}-\d{2}-\d{2}t/u.test(said)) {
    const at = new Date(text);
    return Number.isFinite(at.getTime()) ? at : null;
  }
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/u.exec(said.replace(/\s+/gu, " "));
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2] || 0), half = m[3] ? m[3][0] : null;
  if (hour > 23 || minute > 59 || (half && (hour < 1 || hour > 12))) return null;
  const hours = half ? [hour % 12 + (half === "p" ? 12 : 0)] : hour > 12 || hour === 0 || m[2] && hour >= 13 ? [hour] : [hour, hour + 12 === 24 ? 12 : hour + 12];
  const next = (h) => {
    const at = new Date(now);
    at.setHours(h, minute, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  };
  return hours.map(next).sort((a, b) => a - b)[0];
}
