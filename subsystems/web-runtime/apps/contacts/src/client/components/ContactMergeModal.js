import { esc, safeImageSrc } from "../escape.js";
/**
 * ContactMergeModal
 * Modal for merging duplicate or related contacts into a single unified record.
 */

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class ContactMergeModal {
  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "contact-merge-modal-host";
    this.unsubscribe = this.store.subscribe(state => this.render(state));
    this.render(this.store.getState());
  }

  render(state) {
    const { activeModal, modalData, contacts } = state;
    if (activeModal !== "merge") {
      this.container.innerHTML = "";
      this.container.style.display = "none";
      this._shown = null;
      return;
    }
    // Something else changed (a sync, a list): the name that was chosen stays.
    if (this._shown === modalData) return;
    this._shown = modalData;

    this.container.style.display = "block";
    const candidateIds = modalData?.candidateIds || [];
    const mergeCandidates = modalData?.candidates || contacts.filter(c => candidateIds.includes(c.id));

    this.container.innerHTML = `
      <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
        <div class="osa-modal-card" role="dialog" aria-modal="true" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:540px; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 24px 60px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);">
          
          <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
            <div style="display:flex; align-items:center; gap:10px;">
              <div style="width:32px; height:32px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, #ec4899 0%, var(--os-accent) 100%); display:flex; align-items:center; justify-content:center; color:var(--os-on-color);">
                <i class="bi bi-intersect" style="font-size:calc(var(--os-text-base) * 1.071);"></i>
              </div>
              <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-on-color);" data-i18n="Merge Contacts">Merge Contacts</h3>
            </div>
            <button id="btn-close-merge-modal" style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="Close" data-i18n-title="Close">
              <i class="bi bi-x-lg"></i>
            </button>
          </div>

          <div style="padding:20px; display:flex; flex-direction:column; gap:16px;">
            <p style="font-size:var(--os-text-sm); color:var(--os-text-secondary, #adb5bd); margin:0;">
              ${esc(tr("{count} contacts become one. All numbers, addresses and notes are kept.", { count: mergeCandidates.length }))}
            </p>

            <div>
              <label style="display:block; font-size:var(--os-text-2xs); font-weight:600; color:var(--os-text-secondary, #94a3b8); margin-bottom:6px; text-transform:uppercase;" data-i18n="Select Primary Profile Name">Select Primary Profile Name</label>
              <div style="display:flex; flex-direction:column; gap:8px;">
                ${mergeCandidates.map((c, idx) => `
                  <label style="display:flex; align-items:center; gap:12px; padding:10px 14px; background:var(--os-surface-2, rgba(255,255,255,0.04)); border:1px solid var(--os-border-color, rgba(255,255,255,0.08)); border-radius:var(--os-radius-sm); cursor:pointer;">
                    <input type="radio" name="primary-contact-target" value="${esc(c.id)}" ${idx === 0 ? 'checked' : ''} style="cursor:pointer;">
                    <div style="flex:1;">
                      <div style="font-size:var(--os-text-base); font-weight:600; color:var(--os-on-color);" data-i18n-skip>${esc(c.displayName)}</div>
                      <div style="font-size:var(--os-text-2xs); color:var(--os-text-secondary, #adb5bd);">${esc(c.phones?.[0]?.value || c.emails?.[0]?.value || tr("No phone number or email address"))}</div>
                    </div>
                  </label>
                `).join("")}
              </div>
            </div>
          </div>

          <div style="padding:14px 20px; border-top:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:flex-end; gap:10px; background:var(--os-surface-1, rgba(0,0,0,0.15));">
            <button type="button" id="btn-cancel-merge" style="padding:8px 16px; border-radius:var(--os-radius-sm); background:none; border:1px solid var(--os-border-color, rgba(255,255,255,0.15)); color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer;" data-i18n="Cancel">Cancel</button>
            <button type="button" id="btn-confirm-merge" style="padding:8px 20px; border-radius:var(--os-radius-sm); background:linear-gradient(135deg, #ec4899 0%, var(--os-accent) 100%); border:none; color:var(--os-on-color); font-size:var(--os-text-sm); font-weight:600; cursor:pointer; box-shadow:0 4px 12px rgba(236,72,153,0.35);">
              ${esc(tr("Merge Into One"))}
            </button>
          </div>
        </div>
      </div>
    `;

    this._bindEvents(candidateIds, modalData?.thenDuplicates);
  }

  _bindEvents(candidateIds, thenDuplicates) {
    const close = () => (thenDuplicates ? this.store.run("contacts.duplicates.open") : this.store.closeModal());

    this.container.querySelector("#btn-close-merge-modal")?.addEventListener("click", close);
    this.container.querySelector("#btn-cancel-merge")?.addEventListener("click", close);

    this.container.querySelector("#btn-confirm-merge")?.addEventListener("click", async () => {
      const selectedRadio = this.container.querySelector("input[name='primary-contact-target']:checked");
      const targetId = selectedRadio?.value || candidateIds[0];
      const sourceIds = candidateIds.filter(id => id !== targetId);

      const btn = this.container.querySelector("#btn-confirm-merge"), { dialog } = this.store;
      if (btn) {
        btn.disabled = true;
        btn.textContent = (globalThis.translationManager?.t("Merging...") ?? "Merging...");
      }

      try {
        await this.store.execute("contacts.contact.merge", { targetContactId: targetId, sourceContactIds: sourceIds });
        if (this.store.dialog === dialog) await close();
      } catch (err) {
        this.store.log.error("Merge failed", { message: err.message });
        this.store.showFailure(tr("The contacts couldn't be merged. Try again."));
        if (btn) {
          btn.disabled = false;
          btn.textContent = (globalThis.translationManager?.t("Merge Into One") ?? "Merge Into One");
        }
      }
    });
  }

  destroy() {
    if (this.unsubscribe) {
      this.unsubscribe();
    }
  }
}
