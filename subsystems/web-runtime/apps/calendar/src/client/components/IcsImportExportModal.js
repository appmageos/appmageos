import { esc, safeUrl } from "../escape.js";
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
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const calendars = store.state.calendars;
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:520px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-success) 0%, var(--os-success) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-file-earmark-arrow-up" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);" data-i18n="iCalendar Import & Export">iCalendar Import & Export</h3>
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
              <select id="import-target-calendar" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
                ${calendars.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("")}
              </select>
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Select .ics File">Select .ics File</label>
              <input type="file" id="import-file-input" accept=".ics,text/calendar" style="width:100%; font-size:var(--os-text-xs); color:var(--os-text-secondary, #94a3b8);">
            </div>
            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Or Paste .ics Content">Or Paste .ics Content</label>
              <textarea id="import-raw-text" rows="5" placeholder="BEGIN:VCALENDAR..." style="width:100%; padding:8px 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); font-family:var(--app-font-terminal); outline:none; box-sizing:border-box; resize:vertical;"></textarea>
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
              <select id="export-source-calendar" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, #20202c); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm); outline:none; box-sizing:border-box;">
                <option value="" data-i18n="All Visible Calendars">All Visible Calendars</option>
                ${calendars.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("")}
              </select>
            </div>
            <p style="margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, #94a3b8); line-height:1.4;">
              Exports all events from the selected calendar into a standard RFC 5545 iCalendar file compatible with Apple Calendar, Google Calendar, and Outlook.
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
        showStatus("Please provide valid .ics file content", true);
        return;
      }
      const targetCalId = backdrop.querySelector("#import-target-calendar").value;
      try {
        const outcome = await store.execute("calendar.ics.import", { icsContent, ...(targetCalId ? { calendarId: targetCalId } : {}), acknowledgeRemoteWrite: true });
        showStatus(`Successfully imported ${outcome.result.count || 0} events!`);
        if (onImported) onImported();
        setTimeout(() => backdrop.remove(), 1200);
      } catch (err) {
        showStatus(`Import failed: ${esc(err.message)}`, true);
      }
    };
    // Export Action
    backdrop.querySelector("#btn-do-export").onclick = async () => {
      const calendarId = backdrop.querySelector("#export-source-calendar").value || undefined;
      try {
        const icsString = (await store.execute("calendar.ics.export", calendarId ? { calendarId } : {})).result.content;
        const blob = new Blob([icsString], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `appmage-calendar-${new Date().toISOString().slice(0, 10)}.ics`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        showStatus("Download started!");
        setTimeout(() => backdrop.remove(), 1200);
      } catch (err) {
        showStatus(`Export failed: ${esc(err.message)}`, true);
      }
    };
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-ics-modal").onclick = closeModal;
  }
}
