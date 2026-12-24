import { Logger, loadSanitizer, renderUntrusted } from "@appmage/app-sdk";
import { esc } from "../mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

// s01 2026-12-11: "Finish this for me." read the draft ("Here's how they compare:") and asked for the venues' details,
// which were open in three Browser tabs beside it. What a draft needs is often on screen in another app.
export const DRAFT_SOURCES_NOTE = "Facts the draft still needs (a comparison, prices, dates it promises) are often open on screen: read them before asking the person (browser.tabs lists the open pages, browser.page.read reads one; read each one the draft is about).";

export const recipientAddress = (r) => String((typeof r === "string" ? r : (r?.address || r?.email || r?.value || r?.name)) || "").trim();
const recipientLabel = (r) => String((typeof r === "string" ? r : (r?.name || r?.address || r?.email)) || "");

/** The people of one field, each with its own ✕. The index is the place in the list these pills were made from. */
export function recipientPills(type, list = []) {
  return list.map((r, i) => `
    <span class="recipient-pill" title="${esc(recipientAddress(r))}">
      <span class="pill-text">${esc(recipientLabel(r))}</span>
      <button class="pill-remove" type="button" data-type="${esc(type)}" data-index="${i}" aria-label="${esc(tr("Remove {name}", { name: recipientLabel(r) }))}">✕</button>
    </span>`).join("");
}

const fileSize = (bytes) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil((bytes || 0) / 1024)} KB`;

/** The files of the draft, each with its own ✕. */
export function attachmentChips(attachments = []) {
  return attachments.map((att, i) => `
    <div class="att-chip">
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
      </svg>
      <span class="att-chip-name">${esc(att.filename || "file")}</span>
      <span class="att-chip-size">(${fileSize(att.sizeBytes ?? att.size ?? 0)})</span>
      <button class="att-chip-remove" type="button" data-index="${i}" aria-label="${esc(tr("Remove {name}", { name: att.filename || "file" }))}">✕</button>
    </div>`).join("");
}

/** A draft's body for the editor. It can quote the mail being answered, so it is always sanitised. */
function draftMarkup(draft) {
  if (draft.bodyHtml) return renderUntrusted(draft.bodyHtml, { format: "html" });
  return draft.bodyText ? `<p>${esc(draft.bodyText).replace(/\n/g, "<br>")}</p>` : "";
}

export class MailComposerModal {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }

  /** M8. A draft whose account is not connected any more: no other one is chosen for the person. */
  _goneAccount(accountId, accounts = this.store.getState().accounts) {
    return Boolean(accounts.length && accountId && accountId !== "default" && !accounts.some((a) => a.accountId === accountId));
  }
  _goneText(accountId) {
    const account = (this.store.getState().gone || []).find((a) => a.accountId === accountId)?.email;
    return account ? tr("{account} is no longer connected. Choose an account.", { account }) : tr("The account of this mail is no longer connected. Choose an account.");
  }
  _accountOptions(accountId, accounts = this.store.getState().accounts) {
    return `${this._goneAccount(accountId, accounts) ? `<option value="" selected disabled>${esc(this._goneText(accountId))}</option>` : ""}${accounts.map(acc => `
                <option value="${esc(acc.accountId)}" ${accountId === acc.accountId ? "selected" : ""}>
                  ${esc(acc.accountLabel || acc.email)} &lt;${esc(acc.email)}&gt;
                </option>`).join("")}`;
  }

  constructor(store, appClient) {
    this.store = store;
    this.appClient = appClient;
    this.container = document.createElement("div");
    this.container.className = "mail-composer-root";
    this.container.style.display = "none";
    this.contactSuggestions = [];
    this.activeSuggestionField = null; // "to" | "cc" | "bcc"
    this.autoSaveTimer = null;
    this.undoTimeout = null;
    this.tiptapEditor = null;
    this.isRendered = false;
    this.activeDraftId = null;
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    if (this.undoTimeout) clearTimeout(this.undoTimeout);
    if (this.tiptapEditor) {
      try { this.tiptapEditor.destroy(); } catch {}
      this.tiptapEditor = null;
    }
    this.isRendered = false;
    this.activeDraftId = null;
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
        this.activeDraftId = null;
        this.container.innerHTML = "";
        this.container.style.display = "none";
      }
      return;
    }

    this.container.style.display = "block";
    const draft = composer.draft || {};
    const mode = composer.mode || "dock";
    const draftId = draft.id || draft.draftId || "active_draft";

    if (!this.isRendered || this.activeDraftId !== draftId) {
      this.isRendered = true;
      this.activeDraftId = draftId;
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
    this._showLists(draft);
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
            <span class="composer-title">${esc(draft.subject || "New Message")}</span>
            <span class="draft-status-pill" id="draft-status-pill"></span>
          </div>

          <div class="composer-window-actions">
            <button class="win-btn" id="btn-toggle-expand" title="${mode === "full" ? "Restore" : "Maximize (Full View)"}">
              ${mode === "full" ? `
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="4 14 10 14 10 20"></polyline>
                  <polyline points="20 10 14 10 14 4"></polyline>
                  <line x1="14" y1="10" x2="21" y2="3"></line>
                  <line x1="3" y1="21" x2="10" y2="14"></line>
                </svg>
              ` : `
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="15 3 21 3 21 9"></polyline>
                  <polyline points="9 21 3 21 3 15"></polyline>
                  <line x1="21" y1="3" x2="14" y2="10"></line>
                  <line x1="3" y1="21" x2="10" y2="14"></line>
                </svg>
              `}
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
              <input type="text" class="pill-text-input" id="to-input" placeholder="${toList.length === 0 ? "Enter recipients or search contacts..." : ""}" />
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
              id="composer-subject-input"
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

            <button class="save-draft-btn" id="btn-save-draft" data-i18n="Save Draft">Save Draft</button>
          </div>

          <div class="footer-right">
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
    this._bindEvents(draft, mode);
  }

  _bindEvents(draft, mode) {
    const editor = this.container.querySelector("#composer-editor");
    const subjectInput = this.container.querySelector("#composer-subject-input");
    const accountSelect = this.container.querySelector("#composer-account-select");

    // Expand / Restore toggle
    this.container.querySelector("#btn-toggle-expand")?.addEventListener("click", () => {
      const nextMode = mode === "full" ? "dock" : "full";
      this.store.setState({
        composer: { ...this.store.getState().composer, mode: nextMode }
      });
    });

    // Close / Discard
    this.container.querySelector("#btn-close-composer")?.addEventListener("click", () => {
      this.store.closeComposer();
    });

    this.container.querySelector("#btn-discard")?.addEventListener("click", () => {
      this.store.closeComposer();
    });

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

    // Link insert button
    this.container.querySelector("#fmt-insert-link")?.addEventListener("click", () => {
      const url = "https://";
      if (url) {
        if (this.tiptapEditor) {
          this.tiptapEditor.chain().focus().setLink?.({ href: url })?.run?.() || document.execCommand("createLink", false, url);
        } else {
          document.execCommand("createLink", false, url);
          editor?.focus();
        }
        scheduleAutoSave();
      }
    });

    // Auto-Save Draft logic (debounced 2.5s)
    const scheduleAutoSave = () => {
      if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = setTimeout(async () => {
        const curDraft = this.store.getState().composer.draft || {};
        const bodyHtml = this.tiptapEditor ? this.tiptapEditor.getHTML() : (editor?.innerHTML || "");
        const bodyText = this.tiptapEditor ? this.tiptapEditor.getText() : (editor?.innerText || "");
        const draftPayload = {
          draftId: curDraft.id || curDraft.draftId || `draft_${Date.now()}`,
          accountId: accountSelect?.value || curDraft.accountId || "default",
          to: curDraft.to || [],
          cc: curDraft.cc || [],
          bcc: curDraft.bcc || [],
          subject: subjectInput?.value || "",
          bodyHtml,
          bodyText,
          attachments: curDraft.attachments || [],
          threadId: curDraft.threadId
        };
        try {
          await this.store.rpc("MailRpc.saveDraft", draftPayload);
          const pill = this.container.querySelector("#draft-status-pill");
          if (pill) {
            const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            pill.textContent = `Draft saved ${timeStr}`;
          }
        } catch {}
      }, 2500);
    };

    editor?.addEventListener("input", scheduleAutoSave);
    subjectInput?.addEventListener("input", scheduleAutoSave);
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
        setTimeout(() => { toast.style.display = "none"; }, 7000);
      } else {
        this.log?.warn?.(msg);
      }
    };

    this._showToast = showToast;

    // Send Mail Action
    const doSend = async () => {
      const curDraft = this.store.getState().composer.draft || {};
      const selectedAccountId = accountSelect?.value || curDraft.accountId || "default";
      if (accountSelect && !accountSelect.value && this._goneAccount(curDraft.accountId)) { // M8
        showToast(this._goneText(curDraft.accountId));
        accountSelect.focus();
        return;
      }
      const subject = subjectInput?.value || "";
      const bodyHtml = this.tiptapEditor ? this.tiptapEditor.getHTML() : (editor?.innerHTML || "");
      const bodyText = this.tiptapEditor ? this.tiptapEditor.getText() : (editor?.innerText || "");

      // Auto-commit any raw pending recipient input
      const rawTo = this.container.querySelector("#to-input")?.value?.trim();
      let to = [...(curDraft.to || [])];
      if (rawTo && !to.some(r => (typeof r === "string" ? r : r.address) === rawTo)) {
        to.push({ name: rawTo, address: rawTo });
      }

      const rawCc = this.container.querySelector("#cc-input")?.value?.trim();
      let cc = [...(curDraft.cc || [])];
      if (rawCc && !cc.some(r => (typeof r === "string" ? r : r.address) === rawCc)) {
        cc.push({ name: rawCc, address: rawCc });
      }

      const rawBcc = this.container.querySelector("#bcc-input")?.value?.trim();
      let bcc = [...(curDraft.bcc || [])];
      if (rawBcc && !bcc.some(r => (typeof r === "string" ? r : r.address) === rawBcc)) {
        bcc.push({ name: rawBcc, address: rawBcc });
      }

      const validTo = to.map(r => typeof r === "string" ? r : (r.address || r.email || r.value || r.name)).filter(Boolean);
      if (validTo.length === 0) {
        showToast("⚠️ Please enter a recipient email address in 'To:'");
        this.container.querySelector("#to-input")?.focus();
        return;
      }

      const sendBtn = this.container.querySelector("#btn-send-mail");
      if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.classList.add("sending");
      }

      const sendPayload = {
        accountId: selectedAccountId,
        to,
        cc,
        bcc,
        subject,
        bodyHtml,
        bodyText,
        attachments: curDraft.attachments || [],
        inReplyTo: curDraft.inReplyTo,
        references: curDraft.references,
        threadId: curDraft.threadId
      };

      try {
        const res = await this.store.rpc("MailRpc.sendMail", sendPayload);
        if (res?.success) {
          this.store.closeComposer();
          await this.store.refreshInboxes();
          await this.store.refreshMessages();
        } else {
          showToast(`⚠️ Delivery queued in Outbox: ${res?.error || "Will retry automatically"}`);
          await this.store.refreshOutbox();
        }
      } catch (err) {
        if (err?.code === "ACCOUNT_REMOVED") { // removed while the mail was being written: the choice is offered now
          await this.store.refreshInboxes();
          if (accountSelect && this._goneAccount(selectedAccountId)) { accountSelect.innerHTML = this._accountOptions(selectedAccountId); accountSelect.value = ""; }
          showToast(this._goneText(selectedAccountId));
        } else showToast(`⚠️ Send error: ${err.message}`);
      } finally {
        if (sendBtn) {
          sendBtn.disabled = false;
          sendBtn.classList.remove("sending");
        }
      }
    };

    this.container.querySelector("#btn-send-mail")?.addEventListener("click", doSend);

    // Ctrl+Enter / Cmd+Enter send shortcut
    composerWindow?.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        doSend();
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

  _bindRecipientInput(inputId, fieldType) {
    const input = this.container.querySelector(`#${inputId}`);
    if (!input) return;

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "," || e.key === "Tab") {
        e.preventDefault();
        const val = input.value.trim();
        if (val) {
          this._addRecipient(fieldType, { name: val, address: val, email: val });
          input.value = "";
          this._hideSuggestions();
        }
      } else if (e.key === "Backspace" && input.value === "") {
        this._removeAt(fieldType, (this.store.getState().composer.draft?.[fieldType] || []).length - 1);
      }
    });

    input.addEventListener("input", async () => {
      const q = input.value.trim();
      if (q.length >= 1) {
        try {
          const res = await this.store.rpc("ContactsRpc.searchContacts", { query: q, limit: 8 });
          if (Array.isArray(res) && res.length > 0) {
            this._showSuggestions(res, input, fieldType);
          } else {
            this._hideSuggestions();
          }
        } catch {
          this._hideSuggestions();
        }
      } else {
        this._hideSuggestions();
      }
    });
  }

  _addRecipient(fieldType, recipient) {
    const list = this.store.getState().composer.draft?.[fieldType] || [];
    const address = recipientAddress(recipient).toLowerCase();
    if (!list.some(r => recipientAddress(r).toLowerCase() === address)) this._changeDraft({ [fieldType]: [...list, recipient] });
    const input = this.container.querySelector(`#${fieldType}-input`);
    if (input) { input.value = ""; input.focus(); }
  }

  _showSuggestions(contacts, inputEl, fieldType) {
    let dropdown = this.container.querySelector(`#${fieldType}-autocomplete-dropdown`);
    if (!dropdown) {
      dropdown = document.createElement("div");
      dropdown.id = `${fieldType}-autocomplete-dropdown`;
      dropdown.className = "contact-autocomplete-dropdown";
      inputEl.closest(".recipient-pills-input")?.appendChild(dropdown);
    }

    dropdown.style.display = "block";
    dropdown.innerHTML = contacts.map(c => {
      const name = c.displayName || `${c.name?.givenName || ""} ${c.name?.familyName || ""}`.trim() || "Contact";
      const email = c.emails?.[0]?.value || "";
      return `
        <div class="suggestion-item" data-email="${esc(email || name)}" data-name="${esc(name)}">
          <div class="sugg-avatar">${esc(name.slice(0, 2).toUpperCase())}</div>
          <div class="sugg-info">
            <span class="sugg-name">${esc(name)}</span>
            ${email ? `<span class="sugg-email">&lt;${esc(email)}&gt;</span>` : ""}
          </div>
        </div>
      `;
    }).join("");

    dropdown.querySelectorAll(".suggestion-item").forEach(item => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        const email = item.getAttribute("data-email");
        const name = item.getAttribute("data-name");
        this._addRecipient(fieldType, email ? { name, email, address: email } : name);
        inputEl.value = "";
        this._hideSuggestions();
      });
    });
  }

  _hideSuggestions() {
    this.container.querySelectorAll(".contact-autocomplete-dropdown").forEach(el => {
      el.style.display = "none";
    });
  }

  async _processAttachedFiles(files) {
    for (const file of files) {
      const read = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve({ filename: file.name, contentType: file.type || "application/octet-stream", sizeBytes: file.size, dataBase64: String(reader.result).split(",")[1] || "" });
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      });
      if (!read) { this._showToast?.(tr("{file} could not be read, so it is not attached.", { file: file.name })); continue; }
      this._changeDraft({ attachments: [...(this.store.getState().composer.draft?.attachments || []), read] });
    }
  }

  /** The open draft as the person sees it: recipients, subject and the text written so far. */
  readOpenDraft() {
    const draft = this.store.getState().composer?.draft || {};
    const editor = this.container?.querySelector("#composer-editor");
    const subjectInput = this.container?.querySelector("#composer-subject-input");
    const text = this.tiptapEditor ? this.tiptapEditor.getText() : (editor?.innerText || draft.bodyText || "");
    const names = list => (list || []).map(r => (typeof r === "string" ? r : r?.address || r?.email || r?.name || "")).filter(Boolean);
    return { to: names(draft.to), cc: names(draft.cc), subject: subjectInput?.value ?? draft.subject ?? "", body: String(text).slice(0, 8000), truncated: String(text).length > 8000, next: DRAFT_SOURCES_NOTE };
  }

  /** Writes the open draft's text (and subject when given) in the composer, as typing would; saved, never sent. */
  writeOpenDraft({ body, subject }) {
    const editor = this.container?.querySelector("#composer-editor");
    if (!editor) throw new Error("no composer is open");
    if (typeof subject === "string") {
      const subjectInput = this.container.querySelector("#composer-subject-input");
      if (subjectInput) subjectInput.value = subject;
    }
    const html = String(body).split(/\n{2,}/).map(p => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
    if (this.tiptapEditor) this.tiptapEditor.commands.setContent(html, true);
    else editor.innerHTML = html;
    this._scheduleAutoSave?.();
    const { next: _next, ...written } = this.readOpenDraft();
    return written;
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
  }
}
