import { escapeHtml } from "@appmage/app-sdk";
import { appDialogs } from "@appmage/app-sdk/component";
/**
 * RecurringEditScopeDialog
 * Modal dialog for choosing recurring mutation scope (event, following, series) in AppMageOS Calendar.
 */
const QUESTIONS = { Edit: "Change which events?", Move: "Move which events?", Delete: "Delete which events?", Answer: "Answer for which events?" };

export class RecurringEditScopeDialog {
  static show(action = "Edit", onSelectScope, { scopes = ["event", "following", "series"] } = {}) {
    const existing = document.querySelector(".recurring-scope-dialog-backdrop");
    if (existing) existing.remove();

    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop recurring-scope-dialog-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";

    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:440px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        
        <!-- Header -->
        <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:30px; height:30px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-warning) 0%, var(--os-warning) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-arrow-repeat" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
            </div>
            <h3 style="margin:0; font-size:calc(var(--os-text-base) * 1.071); font-weight:700; color:var(--os-text-primary);">${escapeHtml(appDialogs.t("Repeating event"))}</h3>
          </div>
          <button id="btn-close-scope" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-md); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>

        <!-- Body -->
        <div style="padding:20px; display:flex; flex-direction:column; gap:14px;">
          <p style="margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, #94a3b8); line-height:1.4;">
            ${escapeHtml(appDialogs.t(QUESTIONS[action]))}
          </p>

          <div style="display:flex; flex-direction:column; gap:8px;">
            <label style="display:flex; align-items:flex-start; gap:12px; padding:12px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 4%, transparent); border:1px solid var(--os-border-color, rgba(255,255,255,0.08)); cursor:pointer;">
              <input type="radio" name="recurring_scope" value="event" checked style="margin-top:2px; cursor:pointer;">
              <div>
                <div style="font-size:var(--os-text-sm); font-weight:700; color:var(--os-text-primary);" data-i18n="This event">This event</div>
                <div style="font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-top:2px;" data-i18n="Only applies to the selected occurrence">Only applies to the selected occurrence</div>
              </div>
            </label>

            <label style="display:flex; align-items:flex-start; gap:12px; padding:12px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 4%, transparent); border:1px solid var(--os-border-color, rgba(255,255,255,0.08)); cursor:pointer;">
              <input type="radio" name="recurring_scope" value="following" style="margin-top:2px; cursor:pointer;">
              <div>
                <div style="font-size:var(--os-text-sm); font-weight:700; color:var(--os-text-primary);" data-i18n="This and following events">This and following events</div>
                <div style="font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-top:2px;" data-i18n="Applies changes to this and all future occurrences">Applies changes to this and all future occurrences</div>
              </div>
            </label>

            <label style="display:flex; align-items:flex-start; gap:12px; padding:12px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 4%, transparent); border:1px solid var(--os-border-color, rgba(255,255,255,0.08)); cursor:pointer;">
              <input type="radio" name="recurring_scope" value="series" style="margin-top:2px; cursor:pointer;">
              <div>
                <div style="font-size:var(--os-text-sm); font-weight:700; color:var(--os-text-primary);" data-i18n="All events">All events</div>
                <div style="font-size:var(--os-text-2xs); color:var(--os-text-muted, #94a3b8); margin-top:2px;" data-i18n="Modifies the entire recurring series">Modifies the entire recurring series</div>
              </div>
            </label>
          </div>

          <!-- Footer Actions -->
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:8px; padding-top:14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
            <button type="button" id="btn-cancel-scope" style="height:36px; padding:0 16px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); color:var(--os-text-primary); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="button" id="btn-confirm-scope" style="height:36px; padding:0 20px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Confirm">Confirm</button>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    for (const option of backdrop.querySelectorAll("input[name='recurring_scope']")) if (!scopes.includes(option.value)) option.closest("label").remove();
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-scope").onclick = closeModal;
    backdrop.querySelector("#btn-cancel-scope").onclick = closeModal;

    backdrop.querySelector("#btn-confirm-scope").onclick = () => {
      const selected = backdrop.querySelector("input[name='recurring_scope']:checked")?.value || "event";
      closeModal();
      if (onSelectScope) onSelectScope(selected);
    };
  }
}
