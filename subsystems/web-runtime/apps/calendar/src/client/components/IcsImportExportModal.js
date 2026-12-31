import { esc } from "../escape.js";
import { isoLocalDate } from "../dates.js";
import { calendarWritable } from "../CalendarStateStore.js";
/** What a file brought in, and how many of its events were left out because they say no day. */
export const importedText = ({ count = 0, withoutTime = 0 } = {}, t) => [count ? t("Events imported: {count}", { count }) : t("No events imported from calendar file"),
  ...(withoutTime ? [t("Left out, because the file gives them no day: {count}", { count: withoutTime })] : [])].join(" · ");
/**
 * IcsImportExportModal
 * Modal dialog for iCalendar (.ics) RFC 5545 Import & Export in AppMageOS Calendar.
 * Zero native alerts.
 */
export class IcsImportExportModal {
  static show(store, onImported = null, initialIcsContent = "") {
    const existing = document.querySelector(".ics-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop ics-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const calendars = store.state.calendars, targets = calendars.filter(calendarWritable), chosen = store.getDefaultCalendarId?.();
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:520px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-success) 0%, var(--os-success) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-file-earmark-arrow-up" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-text-primary);" data-i18n="iCalendar Import & Export">iCalendar Import & Export</h3>
          </div>
          <button id="btn-close-ics-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
        <!-- Segmented Tab Switcher -->
        <div style="display:flex; background:color-mix(in srgb, var(--os-scrim-color) 20%, transparent); padding:4px; margin:16px 20px 0; border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color, rgba(255,255,255,0.06));">
          <button class="ics-tab-toggle active" data-tab="import" style="flex:1; height:32px; border:none; border-radius:var(--os-radius-sm); font-size:var(--os-text-sm); font-weight:600; cursor:pointer; background:var(--os-accent, #3b82f6); color:var(--os-on-color);" data-i18n="Import (.ics)">Import (.ics)</button>
          <button class="ics-tab-toggle" data-tab="export" style="flex:1; height:32px; border:none; border-radius:var(--os-radius-sm); font-size:var(--os-text-sm); font-weight:600; cursor:pointer; background:transparent; color:var(--os-text-secondary, #94a3b8);" data-i18n="Export (.ics)">Export (.ics)</button>
        </div>
        <!-- Error/Status Alert Box -->
        <div id="ics-status-box" style="display:none; margin:12px 20px 0; padding:10px 14px; border-radius:var(--os-radius-sm); font-size:var(--os-text-sm); font-weight:500;"></div>
        <!-- Body -->
        <div style="flex:1; overflow-y:auto; padding:16px 20px 20px; display:flex; flex-direction:column; gap:16px;">
          <!-- Import Section -->
          <div id="panel-ics-import" style="display:flex; flex-direction:column; gap:14px;">
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Target Calendar">Target Calendar</label>
              <select id="import-target-calendar" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                ${targets.map(c => `<option value="${esc(c.id)}" ${c.id === chosen ? "selected" : ""} data-i18n-skip>${esc(c.name)}</option>`).join("")}
              </select>
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Select .ics File">Select .ics File</label>
              <input type="file" id="import-file-input" accept=".ics,text/calendar" style="width:100%; font-size:var(--os-text-xs); color:var(--os-text-secondary, #94a3b8);">
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Or Paste .ics Content">Or Paste .ics Content</label>
              <textarea id="import-raw-text" rows="5" placeholder="BEGIN:VCALENDAR..." style="width:100%; padding:8px 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-xs); font-family:var(--app-font-terminal); box-sizing:border-box; resize:vertical;"></textarea>
            </div>
            <button type="button" id="btn-do-import" style="height:36px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px;">
              <i class="bi bi-box-arrow-in-down"></i>
              <span data-i18n="Import Events">Import Events</span>
            </button>
          </div>
          <!-- Export Section -->
          <div id="panel-ics-export" style="display:none; flex-direction:column; gap:14px;">
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Calendar to Export">Calendar to Export</label>
              <select id="export-source-calendar" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
                <option value="" data-i18n="All Visible Calendars">All Visible Calendars</option>
                ${calendars.map(c => `<option value="${esc(c.id)}" data-i18n-skip>${esc(c.name)}</option>`).join("")}
              </select>
            </div>
            <p style="margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, #94a3b8); line-height:1.4;" data-i18n="All events of the calendar go into one .ics file, which other calendar programs can read.">
              All events of the calendar go into one .ics file, which other calendar programs can read.
            </p>
            <button type="button" id="btn-do-export" style="height:36px; border-radius:var(--os-radius-sm); background:var(--os-accent, #10b981); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer; display:flex; align-items:center; justify-content:center; gap:8px;">
              <i class="bi bi-download"></i>
              <span data-i18n="Download .ics File">Download .ics File</span>
            </button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const statusBox = backdrop.querySelector("#ics-status-box");
    const showStatus = (msg, isError = false) => {
      statusBox.style.display = "block";
      statusBox.style.background = isError ? "rgba(239,68,68,0.15)" : "rgba(16,185,129,0.15)";
      statusBox.style.color = isError ? "#ef4444" : "#10b981";
      statusBox.style.border = `1px solid ${isError ? "rgba(239,68,68,0.3)" : "rgba(16,185,129,0.3)"}`;
      statusBox.textContent = msg;
    };
    const say = (key, params) => store.t?.(key, params) ?? key;
    const failed = (key, error) => { store.log?.warn("Calendar file", { code: error.code, message: error.message }); showStatus(say(key), true); };
    // Tab Switching
    const panelImport = backdrop.querySelector("#panel-ics-import");
    const panelExport = backdrop.querySelector("#panel-ics-export");
    const toggles = backdrop.querySelectorAll(".ics-tab-toggle");
    toggles.forEach(btn => {
      btn.onclick = () => {
        toggles.forEach(t => {
          t.style.background = "transparent";
          t.style.color = "var(--os-text-secondary, #94a3b8)";
        });
        btn.style.background = "var(--os-accent, #3b82f6)";
        btn.style.color = "#fff";
        const tab = btn.getAttribute("data-tab");
        panelImport.style.display = tab === "import" ? "flex" : "none";
        panelExport.style.display = tab === "export" ? "flex" : "none";
        statusBox.style.display = "none";
      };
    });
    // File Input
    const fileInput = backdrop.querySelector("#import-file-input");
    const rawTextArea = backdrop.querySelector("#import-raw-text");
    if (initialIcsContent && rawTextArea) {
      rawTextArea.value = initialIcsContent;
    }
    fileInput.onchange = (e) => {
      const file = e.target.files[0];
      if (file) {
        const reader = new FileReader();
        reader.onload = (evt) => {
          rawTextArea.value = evt.target.result;
        };
        reader.readAsText(file);
      }
    };
    // Import Action
    backdrop.querySelector("#btn-do-import").onclick = async () => {
      const icsContent = rawTextArea.value.trim();
      if (!icsContent) {
        showStatus(say("Choose a file or paste its contents first."), true);
        return;
      }
      const targetCalId = backdrop.querySelector("#import-target-calendar").value;
      try {
        const outcome = await store.importFile({ icsContent, ...(targetCalId ? { calendarId: targetCalId } : {}), acknowledgeRemoteWrite: true });
        showStatus(importedText(outcome, say), !outcome.count);
        if (!outcome.count) return;
        if (onImported) onImported();
        setTimeout(() => backdrop.remove(), outcome.withoutTime ? 6000 : 1200);
      } catch (err) {
        failed("The calendar file couldn't be imported.", err);
      }
    };
    // Export Action
    backdrop.querySelector("#btn-do-export").onclick = async () => {
      const calendarId = backdrop.querySelector("#export-source-calendar").value || undefined;
      try {
        // The whole file: the command's answer is limited in size and comes in parts.
        const icsString = await store.rpc("CalendarRpc.exportIcs", calendarId ? { calendarId } : {});
        if (typeof icsString !== "string") throw new Error("The service returned no iCalendar text");
        const blob = new Blob([icsString], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `appmage-calendar-${isoLocalDate(new Date())}.ics`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showStatus(say("The download has started."));
        setTimeout(() => backdrop.remove(), 1200);
      } catch (err) {
        failed("The calendar couldn't be exported.", err);
      }
    };
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-ics-modal").onclick = closeModal;
  }
}
