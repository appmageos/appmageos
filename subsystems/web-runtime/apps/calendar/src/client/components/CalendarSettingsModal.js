import { esc } from "../escape.js";
import { REMINDERS } from "./EventEditorModal.js";
import { calendarWritable, newEventMinutes } from "../CalendarStateStore.js";
const LENGTHS = [["15", "15 minutes"], ["30", "30 minutes"], ["45", "45 minutes"], ["60", "60 minutes"], ["90", "90 minutes"]];
/** The choices with the present value chosen; one that isn't among them (set by the Assistant) stays as it is. */
const choices = (list, now) => [...(list.some(([value]) => value === now) ? [] : [["", "As it is now"]]), ...list].map(([value, label]) => `<option value="${value}" ${value === now ? "selected" : ""} data-i18n="${label}">${label}</option>`).join("");
/**
 * CalendarSettingsModal
 * Settings dialog for AppMageOS Calendar.
 * Allows configuring default views, week start day, 12h/24h time format, default durations, and reminders.
 */
export class CalendarSettingsModal {
  static show(store, onSaved = null) {
    const existing = document.querySelector(".calendar-settings-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop calendar-settings-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const activeView = store.state.activeView;
    const firstDay = store.state.firstDayOfWeek;
    const use24h = store.state.use24h;
    const calendars = store.state.calendars.filter(calendarWritable);
    const defaultCalId = store.getDefaultCalendarId();
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:480px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-gear-fill" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-text-primary);" data-i18n="Calendar Settings">Calendar Settings</h3>
          </div>
          <button id="btn-close-settings-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
        <!-- Form Body -->
        <form id="calendar-settings-form" style="padding:20px; display:flex; flex-direction:column; gap:16px;">
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Default Calendar for New Events">Default Calendar for New Events</label>
            <select id="setting-default-calendar" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              ${calendars.map(c => `<option value="${esc(c.id)}" ${c.id === defaultCalId ? 'selected' : ''} data-i18n-skip>${esc(c.name)} (${esc(store.t({ google: "Google", local: "This computer" }[c.providerType] || "Online"))})</option>`).join("")}
            </select>
          </div>
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Default View">Default View</label>
            <select id="setting-default-view" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              <option value="month" ${activeView === 'month' ? 'selected' : ''} data-i18n="Month View">Month View</option>
              <option value="week" ${activeView === 'week' ? 'selected' : ''} data-i18n="Week View">Week View</option>
              <option value="day" ${activeView === 'day' ? 'selected' : ''} data-i18n="Day View">Day View</option>
              <option value="agenda" ${activeView === 'agenda' ? 'selected' : ''} data-i18n="Agenda View">Agenda View</option>
            </select>
          </div>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Week Starts On">Week Starts On</label>
              <select id="setting-first-day" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                <option value="1" ${firstDay === 1 ? 'selected' : ''} data-i18n="Monday">Monday</option>
                <option value="0" ${firstDay === 0 ? 'selected' : ''} data-i18n="Sunday">Sunday</option>
              </select>
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Time Format">Time Format</label>
              <select id="setting-time-format" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                <option value="12" ${!use24h ? 'selected' : ''} data-i18n="12-hour (1:00 PM)">12-hour (1:00 PM)</option>
                <option value="24" ${use24h ? 'selected' : ''} data-i18n="24-hour (13:00)">24-hour (13:00)</option>
              </select>
            </div>
          </div>
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Default Event Duration">Default Event Duration</label>
            <select id="setting-default-duration" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              ${choices(LENGTHS, String(newEventMinutes(store.state)))}
            </select>
          </div>
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Default Notification">Default Notification</label>
            <select id="setting-default-reminder" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
              ${choices(REMINDERS, String(store.state.defaultReminderMinutes ?? "none"))}
            </select>
          </div>
          <!-- Footer Actions -->
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:8px; padding-top:14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
            <button type="button" id="btn-settings-cancel" style="height:36px; padding:0 16px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); color:var(--os-text-primary); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="submit" id="btn-settings-save" style="height:36px; padding:0 20px; border-radius:var(--os-radius-sm); background:var(--os-accent, #6366f1); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Save Changes">Save Changes</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(backdrop);
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-settings-modal").onclick = closeModal;
    backdrop.querySelector("#btn-settings-cancel").onclick = closeModal;
    backdrop.querySelector("#calendar-settings-form").onsubmit = (e) => {
      e.preventDefault();
      const defaultCal = backdrop.querySelector("#setting-default-calendar")?.value;
      const view = backdrop.querySelector("#setting-default-view").value;
      const firstDayVal = parseInt(backdrop.querySelector("#setting-first-day").value, 10);
      const is24h = backdrop.querySelector("#setting-time-format").value === "24";
      const length = backdrop.querySelector("#setting-default-duration").value, reminder = backdrop.querySelector("#setting-default-reminder").value;
      store.execute("calendar.settings.set", { ...(length ? { defaultDurationMinutes: Number(length) } : {}), ...(reminder === "none" ? { noDefaultReminder: true } : reminder ? { defaultReminderMinutes: Number(reminder) } : {}), view, firstDayOfWeek: firstDayVal, use24h: is24h, ...(defaultCal ? { defaultCalendarId: defaultCal } : {}) })
        .then(() => { closeModal(); if (onSaved) onSaved(); })
        .catch(err => { store.log.warn("Settings not saved", { message: err.message }); store.setState({ error: String(err.message || err).slice(0, 200) }); });
    };
  }
}
