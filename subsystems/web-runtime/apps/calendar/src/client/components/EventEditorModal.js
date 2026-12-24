import { esc, safeUrl } from "../escape.js";
import { guestMailNote, guestMailOf, guestMailOptions } from "../guest-mail.js";
/**
 * EventEditorModal
 * Create / Edit event modal dialog for AppMageOS Calendar.
 * Built with full AppMageOS styling, clean form layout, and zero native alerts.
 */
export class EventEditorModal {
  /**
   * The command a save runs (docs/usage.md, Repeating events). An existing event or occurrence is updated by its id with the
   * chosen scope, never re-created; Repeat is sent only when it changed, since the menu can't express the full stored rule.
   */
  static submission(initialData, fields, initialRepeat, calendarId) {
    const { recurrence, ...rest } = fields;
    if (initialData.id) {
      return { commandId: "calendar.event.update", input: { eventId: initialData.id, scope: initialData.recurringScope || "event", ...rest, ...(recurrence !== initialRepeat ? { recurrence } : {}) } };
    }
    return { commandId: "calendar.event.create", input: { calendarId, ...rest, recurrence } };
  }
  static show(initialData = {}, store, onSave = null) {
    const existing = document.querySelector(".event-editor-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop event-editor-modal-backdrop";
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const isEdit = Boolean(initialData.id);
    const calendars = store.state.calendars.filter(c => c.capabilities?.create !== false);
    const defaultCalId = initialData.calendarId || store.getDefaultCalendarId();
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
    const endDate = initialData.endDate || (initialData.endAtUtc ? toLocalDateStr(initialData.endAtUtc) : startDate);
    const startTime = initialData.startAtUtc ? toLocalTimeStr(initialData.startAtUtc) : "09:00";
    const endTime = initialData.endAtUtc ? toLocalTimeStr(initialData.endAtUtc) : "10:00";
    const recurrenceRule = initialData.recurrence?.rrule ? (Array.isArray(initialData.recurrence.rrule) ? initialData.recurrence.rrule[0] : initialData.recurrence.rrule) : "";
    let recurrenceSelectVal = "none";
    if (recurrenceRule.includes("FREQ=DAILY")) recurrenceSelectVal = "daily";
    else if (recurrenceRule.includes("FREQ=WEEKLY")) recurrenceSelectVal = "weekly";
    else if (recurrenceRule.includes("FREQ=MONTHLY")) recurrenceSelectVal = "monthly";
    else if (recurrenceRule.includes("FREQ=YEARLY")) recurrenceSelectVal = "yearly";
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:560px; max-height:88vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Modal Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-${isEdit ? 'pencil-square' : 'calendar-plus'}" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);">${isEdit ? 'Edit Event' : 'Create Event'}</h3>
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
            <input type="text" id="event-title" required value="${esc(initialData.title || "")}" placeholder="Add title" data-i18n-placeholder="Add title" style="width:100%; height:38px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:calc(var(--os-text-base) * 1.071); font-weight:600; outline:none; box-sizing:border-box;">
          </div>
          <!-- Calendar & Repeat Row -->
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Calendar">Calendar</label>
              <select id="event-calendar" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
                ${calendars.map(c => `<option value="${esc(c.id)}" ${c.id === defaultCalId ? 'selected' : ''}>${esc(c.name)}</option>`).join("")}
              </select>
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Repeat">Repeat</label>
              <select id="event-repeat" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
                <option value="none" ${recurrenceSelectVal === 'none' ? 'selected' : ''} data-i18n="Does not repeat">Does not repeat</option>
                <option value="daily" ${recurrenceSelectVal === 'daily' ? 'selected' : ''} data-i18n="Daily">Daily</option>
                <option value="weekly" ${recurrenceSelectVal === 'weekly' ? 'selected' : ''} data-i18n="Weekly">Weekly</option>
                <option value="monthly" ${recurrenceSelectVal === 'monthly' ? 'selected' : ''} data-i18n="Monthly">Monthly</option>
                <option value="yearly" ${recurrenceSelectVal === 'yearly' ? 'selected' : ''} data-i18n="Yearly">Yearly</option>
              </select>
            </div>
          </div>
          <!-- Date & Time Section -->
          <div style="background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-sm); padding:12px; display:flex; flex-direction:column; gap:12px;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
              <label style="font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8);" data-i18n="Schedule">Schedule</label>
              <label style="display:flex; align-items:center; gap:6px; font-size:var(--os-text-xs); font-weight:600; color:var(--os-on-color); cursor:pointer;">
                <input type="checkbox" id="event-allday" ${isAllDay ? 'checked' : ''} style="cursor:pointer;">
                <span data-i18n="All day">All day</span>
              </label>
            </div>
            <!-- Start Row -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Starts">Starts</label>
                <input type="date" id="event-start-date" value="${esc(startDate)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); outline:none; box-sizing:border-box;">
              </div>
              <div id="start-time-wrapper" style="${isAllDay ? 'display:none;' : ''}">
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Time">Time</label>
                <input type="time" id="event-start-time" value="${esc(startTime)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); outline:none; box-sizing:border-box;">
              </div>
            </div>
            <!-- End Row -->
            <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Ends">Ends</label>
                <input type="date" id="event-end-date" value="${esc(endDate)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); outline:none; box-sizing:border-box;">
              </div>
              <div id="end-time-wrapper" style="${isAllDay ? 'display:none;' : ''}">
                <label style="display:block; font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-bottom:4px;" data-i18n="Time">Time</label>
                <input type="time" id="event-end-time" value="${esc(endTime)}" style="width:100%; height:32px; padding:0 8px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); outline:none; box-sizing:border-box;">
              </div>
            </div>
          </div>
          <!-- Location -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Location">Location</label>
            <div style="position:relative;">
              <input type="text" id="event-location" value="${esc(initialData.location || "")}" placeholder="Add location or room" data-i18n-placeholder="Add location or room" style="width:100%; height:34px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
            </div>
          </div>
          <!-- Google Meet Section -->
          <div style="background:var(--os-surface-2, rgba(255,255,255,0.03)); border:1px solid var(--os-border-color, rgba(255,255,255,0.06)); border-radius:var(--os-radius-sm); padding:12px; display:flex; flex-direction:column; gap:10px;">
            <div style="display:flex; align-items:center; justify-content:space-between;">
              <label style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-sm); font-weight:600; color:var(--os-on-color); cursor:pointer;">
                <input type="checkbox" id="event-add-meet" ${initialData.conference?.joinUrl ? 'checked' : ''} style="cursor:pointer;">
                <i class="bi bi-camera-video" style="color:var(--os-accent, #3b82f6);"></i>
                <span data-i18n="Google Meet Video Conference">Google Meet Video Conference</span>
              </label>
              <button type="button" id="btn-generate-meet" style="background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); border:1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent); color:#cbd5e1; border-radius:var(--os-radius-sm); font-size:var(--os-text-2xs); font-weight:600; padding:4px 8px; cursor:pointer; display:${initialData.conference?.joinUrl ? 'block' : 'none'};" data-i18n="Generate Code">Generate Code</button>
            </div>
            <div id="meet-url-wrapper" style="${initialData.conference?.joinUrl ? '' : 'display:none;'}">
              <input type="text" id="event-meet-url" placeholder="https://meet.google.com/abc-defg-hij" value="${esc(initialData.conference?.joinUrl || "")}" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-3, #222230); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); outline:none; box-sizing:border-box;">
              <div id="meet-url-error" style="color:var(--os-danger); font-size:var(--os-text-2xs); margin-top:4px; display:none;" data-i18n="Please enter a valid Google Meet URL (e.g. https://meet.google.com/abc-defg-hij)">Please enter a valid Google Meet URL (e.g. https://meet.google.com/abc-defg-hij)</div>
            </div>
          </div>
          <!-- Guests / Attendees with Contacts Autocomplete -->
          <div style="position:relative;">
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Guests & Attendees">Guests & Attendees</label>
            <div id="attendees-chip-box" style="display:flex; flex-wrap:wrap; gap:6px; margin-bottom:6px;"></div>
            <div style="position:relative;">
              <input type="text" id="event-guest-input" placeholder="Type contact name or email and press Enter..." data-i18n-placeholder="Type contact name or email and press Enter..." style="width:100%; height:34px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
              <div id="contacts-suggestions" style="position:absolute; top:calc(100% + 4px); left:0; right:0; background:var(--os-surface-overlay, #1c1c28); border:1px solid var(--os-border-color, rgba(255,255,255,0.14)); border-radius:var(--os-radius-sm); max-height:160px; overflow-y:auto; z-index:100; box-shadow:0 12px 30px color-mix(in srgb, var(--os-shadow-color) 50%, transparent); display:none; flex-direction:column;"></div>
            </div>
          </div>
          <!-- Whether the account mails the guests -->
          <div id="guest-mail-wrapper" style="display:none;">
            <label for="event-guest-mail" style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Email guests">Email guests</label>
            <select id="event-guest-mail" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;"></select>
            <div id="guest-mail-note" role="status" style="color:var(--os-text-muted, #94a3b8); font-size:var(--os-text-2xs); margin-top:4px;"></div>
          </div>
          <!-- Reminders -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Reminder">Reminder</label>
            <select id="event-reminder" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
              <option value="5" data-i18n="5 minutes before">5 minutes before</option>
              <option value="10" selected data-i18n="10 minutes before">10 minutes before</option>
              <option value="15" data-i18n="15 minutes before">15 minutes before</option>
              <option value="30" data-i18n="30 minutes before">30 minutes before</option>
              <option value="60" data-i18n="1 hour before">1 hour before</option>
            </select>
          </div>
          <!-- Description -->
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Description / Notes">Description / Notes</label>
            <textarea id="event-desc" rows="3" placeholder="Add description, agenda or meeting notes" data-i18n-placeholder="Add description, agenda or meeting notes" style="width:100%; padding:8px 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box; resize:vertical;">${esc(initialData.description || "")}</textarea>
          </div>
          <!-- Footer Actions -->
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:8px; padding-top:14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
            <button type="button" id="btn-editor-cancel" style="height:36px; padding:0 16px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); color:var(--os-on-color); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Cancel">Cancel</button>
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
    alldayCb.onchange = () => {
      startTimeWrapper.style.display = alldayCb.checked ? "none" : "block";
      endTimeWrapper.style.display = alldayCb.checked ? "none" : "block";
    };
    // Google Meet UI logic
    const addMeetCb = backdrop.querySelector("#event-add-meet");
    const meetWrapper = backdrop.querySelector("#meet-url-wrapper");
    const meetInput = backdrop.querySelector("#event-meet-url");
    const meetError = backdrop.querySelector("#meet-url-error");
    const btnGenMeet = backdrop.querySelector("#btn-generate-meet");
    const generateRandomMeet = () => {
      const p1 = Math.random().toString(36).slice(2, 5);
      const p2 = Math.random().toString(36).slice(2, 6);
      const p3 = Math.random().toString(36).slice(2, 5);
      return `https://meet.google.com/${p1}-${p2}-${p3}`;
    };
    addMeetCb.onchange = () => {
      meetWrapper.style.display = addMeetCb.checked ? "block" : "none";
      btnGenMeet.style.display = addMeetCb.checked ? "block" : "none";
      if (addMeetCb.checked && !meetInput.value.trim()) {
        meetInput.value = generateRandomMeet();
      }
      meetError.style.display = "none";
    };
    btnGenMeet.onclick = () => {
      meetInput.value = generateRandomMeet();
      meetError.style.display = "none";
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
    const guestNotices = () => guestMailOf(store.state.calendars, { calendarId: initialData.id ? initialData.calendarId : calendarSelect.value, attendees: involved() });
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
          <span>${a.displayName ? `${esc(a.displayName)} (${esc(a.email)})` : esc(a.email)}</span>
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
                    <span style="font-size:var(--os-text-sm); font-weight:600; color:var(--os-on-color);">${esc(name)}</span>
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
        contactsDropdown.style.display = "none";
      }
    };
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-editor-modal").onclick = closeModal;
    backdrop.querySelector("#btn-editor-cancel").onclick = closeModal;
    backdrop.querySelector("#event-editor-form").onsubmit = async (e) => {
      e.preventDefault();
      const title = backdrop.querySelector("#event-title").value.trim() || "(Untitled Event)";
      const calendarId = backdrop.querySelector("#event-calendar").value;
      const allDay = alldayCb.checked;
      const sDate = backdrop.querySelector("#event-start-date").value;
      const eDate = backdrop.querySelector("#event-end-date").value || sDate;
      const sTime = startTimeInput?.value || "09:00";
      const eTime = endTimeInput?.value || "10:00";
      const location = backdrop.querySelector("#event-location").value.trim() || null;
      const description = backdrop.querySelector("#event-desc").value.trim() || null;
      const repeatVal = backdrop.querySelector("#event-repeat").value;
      const addMeet = addMeetCb.checked;
      const reminderMin = parseInt(backdrop.querySelector("#event-reminder").value, 10);
      // Validate Google Meet URL
      let conference = null;
      if (addMeet) {
        let rawUrl = meetInput.value.trim();
        if (!rawUrl) {
          rawUrl = generateRandomMeet();
        }
        if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
          rawUrl = `https://${rawUrl}`;
        }
        const isMeetValid = /^https?:\/\/(meet\.google\.com\/[a-z0-9\-]+|[a-z0-9\.\-]+\/[a-z0-9\-_]+)/i.test(rawUrl);
        if (!isMeetValid) {
          meetError.style.display = "block";
          meetInput.focus();
          return;
        }
        meetError.style.display = "none";
        conference = {
          type: "google_meet",
          joinUrl: rawUrl
        };
      }
      // If text left in guest input, add it
      if (guestInput.value.trim()) {
        addAttendee(guestInput.value);
      }
      // Construct Recurrence
      let recurrence = null;
      if (repeatVal !== "none") {
        recurrence = {
          rrule: [`RRULE:FREQ=${repeatVal.toUpperCase()};INTERVAL=1`]
        };
      }
      // Reminders
      const reminders = [{
        method: "os_notification",
        minutesBefore: reminderMin,
        providerManaged: false
      }];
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
      // The same verified command an agent runs. The form is the human's deliberate act, so it acknowledges remote writes and says
      // whether the guests are mailed; an agent must opt in to both.
      const fields = {
        title,
        description: description || "",
        location: location || "",
        allDay,
        start: allDay ? sDate : startAtUtc,
        end: allDay ? eDate : endAtUtc,
        recurrence: repeatVal,
        conferenceUrl: conference?.joinUrl || "",
        attendees: currentAttendees.map(item => ({ email: item.email, ...(item.displayName ? { displayName: item.displayName } : {}) })),
        reminderMinutes: Number.isFinite(reminderMin) ? reminderMin : 10,
        acknowledgeRemoteWrite: true,
        notifyAttendees: guestNotices() ? guestMail : "none"
      };
      const saveError = backdrop.querySelector("#event-save-error") || (() => {
        const el = document.createElement("div");
        el.id = "event-save-error"; el.setAttribute("role", "alert");
        el.style.cssText = "color:var(--os-danger); font-size:var(--os-text-xs); padding:0 20px 10px; display:none;";
        backdrop.querySelector("#event-editor-form").appendChild(el);
        return el;
      })();
      saveError.style.display = "none";
      try {
        const { commandId, input } = EventEditorModal.submission(initialData, fields, recurrenceSelectVal, calendarId);
        await store.execute(commandId, input);
      } catch (err) {
        saveError.textContent = err.message;
        saveError.style.display = "block";
        return;
      }
      closeModal();
      if (onSave) onSave();
    };
  }
}
