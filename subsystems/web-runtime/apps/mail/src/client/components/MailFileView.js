import { Logger } from "@appmage/app-sdk";
import { esc, safeAttachmentName } from "../mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
const people = (list) => (list || []).map((p) => (p.name && p.name !== p.address ? `${p.name} <${p.address}>` : p.address)).filter(Boolean).join(", ");

/** A mail kept as a file (docs/usage.md R15), shown over the window. It is read only and goes into no account. */
export class MailFileView {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  /** @param {object} frame how the detail pane shows a mail: { document(message), guard(iframe), date(text), size(bytes) } */
  constructor(store, frame) {
    this.store = store; this.frame = frame; this.mail = null;
    this.container = document.createElement("div");
    this.container.className = "mail-settings-root mail-file-root";
    this.container.style.display = "none";
  }

  mount(parent) { parent.appendChild(this.container); }
  destroy() { this.close(); this.container.remove(); }
  get isOpen() { return this.container.style.display !== "none"; }

  /** Shows the file at this path. Returns whether it is a mail that could be read; when not, the reason is said. */
  async open(path) {
    let mail;
    try { mail = await this.store.rpc("MailRpc.readMailFile", { path }); } catch (error) {
      this.log.warn("A mail file was not opened", { code: error?.code, error: error?.message });
      this.store.notice(tr(/^MAIL_FILE_/u.test(error?.code || "") ? error.message : "This file could not be opened."));
      return false;
    }
    this.mail = mail;
    this._back = document.activeElement;
    // A picture of the mail goes in as data; everything else of it stays under the frame's own rules.
    const html = String(mail.bodyHtml || "").replace(/(["'(])cid:([^"'()\s>]+)/giu, (whole, before, cid) => { const url = mail.pictures?.[decode(cid)] || mail.pictures?.[cid]; return url ? before + url : whole; });
    const files = (mail.attachments || []).map((a, index) => ({ ...a, index })).filter((a) => !(a.inline && mail.pictures?.[a.cid]));
    this.container.innerHTML = `
      <div class="mail-settings-card mail-file-card" role="dialog" aria-modal="true" aria-labelledby="mail-file-title">
        <h2 id="mail-file-title" dir="auto" ${mail.subject ? "data-i18n-skip" : ""}>${esc(mail.subject || tr("(No Subject)"))}</h2>
        <div class="mail-file-head">
          <b dir="auto">${esc(people([mail.from]))}</b>
          ${mail.to?.length ? `<span dir="auto">${esc(tr("To: {list}", { list: people(mail.to) }))}</span>` : ""}
          ${mail.cc?.length ? `<span dir="auto">${esc(tr("Cc: {list}", { list: people(mail.cc) }))}</span>` : ""}
          ${mail.date ? `<span>${esc(this.frame.date(mail.date))}</span>` : ""}
          <span class="mail-file-name">${esc(tr("This mail is the file {name}. It is in none of your accounts.", { name: mail.name }))}</span>
        </div>
        <iframe class="email-body-iframe mail-file-frame" sandbox="allow-same-origin" title="${esc(tr("Mail text"))}" srcdoc="${esc(this.frame.document({ bodyHtml: html, bodyText: mail.bodyText }))}"></iframe>
        ${files.length ? `<div class="mail-file-files">${files.map((a) => `<button class="adv-reset-btn" data-file="${Number(a.index)}" title="${esc(tr("Save to Downloads"))}"><span dir="auto">${esc(safeAttachmentName(a.filename))}</span> <span>${esc(this.frame.size(a.sizeBytes))}</span></button>`).join("")}</div>` : ""}
        <div class="adv-actions-row">
          <button class="adv-reset-btn" id="mail-file-reply">${esc(tr("Reply"))}</button>
          <button class="adv-search-btn" id="mail-file-close">${esc(tr("Close"))}</button>
        </div>
      </div>`;
    const get = (selector) => this.container.querySelector(selector), iframe = get(".mail-file-frame");
    iframe.addEventListener("load", () => this.frame.guard(iframe));
    get("#mail-file-close").addEventListener("click", () => this.close());
    get("#mail-file-reply").addEventListener("click", () => { const { name: _name, path: _path, pictures: _pictures, attachments: _files, ...message } = this.mail; this.close(); void this.store.openReplyComposer(message); });
    get(".mail-file-files")?.addEventListener("click", (event) => { const index = event.target?.closest?.("[data-file]")?.getAttribute("data-file"); if (index) void this.saveFile(Number(index)); });
    get(".mail-file-card").addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); this.close(); return; }
      if (event.key !== "Tab") return;
      const all = [...get(".mail-file-card").querySelectorAll("button")], end = event.shiftKey ? all[0] : all.at(-1);
      if (document.activeElement === end) { event.preventDefault(); (event.shiftKey ? all.at(-1) : all[0]).focus(); }
    });
    this.container.style.display = "flex";
    get("#mail-file-close").focus();
    return true;
  }

  async saveFile(index) {
    try {
      const saved = await this.store.rpc("MailRpc.saveMailFileAttachment", { path: this.mail.path, index });
      this.store.setState({ actionReport: { notice: tr("{file} is in Downloads.", { file: saved.name }), open: saved.path } });
      return saved;
    } catch (error) {
      this.log.warn("A file of a mail file was not saved", { code: error?.code, error: error?.message });
      this.store.notice(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "{file} could not be read.", { file: safeAttachmentName(this.mail?.attachments?.[index]?.filename) }));
      return null;
    }
  }

  close() {
    if (!this.isOpen) return;
    this.container.style.display = "none"; this.container.innerHTML = ""; this.mail = null;
    this._back?.focus?.();
  }
}

const decode = (cid) => { try { return decodeURIComponent(cid); } catch { return cid; } };
