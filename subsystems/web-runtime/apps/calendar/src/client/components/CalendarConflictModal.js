import { esc, safeUrl } from "../escape.js";
/**
 * CalendarConflictModal
 * 3-Way visual diff conflict resolution modal for AppMageOS Calendar.
 */
export class CalendarConflictModal {
  static show(conflict, store, onResolved = null) {
    const existing = document.querySelector(".calendar-conflict-modal-backdrop");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop calendar-conflict-modal-backdrop";
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";

    const fields = conflict.conflictingFields || ["title", "location", "startAtUtc"];

    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:600px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        
        <!-- Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-warning) 0%, var(--os-warning) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-exclamation-triangle-fill" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);" data-i18n="Sync Conflict Detected">Sync Conflict Detected</h3>
          </div>
          <button id="btn-close-conflict-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>

        <!-- Body -->
        <div style="flex:1; overflow-y:auto; padding:20px; display:flex; flex-direction:column; gap:16px;">
          <p style="margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, #cbd5e1); line-height:1.4;">
            This event was modified both on this device and on your cloud calendar provider. Choose which version you'd like to keep:
          </p>

          <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
            <!-- Local Column -->
            <div style="background:color-mix(in srgb, var(--os-accent) 6%, transparent); border:1px solid color-mix(in srgb, var(--os-accent) 20%, transparent); border-radius:var(--os-radius-sm); padding:14px; display:flex; flex-direction:column; gap:10px;">
              <div style="font-size:var(--os-text-xs); font-weight:700; color:var(--os-accent, #3b82f6); text-transform:uppercase; letter-spacing:0.5px; display:flex; align-items:center; gap:6px;">
                <i class="bi bi-laptop"></i>
                <span data-i18n="This Device (Mine)">This Device (Mine)</span>
              </div>
              ${fields.map(f => `
                <div style="display:flex; flex-direction:column; gap:2px;">
                  <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600; text-transform:uppercase; color:var(--os-text-muted, #94a3b8);">${esc(f)}</span>
                  <div style="font-size:var(--os-text-sm); font-weight:600; color:var(--os-on-color); word-break:break-word;">${esc(conflict.local?.[f] || "(empty)")}</div>
                </div>
              `).join("")}
            </div>

            <!-- Remote Column -->
            <div style="background:color-mix(in srgb, var(--os-success) 6%, transparent); border:1px solid color-mix(in srgb, var(--os-success) 20%, transparent); border-radius:var(--os-radius-sm); padding:14px; display:flex; flex-direction:column; gap:10px;">
              <div style="font-size:var(--os-text-xs); font-weight:700; color:var(--os-success); text-transform:uppercase; letter-spacing:0.5px; display:flex; align-items:center; gap:6px;">
                <i class="bi bi-cloud-check"></i>
                <span data-i18n="Cloud Provider">Cloud Provider</span>
              </div>
              ${fields.map(f => `
                <div style="display:flex; flex-direction:column; gap:2px;">
                  <span style="font-size:calc(var(--os-text-base) * 0.714); font-weight:600; text-transform:uppercase; color:var(--os-text-muted, #94a3b8);">${esc(f)}</span>
                  <div style="font-size:var(--os-text-sm); font-weight:600; color:var(--os-on-color); word-break:break-word;">${esc(conflict.remote?.[f] || "(empty)")}</div>
                </div>
              `).join("")}
            </div>
          </div>
        </div>

        <!-- Footer Actions -->
        <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; padding:14px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); background:var(--os-surface-2, rgba(0,0,0,0.15));">
          <button type="button" id="btn-use-remote" style="height:36px; padding:0 16px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-success) 15%, transparent); color:var(--os-success); border:1px solid color-mix(in srgb, var(--os-success) 30%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Use Cloud Version">Use Cloud Version</button>
          <button type="button" id="btn-keep-mine" style="height:36px; padding:0 20px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Keep My Changes">Keep My Changes</button>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-conflict-modal").onclick = closeModal;

    backdrop.querySelector("#btn-keep-mine").onclick = async () => {
      closeModal();
      await store.rpc("CalendarRpc.resolveConflict", { conflictId: conflict.id, resolution: "local" });
      if (onResolved) onResolved();
    };

    backdrop.querySelector("#btn-use-remote").onclick = async () => {
      closeModal();
      await store.rpc("CalendarRpc.resolveConflict", { conflictId: conflict.id, resolution: "remote" });
      if (onResolved) onResolved();
    };
  }
}
