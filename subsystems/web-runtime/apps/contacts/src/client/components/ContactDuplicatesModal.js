import { esc } from "../escape.js";

const REASONS = { name: "The same name", phone: "The same phone number", email: "The same email address" };

/** Contacts that may be the same person twice (docs/usage.md, "Find duplicates"). Joining goes through the merge dialog. */
export class ContactDuplicatesModal {
  constructor(store, t) {
    this.store = store;
    this.t = t;
    this.container = document.createElement("div");
    this.container.setAttribute("data-i18n-skip", "");
    this.unsubscribe = store.subscribe(state => this.render(state));
    this.render(store.getState());
  }

  render({ activeModal, modalData }) {
    const groups = activeModal === "duplicates" ? modalData.groups : null;
    if (groups === this._shown) return;   // a button being pressed is not replaced by every change of the list
    this._shown = groups;
    if (!groups) { this.container.innerHTML = ""; return; }
    this.container.innerHTML = `
      <div class="osa-modal-backdrop" style="position:fixed; inset:0; background:color-mix(in srgb, var(--os-scrim-color) 65%, transparent); display:flex; align-items:center; justify-content:center; z-index:9999; backdrop-filter:blur(12px); padding:20px;">
        <div class="osa-modal-card" role="dialog" aria-modal="true" aria-label="${esc(this.t("Find Duplicates"))}" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:540px; max-height:85vh; display:flex; flex-direction:column; overflow:hidden;">
          <div style="padding:16px 20px; border-bottom:1px solid var(--os-border-color, rgba(255,255,255,0.08)); display:flex; align-items:center; justify-content:space-between;">
            <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700; color:var(--os-text-primary);">${esc(this.t("Find Duplicates"))}</h3>
            <button type="button" class="btn-sm-action" data-close style="background:none; border:none; color:var(--os-text-secondary, #adb5bd); cursor:pointer; font-size:var(--os-text-lg); padding:4px;" title="${esc(this.t("Close"))}" aria-label="${esc(this.t("Close"))}"><i class="bi bi-x-lg"></i></button>
          </div>
          <div style="padding:16px 20px; overflow-y:auto; display:flex; flex-direction:column; gap:12px;">
            <p style="margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, #adb5bd);">${esc(this.t(groups.length ? "These contacts may be the same person. Nothing is joined until you say so." : "No duplicates were found."))}</p>
            ${groups.map(({ reason, contacts }, at) => `
              <div class="contacts-duplicate">
                <strong style="font-size:var(--os-text-xs);">${esc(this.t(REASONS[reason]))}</strong>
                ${contacts.map(contact => `<div class="contacts-duplicate-person"><b data-i18n-skip>${esc(contact.displayName)}</b>${[contact.phones?.[0]?.value, contact.emails?.[0]?.value].filter(Boolean).map(value => `<span>${esc(value)}</span>`).join("")}</div>`).join("")}
                <div class="contacts-question-choices">
                  <button type="button" class="btn-sm-action" data-merge="${at}">${esc(this.t("Merge..."))}</button>
                  <button type="button" class="btn-sm-action" data-apart="${at}">${esc(this.t("Different People"))}</button>
                </div>
              </div>`).join("")}
          </div>
        </div>
      </div>`;
    this.container.querySelector("[data-close]").addEventListener("click", () => this.store.closeModal());
    for (const button of this.container.querySelectorAll("[data-merge]")) button.addEventListener("click", () => {
      const { contacts } = groups[button.dataset.merge];
      this.store.openMergeModal(contacts.map(contact => contact.id), { candidates: contacts, thenDuplicates: true });
    });
    for (const button of this.container.querySelectorAll("[data-apart]")) button.addEventListener("click", async () => {
      button.disabled = true;
      await this.store.run("contacts.duplicates.dismiss", { contactIds: groups[button.dataset.apart].contacts.map(contact => contact.id) });
      button.disabled = false;
    });
  }

  destroy() { this.unsubscribe(); }
}
