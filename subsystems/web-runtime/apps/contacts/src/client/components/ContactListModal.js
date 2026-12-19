import { esc, safeImageSrc } from "../escape.js";
/**
 * ContactListModal
 * Modal for creating and managing custom contact lists and tags.
 */

export class ContactListModal {
  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "contact-list-modal-host";
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  render(state) {
    const { activeModal, modalData, lists, selectedContactIds } = state;
    if (activeModal !== "list" && activeModal !== "confirm") {
      this.container.innerHTML = "";
      this.container.style.display = "none";
      return;
    }

    this.container.style.display = "block";

    if (activeModal === "confirm") {
      const { title, message, confirmText, confirmColor, onConfirm } = modalData || {};
      this.container.innerHTML = `
        <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
          <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:440px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
            <div style="padding:18px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08));">
              <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);">${esc(title || 'Confirm Action')}</h3>
            </div>
            <div style="padding:20px;">
              <p style="margin:0; font-size:var(--os-text-sm); line-height:1.5; color:var(--os-text-secondary, #adb5bd);">${esc(message || 'Are you sure?')}</p>
            </div>
            <div style="padding:14px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:flex-end; gap:10px; background:var(--os-surface-1, rgba(0,0,0,0.15));">
              <button type="button" id="btn-cancel-confirm" style="padding:8px 16px; border-radius:var(--os-radius-sm); background:none; border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;" data-i18n="Cancel">Cancel</button>
              <button type="button" id="btn-action-confirm" style="padding:8px 20px; border-radius:var(--os-radius-sm); background:${esc(confirmColor || '#ef4444')}; border:none; color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;">
                ${esc(confirmText || 'Confirm')}
              </button>
            </div>
          </div>
        </div>
      `;

      this.container.querySelector("#btn-cancel-confirm")?.addEventListener("click", () => this.store.closeModal());
      this.container.querySelector("#btn-action-confirm")?.addEventListener("click", async () => {
        if (typeof onConfirm === "function") {
          await onConfirm();
        }
        this.store.closeModal();
      });
      return;
    }

    // List Management Modal
    const hasSelection = selectedContactIds.size > 0;
    this.container.innerHTML = `
      <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
        <div class="osa-modal-card" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:480px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
          
          <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
            <div style="display:flex; align-items:center; gap:10px;">
              <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
                <i class="bi bi-tag-fill" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
              </div>
              <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);">${hasSelection ? `Add ${selectedContactIds.size} Contacts to List` : 'Create Contact List'}</h3>
            </div>
            <button id="btn-close-list-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>

          <div style="padding:20px; display:flex; flex-direction:column; gap:16px;">
            ${hasSelection && lists.length > 0 ? `
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px; text-transform:uppercase;" data-i18n="Choose Existing List">Choose Existing List</label>
                <div style="display:flex; flex-direction:column; gap:6px;">
                  ${lists.map(l => `
                    <button class="btn-select-existing-list" data-list-id="${esc(l.id)}" style="display:flex; align-items:center; justify-content:space-between; padding:10px 14px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); cursor:pointer; font-size:var(--os-text-sm); font-weight:600;">
                      <span style="display:flex; align-items:center; gap:8px;">
                        <i class="${esc(l.icon || 'bi bi-tag-fill')}" style="color:${esc(l.color || '#0d6efd')};"></i>
                        <span>${esc(l.name)}</span>
                      </span>
                      <span style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd);">${esc(l.contactCount || 0)} contacts</span>
                    </button>
                  `).join("")}
                </div>
              </div>
              <hr style="border:none; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); margin:4px 0;">
            ` : ''}

            <!-- Create New List Form -->
            <form id="create-list-form" style="display:flex; flex-direction:column; gap:12px;">
              <div>
                <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px; text-transform:uppercase;" data-i18n="List Name *">List Name *</label>
                <input type="text" id="input-list-name" required placeholder="e.g. VIP Clients, Family, Core Team" data-i18n-placeholder="e.g. VIP Clients, Family, Core Team" style="width:100%; height:34px; padding:0 10px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-sm);">
              </div>

              <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
                <div>
                  <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Color Badge">Color Badge</label>
                  <select id="select-list-color" style="width:100%; height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
                    <option value="#6366f1" data-i18n="Indigo">Indigo</option>
                    <option value="#8b5cf6" data-i18n="Purple">Purple</option>
                    <option value="#ec4899" data-i18n="Pink">Pink</option>
                    <option value="#3b82f6" data-i18n="Blue">Blue</option>
                    <option value="#22c55e" data-i18n="Green">Green</option>
                    <option value="#eab308" data-i18n="Yellow">Yellow</option>
                    <option value="#f97316" data-i18n="Orange">Orange</option>
                    <option value="#ef4444" data-i18n="Red">Red</option>
                  </select>
                </div>
                <div>
                  <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:4px;" data-i18n="Icon">Icon</label>
                  <select id="select-list-icon" style="width:100%; height:32px; background:var(--os-surface-2, rgba(255,255,255,0.05)); border:1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius:var(--os-radius-sm); color:var(--os-on-color); font-size:var(--os-text-xs); padding:0 8px;">
                    <option value="bi bi-tag-fill" data-i18n="Tag">Tag</option>
                    <option value="bi bi-people-fill" data-i18n="Team">Team</option>
                    <option value="bi bi-star-fill" data-i18n="Star">Star</option>
                    <option value="bi bi-heart-fill" data-i18n="Heart">Heart</option>
                    <option value="bi bi-briefcase-fill" data-i18n="Work">Work</option>
                    <option value="bi bi-house-fill" data-i18n="Home">Home</option>
                    <option value="bi bi-bookmark-fill" data-i18n="Bookmark">Bookmark</option>
                  </select>
                </div>
              </div>

              <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
                <button type="submit" style="padding:8px 18px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); border:none; color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;">
                  Create List
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    const close = () => this.store.closeModal();

    this.container.querySelector("#btn-close-list-modal")?.addEventListener("click", close);

    // Existing list selection
    this.container.querySelectorAll(".btn-select-existing-list").forEach(btn => {
      btn.addEventListener("click", async () => {
        const listId = btn.dataset.listId;
        const contactIds = Array.from(this.store.getState().selectedContactIds);
        if (listId && contactIds.length > 0) {
          try {
            await this.store.execute("contacts.list.membership.set", { listId, contactIds: contactIds.slice(0, 50), isMember: true });
            this.store.clearSelection();
            this.store.closeModal();
          } catch (err) {
            this.store.log.error("Add to list failed", { message: err.message });
            this.store.setState({ error: String(err.message || err).slice(0, 200) });
          }
        }
      });
    });

    // Create list form submit
    const form = this.container.querySelector("#create-list-form");
    form?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = this.container.querySelector("#input-list-name")?.value?.trim();
      const color = this.container.querySelector("#select-list-color")?.value || "#6366f1";
      const icon = this.container.querySelector("#select-list-icon")?.value || "bi bi-tag-fill";

      if (!name) return;
      try {
        const created = await this.store.execute("contacts.list.create", { name, color, icon });
        const contactIds = Array.from(this.store.getState().selectedContactIds);
        if (created?.result?.listId && contactIds.length > 0) {
          await this.store.execute("contacts.list.membership.set", { listId: created.result.listId, contactIds: contactIds.slice(0, 50), isMember: true });
          this.store.clearSelection();
        }
        this.store.closeModal();
      } catch (err) {
        this.store.log.error("Failed to create list", { message: err.message });
        this.store.setState({ error: String(err.message || err).slice(0, 200) });
      }
    });
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}
