import { newEventMinutes } from "../CalendarStateStore.js";
import { timeField } from "@appmage/app-sdk/time-field";
import { repeatChoice, repeatInputs } from "../repeat-text.js";
import { inSeries } from "../dates.js";
import { esc, safeUrl } from "../escape.js";
import { guestMailNote, guestMailOf, guestMailOptions } from "../guest-mail.js";
export const REMINDERS = [["none", "None"], ["0", "At the start"], ["5", "5 minutes before"], ["10", "10 minutes before"], ["15", "15 minutes before"], ["30", "30 minutes before"], ["60", "1 hour before"], ["1440", "1 day before"]];
/** The Reminder menu's value for an event: a new one gets the default of the settings, and what the menu can't say is kept as it is. */
export function reminderChoice(event, byDefault = 10) {
  if (!event.id && !event.reminders) return byDefault === null ? "none" : REMINDERS.some(([value]) => value === String(byDefault)) ? String(byDefault) : "default";
  const minutes = [...new Set((event.reminders || []).map(item => String(item.minutesBefore)))];
  if (!minutes.length) return "none";
  return minutes.length === 1 && REMINDERS.some(([value]) => value === minutes[0]) ? minutes[0] : "keep";
}
const EVERY = { daily: "Every … days", weekly: "Every … weeks", monthly: "Every … months", yearly: "Every … years" };

/**
 * EventEditorModal
 * Create / Edit event modal dialog for AppMageOS Calendar.
 * Built with full AppMageOS styling, clean form layout, and zero native alerts.
 */
export class EventEditorModal {
  static get log() { return this._log || (this._log = globalThis.window?.Logger ? new window.Logger("EventEditorModal") : { warn() {} }); }
  /**
   * The command a save runs (docs/usage.md, Repeating events). An existing event or occurrence is updated by its id with the
   * chosen scope, never re-created, and only with what was changed here: the rest may have changed in another window meanwhile.
   * For Repeat this also matters because the editor can't express every stored rule. Null when nothing was changed.
   */
  static submission(initialData, fields, initialRepeat, calendarId) {
    const { recurrence, ...rest } = fields;
    if (initialData.id) {
      const same = (a, b) => (a || "").trim() === (b || "").trim(), minute = (time) => Math.floor(Date.parse(time) / 60_000);
      if (same(rest.title, initialData.title || "(Untitled Event)")) delete rest.title;
      for (const key of ["description", "location"]) if (same(rest[key], initialData[key])) delete rest[key];
      if (same(rest.conferenceUrl, initialData.conference?.joinUrl)) delete rest.conferenceUrl;
      const guests = (list) => JSON.stringify((list || []).map((guest) => guest.email));
      if (guests(rest.attendees) === guests(initialData.attendees)) delete rest.attendees;
      if (rest.allDay === Boolean(initialData.allDay) && (rest.allDay ? rest.start === initialData.startDate && rest.end === (initialData.endDate || initialData.startDate)
        : minute(rest.start) === minute(initialData.startAtUtc) && minute(rest.end) === minute(initialData.endAtUtc))) for (const key of ["allDay", "start", "end"]) delete rest[key];
      const input = { eventId: initialData.id, scope: initialData.recurringScope || "event", ...rest, ...(calendarId && initialData.calendarId && calendarId !== initialData.calendarId ? { calendarId } : {}), ...(recurrence !== initialRepeat ? { recurrence } : {}) };
      const changes = Object.keys(input).some((key) => !["eventId", "scope", "acknowledgeRemoteWrite", "notifyAttendees"].includes(key));
      return changes ? { commandId: "calendar.event.update", input } : null;
    }
    return { commandId: "calendar.event.create", input: { calendarId, ...rest, recurrence } };
  }
  static show(initialData = {}, store, onSave = null) {
    const existing = document.querySelector(".event-editor-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop event-editor-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const isEdit = Boolean(initialData.id);
    const calendars = store.state.calendars.filter(c => c.capabilities?.create !== false);
    const defaultCalId = initialData.calendarId || store.getDefaultCalendarId();
    // Why an event can't be put into another calendar here; empty when it can.
    const staysBecause = !isEdit ? "" : store.state.calendars.find(c => c.id === initialData.calendarId)?.providerType !== "local"
      ? "This event stays in its online calendar. To move it, add it to the other calendar and delete it here."
      : inSeries(initialData) && !initialData.isRecurringMaster && initialData.recurringScope !== "series" ? "Only the whole series can move to another calendar: choose All events." : "";
    const toLocalDateStr = (d) => {
      const dateObj = typeof d === "string" ? new Date(d) : d;
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, "0");
      const day = String(dateObj.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };
    const toLocalTimeStr = (d) => {
      const dateObj = typeof d === "string" ? new Date(d) : d;
      const h = String(dateObj.getHours()).padStart(2, "0");
      const m = String(dateObj.getMinutes()).padStart(2, "0");
      return `${h}:${m}`;
    };
    const now = new Date();
    const isAllDay = Boolean(initialData.allDay);
    const startDate = initialData.startDate || (initialData.startAtUtc ? toLocalDateStr(initialData.startAtUtc) : toLocalDateStr(now));
    const startTime = initialData.startAtUtc ? toLocalTimeStr(initialData.startAtUtc) : "09:00";
    const newEnd = new Date(new Date(`${startDate}T${startTime}:00`).getTime() + newEventMinutes(store.state) * 60_000);
    const endDate = initialData.endDate || toLocalDateStr(initialData.endAtUtc || newEnd);
    const endTime = initialData.endAtUtc ? toLocalTimeStr(initialData.endAtUtc) : toLocalTimeStr(newEnd);
    const repeatWas = repeatChoice(initialData), recurrenceSelectVal = repeatWas.recurrence;
    const initialReminder = reminderChoice(initialData, store.state.defaultReminderMinutes);
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:560px; max-height:88vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Modal Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-${isEdit ? 'pencil-square' : 'calendar-plus'}" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-text-primary);">${esc(store.t?.(isEdit ? "Edit Event" : "New Event") ?? (isEdit ? "Edit Event" : "New Event"))}</h3>
          </div>
          <button id="btn-close-editor-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
        <!-- Form Body -->
        <form id="event-editor-form" style="flex:1; overflow-y:auto; padding:20px; display:flex; flex-direction:column; gap:16px;">
          <!-- Title -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Event Title *">Event Title *</label>
            <input type="text" id="event-title" required value="${esc(initialData.title || "")}" placeholder="Add title" data-i18n-placeholder="Add title" style="width:100%; height:38px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:calc(var(--os-text-base) * 1.071); font-weight:600; box-sizing:border-box;">
          </div>
          <!-- Calendar & Repeat Row -->
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Calendar">Calendar</label>
              <select id="event-calendar" ${staysBecause ? `disabled aria-describedby="event-calendar-note"` : ""} style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                ${calendars.map(c => `<option value="${esc(c.id)}" ${c.id === defaultCalId ? 'selected' : ''} data-i18n-skip>${esc(c.name)}</option>`).join("")}
              </select>
              ${staysBecause ? `<div id="event-calendar-note" style="color:var(--os-text-secondary); font-size:var(--os-text-2xs); margin-top:4px;" data-i18n="${esc(staysBecause)}">${esc(staysBecause)}</div>` : ""}
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Repeat">Repeat</label>
              <select id="event-repeat" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                <option value="none" ${recurrenceSelectVal === 'none' ? 'selected' : ''} data-i18n="Does not repeat">Does not repeat</option>
                <option value="daily" ${recurrenceSelectVal === 'daily' ? 'selected' : ''} data-i18n="Daily">Daily</option>
                <option value="weekdays" ${recurrenceSelectVal === 'weekdays' ? 'selected' : ''} data-i18n="Every weekday">Every weekday</option>
                <option value="weekly" ${recurrenceSelectVal === 'weekly' ? 'selected' : ''} data-i18n="Weekly">Weekly</option>
                <option value="monthly" ${recurrenceSelectVal === 'monthly' ? 'selected' : ''} data-i18n="Monthly">Monthly</option>
                <option value="yearly" ${recurrenceSelectVal === 'yearly' ? 'selected' : ''} data-i18n="Yearly">Yearly</option>
              </select>
            </div>
          </div>
          <!-- How often it repeats, and until when -->
          <div id="event-repeat-more" style="display:none; grid-template-columns:repeat(auto-fit, minmax(130px, 1fr)); gap:10px;">
            <div id="event-repeat-every-box">
              <label for="event-repeat-every" id="event-repeat-every-label" data-i18n-skip style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;"></label>
              <input type="number" id="event-repeat-every" min="1" max="999" step="1" value="${esc(repeatWas.every)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
            </div>
            <div>
              <label for="event-repeat-ends" style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Repeat ends">Repeat ends</label>
              <select id="event-repeat-ends" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
                <option value="never" ${repeatWas.ends === "never" ? "selected" : ""} data-i18n="Never">Never</option>
                <option value="date" ${repeatWas.ends === "date" ? "selected" : ""} data-i18n="On a date">On a date</option>
                <option value="count" ${repeatWas.ends === "count" ? "selected" : ""} data-i18n="After a number of times">After a number of times</option>
              </select>
            </div>
            <div id="event-repeat-until-box">
              <label for="event-repeat-until" style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Last day">Last day</label>
              <input type="date" id="event-repeat-until" value="${esc(repeatWas.until)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
            </div>
            <div id="event-repeat-count-box">
              <label for="event-repeat-count" style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Times">Times</label>
              <input type="number" id="event-repeat-count" min="1" max="999" step="1" value="${esc(repeatWas.count)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
            </div>
          </div>
          <div id="event-repeat-error" role="alert" data-i18n-skip style="display:none; color:var(--os-danger); font-size:var(--os-text-xs);"></div>
          <!-- Date & Time Section -->
          <div style="background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-sm); padding:12px; display:flex; flex-direction:column; gap:12px;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
              <label style="font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8);" data-i18n="Schedule">Schedule</label>
              <label style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs); font-weight:600; color:var(--os-text-primary); cursor:pointer;">
                <input type="checkbox" id="event-allday" ${isAllDay ? 'checked' : ''} style="cursor:pointer;">
                <span data-i18n="All day">All day</span>
              </label>
            </div>
            <!-- Start Row -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Starts">Starts</label>
                <input type="date" id="event-start-date" value="${esc(startDate)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
              </div>
              <div id="start-time-wrapper" style="${isAllDay ? 'display:none;' : ''}">
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" for="event-start-time" data-i18n="Time">Time</label>
                <input type="text" id="event-start-time" value="${esc(startTime)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
              </div>
            </div>
            <!-- End Row -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Ends">Ends</label>
                <input type="date" id="event-end-date" value="${esc(endDate)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
              </div>
              <div id="end-time-wrapper" style="${isAllDay ? 'display:none;' : ''}">
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" for="event-end-time" data-i18n="Time">Time</label>
                <input type="text" id="event-end-time" value="${esc(endTime)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
              </div>
            </div>
          </div>
          <div id="event-time-error" role="alert" style="color:var(--os-danger); font-size:var(--os-text-xs); margin-top:-8px; display:none;"></div>
          <!-- Location -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Location">Location</label>
            <div style="position:relative;">
              <input type="text" id="event-location" value="${esc(initialData.location || "")}" placeholder="Add location or room" data-i18n-placeholder="Add location or room" style="width:100%; height:34px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
            </div>
          </div>
          <!-- Meeting link -->
          <div style="background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-sm); padding:12px; display:flex; flex-direction:column; gap:10px;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
              <label style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm); font-weight:600; color:var(--os-text-primary); cursor:pointer;">
                <input type="checkbox" id="event-add-meet" ${initialData.conference?.joinUrl ? 'checked' : ''} style="cursor:pointer;">
                <i class="bi bi-camera-video" style="color:var(--os-accent, #3b82f6);"></i>
                <span data-i18n="Video meeting link">Video meeting link</span>
              </label>
            </div>
            <div id="meet-url-wrapper" style="${initialData.conference?.joinUrl ? '' : 'display:none;'}">
              <input type="text" id="event-meet-url" placeholder="Paste the link of your meeting" data-i18n-placeholder="Paste the link of your meeting" value="${esc(initialData.conference?.joinUrl || "")}" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
              <div id="meet-url-error" style="color:var(--os-danger); font-size:var(--os-text-2xs); margin-top:4px; display:none;" data-i18n="Paste the full https link of the meeting, or switch this off.">Paste the full https link of the meeting, or switch this off.</div>
              <div style="color:var(--os-text-muted, #94a3b8); font-size:var(--os-text-2xs); margin-top:4px;" data-i18n="Guests don't get this link. Add it to the description for them.">Guests don't get this link. Add it to the description for them.</div>
            </div>
          </div>
          <!-- Guests / Attendees with Contacts Autocomplete -->
          <div style="position:relative;">
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Guests & Attendees">Guests & Attendees</label>
            <div id="attendees-chip-box" style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:6px;"></div>
            <div style="position:relative;">
              <input type="text" id="event-guest-input" placeholder="Type contact name or email and press Enter..." data-i18n-placeholder="Type contact name or email and press Enter..." style="width:100%; height:34px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              <div id="contacts-suggestions" style="position:absolute; top:calc(100% + 4px); left:0; right:0; background:var(--os-surface-overlay, #1c1c28); border:1px solid var(--os-border-color, rgba(255,255,255,0.14)); border-radius:var(--os-radius-sm); max-height:160px; overflow-y:auto; z-index:100; box-shadow:0 12px 30px color-mix(in srgb, var(--os-shadow-color) 50%, transparent); display:none; flex-direction:column;"></div>
            </div>
          </div>
          <!-- Whether the account mails the guests -->
          <div id="guest-mail-wrapper" style="display:none;">
            <label for="event-guest-mail" style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Email guests">Email guests</label>
            <select id="event-guest-mail" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;"></select>
            <div id="guest-mail-note" role="status" style="color:var(--os-text-muted, #94a3b8); font-size:var(--os-text-2xs); margin-top:4px;"></div>
          </div>
          <!-- Reminders -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Reminder">Reminder</label>
            <select id="event-reminder" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              ${[...(initialReminder === "keep" ? [["keep", "As it is now"]] : initialReminder === "default" ? [["default", "As in the settings"]] : []), ...REMINDERS].map(([value, label]) => `<option value="${value}" ${value === initialReminder ? "selected" : ""} data-i18n="${label}">${label}</option>`).join("")}
            </select>
          </div>
          <!-- Description -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Description / Notes">Description / Notes</label>
            <textarea id="event-desc" rows="3" placeholder="Add description, agenda or meeting notes" data-i18n-placeholder="Add description, agenda or meeting notes" style="width:100%; padding:8px 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box; resize:vertical;">${esc(initialData.description || "")}</textarea>
          </div>
          <!-- Footer Actions -->
          <div id="event-save-error" role="alert" style="color:var(--os-danger); font-size:var(--os-text-sm); display:none;"></div>
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:8px; padding-top:14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
            <button type="button" id="btn-editor-cancel" style="height:36px; padding:0 16px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); color:var(--os-text-primary); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="submit" id="btn-editor-save" style="height:36px; padding:0 20px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Save">Save</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(backdrop);
    const alldayCb = backdrop.querySelector("#event-allday");
    const startTimeWrapper = backdrop.querySelector("#start-time-wrapper");
    const endTimeWrapper = backdrop.querySelector("#end-time-wrapper");
    const startTimeInput = backdrop.querySelector("#event-start-time");
    const endTimeInput = backdrop.querySelector("#event-end-time");
    const clock = { hour12: store.state.use24h === false };
    const startTimeField = timeField(startTimeInput, clock), endTimeField = timeField(endTimeInput, clock);
    alldayCb.onchange = () => {
      startTimeWrapper.style.display = alldayCb.checked ? "none" : "block";
      endTimeWrapper.style.display = alldayCb.checked ? "none" : "block";
    };
    // Moving the start moves the end along, so an event keeps its length.
    const startDateInput = backdrop.querySelector("#event-start-date");
    const endDateInput = backdrop.querySelector("#event-end-date");
    const timeError = backdrop.querySelector("#event-time-error");
    const moment = (date, time) => !date.value || (!alldayCb.checked && !time.value) ? NaN : new Date(`${date.value}T${alldayCb.checked ? "00:00" : time.value}:00`).getTime();
    let begins = moment(startDateInput, startTimeField);
    startDateInput.onchange = startTimeInput.onchange = () => {
      const next = moment(startDateInput, startTimeField), end = moment(endDateInput, endTimeField);
      if (Number.isFinite(next) && Number.isFinite(begins) && Number.isFinite(end) && end >= begins) {
        const moved = new Date(end + next - begins);
        endDateInput.value = toLocalDateStr(moved);
        if (!alldayCb.checked) endTimeField.value = toLocalTimeStr(moved);
      }
      if (Number.isFinite(next)) begins = next;
      timeError.style.display = "none";
    };
    endDateInput.onchange = endTimeInput.onchange = () => { timeError.style.display = "none"; };
    // Meeting link
    const addMeetCb = backdrop.querySelector("#event-add-meet");
    const meetWrapper = backdrop.querySelector("#meet-url-wrapper");
    const meetInput = backdrop.querySelector("#event-meet-url");
    const meetError = backdrop.querySelector("#meet-url-error");
    addMeetCb.onchange = () => {
      meetWrapper.style.display = addMeetCb.checked ? "block" : "none";
      meetError.style.display = "none";
      if (addMeetCb.checked) meetInput.focus();
    };
    // Attendees & Contacts autocomplete
    const attendeeBox = backdrop.querySelector("#attendees-chip-box");
    const guestInput = backdrop.querySelector("#event-guest-input");
    const contactsDropdown = backdrop.querySelector("#contacts-suggestions");
    let currentAttendees = (initialData.attendees || []).map(a => ({
      email: a.email || a.value || "",
      displayName: a.displayName || a.name || a.email?.split("@")[0] || "",
      isSelf: a.isSelf === true
    })).filter(a => a.email);
    // The choice follows the guests and the calendar: shown only when somebody could be mailed.
    const guestMailWrapper = backdrop.querySelector("#guest-mail-wrapper");
    const guestMailSelect = backdrop.querySelector("#event-guest-mail");
    const guestMailNoteEl = backdrop.querySelector("#guest-mail-note");
    const calendarSelect = backdrop.querySelector("#event-calendar");
    const translate = (key) => globalThis.window?.appClient?.t?.(key) ?? key;
    let guestMail = "all";
    const involved = () => [...(initialData.id ? initialData.attendees || [] : []), ...currentAttendees]; // somebody taken off is told too
    const guestNotices = () => guestMailOf(store.state.calendars, { calendarId: staysBecause ? initialData.calendarId : calendarSelect.value, attendees: involved() });
    const renderGuestMail = () => {
      const notices = guestNotices();
      const guests = involved().some(a => a.isSelf !== true);
      guestMailWrapper.style.display = guests ? "block" : "none";
      guestMailSelect.style.display = notices ? "block" : "none";
      if (notices) {
        guestMailSelect.innerHTML = guestMailOptions(notices).map(({ value, label }) => `<option value="${esc(value)}" ${value === guestMail ? "selected" : ""}>${esc(translate(label))}</option>`).join("");
        guestMailSelect.value = guestMail;
      }
      guestMailNoteEl.textContent = translate(guestMailNote({ notices, choice: guestMail, guests }));
    };
    guestMailSelect.onchange = () => { guestMail = guestMailSelect.value; renderGuestMail(); };
    calendarSelect.onchange = renderGuestMail;
    const renderAttendeeChips = () => {
      attendeeBox.innerHTML = currentAttendees.map((a, idx) => `
        <div style="display:inline-flex; align-items:center; gap:6px; background:color-mix(in srgb, var(--os-accent) 15%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 30%, transparent); color:var(--os-accent); padding:3px 8px; border-radius:var(--os-radius-md); font-size:var(--os-text-xs);">
          <span>${a.displayName ? `<span data-i18n-skip>${esc(a.displayName)}</span> (${esc(a.email)})` : esc(a.email)}</span>
          <span class="remove-attendee-btn" data-idx="${idx}" style="cursor:pointer; font-weight:700; color:var(--os-danger); margin-inline-start:2px;">✕</span>
        </div>
      `).join("");
      attendeeBox.querySelectorAll(".remove-attendee-btn").forEach(btn => {
        btn.onclick = () => {
          const idx = parseInt(btn.getAttribute("data-idx"), 10);
          currentAttendees.splice(idx, 1);
          renderAttendeeChips();
        };
      });
      renderGuestMail();
    };
    renderAttendeeChips();
    const addAttendee = (email, name = "") => {
      const cleanEmail = email.trim().toLowerCase();
      if (!cleanEmail || !cleanEmail.includes("@")) return;
      if (!currentAttendees.some(a => a.email.toLowerCase() === cleanEmail)) {
        currentAttendees.push({
          email: cleanEmail,
          displayName: name || cleanEmail.split("@")[0],
          role: "required",
          responseStatus: "needs_action"
        });
        renderAttendeeChips();
      }
      guestInput.value = "";
      contactsDropdown.style.display = "none";
    };
    let contactDebounce = null;
    guestInput.oninput = (e) => {
      const q = e.target.value.trim();
      clearTimeout(contactDebounce);
      if (!q) {
        contactsDropdown.style.display = "none";
        return;
      }
      contactDebounce = setTimeout(async () => {
        try {
          const res = await store.rpc("ContactsRpc.searchContacts", { query: q, limit: 6 });
          const contacts = Array.isArray(res) ? res : (res?.contacts || []);
          if (contacts.length > 0) {
            contactsDropdown.style.display = "flex";
            contactsDropdown.innerHTML = contacts.map(c => {
              const primaryEmail = c.emails?.[0]?.value || c.email || "";
              const name = c.displayName || [c.givenName, c.familyName].filter(Boolean).join(' ') || primaryEmail;
              return `
                <div class="contact-suggestion-item" data-email="${esc(primaryEmail)}" data-name="${esc(name)}" style="padding:8px 12px; cursor:pointer; display:flex; align-items:center; justify-content:space-between; border-bottom:1px solid color-mix(in srgb, var(--os-text-primary) 5%, transparent);">
                  <div style="display:flex; flex-direction:column;">
                    <span style="font-size:var(--os-text-sm); font-weight:600; color:var(--os-text-primary);" data-i18n-skip>${esc(name)}</span>
                    <span style="font-size:var(--os-text-2xs); color:var(--os-text-muted);">${esc(primaryEmail)}</span>
                  </div>
                  <i class="bi bi-person-plus" style="color:var(--os-accent, #3b82f6); font-size:var(--os-text-base);"></i>
                </div>
              `;
            }).join("");
            contactsDropdown.querySelectorAll(".contact-suggestion-item").forEach(item => {
              item.onclick = () => {
                const em = item.getAttribute("data-email");
                const nm = item.getAttribute("data-name");
                addAttendee(em, nm);
              };
            });
          } else {
            contactsDropdown.style.display = "none";
          }
        } catch {
          contactsDropdown.style.display = "none";
        }
      }, 150);
    };
    guestInput.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === ",") {
        e.preventDefault();
        addAttendee(guestInput.value);
      } else if (e.key === "Escape") {
        if (contactsDropdown.style.display !== "none") e.stopPropagation(); // the first Escape closes the list only
        contactsDropdown.style.display = "none";
      }
    };
    // Escape cancels while nothing was entered; after that only Cancel does, so a key can't lose what was typed.
    let edited = false;
    backdrop.querySelector("#event-editor-form").oninput = () => { edited = true; };
    backdrop.onkeydown = (e) => { if (e.key === "Escape" && !edited) { e.stopPropagation(); closeModal(); } };
    setTimeout(() => backdrop.querySelector("#event-title")?.focus());
    // Repeat
    const repeatField = (name) => backdrop.querySelector("#event-repeat" + name);
    const repeatError = repeatField("-error"), words = (key, values) => store.t?.(key, values) ?? key;
    const showRepeat = () => {
      const chosen = repeatField("").value, ends = repeatField("-ends").value;
      repeatField("-more").style.display = chosen === "none" ? "none" : "grid";
      repeatField("-every-box").style.display = chosen === "weekdays" ? "none" : "block";
      repeatField("-every-label").textContent = words(EVERY[chosen] || "");
      repeatField("-until-box").style.display = ends === "date" ? "block" : "none";
      repeatField("-count-box").style.display = ends === "count" ? "block" : "none";
      repeatError.style.display = "none";
    };
    for (const name of ["", "-ends"]) repeatField(name).onchange = showRepeat;
    showRepeat();
    /** What is chosen now, or null after saying what is wrong with it. */
    const readRepeat = (startDay) => {
      const recurrence = repeatField("").value, now = { recurrence, every: recurrence === "weekdays" ? 1 : Number(repeatField("-every").value), ends: repeatField("-ends").value, until: repeatField("-until").value, count: repeatField("-count").value };
      const whole = (value) => Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 999;
      const [wrong, field] = recurrence === "none" ? [] : !whole(now.every) ? ["Enter a number from 1 to 999.", "-every"]
        : now.ends === "date" && !(now.until >= startDay) ? ["The last day must be the day of the event or later.", "-until"]
          : now.ends === "count" && !whole(now.count) ? ["Enter a number from 1 to 999.", "-count"]
            : recurrence === "weekdays" && recurrence !== repeatWas.recurrence && [0, 6].includes(new Date(`${startDay}T12:00:00`).getDay()) ? ["Every weekday starts on a day from Monday to Friday. Choose another start day.", ""] : [];
      repeatError.style.display = wrong ? "block" : "none";
      if (!wrong) return now;
      repeatError.textContent = words(wrong);
      repeatError.scrollIntoView?.({ block: "center" });
      repeatField(field).focus();
      return null;
    };
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-editor-modal").onclick = closeModal;
    backdrop.querySelector("#btn-editor-cancel").onclick = closeModal;
    backdrop.querySelector("#event-editor-form").onsubmit = async (e) => {
      e.preventDefault();
      const title = backdrop.querySelector("#event-title").value.trim() || "(Untitled Event)";
      const calendarId = staysBecause ? initialData.calendarId : backdrop.querySelector("#event-calendar").value;
      const allDay = alldayCb.checked;
      const sDate = backdrop.querySelector("#event-start-date").value;
      const eDate = backdrop.querySelector("#event-end-date").value || sDate;
      const sTime = startTimeField.value, eTime = endTimeField.value;
      const sayAtTimes = (text) => { timeError.textContent = text; timeError.style.display = "block"; timeError.scrollIntoView?.({ block: "center" }); };
      if (!allDay && (!sTime || !eTime)) {
        sayAtTimes(words("Enter a time, for example {example}.", { example: startTimeField.example() }));
        (sTime ? endTimeField : startTimeField).refuse();
        return;
      }
      const location = backdrop.querySelector("#event-location").value.trim() || null;
      const description = backdrop.querySelector("#event-desc").value.trim() || null;
      const addMeet = addMeetCb.checked;
      const reminder = backdrop.querySelector("#event-reminder").value;
      // A link the person has: a meeting can't be made here, and none is made up.
      let conferenceUrl = "";
      if (addMeet) {
        const typed = meetInput.value.trim();
        const link = typed && !/^[a-z][a-z0-9+.-]*:/iu.test(typed) ? `https://${typed}` : typed.replace(/^http:/iu, "https:");
        const valid = !/\s/u.test(link) && URL.canParse(link) && new URL(link).protocol === "https:" && new URL(link).hostname.includes(".");
        meetError.style.display = valid ? "none" : "block";
        if (!valid) {
          meetInput.focus();
          return;
        }
        conferenceUrl = link;
      }
      // If text left in guest input, add it
      if (guestInput.value.trim()) {
        addAttendee(guestInput.value);
      }
      let startAtUtc = null;
      let endAtUtc = null;
      if (!allDay) {
        const [sy, sm, sd] = sDate.split("-").map(Number);
        const [sh, smin] = sTime.split(":").map(Number);
        startAtUtc = new Date(sy, sm - 1, sd, sh, smin, 0).toISOString();
        const [ey, em, ed] = eDate.split("-").map(Number);
        const [eh, emin] = eTime.split(":").map(Number);
        endAtUtc = new Date(ey, em - 1, ed, eh, emin, 0).toISOString();
      }
      // Said beside the times, inside the dialog: the window's own notice is behind it.
      if (allDay ? eDate < sDate : endAtUtc <= startAtUtc) {
        sayAtTimes(words("The end must be after the start."));
        (allDay || eDate < sDate ? endDateInput : endTimeInput).focus();
        return;
      }
      timeError.style.display = "none";
      const repeat = readRepeat(sDate);
      if (!repeat) return;
      // The same verified command an agent runs. The form is the human's deliberate act, so it acknowledges remote writes and says
      // whether the guests are mailed; an agent must opt in to both.
      const fields = {
        title,
        description: description || "",
        location: location || "",
        allDay,
        start: allDay ? sDate : startAtUtc,
        end: allDay ? eDate : endAtUtc,
        ...repeatInputs(repeat, repeatWas),
        conferenceUrl,
        attendees: currentAttendees.map(item => ({ email: item.email, ...(item.displayName ? { displayName: item.displayName } : {}) })),
        // Sent for a new event, and for a stored one only when it was changed here.
        ...(["keep", "default"].includes(reminder) || (initialData.id && reminder === initialReminder) ? {} : reminder === "none" ? { noReminder: true } : { reminderMinutes: Number(reminder) }),
        acknowledgeRemoteWrite: true,
        notifyAttendees: guestNotices() ? guestMail : "none"
      };
      const saveError = backdrop.querySelector("#event-save-error");
      saveError.style.display = "none";
      try {
        const change = EventEditorModal.submission(initialData, fields, recurrenceSelectVal, calendarId);
        if (change) await store.execute(change.commandId, change.input);
      } catch (err) {
        this.log.warn("Event not saved", { code: err.code, message: err.message });
        const words = err.code === "ACCOUNT_BEING_REMOVED" ? "This account is being removed." : "The event wasn't saved. Check what you entered and try again.";
        saveError.textContent = store.t?.(words) ?? words;
        saveError.style.display = "block";
        saveError.scrollIntoView?.({ block: "end" });
        return;
      }
      closeModal();
      if (onSave) onSave();
    };
  }
}
