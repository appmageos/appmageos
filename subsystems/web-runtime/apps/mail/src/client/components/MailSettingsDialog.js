import { Logger } from "@appmage/app-sdk";
import { esc } from "../mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
const UNDO_SECONDS = [0, 5, 10, 30];

/** Signature and Sending (docs/usage.md W13, W14). What is typed is stored with Save; Escape and Cancel leave it as it was. */
export class MailSettingsDialog {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "mail-settings-root";
    this.container.style.display = "none";
  }

  mount(parent) { parent.appendChild(this.container); }
  destroy() { this.close(); this.container.remove(); }
  get isOpen() { return this.container.style.display !== "none"; }

  open(accountId = null) {
    const { accounts, undoSeconds } = this.store.getState();
    if (!accounts.length) return false;
    this._back = document.activeElement;
    this.accountId = accounts.some((a) => a.accountId === accountId) ? accountId : accounts[0].accountId;
    this.typed = new Map(); // accountId -> its signatures as they are now on screen, the one used by itself first
    this.shown = 0; // which of them
    this.unblock = new Set();
    this.container.innerHTML = `
      <div class="mail-settings-card" role="dialog" aria-modal="true" aria-labelledby="mail-settings-title">
        <h2 id="mail-settings-title">${esc(tr("Signature and Sending"))}</h2>
        <label for="mail-signature-account">${esc(tr("Account"))}</label>
        <select id="mail-signature-account" class="adv-select">${accounts.map((a) => `<option value="${esc(a.accountId)}"${a.accountId === this.accountId ? " selected" : ""}>${esc(a.accountLabel || a.email)}</option>`).join("")}</select>
        <label for="mail-signature-which">${esc(tr("Signature"))}</label>
        <div class="mail-signature-row">
          <select id="mail-signature-which" class="adv-select"></select>
          <button class="adv-reset-btn" id="mail-signature-add">${esc(tr("Add"))}</button>
          <button class="adv-reset-btn" id="mail-signature-remove">${esc(tr("Remove"))}</button>
        </div>
        <input id="mail-signature-name" class="adv-input" type="text" maxlength="100" dir="auto" aria-label="${esc(tr("Name of this signature"))}" placeholder="${esc(tr("Name of this signature"))}" />
        <textarea id="mail-signature-text" class="adv-input" aria-label="${esc(tr("Signature"))}" rows="6" maxlength="4000" dir="auto"></textarea>
        <label for="mail-undo-seconds">${esc(tr("After Send, the mail can be taken back for"))}</label>
        <select id="mail-undo-seconds" class="adv-select">${UNDO_SECONDS.map((n) => `<option value="${n}"${n === undoSeconds ? " selected" : ""}>${esc(n ? tr("{count} seconds", { count: n }) : tr("Off: mails are sent at once"))}</option>`).join("")}</select>
        <div class="mail-blocked-senders"></div>
        <div class="mail-settings-error" role="alert"></div>
        <div class="adv-actions-row">
          <button class="adv-reset-btn" id="mail-settings-cancel">${esc(tr("Cancel"))}</button>
          <button class="adv-search-btn" id="mail-settings-save">${esc(tr("Save"))}</button>
        </div>
      </div>`;
    const get = (id) => this.container.querySelector(id), text = get("#mail-signature-text"), account = get("#mail-signature-account"), undo = get("#mail-undo-seconds");
    const which = get("#mail-signature-which"), name = get("#mail-signature-name"), remove = get("#mail-signature-remove");
    const stored = (id) => { const a = accounts.find((x) => x.accountId === id); return [{ name: "", text: a?.signature || "" }, ...(a?.moreSignatures || []).map((s) => ({ ...s }))]; };
    const list = () => this.typed.get(this.accountId) || stored(this.accountId);
    const change = (next) => { this.typed.set(this.accountId, next); return next; };
    const show = (index) => {
      const all = list();
      this.shown = Math.min(index, all.length - 1);
      which.innerHTML = all.map((s, i) => `<option value="${i}"${i === this.shown ? " selected" : ""} ${i && s.name ? "data-i18n-skip" : ""}>${esc(i ? s.name || tr("Signature {number}", { number: i + 1 }) : tr("Used by itself"))}</option>`).join("");
      which.value = String(this.shown);
      text.value = all[this.shown].text; name.value = all[this.shown].name;
      name.style.display = this.shown ? "" : "none"; remove.disabled = !this.shown;
    };
    show(0);
    which.addEventListener("change", () => show(Number(which.value)));
    get("#mail-signature-add").addEventListener("click", () => { const all = list(); if (all.length > 20) return; show(change([...all, { name: "", text: "" }]).length - 1); name.focus(); });
    remove.addEventListener("click", () => { if (this.shown) { change(list().filter((_, i) => i !== this.shown)); show(this.shown - 1); } });
    name.addEventListener("input", () => change(list().map((s, i) => (i === this.shown ? { ...s, name: name.value } : s))));
    undo.value = String(undoSeconds);
    text.addEventListener("input", () => change(list().map((s, i) => (i === this.shown ? { ...s, text: text.value } : s))));
    account.addEventListener("change", () => { this.accountId = account.value; show(0); });
    const drawBlocked = () => {
      const left = (this.store.getState().blockedSenders || []).filter((a) => !this.unblock.has(a));
      get(".mail-blocked-senders").innerHTML = left.length ? `<span class="mail-blocked-title">${esc(tr("Blocked senders"))}</span>${left.map((a) => `<div class="mail-signature-row"><span class="mail-blocked-address" dir="ltr">${esc(a)}</span><button class="adv-reset-btn" data-unblock="${esc(a)}">${esc(tr("Unblock"))}</button></div>`).join("")}` : "";
    };
    drawBlocked();
    get(".mail-blocked-senders").addEventListener("click", (e) => { const a = e.target?.closest?.("[data-unblock]")?.getAttribute("data-unblock"); if (a) { this.unblock.add(a); drawBlocked(); } });
    get("#mail-settings-cancel").addEventListener("click", () => this.close());
    get("#mail-settings-save").addEventListener("click", () => this.save(Number(undo.value)));
    this._keys = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      if (e.key !== "Tab") return;
      const all = [...get(".mail-settings-card").querySelectorAll("select, input, textarea, button")].filter((e) => !e.disabled && e.style.display !== "none"), end = e.shiftKey ? all[0] : all.at(-1);
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? all.at(-1) : all[0]).focus(); }
    };
    get(".mail-settings-card").addEventListener("keydown", this._keys);
    this.container.style.display = "flex";
    text.focus();
    return true;
  }

  async save(undoSeconds) {
    const save = this.container.querySelector("#mail-settings-save");
    save.disabled = true;
    try {
      for (const [accountId, [own, ...more]] of this.typed) {
        // One without a text goes; one without a name is known by its first line.
        const moreSignatures = more.filter((s) => s.text.trim()).map((s) => ({ name: s.name.trim() || s.text.trim().split("\n")[0].slice(0, 100), text: s.text }));
        await this.store.rpc("MailRpc.setMailSettings", { accountId, signature: own.text, moreSignatures });
      }
      for (const address of this.unblock) await this.store.rpc("MailRpc.unblockSender", { address });
      await this.store.rpc("MailRpc.setMailSettings", { undoSeconds });
      await this.store.refreshInboxes();
      this.close();
      return true;
    } catch (error) {
      this.log.warn("The mail settings were not saved", { code: error?.code, error: error?.message });
      this.container.querySelector(".mail-settings-error").textContent = tr("This could not be saved. Try again.");
      save.disabled = false;
      return false;
    }
  }

  close() {
    if (!this.isOpen) return;
    this.container.style.display = "none";
    this.container.innerHTML = "";
    this._back?.focus?.();
  }
}
