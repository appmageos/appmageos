import { contactPlaces } from "@appmage/app-sdk/contact-places";
import { esc } from "../escape.js";

/** Contacts from a file and to a file (docs/usage.md, "Contacts in a file"): what is in it, where it goes, and what came of it. */
export class ContactFileModal {
  constructor(store, t) {
    this.store = store;
    this.t = t;
    this.container = document.createElement("div");
    this.container.setAttribute("data-i18n-skip", "");
    this.unsubscribe = store.subscribe(state => this.render(state));
    this.render(store.getState());
  }

  /** The lines of the dialog. */
  lines({ problem, found, result, saved }) {
    const count = (key, number) => (number ? [this.t(key, { count: number })] : []);
    if (problem) return [this.t(problem)];
    if (saved) return [this.t("Contacts saved: {count}", { count: saved.count }), saved.file];
    if (result) return [this.t("Contacts added: {count}", { count: result.added }), ...count("Already in Contacts: {count}", result.known), ...count("Left out, can't be read: {count}", result.unread)];
    return [this.t("New contacts in this file: {count}", { count: found.new }), ...(found.names.length ? [`${found.names.join(", ")}${found.new > found.names.length ? " …" : ""}`] : []),
      ...count("Already in Contacts: {count}", found.known), ...count("Left out, can't be read: {count}", found.unread)];
  }

  render({ activeModal, modalData, sources }) {
    const data = activeModal === "vcard" ? modalData : null;
    if (data === this._shown) return;   // a chosen place is not lost with every change of the list
    this._shown = data;
    if (!data) { this.container.innerHTML = ""; return; }
    const title = this.t(data.saved || data.saving ? "Export Contacts" : "Import Contacts"), asks = Boolean(data.found?.new) && !data.result && !data.problem;
    this.container.innerHTML = `
      <div class="osa-modal-backdrop">
        <div class="osa-modal-card" role="dialog" aria-modal="true" aria-label="${esc(title)}" style="background:var(--os-surface-overlay, #181822); border:1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius:var(--os-radius-md); width:100%; max-width:440px; max-height:85vh; overflow-y:auto; padding:20px; display:flex; flex-direction:column; gap:14px; color:var(--os-text-primary);">
          <h3 style="margin:0; font-size:var(--os-text-md); font-weight:700;">${esc(title)}</h3>
          <div role="${data.problem ? "alert" : "status"}" style="display:flex; flex-direction:column; gap:6px; font-size:var(--os-text-sm); overflow-wrap:anywhere;">${this.lines(data).map(line => `<span>${esc(line)}</span>`).join("")}</div>
          ${asks ? `<label style="display:flex; flex-direction:column; gap:6px; font-size:var(--os-text-xs); color:var(--os-text-secondary, #94a3b8);">${esc(this.t("Save in"))}
            <select data-place class="form-select">${contactPlaces(sources, this.t).map(place => `<option value="${esc(place.id)}" ${place.isDefault ? "selected" : ""} ${place.own ? "" : "data-i18n-skip"}>${esc(place.name)}</option>`).join("")}</select></label>` : ""}
          <div class="contacts-question-choices" style="justify-content:flex-end;">
            <button type="button" class="btn-sm-action" data-close>${esc(this.t(asks ? "Cancel" : "Close"))}</button>
            ${asks ? `<button type="button" class="btn-sm-action" data-import style="background:var(--os-accent); color:var(--os-on-color);">${esc(this.t("Import"))}</button>` : ""}
          </div>
        </div>
      </div>`;
    this.container.querySelector("[data-close]").addEventListener("click", () => this.store.closeModal());
    const button = this.container.querySelector("[data-import]");
    button?.addEventListener("click", () => {
      button.disabled = true;
      // The dialog shows what came of it, also when it failed.
      void this.store.execute("contacts.file.import", { file: data.file, sourceId: this.container.querySelector("[data-place]").value }).catch(() => {});
    });
    (button || this.container.querySelector("[data-close]")).focus?.();
  }

  destroy() { this.unsubscribe(); }
}
