import { Logger } from "@appmage/app-sdk";
import { esc } from "../mailSafety.js";
import { longTime } from "../sendLater.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key.replace(/\{(\w+)\}/gu, (_, name) => values?.[name] ?? "");
const DID = { read: "marked as read", star: "starred" };

/** Rules (docs/usage.md M15): the list with what the rules did, and one rule with the mails it would be for. */
export class MailRulesDialog {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store) {
    this.store = store;
    this.container = document.createElement("div");
    this.container.className = "mail-settings-root mail-rules-root";
    this.container.style.display = "none";
  }

  mount(parent) { parent.appendChild(this.container); }
  destroy() { this.close(); this.container.remove(); }
  get isOpen() { return this.container.style.display !== "none"; }

  /** `draft`: starts with a new rule filled in like this. */
  async open(draft = null) {
    if (!this.isOpen) this._back = document.activeElement;
    this.container.style.display = "flex";
    if (draft) { this.edit(draft); return; }
    await this.showList();
  }

  close() {
    clearTimeout(this._soon);
    if (!this.isOpen) return;
    this.container.style.display = "none"; this.container.innerHTML = "";
    this._back?.focus?.();
  }

  _draw(html, first) {
    this.container.innerHTML = `<div class="mail-settings-card mail-rules-card" role="dialog" aria-modal="true" aria-labelledby="mail-rules-title"><h2 id="mail-rules-title">${esc(tr("Rules"))}</h2>${html}</div>`;
    const card = this.container.querySelector(".mail-rules-card");
    card.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.close(); return; }
      if (e.key !== "Tab") return;
      const all = [...card.querySelectorAll("button, input, select")].filter((x) => !x.disabled), end = e.shiftKey ? all[0] : all.at(-1);
      if (document.activeElement === end) { e.preventDefault(); (e.shiftKey ? all.at(-1) : all[0]).focus(); }
    });
    this.container.querySelector(first)?.focus();
  }
  _say(text) { const at = this.container.querySelector(".mail-settings-error"); if (at) at.textContent = text; }
  _failed(what, error) { this.log.warn(what, { code: error?.code, error: error?.message }); this._say(tr(/^MAIL_/u.test(error?.code || "") ? error.message : "That did not work. Try again.")); }
  _folder(rule) { return rule.move === "archive" ? tr("Archive") : rule.folderName || ""; }

  async showList() {
    let rules = [], done = [], problem = null;
    try { ({ rules = [], done = [] } = await this.store.rpc("MailRpc.getRules", {})); } catch (error) { problem = error; }
    if (!this.isOpen) return;
    this.rules = rules;
    const what = (r) => [r.move && !r.folderGone ? tr("move to {folder}", { folder: this._folder(r) }) : "", r.read ? tr("mark as read") : "", r.star ? tr("star") : ""].filter(Boolean).join(", ");
    const did = (d) => [...(d.did || []).filter((x) => DID[x]).map((x) => tr(DID[x])), (d.did || []).includes("move") ? tr("moved to {folder}", { folder: d.to === "archive" ? tr("Archive") : d.to }) : "", d.failed ? tr("not everything worked") : ""].filter(Boolean).join(", ");
    this._draw(`
      <div class="mail-rules-list">${rules.map((r, i) => `<div class="mail-rule">
        <input type="checkbox" data-do="on" data-index="${i}" aria-label="${esc(tr("Use the rule {name}", { name: r.name }))}"${r.on ? " checked" : ""} />
        <div class="mail-rule-text"><b dir="auto" data-i18n-skip>${esc(r.name)}</b>${r.name === r.search ? "" : `<span dir="auto" data-i18n-skip>${esc(r.search)}</span>`}<span>${esc(what(r))}</span>${r.folderGone ? `<span class="mail-rule-problem">${esc(tr("Its folder is gone, so this rule has stopped. Choose another folder, switch it off or delete it."))}</span>` : r.noMails ? `<span class="mail-rule-problem">${esc(tr("It doesn't say which mails it is for, so this rule has stopped. Edit it, switch it off or delete it."))}</span>` : ""}</div>
        <button class="adv-reset-btn" data-do="edit" data-index="${i}">${esc(tr("Edit"))}</button>
        <button class="adv-reset-btn" data-do="delete" data-index="${i}">${esc(tr("Delete"))}</button></div>`).join("") || `<p class="menu-note">${esc(tr("No rules yet. A rule sorts new mails by itself, for example all of one sender into a folder."))}</p>`}</div>
      <p class="menu-note">${esc(tr("Rules work when Mail on this computer checks for new mail."))}</p>
      ${done.length ? `<b>${esc(tr("What the rules did"))}</b><ul class="mail-rules-done">${done.map((d) => `<li>${esc(longTime(d.at))}: <bdi ${d.subject ? "data-i18n-skip" : ""}>${esc(d.subject || tr("(No Subject)"))}</bdi> (<bdi data-i18n-skip>${esc(d.from)}</bdi>): ${esc(did(d))}. ${esc(tr("Rule: {name}", { name: d.rule }))}${d.undone ? ` (${esc(tr("undone"))})` : (d.did || []).length && d.id ? ` <button class="adv-reset-btn mail-rule-undo" data-do="undo" data-id="${Number(d.id)}" aria-label="${esc(tr("Undo for {subject}", { subject: d.subject || tr("(No Subject)") }))}">${esc(tr("Undo"))}</button>` : ""}</li>`).join("")}</ul>` : ""}
      <div class="mail-settings-error" role="alert"></div>
      <div class="adv-actions-row"><button class="adv-reset-btn" data-do="new">${esc(tr("New Rule"))}</button><button class="adv-search-btn" data-do="close">${esc(tr("Close"))}</button></div>`, "[data-do=\"close\"]");
    if (problem) this._failed("The rules were not read", problem);
    this.container.querySelector(".mail-rules-card").addEventListener("click", (e) => {
      const at = e.target?.closest?.("[data-do]"), what = at?.getAttribute("data-do");
      // "Undo" has no rule but a thing a rule did: a missing index would read as 0, the first rule.
      if (at) void this.act(what, what === "undo" ? { doneId: Number(at.getAttribute("data-id")) } : this.rules[Number(at.getAttribute("data-index"))]);
    });
  }

  async act(what, rule) {
    if (what === "close") return this.close();
    if (what === "new") return this.edit({ match: {} });
    if (what === "edit") return this.edit(rule);
    try {
      if (what === "undo") {
        await this.store.rpc("MailRpc.undoRule", { id: rule.doneId });
        void this.store.refreshMessages({ quiet: true }); void this.store.refreshInboxes();
      } else if (what === "on") await this.store.rpc("MailRpc.saveRule", { ...this._sent(rule), on: !rule.on });
      else {
        if (!(await this.store.confirm?.(tr("Delete the rule {name}? Mails it moved stay where they are.", { name: rule.name }), { title: tr("Rules"), confirmLabel: tr("Delete") }))) return undefined;
        await this.store.rpc("MailRpc.deleteRule", { id: rule.id });
      }
      return await this.showList();
    } catch (error) { await this.showList(); return this._failed("A rule was not changed", error); }
  }
  _sent({ id, name, on = true, match, move, read, star }) { return { ...(id ? { id } : {}), name: name || "", on, match, move: move || null, read: Boolean(read), star: Boolean(star) }; }

  /** One rule. Which mails of the inbox it is for shows while it is written. */
  edit(rule) {
    const accounts = this.store.getState().accounts || [], m = rule.match || {}, many = accounts.length > 1;
    const folders = accounts.flatMap((a) => (a.folders || []).filter((f) => ["server", "label", "custom"].includes(f.role)).map((f) => ({ id: f.id, name: many ? `${f.name} (${a.accountLabel || a.email})` : f.name })));
    const field = (id, label, value) => `<label>${esc(tr(label))}<input type="text" class="adv-input" id="mail-rule-${id}" dir="auto" maxlength="300" value="${esc(value || "")}" /></label>`;
    const check = (id, label, on) => `<label class="mail-rule-check"><input type="checkbox" id="mail-rule-${id}"${on ? " checked" : ""} /><span>${esc(tr(label))}</span></label>`;
    this._draw(`
      <b>${esc(tr("For mails that fit all of this"))}</b>
      <div class="mail-rule-grid">${field("from", "From", m.from)}${field("to", "To", m.to)}${field("subject", "Subject", m.subject)}${field("words", "Includes words", m.words)}</div>
      ${check("files", "With files", m.files)}
      <b>${esc(tr("Do this"))}</b>
      <label for="mail-rule-move">${esc(tr("Move to"))}</label>
      <select id="mail-rule-move" class="adv-select"><option value="">${esc(tr("Leave in the inbox"))}</option><option value="archive"${rule.move === "archive" ? " selected" : ""}>${esc(tr("Archive"))}</option>${folders.map((f) => `<option value="${esc(f.id)}"${f.id === rule.move ? " selected" : ""} data-i18n-skip>${esc(f.name)}</option>`).join("")}</select>
      ${check("read", "Mark as Read", rule.read)}${check("star", "Star", rule.star)}
      ${field("name", "Name", rule.name && rule.name !== rule.search ? rule.name : "")}
      <div class="mail-rule-found" role="status"></div>
      ${check("now", "Also use it now on these mails", false)}
      <div class="mail-settings-error" role="alert"></div>
      <div class="adv-actions-row"><button class="adv-reset-btn" id="mail-rule-back">${esc(tr("Cancel"))}</button><button class="adv-search-btn" id="mail-rule-save">${esc(tr("Save"))}</button></div>`, "#mail-rule-from");
    const get = (id) => this.container.querySelector(`#mail-rule-${id}`);
    get("move").value = folders.some((f) => f.id === rule.move) || rule.move === "archive" ? rule.move : "";
    this._read = () => ({ ...this._sent({ id: rule.id, on: rule.on, name: get("name").value.trim(), move: get("move").value, read: get("read").checked, star: get("star").checked,
      match: { ...Object.fromEntries(["from", "to", "subject", "words"].map((k) => [k, get(k).value.trim()]).filter(([, v]) => v)), ...(get("files").checked ? { files: true } : {}) } }), useNow: get("now").checked });
    const later = () => { clearTimeout(this._soon); this._soon = setTimeout(() => void this.preview(), 300); };
    for (const id of ["from", "to", "subject", "words"]) get(id).addEventListener("input", later);
    for (const id of ["files", "move"]) get(id).addEventListener("change", later);
    get("back").addEventListener("click", () => void this.showList());
    get("save").addEventListener("click", () => void this.save());
    void this.preview();
  }

  async preview() {
    const at = this.container.querySelector(".mail-rule-found"), { match, move } = this._read(), turn = this._turn = (this._turn || 0) + 1;
    if (!at) return;
    if (!Object.keys(match).length) { at.innerHTML = ""; return; }
    try {
      const found = await this.store.rpc("MailRpc.previewRule", { match, ...(move && move !== "archive" ? { folderId: move } : {}) });
      if (turn !== this._turn) return; // typed on meanwhile
      at.innerHTML = `${esc(found.count ? tr(found.more ? "More than {count} mails in your inbox fit, for example:" : "In your inbox {count} mails fit:", { count: found.count }) : tr("No mail in your inbox fits now."))}<ul>${found.messages.map((m) => `<li><bdi ${m.subject ? "data-i18n-skip" : ""}>${esc(m.subject || tr("(No Subject)"))}</bdi> (<bdi data-i18n-skip>${esc(m.from?.name || m.from?.address)}</bdi>)</li>`).join("")}</ul>`;
    } catch (error) { if (turn === this._turn) { at.innerHTML = ""; this._failed("A rule could not be tried", error); } }
  }

  async save() {
    const button = this.container.querySelector("#mail-rule-save"), input = this._read();
    button.disabled = true; this._say("");
    try {
      const saved = await this.store.rpc("MailRpc.saveRule", input);
      if (saved?.used) { this.store.notice(tr("The rule was used on {count} mails.", { count: saved.used })); void this.store.refreshMessages({ quiet: true }); void this.store.refreshInboxes(); }
      await this.showList();
      return true;
    } catch (error) { button.disabled = false; this._failed("A rule was not saved", error); return false; }
  }
}
