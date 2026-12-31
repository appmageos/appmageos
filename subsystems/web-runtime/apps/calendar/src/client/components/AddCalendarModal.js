import { esc } from "../escape.js";

/**
 * AddCalendarModal
 * Modal dialog for a new local calendar, and for the name and color of one that is there (with Delete).
 * Replaces native prompts with a native AppMageOS modal.
 */
export class AddCalendarModal {
  static show(store, onDone = null, { calendar = null, onDelete = null } = {}) {
    const heading = calendar ? "Change calendar" : "New Calendar";
    const existing = document.querySelector(".add-calendar-modal-backdrop");
    if (existing) existing.remove();
    const backdrop = document.createElement("div");
    backdrop.className = "osa-modal-backdrop add-calendar-modal-backdrop";
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");
    backdrop.style.cssText = "position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;";
    const colors = [
      { hex: "#3b82f6", name: "Blue" },
      { hex: "#10b981", name: "Emerald" },
      { hex: "#8b5cf6", name: "Purple" },
      { hex: "#f59e0b", name: "Amber" },
      { hex: "#ec4899", name: "Pink" },
      { hex: "#06b6d4", name: "Cyan" },
      { hex: "#ef4444", name: "Red" },
      { hex: "#64748b", name: "Slate" }
    ];
    if (calendar?.color && !colors.some(({ hex }) => hex === calendar.color) && /^#[0-9a-f]{6}$/iu.test(calendar.color)) colors.unshift({ hex: calendar.color });
    let selectedColor = calendar ? calendar.color : colors[0].hex;
    backdrop.innerHTML = `
      <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:440px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
        <!-- Header -->
        <div style="padding:14px 18px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:10px;">
            <div style="width:30px; height:30px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
              <i class="bi bi-calendar-plus" style="font-size:var(--os-text-base);"></i>
            </div>
            <h3 style="margin:0; font-size:calc(var(--os-text-base) * 1.071); font-weight:700; color:var(--os-text-primary);" data-i18n="${heading}">${heading}</h3>
          </div>
          <button id="btn-close-cal-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-md); padding:4px;" title="Close" data-i18n-title="Close">
            <i class="bi bi-x-lg"></i>
          </button>
        </div>
        <!-- Body -->
        <form id="add-calendar-form" style="padding:18px; display:flex; flex-direction:column; gap:16px;">
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px;" data-i18n="Calendar Name *">Calendar Name *</label>
            <input type="text" id="input-cal-name" required placeholder="e.g. Work, Personal, Side Projects" data-i18n-placeholder="e.g. Work, Personal, Side Projects" style="width:100%; height:36px; padding:0 12px; background:var(--os-surface-2, rgba(255,255,255,0.06)); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-sm); color:var(--os-text-primary); font-size:var(--os-text-sm); box-sizing:border-box;">
          </div>
          <div>
            <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; text-transform:uppercase; letter-spacing:0.5px; color:var(--os-text-secondary, #94a3b8); margin-bottom:8px;" data-i18n="Calendar Color">Calendar Color</label>
            <div id="color-palette-picker" style="display:flex; gap:8px; flex-wrap:wrap;">
              ${colors.map((c) => `
                <div class="color-swatch-opt" data-color="${esc(c.hex)}" style="width:28px; height:28px; border-radius:50%; background:${esc(c.hex)}; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-fast) var(--os-motion-easing-standard); ${c.hex === selectedColor ? 'box-shadow:0 0 0 2px var(--os-on-color), 0 0 0 4px ' + esc(c.hex) : ''}">
                  ${c.hex === selectedColor ? '<i class="bi bi-check" style="color:var(--os-on-color); font-size:var(--os-text-md); font-weight:700;"></i>' : ''}
                </div>
              `).join("")}
            </div>
          </div>
          <!-- Footer Actions -->
          <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:8px; padding-top:14px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
            ${calendar ? '<button type="button" id="btn-delete-calendar" style="height:34px; padding:0 14px; margin-inline-end:auto; border-radius:var(--os-radius-sm); background:transparent; color:var(--os-danger); border:1px solid color-mix(in srgb, var(--os-danger) 45%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Delete">Delete</button>' : ""}
            <button type="button" id="btn-cancel-add-cal" style="height:34px; padding:0 14px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, var(--os-text-primary) 8%, transparent); color:var(--os-text-primary); border:1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent); font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="submit" id="btn-submit-add-cal" style="height:34px; padding:0 16px; border-radius:var(--os-radius-sm); background:var(--os-accent, #3b82f6); color:var(--os-on-color); border:none; font-weight:600; font-size:var(--os-text-sm); cursor:pointer;" data-i18n="${calendar ? "Save" : "Create Calendar"}">${calendar ? "Save" : "Create Calendar"}</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(backdrop);
    const nameInput = backdrop.querySelector("#input-cal-name");
    if (calendar) nameInput.value = calendar.name;
    nameInput.focus();
    // Color Swatch Selection
    backdrop.querySelectorAll(".color-swatch-opt").forEach(swatch => {
      swatch.onclick = () => {
        selectedColor = swatch.getAttribute("data-color");
        backdrop.querySelectorAll(".color-swatch-opt").forEach(s => {
          s.style.boxShadow = "none";
          s.innerHTML = "";
        });
        swatch.style.boxShadow = `0 0 0 2px #fff, 0 0 0 4px ${selectedColor}`;
        swatch.innerHTML = '<i class="bi bi-check" style="color:var(--os-on-color); font-size:var(--os-text-md); font-weight:700;"></i>';
      };
    });
    const closeModal = () => backdrop.remove();
    backdrop.querySelector("#btn-close-cal-modal").onclick = closeModal;
    backdrop.querySelector("#btn-cancel-add-cal").onclick = closeModal;
    if (calendar) backdrop.querySelector("#btn-delete-calendar").onclick = () => { closeModal(); onDelete?.(); }; // the question would lie under this dialog
    backdrop.querySelector("#add-calendar-form").onsubmit = async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      if (!name) return;
      try {
        if (calendar) {
          const color = selectedColor === calendar.color ? {} : { color: selectedColor };
          await store.execute("calendar.calendar.update", { calendarId: calendar.id, name, ...color });
        } else await store.execute("calendar.calendar.create", { name, color: selectedColor });
      } catch (err) {
        store.log.warn(calendar ? "Calendar not changed" : "Calendar not created", { message: err.message });
        store.setState({ error: String(err.message || err).slice(0, 200) });
        return;
      }
      closeModal();
      if (onDone) onDone();
    };
  }
}
