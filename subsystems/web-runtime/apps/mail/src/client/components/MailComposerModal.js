import { bindSendLater } from "../sendLater.js";
import { Logger, loadSanitizer, loadUntrustedRenderer, renderUntrusted } from "@appmage/app-sdk";
import { esc, textHtml } from "../mailSafety.js";
import { MailDraftSession } from "../MailDraftSession.js";
import { uploadAttachment } from "../attachmentUpload.js";
import { changeSignature, signatureHtml, signatureIn } from "../signature.js";
import { bindComposerMenu } from "../composerMenu.js";
import { bindTemplates, templateBody, withTemplate } from "../templates.js";

// s01 2026-12-11: "Finish this for me." read the draft ("Here's how they compare:") and asked for the venues' details,
// which were open in three Browser tabs beside it. What a draft needs is often on screen in another app.
export const DRAFT_SOURCES_NOTE = "Facts the draft still needs (a comparison, prices, dates it promises) are often open on screen: read them before asking the person (browser.tabs lists the open pages, browser.page.read reads one; read each one the draft is about).";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+$/u;
export const recipientAddress = (r) => String((typeof r === "string" ? r : (r?.address || r?.email || r?.value || r?.name)) || "").trim();
const recipientLabel = (r) => String((typeof r === "string" ? r : (r?.name || r?.address || r?.email)) || "");

/** The people in a typed or pasted text: "Ada <ada@example.org>, bob@example.org". What is no address stays as written, to be corrected. */
export function peopleIn(text) {
  return String(text || "").split(/[,;\n]+(?=(?:[^"]*"[^"]*")*[^"]*$)/u).map(part => part.trim()).filter(Boolean).map(part => {
    const named = /^"?([^"<]*?)"?\s*<([^<>]+)>$/u.exec(part), address = (named ? named[2] : part).trim();
    return { name: named?.[1].trim() || address, address, email: address };
  });
}

/** The address a person typed for a link, made whole; "" when it is neither a web nor a mail address. */
export function linkAddress(text) {
  const typed = String(text || "").trim();
  if (!typed || /\s/u.test(typed)) return "";
  if (ADDRESS.test(typed) && !/[:/]/u.test(typed)) return `mailto:${typed}`;
  const whole = /^(?:https?:\/\/|mailto:)/iu.test(typed) ? typed : /^[a-z][a-z\d+.-]*:(?!\d)/iu.test(typed) ? "" : `https://${typed}`;
  try { const url = new URL(whole); return url.protocol === "mailto:" || /\.|^localhost$|^\[/u.test(url.hostname) ? url.href : ""; } catch { return ""; }
}

/** The people a search in Contacts suggests: one line for each email address, none without. */
export function suggestedPeople(contacts, taken = []) {
  const there = new Set(taken.map(r => recipientAddress(r).toLowerCase())), people = [];
  for (const c of contacts || []) {
    const name = c.displayName || [c.name?.givenName, c.name?.familyName].filter(Boolean).join(" ").trim();
    for (const e of c.emails || []) {
      const address = String(e?.value || "").trim();
      if (!ADDRESS.test(address) || there.has(address.toLowerCase())) continue;
      there.add(address.toLowerCase());
      people.push({ name: name || address, address, email: address });
    }
  }
  return people.slice(0, 8);
}

/** The people of one field, each with its own ✕. The index is the place in the list these pills were made from. */
export function recipientPills(type, list = []) {
  return list.map((r, i) => `
    <span class="recipient-pill${ADDRESS.test(recipientAddress(r)) ? "" : " invalid"}" title="${esc(ADDRESS.test(recipientAddress(r)) ? recipientAddress(r) : tr("This is not an email address"))}">
      <span class="pill-text">${esc(recipientLabel(r))}</span>
      <button class="pill-remove" type="button" data-type="${esc(type)}" data-index="${i}" aria-label="${esc(tr("Remove {name}", { name: recipientLabel(r) }))}">✕</button>
    </span>`).join("");
}

/** The mail that is answered, below the text: a line, who wrote it (1), and what. */
const QUOTED = /<hr\b[^>]*>\s*<p[^>]*>\s*<(?:b|strong)>([^<]+)<\/(?:b|strong)>\s*<\/p>\s*<blockquote\b[^]*$/iu;

const fileSize = (bytes) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil((bytes || 0) / 1024)} KB`;

/** The files of the draft, each with its own ✕. */
export function attachmentChips(attachments = []) {
  return attachments.map((att, i) => `
    <div class="att-chip">
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
      </svg>
      <span class="att-chip-name" ${att.filename ? "data-i18n-skip" : ""}>${esc(att.filename || "file")}</span>
      <span class="att-chip-size">(${fileSize(att.sizeBytes ?? att.size ?? 0)})</span>
      <button class="att-chip-remove" type="button" data-index="${i}" aria-label="${esc(tr("Remove {name}", { name: att.filename || "file" }))}">✕</button>
    </div>`).join("");
}

const MODE_ICON = Object.freeze({
  full: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`,
  dock: `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>`
});

const ATTACH_LIMIT_BYTES = 20 * 1024 * 1024;
/** Reasons the session server words for people; anything else is said in general terms and logged. */
const PLAIN_CODES = new Set(["NO_SPACE", "NOT_WRITABLE", "NO_MAIL_ACCOUNT", "ATTACHMENTS_TOO_LARGE"]);
const plainReason = (error, otherwise) => tr(PLAIN_CODES.has(error?.code) ? error.message : otherwise);

/** A draft's body for the editor. It can quote the mail being answered, so it is always sanitised. */
function draftMarkup(draft) {
  if (draft.bodyHtml) return renderUntrusted(draft.bodyHtml, { format: "html" });
  return draft.bodyText ? `<p>${esc(draft.bodyText).replace(/\n/g, "<br>")}</p>` : "";
}

export class MailComposerModal {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, appClient) {
    this.store = store;
    this.appClient = appClient;
    this.container = document.createElement("div");
    this.container.className = "mail-composer-root";
    this.container.style.display = "none";
    this._suggested = null; // the open list of people: { field, people, at }
    this.session = null;        // MailDraftSession of the open draft
    this._editorReady = false;
    this._attaching = Promise.resolve();
    this.tiptapEditor = null;
    this.isRendered = false;
    this.openComposerKey = null;
    this.store.saveOpenDraft = () => this.saveForLeaving();
    this.store.openDraftMayBeGone = () => this.draftMayBeGone();
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    // The window is going away: what is not saved yet is sent off now, before the editor is gone.
    if (this.session) {
      this._takeTypedRecipients();
      const last = this._draftOnScreen(); // a save still running is followed by one more; the fields are gone by then
      this.session.read = () => last;
      void this.session.flush();
    }
    this.session = null;
    this.store.saveOpenDraft = null;
    this.store.openDraftMayBeGone = null;
    if (this.tiptapEditor) {
      try { this.tiptapEditor.destroy(); } catch {}
      this.tiptapEditor = null;
    }
    this.isRendered = false;
    this.openComposerKey = null;
    if (this.unsubscribe) this.unsubscribe();
    this.container.remove();
  }

  render(state) {
    const { composer, accounts } = state;
    if (!composer || !composer.isOpen) {
      if (this.isRendered) {
        if (this.tiptapEditor) {
          try { this.tiptapEditor.destroy(); } catch {}
          this.tiptapEditor = null;
        }
        this.isRendered = false;
        this._suggested = null;
        this.openComposerKey = null;
        void this.session?.stop();
        this.session = null;
        this.container.innerHTML = "";
        this.container.style.display = "none";
      }
      return;
    }

    this.container.style.display = "block";
    const draft = composer.draft || {};
    const mode = composer.mode || "dock";
    // Which composer this is, not which draft: a new mail gets its draft id while it is being typed.
    const key = composer.key ?? draft.draftId ?? "open";

    if (!this.isRendered || this.openComposerKey !== key) {
      this.isRendered = true;
      this.openComposerKey = key;
      this._startSession(draft);
      this._buildFullDom(draft, mode, accounts || []);
    } else {
      this._updateDynamicState(draft, mode, accounts || []);
    }
  }

  _updateDynamicState(draft, mode, accounts) {
    const win = this.container.querySelector(".mail-composer-window");
    if (win) {
      if (mode === "full") {
        win.classList.add("fullscreen");
        win.classList.remove("docked");
      } else {
        win.classList.add("docked");
        win.classList.remove("fullscreen");
      }
    }
    if (this._shownMode !== mode) this._showMode(mode);
    this._showLists(draft);
  }

  /** The button says what it does next: over the whole window, or back beside the mails. */
  _showMode(mode) {
    this._shownMode = mode;
    const button = this.container.querySelector("#btn-toggle-expand");
    if (!button) return;
    button.title = tr(mode === "full" ? "Restore" : "Maximize (Full View)");
    button.innerHTML = /* html-ok: one of our two fixed icons */ MODE_ICON[mode === "full" ? "full" : "dock"];
  }

  _startSession(draft) {
    void this.session?.stop();
    this._editorReady = false;
    this.session = new MailDraftSession({
      draftId: draft.draftId || null, revision: draft.revision ?? null,
      read: () => this._draftOnScreen(),
      save: (written) => this._saveDraft(written),
      onState: (state) => this._showSaveState(state)
    });
  }

  /** The whole draft as it stands: the lists from the store, the rest from the fields. */
  _draftOnScreen() {
    const draft = this.store.getState().composer?.draft || {};
    const field = (id) => this.container.querySelector(id);
    const editor = field("#composer-editor");
    // Until the editor has the draft's text in it, the text is the one the draft was opened with.
    const body = !this._editorReady ? { bodyHtml: draft.bodyHtml || "", bodyText: draft.bodyText || "" }
      : this.tiptapEditor ? { bodyHtml: this.tiptapEditor.getHTML(), bodyText: this.tiptapEditor.getText() }
        : { bodyHtml: editor?.innerHTML || "", bodyText: editor?.innerText || "" };
    const lists = {};
    for (const type of ["to", "cc", "bcc"]) {
      const typed = String(field(`#${type}-input`)?.value || "").trim();
      lists[type] = [...(draft[type] || []), ...peopleIn(typed).filter(p => ADDRESS.test(p.address))];
    }
    return {
      accountId: field("#composer-account-select")?.value || draft.accountId || "default", ...lists,
      subject: field("#composer-subject-input")?.value ?? draft.subject ?? "", ...body,
      attachments: draft.attachments || [],
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}), ...(draft.references ? { references: draft.references } : {}),
      ...(draft.threadId ? { threadId: draft.threadId } : {})
    };
  }

  async _saveDraft(written) {
    const before = this.store.getState().composer?.draft?.attachments;
    // Saving also works while the window closes, when the store no longer answers its views.
    const saved = await (this.store.finalRpc || this.store.rpc).call(this.store, "MailRpc.saveDraft", written);
    // Files the draft carried by content or path are stored now; from here on it names them.
    const composer = this.store.getState().composer;
    if (composer?.isOpen && saved?.attachments && composer.draft?.attachments === before && (before || []).some(a => !a.id)) {
      this.store.setState({ composer: { ...composer, draft: { ...composer.draft, attachments: saved.attachments } } });
    }
    return saved;
  }

  _showSaveState({ status, error, saved }) {
    const pill = this.container.querySelector("#draft-status-pill");
    if (pill) {
      pill.classList.toggle("failed", status === "failed");
      pill.textContent = status === "saving" ? tr("Saving…")
        : status === "failed" ? tr("Not saved")
          : tr("Draft saved {time}", { time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
    }
    if (status === "failed") this._showToast?.(plainReason(error, "The draft could not be saved. Mail keeps trying."));
    if (saved?.conflict) this._showToast?.(tr("This draft was also changed somewhere else. Both versions are in Drafts."));
    const composer = this.store.getState().composer;
    this.onSaveState?.();
    if (status === "saved" && composer?.isOpen && !this.session?.dirty) this.store.setState({ composer: { ...composer, isDirty: false } });
  }

  /** An address still being typed when the composer closes or sends counts as entered. */
  _takeTypedRecipients() {
    for (const type of ["to", "cc", "bcc"]) {
      const input = this.container.querySelector(`#${type}-input`);
      const typed = String(input?.value || "").trim();
      if (typed) this._addPeople(type, peopleIn(typed), { focus: false });
    }
  }

  /** Is something written that is not in Drafts yet? */
  hasUnstored() {
    if (!this.session || !this.isRendered) return false;
    return Boolean(this.session.dirty || this.session.running || this._attachingNow
      || ["to", "cc", "bcc"].some(type => String(this.container.querySelector(`#${type}-input`)?.value || "").trim()));
  }

  /** Before the composer or the window closes: true once everything written is in Drafts; false (and said why) when it isn't. */
  async saveForLeaving() {
    if (!this.session || !this.isRendered) return true;
    this._takeTypedRecipients();
    await this._attaching;
    const saved = await this.session.flush();
    if (!saved) this._showToast?.(tr("This draft is not saved yet, so it stays open. Try again, or discard it."));
    return saved;
  }

  /** The Save Draft button. */
  async saveNow() {
    if (!this.session.draftId) this.session.changed();
    return this.saveForLeaving();
  }

  /** The draft may have been sent or deleted from elsewhere (the Assistant, another window). Then this composer closes, unless it holds something that is not saved. */
  async draftMayBeGone() {
    const id = this.session?.draftId, busy = () => this.session?.draftId !== id || this._sending || this._discarding || this.hasUnstored();
    if (!id || busy()) return false;
    let now;
    try { now = await this.store.rpc("MailRpc.getMessage", { messageId: id }); } catch (error) { this.log.warn("The open draft was not looked up", { error: error?.message }); return false; }
    if ((now && (!now.id || (now.flags?.draft && !now.flags.trashed))) || busy()) return false;
    await this.store.closeComposer({ save: false });
    this.store.notice(tr("This draft was sent or deleted from another place, so it is closed here."));
    return true;
  }

  /** Discarding keeps the draft in Trash, so a wrong click loses nothing. */
  async discard() {
    this._discarding = true;
    try { return await this._discard(); } finally { this._discarding = false; }
  }

  async _discard() {
    const session = this.session;
    if (session && (session.draftId || session.dirty)) {
      if (await this.saveForLeaving()) {
        if (session.draftId) {
          const moved = await this.store.rpc("MailRpc.moveMessages", { messageIds: [session.draftId], targetFolderId: "trash", includeThread: false })
            .catch((error) => ({ failed: [{ error: error?.message }] }));
          if (moved?.failed?.length) {
            this.log.warn("The draft was not moved to Trash", { error: moved.failed[0].error });
            this._showToast?.(tr("The draft could not be moved to Trash."));
            return false;
          }
        }
      } else if (!(await this.store.confirm?.(tr("This draft could not be saved. Discard it for good?"), { title: tr("Discard draft") }))) return false;
      await session.stop();
      if (session.draftId) this.store.notice?.(tr("The draft is in Trash."));
    }
    await this.store.closeComposer({ save: false });
    this.store.refreshInboxes?.();
    this.store.refreshMessages?.();
    return true;
  }

  /** W16. A draft whose account is not connected any more: no other one is chosen for the person. */
  _goneAccount(accountId, accounts = this.store.getState().accounts) {
    return Boolean(accounts.length && accountId && accountId !== "default" && !accounts.some((a) => a.accountId === accountId));
  }
  _goneText(accountId) {
    const { email: account, off } = (this.store.getState().gone || []).find((a) => a.accountId === accountId) || {};
    if (off) return tr("Mail is switched off for {account}. Choose an account.", { account });
    return account ? tr("{account} is no longer connected. Choose an account.", { account }) : tr("The account of this mail is no longer connected. Choose an account.");
  }

  /** Sends the open draft. It is stored first, and the composer closes only when the mail was sent or is in the Outbox. */
  async send({ sendAt = null } = {}) {
    if (this._sending || !this.session) return;
    this._takeTypedRecipients();
    const refuse = (text) => this._showToast?.(text);
    const draft = this.store.getState().composer.draft || {}, from = this.container.querySelector("#composer-account-select");
    if (from && !from.value && this._goneAccount(draft.accountId)) { refuse(this._goneText(draft.accountId)); from.focus(); return; }
    if (!(draft.to || []).length) {
      refuse(tr("Enter an address in To."));
      this.container.querySelector("#to-input")?.focus();
      return;
    }
    const wrong = ["to", "cc", "bcc"].flatMap(type => draft[type] || []).find(r => !ADDRESS.test(recipientAddress(r)));
    if (wrong) { refuse(tr("\"{address}\" is not an email address. Correct or remove it.", { address: recipientAddress(wrong) })); return; }
    const absent = (draft.attachments || []).find(a => a.missing);
    if (absent) { refuse(tr("{file} is not on this computer. Attach it again or remove it.", { file: absent.filename })); return; }

    this._sending = true;
    const session = this.session;
    const composerWindow = this.container.querySelector(".mail-composer-window");
    const sendBtn = this.container.querySelector("#btn-send-mail");
    if (composerWindow) composerWindow.inert = true; // what is sent is what was on screen when Send was pressed
    if (sendBtn) { sendBtn.disabled = true; sendBtn.classList.add("sending"); }
    try {
      if (!session.draftId) session.changed();
      if (!(await this.saveForLeaving())) return;
      const { draftId } = session;
      const res = await this.store.rpc("MailRpc.sendMail", { ...this._draftOnScreen(), draftId, revision: session.revision, undo: true, ...(sendAt ? { sendAt } : {}) }).catch(async (error) => {
        // No answer is not a failed send: the mail may be in the Outbox all the same.
        await this.store.refreshOutbox();
        if ((this.store.getState().outboxMessages || []).some(o => o.draftId === draftId)) return { success: false, queued: true };
        throw error;
      });
      await session.stop();
      await this.store.closeComposer({ save: false });
      this.store.mailLeft?.(res);
    } catch (err) {
      this.log.warn("The mail was not sent", { code: err?.code, error: err?.message });
      // The account was removed while the mail was being written: the choice is offered now.
      if (err?.code === "ACCOUNT_REMOVED") { await this.store.refreshInboxes(); this._offerAccounts(draft.accountId); refuse(this._goneText(draft.accountId)); } else refuse(plainReason(err, "The mail was not sent. It is still in Drafts."));
    } finally {
      this._sending = false;
      if (composerWindow) composerWindow.inert = false;
      if (sendBtn) { sendBtn.disabled = false; sendBtn.classList.remove("sending"); }
    }
  }

  _offerAccounts(accountId) {
    const select = this.container.querySelector("#composer-account-select");
    if (!select || !this._goneAccount(accountId)) return;
    select.innerHTML = this._accountOptions(accountId);
    select.value = "";
  }
  _accountOptions(accountId, accounts = this.store.getState().accounts) {
    return `${this._goneAccount(accountId, accounts) ? `<option value="" selected disabled>${esc(this._goneText(accountId))}</option>` : ""}${accounts.map(acc => `
                <option value="${esc(acc.accountId)}" ${accountId === acc.accountId ? "selected" : ""}>
                  ${esc(acc.accountLabel || acc.email)} &lt;${esc(acc.email)}&gt;
                </option>`).join("")}`;
  }

  /** What the draft holds is what is on screen: the pills and files are drawn again whenever their list changed. */
  _showLists(draft) {
    const shown = this._shownLists || {};
    for (const type of ["to", "cc", "bcc"]) {
      if (shown[type] === draft[type]) continue;
      const list = this.container.querySelector(`#${type}-pill-list`);
      if (list) list.innerHTML = recipientPills(type, draft[type]);
      if (type !== "to" && draft[type]?.length) this.container.querySelector(`#${type}-row`)?.classList.remove("hidden");
    }
    if (shown.attachments !== draft.attachments) {
      const row = this.container.querySelector("#composer-attachments-row");
      if (row) row.innerHTML = attachmentChips(draft.attachments);
    }
    this._shownLists = { to: draft.to, cc: draft.cc, bcc: draft.bcc, attachments: draft.attachments };
  }

  /** The one way the composer changes its draft: the store gets a new draft, the screen follows, the draft is saved. */
  _changeDraft(patch) {
    const composer = this.store.getState().composer;
    if (!composer?.isOpen) return;
    this.store.setState({ composer: { ...composer, isDirty: true, draft: { ...composer.draft, ...patch } } });
    this._scheduleAutoSave?.();
  }

  _removeAt(field, index) {
    const list = this.store.getState().composer?.draft?.[field] || [];
    if (index >= 0 && index < list.length) this._changeDraft({ [field]: list.filter((_, i) => i !== index) });
  }

  /** One listener for every ✕, whichever pill or file it belongs to and whenever that was drawn. */
  _onListClick(event) {
    const pill = event.target?.closest?.(".pill-remove");
    const chip = pill ? null : event.target?.closest?.(".att-chip-remove");
    const button = pill || chip;
    if (!button) return;
    event.stopPropagation();
    this._removeAt(pill ? button.getAttribute("data-type") : "attachments", Number(button.getAttribute("data-index")));
  }

  _buildFullDom(draft, mode, accounts) {
    const toList = draft.to || [];
    const ccList = draft.cc || [];
    const bccList = draft.bcc || [];
    const attachments = draft.attachments || [];

    this.container.innerHTML = `
      <div class="mail-composer-window ${mode === "full" ? "fullscreen" : "docked"}">
        <div class="composer-header">
          <div class="composer-title-wrapper">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
            </svg>
            <span class="composer-title" ${draft.subject ? "data-i18n-skip" : ""}>${esc(draft.subject || tr("New Message"))}</span>
            <span class="draft-status-pill" id="draft-status-pill"></span>
          </div>

          <div class="composer-window-actions">
            <button class="win-btn" id="btn-toggle-expand" title="${esc(tr(mode === "full" ? "Restore" : "Maximize (Full View)"))}">
              ${/* html-ok: one of our two fixed icons */ MODE_ICON[mode === "full" ? "full" : "dock"]}
            </button>
            <button class="win-btn close-btn" id="btn-close-composer" title="Close (Save Draft)" data-i18n-title="Close (Save Draft)">✕</button>
          </div>
        </div>

        <div class="composer-body" id="composer-drop-zone">
          <div class="composer-field-row from-row">
            <label class="field-label" data-i18n="From:">From:</label>
            <select class="composer-select" id="composer-account-select">
              ${this._accountOptions(draft.accountId, accounts)}
            </select>
          </div>

          <div class="composer-field-row">
            <label class="field-label" data-i18n="To:">To:</label>
            <div class="recipient-pills-input" id="to-pills-container">
              <span class="recipient-pill-list" id="to-pill-list">${recipientPills("to", toList)}</span>
              <input type="text" class="pill-text-input" id="to-input" placeholder="${toList.length === 0 ? esc(tr("Enter recipients or search contacts...")) : ""}" />
            </div>
            <div class="recipient-toggles">
              <button class="toggle-btn" id="toggle-cc-btn" data-i18n="Cc">Cc</button>
              <button class="toggle-btn" id="toggle-bcc-btn" data-i18n="Bcc">Bcc</button>
            </div>
          </div>

          <div class="composer-field-row ${ccList.length > 0 ? "" : "hidden"}" id="cc-row">
            <label class="field-label" data-i18n="Cc:">Cc:</label>
            <div class="recipient-pills-input" id="cc-pills-container">
              <span class="recipient-pill-list" id="cc-pill-list">${recipientPills("cc", ccList)}</span>
              <input type="text" class="pill-text-input" id="cc-input" />
            </div>
          </div>

          <div class="composer-field-row ${bccList.length > 0 ? "" : "hidden"}" id="bcc-row">
            <label class="field-label" data-i18n="Bcc:">Bcc:</label>
            <div class="recipient-pills-input" id="bcc-pills-container">
              <span class="recipient-pill-list" id="bcc-pill-list">${recipientPills("bcc", bccList)}</span>
              <input type="text" class="pill-text-input" id="bcc-input" />
            </div>
          </div>

          <div class="composer-field-row subject-row">
            <input
              type="text"
              class="composer-subject-input"
              id="composer-subject-input" dir="auto"
              placeholder="Subject" data-i18n-placeholder="Subject"
              value="${esc(draft.subject || "")}"
            />
          </div>

          <div class="composer-editor-toolbar">
            <button class="fmt-btn" data-cmd="bold" title="Bold (Ctrl+B)" data-i18n-title="Bold (Ctrl+B)"><b>B</b></button>
            <button class="fmt-btn" data-cmd="italic" title="Italic (Ctrl+I)" data-i18n-title="Italic (Ctrl+I)"><i>I</i></button>
            <button class="fmt-btn" data-cmd="underline" title="Underline (Ctrl+U)" data-i18n-title="Underline (Ctrl+U)"><u>U</u></button>
            <button class="fmt-btn" data-cmd="strikeThrough" title="Strikethrough" data-i18n-title="Strikethrough"><s>S</s></button>
            <span class="fmt-divider"></span>
            <button class="fmt-btn" data-cmd="formatBlock" data-val="h2" title="Heading 2" data-i18n-title="Heading 2"><b>H2</b></button>
            <button class="fmt-btn" data-cmd="formatBlock" data-val="p" title="Paragraph" data-i18n-title="Paragraph">¶</button>
            <span class="fmt-divider"></span>
            <button class="fmt-btn" data-cmd="insertUnorderedList" title="Bullet List" data-i18n-title="Bullet List" data-i18n="• List">• List</button>
            <button class="fmt-btn" data-cmd="insertOrderedList" title="Numbered List" data-i18n-title="Numbered List" data-i18n="1. List">1. List</button>
            <button class="fmt-btn" data-cmd="formatBlock" data-val="blockquote" title="Quote" data-i18n-title="Quote">❞</button>
            <button class="fmt-btn" data-cmd="formatBlock" data-val="pre" title="Code Block" data-i18n-title="Code Block" data-i18n="&lt;/&gt;">&lt;/&gt;</button>
            <button class="fmt-btn" id="fmt-insert-link" title="Insert Link (Ctrl+K)" data-i18n-title="Insert Link (Ctrl+K)">🔗</button>
            <button class="fmt-btn" data-cmd="insertHorizontalRule" title="Insert Divider" data-i18n-title="Insert Divider">—</button>
            <button class="fmt-btn" data-cmd="removeFormat" title="Clear Formatting" data-i18n-title="Clear Formatting">Tₓ</button>
            <span class="fmt-divider"></span>
            <button class="fmt-btn" id="attach-file-btn" title="Attach File" data-i18n-title="Attach File">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
              </svg>
              <span data-i18n="Attach">Attach</span>
            </button>
            <input type="file" id="composer-file-input" multiple style="display: none;" />
          </div>

          <div
            class="composer-content-area"
            id="composer-editor"
            placeholder="Write your email here..." data-i18n-placeholder="Write your email here..."
          ></div>

          <div class="composer-attachments-row" id="composer-attachments-row">${attachmentChips(attachments)}</div>
        </div>

        <div class="composer-footer">
          <div class="footer-left">
            <button class="send-btn" id="btn-send-mail">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="22" y1="2" x2="11" y2="13"></line>
                <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
              </svg>
              <span data-i18n="Send">Send</span>
              <span class="shortcut-tag" data-i18n="Ctrl+Enter">Ctrl+Enter</span>
            </button>

            <div class="composer-menu-wrapper">
              <button class="save-draft-btn" id="btn-send-later" title="Send Later" data-i18n-title="Send Later" aria-label="${esc(tr("Send Later"))}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>
              </button>
              <div class="move-folder-menu composer-menu" id="send-later-menu" role="menu" style="display: none;"></div>
            </div>

            <button class="save-draft-btn" id="btn-save-draft" data-i18n="Save Draft">Save Draft</button>
          </div>

          <div class="footer-right">
            <div class="composer-menu-wrapper">
              <button class="save-draft-btn" id="btn-templates" data-i18n="Templates">Templates</button>
              <div class="move-folder-menu composer-menu" id="templates-menu" role="menu" style="display: none;"></div>
            </div>
            <div class="composer-menu-wrapper">
              <button class="save-draft-btn" id="btn-signature" data-i18n="Signature">Signature</button>
              <div class="move-folder-menu composer-menu" id="signature-menu" role="menu" style="display: none;"></div>
            </div>
            <button class="discard-btn" id="btn-discard" title="Discard draft" data-i18n-title="Discard draft">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          </div>
        </div>

        <div class="composer-toast-banner" id="composer-toast-banner" style="display: none;"></div>
        <div class="contact-autocomplete-dropdown" id="contact-autocomplete-dropdown" style="display: none;"></div>
      </div>
    `;

    this._shownLists = { to: draft.to, cc: draft.cc, bcc: draft.bcc, attachments: draft.attachments };
    this._shownMode = mode;
    this._bindEvents(draft);
  }

  _bindEvents(draft) {
    const editor = this.container.querySelector("#composer-editor");
    const subjectInput = this.container.querySelector("#composer-subject-input");
    const accountSelect = this.container.querySelector("#composer-account-select");

    // Expand / Restore toggle
    this.container.querySelector("#btn-toggle-expand")?.addEventListener("click", () => {
      this.store.setComposerMode(this.store.getState().composer.mode === "full" ? "dock" : "full");
    });

    // Close / Discard
    this.container.querySelector("#btn-close-composer")?.addEventListener("click", () => {
      this.store.closeComposer();
    });

    this.container.querySelector("#btn-discard")?.addEventListener("click", () => this.discard());
    this._bindSignatureMenu();
    bindTemplates(this.container.querySelector("#btn-templates"), this.container.querySelector("#templates-menu"), { store: this.store, esc, log: this.log,
      say: (text) => this._showToast?.(text), insert: (template) => this._insertTemplate(template), current: () => this._asTemplate() });
    this.container.querySelector("#btn-save-draft")?.addEventListener("click", () => this.saveNow());

    // Formatting buttons with TipTap chain integration
    this.container.querySelectorAll(".fmt-btn[data-cmd]").forEach(btn => {
      btn.addEventListener("click", () => {
        const cmd = btn.getAttribute("data-cmd");
        const val = btn.getAttribute("data-val") || null;
        if (this.tiptapEditor) {
          const chain = this.tiptapEditor.chain().focus();
          if (cmd === "bold") chain.toggleBold().run();
          else if (cmd === "italic") chain.toggleItalic().run();
          else if (cmd === "underline") chain.toggleUnderline?.()?.run?.() || document.execCommand("underline");
          else if (cmd === "strikeThrough") chain.toggleStrike().run();
          else if (cmd === "formatBlock") {
            if (val === "h2") chain.toggleHeading({ level: 2 }).run();
            else if (val === "h1") chain.toggleHeading({ level: 1 }).run();
            else if (val === "p") chain.setParagraph().run();
            else if (val === "blockquote") chain.toggleBlockquote().run();
            else if (val === "pre") chain.toggleCodeBlock().run();
          }
          else if (cmd === "insertUnorderedList") chain.toggleBulletList().run();
          else if (cmd === "insertOrderedList") chain.toggleOrderedList().run();
          else if (cmd === "insertHorizontalRule") chain.setHorizontalRule().run();
          else if (cmd === "removeFormat") chain.unsetAllMarks().clearNodes().run();
        } else {
          document.execCommand(cmd, false, val);
          editor?.focus();
        }
        scheduleAutoSave();
      });
    });

    this.container.querySelector("#fmt-insert-link")?.addEventListener("click", () => this.insertLink());

    // Every change is saved shortly after it was made (docs/usage.md W1).
    const session = this.session;
    const scheduleAutoSave = () => {
      session?.changed();
      const composer = this.store.getState().composer;
      if (composer?.isOpen && !composer.isDirty) this.store.setState({ composer: { ...composer, isDirty: true } });
    };

    editor?.addEventListener("input", scheduleAutoSave);
    subjectInput?.addEventListener("input", scheduleAutoSave);
    accountSelect?.addEventListener("change", () => { this._changeSender(accountSelect.value); scheduleAutoSave(); });
    this._scheduleAutoSave = scheduleAutoSave;

    // Mount TipTap editor
    this._mountTipTapEditor(draft, scheduleAutoSave);

    // Drag and drop attachments
    const dropZone = this.container.querySelector("#composer-drop-zone");
    if (dropZone) {
      dropZone.addEventListener("dragover", (e) => {
        e.preventDefault();
        dropZone.classList.add("dragover");
      });
      dropZone.addEventListener("dragleave", () => {
        dropZone.classList.remove("dragover");
      });
      dropZone.addEventListener("drop", async (e) => {
        e.preventDefault();
        dropZone.classList.remove("dragover");
        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length > 0) {
          this._processAttachedFiles(files);
        }
      });
    }

    // Before the editor sees it: copied files and pictures are attached, not turned into text.
    this.container.querySelector(".mail-composer-window")?.addEventListener("paste", (e) => void this._pasteFiles(e), { capture: true });

    // Recipient Pills input logic (To, Cc, Bcc)
    this._bindRecipientInput("to-input", "to");
    this._bindRecipientInput("cc-input", "cc");
    this._bindRecipientInput("bcc-input", "bcc");

    // The window is new each time the composer opens; the container stays. A listener on the container would be added
    // once more at every opening, and Ctrl+Enter would then send as many copies.
    const composerWindow = this.container.querySelector(".mail-composer-window");
    composerWindow?.addEventListener("click", (e) => this._onListClick(e));

    // Toggle CC/BCC rows
    this.container.querySelector("#toggle-cc-btn")?.addEventListener("click", () => {
      this.container.querySelector("#cc-row")?.classList.toggle("hidden");
    });
    this.container.querySelector("#toggle-bcc-btn")?.addEventListener("click", () => {
      this.container.querySelector("#bcc-row")?.classList.toggle("hidden");
    });

    // Attach File logic
    const fileInput = this.container.querySelector("#composer-file-input");
    this.container.querySelector("#attach-file-btn")?.addEventListener("click", () => {
      fileInput?.click();
    });

    fileInput?.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      if (files.length > 0) {
        this._processAttachedFiles(files);
      }
      e.target.value = ""; // the same file can be chosen again after it was removed
    });

    // Toast banner helper
    const showToast = (msg, isError = true) => {
      const toast = this.container.querySelector("#composer-toast-banner");
      if (toast) {
        toast.textContent = msg;
        toast.style.display = "block";
        toast.style.background = isError ? "rgba(239, 68, 68, 0.95)" : "rgba(34, 197, 94, 0.95)";
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => { toast.style.display = "none"; }, 7000);
      } else {
        this.log?.warn?.(msg);
      }
    };

    this._showToast = showToast;

    this.container.querySelector("#btn-send-mail")?.addEventListener("click", () => this.send());
    bindSendLater(this.container.querySelector("#btn-send-later"), this.container.querySelector("#send-later-menu"), { send: (sendAt) => this.send({ sendAt }), esc, rpc: (...call) => this.store.rpc(...call) });

    // Ctrl+Enter / Cmd+Enter send shortcut
    composerWindow?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        this.send();
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key).toLowerCase() === "k") {
        e.preventDefault();
        void this.insertLink();
      }
    });

    // Intelligent initial focus
    setTimeout(() => {
      if (draft.isReply) {
        if (this.tiptapEditor) {
          this.tiptapEditor.commands.focus("start");
        } else {
          editor?.focus();
        }
      } else {
        this.container.querySelector("#to-input")?.focus();
      }
    }, 60);
  }

  /** The body as the editor writes it, and back into it. */
  _bodyHtml() { return this.tiptapEditor ? this.tiptapEditor.getHTML() : this.container.querySelector("#composer-editor")?.innerHTML || ""; }
  _setBodyHtml(written) {
    const html = renderUntrusted(written, { format: "html" }); // it can hold a quoted mail
    if (this.tiptapEditor) this.tiptapEditor.commands.setContent(html, { emitUpdate: true });
    else { const editor = this.container.querySelector("#composer-editor"); if (editor) editor.innerHTML = html; }
  }

  /** W13: another sender signs with their own signature. */
  _changeSender(accountId) {
    const composer = this.store.getState().composer, before = composer?.draft?.accountId;
    if (!composer?.isOpen || before === accountId) return;
    const html = this._editorReady ? this._bodyHtml() : "", old = signatureIn(html, this.store.signaturesOf(before)) || this.store.signatureOf(before), next = this.store.signatureOf(accountId);
    this.store.setState({ composer: { ...composer, draft: { ...composer.draft, accountId } } });
    if (!this._editorReady || old === next) return;
    const changed = changeSignature(html, old, next);
    if (changed !== html) this._setBodyHtml(changed);
  }

  _sender() { return this.container.querySelector("#composer-account-select")?.value || this.store.getState().composer?.draft?.accountId; }

  /** W13: another signature of this account, or none, for this mail. */
  _bindSignatureMenu() {
    let list = [];
    bindComposerMenu(this.container.querySelector("#btn-signature"), this.container.querySelector("#signature-menu"), {
      html: () => {
        list = this.store.signaturesOf(this._sender());
        const now = signatureIn(this._bodyHtml(), list), row = (key, name, on, own) => `<button class="menu-item" role="menuitemradio" aria-checked="${on}" data-choose="${key}"><span dir="auto" ${own ? "data-i18n-skip" : ""}>${esc(name)}</span><span>${on ? "✓" : ""}</span></button>`;
        return `<div class="menu-header">${esc(tr("Signature"))}</div>${list.map((s, i) => row(i, s.name || tr("Signature"), s.text === now, Boolean(s.name))).join("")}${row("none", tr("No signature"), !now)}
          <div class="menu-divider"></div><button class="menu-item" role="menuitem" data-choose="settings">${esc(tr("Signature and Sending…"))}</button>`;
      },
      choose: (element) => {
        const key = element.getAttribute("data-choose");
        if (key === "settings") return this.store.openSettings?.();
        this.useSignature(key === "none" ? "" : list[Number(key)].text);
        return undefined;
      }
    });
  }

  /** Puts this signature in the place of the one that is there; "" takes it out. */
  useSignature(text) {
    const html = this._bodyHtml(), changed = changeSignature(html, signatureIn(html, this.store.signaturesOf(this._sender())), text);
    if (changed !== html) { this._setBodyHtml(changed); this._scheduleAutoSave?.(); }
    return this.openDraftState();
  }

  /** Another account to send from, as choosing it in From does. */
  setSender(accountId) {
    const select = this.container.querySelector("#composer-account-select");
    if (select) select.value = accountId;
    this._changeSender(accountId);
    this._scheduleAutoSave?.();
    return this.openDraftState();
  }

  /** W18: what of this mail becomes a template. */
  _asTemplate() {
    const html = this._bodyHtml();
    return { subject: this.container.querySelector("#composer-subject-input")?.value.trim() || "", bodyHtml: templateBody(changeSignature(html, signatureIn(html, this.store.signaturesOf(this._sender())), "")) };
  }
  insertTemplate(template) { this._insertTemplate(template); return this.openDraftState(); }
  _insertTemplate({ subject, bodyHtml }) {
    const field = this.container.querySelector("#composer-subject-input"), html = this._bodyHtml(), text = renderUntrusted(bodyHtml, { format: "html" }), whole = withTemplate(html, text);
    if (field && subject && !field.value.trim()) field.value = subject;
    if (whole !== null) this._setBodyHtml(whole);
    else if (this.tiptapEditor?.chain) this.tiptapEditor.chain().focus().insertContent(text).run();
    else this._setBodyHtml(html + text);
    this._scheduleAutoSave?.();
  }

  /** W12. Asks for the address; it goes on the selected words, or is written out when none are. */
  async insertLink() {
    const editor = this.tiptapEditor;
    const now = editor?.getAttributes?.("link")?.href || "";
    const typed = await this.store.prompt?.(tr("Address of the web page or person:"), { title: tr("Insert Link"), defaultValue: now, placeholder: "https://", labels: { primary: tr("Insert"), secondary: tr("Cancel") } });
    if (typeof typed !== "string" || !typed.trim() || !this.isRendered) return false;
    const href = linkAddress(typed);
    if (!href) { this._showToast?.(tr("This is no web or mail address, so no link was made.")); return false; }
    if (editor) {
      const chain = editor.chain().focus();
      if (now) chain.extendMarkRange("link").setLink({ href }).run();
      else if (editor.state.selection.empty) chain.insertContent([{ type: "text", text: typed.trim(), marks: [{ type: "link", attrs: { href } }] }, { type: "text", text: " " }]).run(); // the space ends the link
      else chain.setLink({ href }).run();
    } else {
      this.container.querySelector("#composer-editor")?.focus();
      if (globalThis.getSelection?.()?.isCollapsed) document.execCommand("insertHTML", false, `<a href="${esc(href)}">${esc(typed.trim())}</a>`);
      else document.execCommand("createLink", false, href);
    }
    this._scheduleAutoSave?.();
    return true;
  }

  /** W11. */
  _bindRecipientInput(inputId, fieldType) {
    const input = this.container.querySelector(`#${inputId}`);
    if (!input) return;
    const take = (options) => {
      const chosen = this._suggested?.field === fieldType ? this._suggested.people[this._suggested.at] : null;
      const typed = input.value.trim();
      // A name (no address) stands for the first person suggested for it.
      const people = chosen ? [chosen] : typed.includes("@") || this._suggested?.field !== fieldType || !typed ? peopleIn(typed) : [this._suggested.people[0]];
      this._hideSuggestions();
      this._addPeople(fieldType, people, options);
    };

    input.addEventListener("keydown", (e) => {
      const open = this._suggested?.field === fieldType;
      if (e.isComposing) return;
      if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        const { people, at } = this._suggested, step = e.key === "ArrowDown" ? 1 : -1;
        this._markSuggestion((at < 0 && step < 0 ? people.length - 1 : at + step + people.length) % people.length);
      } else if (open && e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        this._hideSuggestions();
      } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        take();
      } else if (e.key === "," || e.key === ";") {
        if (((input.value.match(/"/gu) || []).length % 2)) return; // inside "Last, First"
        e.preventDefault();
        take();
      } else if (e.key === "Tab" && !e.shiftKey) {
        take({ focus: false }); // and the focus goes on by itself
      } else if (e.key === "Backspace" && input.value === "") {
        this._removeAt(fieldType, (this.store.getState().composer.draft?.[fieldType] || []).length - 1);
      }
    });
    input.addEventListener("paste", (e) => {
      const people = peopleIn(e.clipboardData?.getData("text/plain"));
      if (people.length < 2 || input.value.trim()) return;
      e.preventDefault();
      this._addPeople(fieldType, people);
    });

    input.addEventListener("input", async () => {
      const q = input.value.trim();
      this._scheduleAutoSave?.();
      let found = [];
      if (q) try { found = await this.store.rpc("ContactsRpc.searchContacts", { query: q, limit: 8 }); } catch (error) { this.log.warn("Contacts were not searched", { code: error?.code, error: error?.message }); }
      if (input.value.trim() !== q) return; // typed on meanwhile
      const people = suggestedPeople(Array.isArray(found) ? found : [], this.store.getState().composer?.draft?.[fieldType]);
      if (people.length) this._showSuggestions(people, input, fieldType); else this._hideSuggestions();
    });
  }

  _addPeople(fieldType, people, { focus = true } = {}) {
    const list = this.store.getState().composer.draft?.[fieldType] || [];
    const there = new Set(list.map(r => recipientAddress(r).toLowerCase()));
    const added = people.filter(p => { const a = recipientAddress(p).toLowerCase(); return a && !there.has(a) && there.add(a); });
    if (added.length) this._changeDraft({ [fieldType]: [...list, ...added] });
    const input = this.container.querySelector(`#${fieldType}-input`);
    if (input) { input.value = ""; if (focus) input.focus(); }
  }

  _showSuggestions(people, inputEl, fieldType) {
    let dropdown = this.container.querySelector(`#${fieldType}-autocomplete-dropdown`);
    if (!dropdown) {
      dropdown = document.createElement("div");
      dropdown.id = `${fieldType}-autocomplete-dropdown`;
      dropdown.className = "contact-autocomplete-dropdown";
      dropdown.setAttribute("role", "listbox");
      dropdown.addEventListener("click", (e) => {
        const at = Number(e.target?.closest?.(".suggestion-item")?.getAttribute("data-index") ?? -1), person = this._suggested?.people[at];
        if (!person) return;
        e.stopPropagation();
        this._hideSuggestions();
        this._addPeople(fieldType, [person]);
      });
      inputEl.closest(".recipient-pills-input")?.appendChild(dropdown);
    }
    this._suggested = { field: fieldType, people, at: -1, dropdown, input: inputEl };
    inputEl.setAttribute("aria-autocomplete", "list"); inputEl.setAttribute("aria-controls", dropdown.id);
    dropdown.style.display = "block";
    this._markSuggestion(-1);
  }

  _markSuggestion(at) {
    const { people, dropdown, field, input } = this._suggested;
    this._suggested.at = at;
    dropdown.innerHTML = people.map((p, i) => `
        <div class="suggestion-item${i === at ? " active" : ""}" role="option" id="${esc(field)}-suggestion-${i}" aria-selected="${i === at}" data-index="${i}">
          <div class="sugg-avatar" data-i18n-skip>${esc(p.name.slice(0, 2).toUpperCase())}</div>
          <div class="sugg-info">
            <span class="sugg-name" data-i18n-skip>${esc(p.name)}</span>
            <span class="sugg-email">&lt;${esc(p.address)}&gt;</span>
          </div>
        </div>`).join("");
    if (at < 0) input.removeAttribute("aria-activedescendant"); else input.setAttribute("aria-activedescendant", `${field}-suggestion-${at}`);
  }

  _hideSuggestions() {
    this._suggested?.input.removeAttribute("aria-activedescendant");
    this._suggested = null;
    this.container.querySelectorAll(".contact-autocomplete-dropdown").forEach(el => {
      el.style.display = "none";
    });
  }

  /** Stores the files and shows each one once it is part of the draft. Closing and sending wait for this. */
  _processAttachedFiles(files) {
    const run = this._attaching.then(() => this._attachFiles(files));
    this._attachingNow = (this._attachingNow || 0) + 1;
    this._attaching = run.catch(() => {}).finally(() => { this._attachingNow -= 1; });
    return run;
  }

  /** Files copied in Files or another program, or a copied picture. Text, also with pictures in it, is pasted by the field itself. */
  async _pasteFiles(event) {
    const data = event.clipboardData, types = [...(data?.types || [])];
    if (!types.some((type) => type === "Files" || type.startsWith("image/")) || data.getData("text/plain")) return;
    event.preventDefault();
    event.stopPropagation();
    const files = [...(data.files || [])];
    if (files.length) { await this._processAttachedFiles(files); return; }
    // The page was told that there are files, but did not get them: by their paths, then.
    try {
      const held = await this.store.rpc("ClipboardRpc.read", {});
      const paths = held?.ok === true ? held.paths || [held.path].filter(Boolean) : [];
      if (!paths.length) throw Object.assign(new Error("Nothing to attach"), { code: held?.code || "CLIPBOARD_EMPTY" });
      for (const filePath of paths) await this.attachPath(filePath);
    } catch (error) {
      this.log.warn("Copied files were not attached", { code: error?.code, error: error?.message });
      this._showToast?.(tr("The copied files could not be attached. Use the Attach button instead."));
    }
  }

  async _attachFiles(files) {
    const pill = this.container.querySelector("#draft-status-pill");
    for (const file of files) {
      const attached = this.store.getState().composer.draft?.attachments || [];
      if (attached.reduce((sum, a) => sum + (a.sizeBytes || a.size || 0), file.size || 0) > ATTACH_LIMIT_BYTES) {
        this._showToast?.(tr("The files of one mail can be 20 MB together. Send a link instead."));
        continue;
      }
      if (pill) pill.textContent = tr("Attaching {file}…", { file: file.name });
      try {
        const stored = await uploadAttachment((method, args) => this.store.rpc(method, args), file);
        this._changeDraft({ attachments: [...(this.store.getState().composer.draft?.attachments || []), stored] });
      } catch (error) {
        this.log.warn("A file was not attached", { code: error?.code, error: error?.message });
        this._showToast?.(PLAIN_CODES.has(error?.code) ? tr(error.message) : tr("{file} could not be read, so it is not attached.", { file: file.name }));
      }
      if (pill) pill.textContent = "";
    }
  }

  /** Attaches a file by its path (the Assistant's way; a person picks or drops one). */
  async attachPath(filePath) {
    const before = this.store.getState().composer.draft?.attachments || [];
    this._changeDraft({ attachments: [...before, { path: filePath, filename: filePath.split("/").pop() }] });
    let failure = null;
    const { onState } = this.session;
    this.session.onState = (state) => { if (state.status === "failed") failure = state.error; else onState(state); };
    try { await this.session.flush(); } finally { this.session.onState = onState; }
    if (!failure) return this.openDraftState();
    this._changeDraft({ attachments: before });
    throw failure;
  }

  /** Replaces the people of the fields given (the Assistant's way; a person types and presses ✕). */
  setRecipients(lists) {
    const patch = {};
    for (const type of ["to", "cc", "bcc"]) if (lists[type]) patch[type] = lists[type].map(a => ({ name: a, address: a, email: a }));
    this._changeDraft(patch);
    return this.openDraftState();
  }

  removeAttachment(filename) {
    const index = (this.store.getState().composer.draft?.attachments || []).findIndex(a => a.filename === filename);
    if (index < 0) return null;
    this._removeAt("attachments", index);
    return this.openDraftState();
  }

  /** The open draft as the person sees it: recipients, subject and the text written so far. */
  readOpenDraft() {
    const draft = this.store.getState().composer?.draft || {};
    const editor = this.container?.querySelector("#composer-editor");
    const subjectInput = this.container?.querySelector("#composer-subject-input");
    const text = this.tiptapEditor ? this.tiptapEditor.getText() : (editor?.innerText || draft.bodyText || "");
    const names = list => (list || []).map(r => (typeof r === "string" ? r : r?.address || r?.email || r?.name || "")).filter(Boolean);
    const html = this._editorReady ? this._bodyHtml() : draft.bodyHtml || "";
    return { draftId: this.session?.draftId || null, accountId: this._sender() || null, to: names(draft.to), cc: names(draft.cc), bcc: names(draft.bcc), attachments: (draft.attachments || []).map(a => ({ filename: a.filename, sizeBytes: a.sizeBytes ?? a.size ?? null, ...(a.missing ? { missing: true } : {}) })), subject: subjectInput?.value ?? draft.subject ?? "", body: String(text).slice(0, 8000), truncated: String(text).length > 8000, ...(/<(?!\/?(?:p|br)\b)[a-z]/iu.test(html) ? { bodyHtml: html.slice(0, 16000) } : {}), next: DRAFT_SOURCES_NOTE };
  }

  /** The open draft without its text, for what changes it: the text may quote a mail, and only readOpenDraft gives it. */
  openDraftState() {
    const { draftId, accountId, to, cc, bcc, attachments, subject } = this.readOpenDraft();
    return { draftId, accountId, to, cc, bcc, attachments, subject };
  }

  /** Writes the open draft's text (and subject when given) in the composer, as typing would; saved, never sent. */
  async writeOpenDraft({ body, subject, format = "text" }) {
    if (format === "markdown") await loadUntrustedRenderer().catch((error) => this.log.warn("The formatting could not be loaded", { error: error?.message }));
    const editor = this.container?.querySelector("#composer-editor");
    if (!editor) throw new Error("no composer is open");
    if (typeof subject === "string") {
      const subjectInput = this.container.querySelector("#composer-subject-input");
      if (subjectInput) subjectInput.value = subject;
    }
    const html = format === "markdown" ? renderUntrusted(body, { format: "markdown", pictures: false }) : textHtml(body);
    // The signature and the quoted mail stay when the text is written anew, unless it brings them itself.
    const before = this._bodyHtml(), signature = signatureIn(before, this.store.signaturesOf(this._sender())), quote = QUOTED.exec(before);
    this._setBodyHtml([html, signature && !String(body).includes(signature) ? signatureHtml(signature) : "", quote && !esc(body).includes(quote[1]) ? quote[0] : ""].join(""));
    this._scheduleAutoSave?.();
    return this.openDraftState();
  }

  async _mountTipTapEditor(draft, scheduleAutoSave) {
    const editorEl = this.container.querySelector("#composer-editor");
    if (!editorEl) return;

    if (!window.TipTap) {
      try {
        const script = document.createElement("script");
        script.src = "/vendor/tiptap.js";
        await new Promise((res, rej) => {
          script.onload = res;
          script.onerror = rej;
          document.head.appendChild(script);
        });
      } catch (e) {
        this.log.warn("TipTap script load note:", e);
      }
    }

    await loadSanitizer().catch((error) => this.log.warn("The sanitiser did not load", { error: error?.message }));
    if (!this.isRendered || this.container.querySelector("#composer-editor") !== editorEl) return;

    if (this.tiptapEditor) {
      try { this.tiptapEditor.destroy(); } catch {}
      this.tiptapEditor = null;
    }

    if (window.TipTap?.Editor) {
      editorEl.innerHTML = "";
      editorEl.removeAttribute("contenteditable");
      try {
        this.tiptapEditor = new window.TipTap.Editor({
          element: editorEl,
          extensions: [window.TipTap.StarterKit],
          textDirection: "auto", // each paragraph runs the way its own text does, also for who receives it
          content: draftMarkup(draft) || "<p></p>",
          onUpdate: () => {
            scheduleAutoSave();
          }
        });
      } catch (err) {
        this.log.warn("TipTap initialization fallback:", err);
        editorEl.contentEditable = "true";
        editorEl.innerHTML = draftMarkup(draft);
      }
    } else {
      editorEl.contentEditable = "true";
      editorEl.innerHTML = draftMarkup(draft);
    }
    this._editorReady = true;
  }
}
