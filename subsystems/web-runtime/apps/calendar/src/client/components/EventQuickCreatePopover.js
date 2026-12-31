import { esc } from "../escape.js";
import { dayOf, isoLocalDate } from "../dates.js";
import { calendarWritable, newEventMinutes } from "../CalendarStateStore.js";
/**
 * EventQuickCreatePopover
 * Modern popover for instant single-click event creation in AppMageOS Calendar.
 */
export class EventQuickCreatePopover {
  static show(initialData, store, onOpenFullEditor = null) {
    const existing = document.querySelector(".event-quick-create-popover");
    if (existing) existing.remove();
    const popover = document.createElement("div");
    popover.className = "event-quick-create-popover";
    popover.style.cssText = "position:fixed; top:30%; left:50%; transform:translate(-50%, -30%); background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.14)); border-radius:var(--os-radius-md); box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 65%, transparent); width:380px; padding:18px; z-index:9999; display:flex; flex-direction:column; gap:14px;";
    const calendars = store.state.calendars.filter(calendarWritable);
    const defaultCalId = initialData.calendarId || store.getDefaultCalendarId();
    const dateStr = initialData.startDate || isoLocalDate(new Date());
    const startIso = initialData.startAtUtc || new Date(dayOf(dateStr).setHours(9)).toISOString();
    const endIso = initialData.endAtUtc || new Date(Date.parse(startIso) + newEventMinutes(store.state) * 60_000).toISOString();
    const startFormatted = new Date(startIso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: !store.state.use24h });
    const endFormatted = new Date(endIso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: !store.state.use24h });
    popover.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between;">
        <span style="font-size:calc(var(--os-text-base) * 1.071); font-weight:700; color:var(--os-text-primary);" data-i18n="Quick Event">Quick Event</span>
        <button aria-label="Close" data-i18n-aria-label="Close" class="btn-close-popover" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-md); padding:2px;">
          <i class="bi bi-x-lg"></i>
        </button>
      </div>
      <div style="display:flex; flex-direction:column; gap:12px;">
        <input type="text" id="quick-title-input" placeholder="Add title..." data-i18n-placeholder="Add title..." autofocus style="width:100%; height:38px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-base); font-weight:600; box-sizing:border-box;">
        <div style="display:flex; align-items:center; gap:8px; font-size:var(--os-text-xs); color:var(--os-text-secondary, #94a3b8);">
          <i class="bi bi-clock" style="color:var(--os-accent, #3b82f6);"></i>
          <span>${dayOf(dateStr).toLocaleDateString(store.appClient?.tx?.currentLanguage || undefined, { weekday: "short", month: "short", day: "numeric" })} · ${startFormatted} – ${endFormatted}</span>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <i class="bi bi-calendar" style="color:var(--os-text-muted, #94a3b8);"></i>
          <select id="quick-cal-select" style="flex:1; height:32px; padding:0 8px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); box-sizing:border-box;">
            ${calendars.map(c => `<option value="${esc(c.id)}" ${c.id === defaultCalId ? 'selected' : ''} data-i18n-skip>${esc(c.name)}</option>`).join("")}
          </select>
        </div>
      </div>
      <div style="display:flex; align-items:center; justify-content:flex-end; gap:8px; margin-top:4px; padding-top:10px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.06));">
        <button type="button" id="btn-quick-more-options" style="height:32px; padding:0 12px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 6%, transparent); color:var(--os-text-primary); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-xs); cursor:pointer;" data-i18n="More Options">More Options</button>
        <button type="button" id="btn-quick-save" style="height:32px; padding:0 16px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-xs); cursor:pointer;" data-i18n="Save">Save</button>
      </div>
    `;
    document.body.appendChild(popover);
    const titleInput = popover.querySelector("#quick-title-input");
    const saveBtn = popover.querySelector("#btn-quick-save");
    const moreBtn = popover.querySelector("#btn-quick-more-options");
    const closeBtn = popover.querySelector(".btn-close-popover");
    const calSelect = popover.querySelector("#quick-cal-select");
    const doSave = async () => {
      const title = titleInput.value.trim() || store.t("(Untitled)");
      const calendarId = calSelect.value || defaultCalId;
      popover.remove();
      await store.run("calendar.event.create", {
        calendarId, title, allDay: false,
        start: startIso, end: endIso,
        acknowledgeRemoteWrite: true, notifyAttendees: "none" // it has no guests
      });
    };
    saveBtn.onclick = doSave;
    titleInput.onkeydown = (e) => {
      if (e.key === "Enter") doSave();
      if (e.key === "Escape") popover.remove();
    };
    moreBtn.onclick = () => {
      const title = titleInput.value.trim();
      const calendarId = calSelect.value || defaultCalId;
      popover.remove();
      if (onOpenFullEditor) {
        onOpenFullEditor({
          ...initialData,
          calendarId,
          title
        });
      }
    };
    closeBtn.onclick = () => popover.remove();
  }
}
