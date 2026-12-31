import { searchText } from "../searchText.js";
import { Logger } from "@appmage/app-sdk";
import { esc, previewText } from "../mailSafety.js";
import { bindMoveMenu } from "../MailFolders.js";
import { SPAM_ICON } from "./MailSidebar.js";
import { longTime } from "../sendLater.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;
/** The reason a mail is still in the Outbox; a time in it is written as the person reads times. */
const outboxReason = (reason) => tr(reason?.text || "Waiting to be sent.", reason?.values?.time ? { ...reason.values, time: longTime(reason.values.time) } : reason?.values);

/** A mail in the Outbox: who it is for, why it is still here and what can be done about it. */
export function outboxCard(item, formatDate = String) {
  const to = [...(item.draft?.to || []), ...(item.draft?.cc || []), ...(item.draft?.bcc || [])].map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).filter(Boolean).join(", ");
  const button = (action, label, primary = false) => `<button class="outbox-btn${primary ? " primary" : ""}" data-outbox-action="${action}" data-id="${esc(item.id)}">${esc(tr(label))}</button>`;
  const sending = item.status === "sending";
  return `
    <div class="mail-item-card outbox-card ${esc(item.status)}" data-id="${esc(item.id)}">
      <div class="mail-item-content">
        <div class="mail-item-header">
          <span class="sender-name">${esc(tr("To: {list}", { list: to }))}</span>
          <span class="mail-date">${esc(formatDate(item.createdAt))}</span>
        </div>
        <div class="mail-subject" ${item.draft?.subject ? "data-i18n-skip" : ""}>${esc(item.draft?.subject || tr("(No Subject)"))}</div>
        <div class="outbox-reason">${esc(sending ? tr("Being sent…") : outboxReason(item.reason))}</div>
        ${sending ? "" : `<div class="outbox-actions">${button("send", item.reason?.code === "LATER" ? "Send Now" : "Send again", true)}${button("edit", "Edit")}${item.status === "uncertain" ? button("sent", "It was sent") : ""}${button("delete", "Delete")}</div>`}
      </div>
    </div>`;
}

export class MailMessageList {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, folders = null) {
    this.store = store;
    this.folders = folders; // MailFolders
    this.container = document.createElement("section");
    this.container.className = "mail-message-list-pane";
    this.debounceTimer = null;
    this._shellBuilt = false;
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.unsubscribe) this.unsubscribe();
    this.container.remove();
  }

  _formatDate(dateStr) {
    if (!dateStr) return "";
    try {
      const date = new Date(dateStr);
      const now = new Date();
      const isToday = date.toDateString() === now.toDateString();
      if (isToday) {
        return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      }
      const isThisYear = date.getFullYear() === now.getFullYear();
      if (isThisYear) {
        return date.toLocaleDateString([], { month: "short", day: "numeric" });
      }
      return date.toLocaleDateString([], { year: "numeric", month: "numeric", day: "numeric" });
    } catch {
      return dateStr;
    }
  }

  _getInitials(name, email) {
    if (name && name.trim()) {
      const parts = name.trim().split(/\s+/);
      if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
      return name.trim().slice(0, 2).toUpperCase();
    }
    if (email && email.trim()) {
      return email.trim().slice(0, 2).toUpperCase();
    }
    return "?";
  }

  render(state) {
    if (!this._shellBuilt) {
      this._buildShell(state);
      this._shellBuilt = true;
    }

    this._updateFilterChips(state);
    this._updateBulkToolbar(state);
    this._renderMessages(state);
  }

  _buildShell(state) {
    this.container.innerHTML = `
      <div class="message-list-header">
        <div class="search-box-wrapper">
          <button class="icon-btn advanced-search-toggle-btn" id="btn-advanced-search" title="Advanced Search Filters" data-i18n-title="Advanced Search Filters">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
            </svg>
            <span data-i18n="Advanced Search Filters">Advanced Search Filters</span>
          </button>
        </div>

        <div class="advanced-search-popover" id="advanced-search-popover" style="display: none;">
          <div class="adv-search-title" data-i18n="Advanced Search Filters">Advanced Search Filters</div>
          <div class="adv-form-grid">
            <div class="adv-form-group">
              <label data-i18n="From">From</label>
              <input type="text" id="adv-from-input" class="adv-input" placeholder="sender@example.com" />
            </div>
            <div class="adv-form-group">
              <label data-i18n="To">To</label>
              <input type="text" id="adv-to-input" class="adv-input" placeholder="recipient@example.com" />
            </div>
            <div class="adv-form-group">
              <label for="adv-cc-input" data-i18n="Cc">Cc</label>
              <input type="text" id="adv-cc-input" class="adv-input" placeholder="recipient@example.com" />
            </div>
            <div class="adv-form-group">
              <label data-i18n="Subject">Subject</label>
              <input type="text" id="adv-subject-input" class="adv-input" placeholder="Keywords in subject" data-i18n-placeholder="Keywords in subject" />
            </div>
            <div class="adv-form-group">
              <label data-i18n="Includes words">Includes words</label>
              <input type="text" id="adv-words-input" class="adv-input" placeholder="Body keywords" data-i18n-placeholder="Body keywords" />
            </div>
            <div class="adv-form-group">
              <label data-i18n="Doesn't have">Doesn't have</label>
              <input type="text" id="adv-exclude-input" class="adv-input" placeholder="Exclude keywords" data-i18n-placeholder="Exclude keywords" />
            </div>
            <div class="adv-form-group">
              <label for="adv-file-input" data-i18n="File Name">File Name</label>
              <input type="text" id="adv-file-input" class="adv-input" />
            </div>
            <div class="adv-form-group">
              <label for="adv-size-select" data-i18n="Larger than">Larger than</label>
              <select id="adv-size-select" class="adv-select">
                <option value="" data-i18n="Any size">Any size</option>
                ${[1, 5, 10, 25].map((n) => `<option value="${n}M">${tr("{size} MB", { size: n })}</option>`).join("")}
              </select>
            </div>
            <div class="adv-form-group">
              <label data-i18n="Search in">Search in</label>
              <select id="adv-folder-select" class="adv-select">
                <option value="all" data-i18n="All Mail">All Mail</option>
                <option value="inbox" data-i18n="Inbox">Inbox</option>
                <option value="starred" data-i18n="Starred">Starred</option>
                <option value="sent" data-i18n="Sent">Sent</option>
                <option value="drafts" data-i18n="Drafts">Drafts</option>
                <option value="archive" data-i18n="Archive">Archive</option>
                <option value="spam" data-i18n="Spam">Spam</option>
                <option value="trash" data-i18n="Trash">Trash</option>
              </select>
            </div>
            <div class="adv-form-group">
              <label data-i18n="Date within">Date within</label>
              <div class="adv-date-row">
                <select id="adv-date-select" class="adv-select">
                  <option value="" data-i18n="Any time">Any time</option>
                  <option value="1d" data-i18n="1 day">1 day</option>
                  <option value="3d" data-i18n="3 days">3 days</option>
                  <option value="1w" data-i18n="1 week">1 week</option>
                  <option value="2w" data-i18n="2 weeks">2 weeks</option>
                  <option value="1m" data-i18n="1 month">1 month</option>
                  <option value="6m" data-i18n="6 months">6 months</option>
                  <option value="1y" data-i18n="1 year">1 year</option>
                </select>
                <input type="date" id="adv-date-ref" class="adv-input" />
              </div>
            </div>
          </div>
          <div class="adv-form-row checkboxes-row" style="display: flex; gap: 14px; margin-top: 4px;">
            <label class="adv-checkbox-label">
              <input type="checkbox" id="adv-has-att-checkbox" />
              <span data-i18n="Has attachment">Has attachment</span>
            </label>
            <label class="adv-checkbox-label">
              <input type="checkbox" id="adv-unread-checkbox" />
              <span data-i18n="Unread only">Unread only</span>
            </label>
            <label class="adv-checkbox-label">
              <input type="checkbox" id="adv-starred-checkbox" />
              <span data-i18n="Starred only">Starred only</span>
            </label>
          </div>
          <div class="adv-actions-row">
            <button class="adv-reset-btn" id="adv-reset-btn" data-i18n="Reset">Reset</button>
            <button class="adv-search-btn" id="adv-submit-btn" data-i18n="Search">Search</button>
          </div>
        </div>

        <div class="filter-chips-row" id="mail-filter-chips-row">
          <button class="filter-chip ${state.activeFilter === "all" ? "active" : ""}" data-filter="all" data-i18n="All">All</button>
          <button class="filter-chip ${state.activeFilter === "unread" ? "active" : ""}" data-filter="unread">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="5" fill="currentColor"></circle>
            </svg>
            <span data-i18n="Unread">Unread</span>
          </button>
          <button class="filter-chip ${state.activeFilter === "starred" ? "active" : ""}" data-filter="starred">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
            </svg>
            <span data-i18n="Starred">Starred</span>
          </button>
          <button class="filter-chip ${state.activeFilter === "attachments" ? "active" : ""}" data-filter="attachments">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
              <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
            </svg>
            <span data-i18n="Files">Files</span>
          </button>
        </div>

        <div class="bulk-actions-toolbar" id="mail-bulk-actions-toolbar">
          <label class="mail-select-all-label" title="Select all or none (Ctrl+A, Escape)" data-i18n-title="Select all or none (Ctrl+A, Escape)">
            <input type="checkbox" id="mail-select-all" class="mail-item-checkbox" aria-label="Select all" data-i18n-aria-label="Select all" />
          </label>
          <span class="selection-count" id="mail-bulk-selection-count"></span>
          <div class="bulk-buttons" id="mail-bulk-buttons">
            <button class="bulk-btn" id="bulk-read-btn" title="Mark Read (Shift+I)" data-i18n-title="Mark Read (Shift+I)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                <polyline points="22 4 12 14.01 9 11.01"></polyline>
              </svg>
            </button>
            <button class="bulk-btn" id="bulk-unread-btn" title="Mark Unread (Shift+U)" data-i18n-title="Mark Unread (Shift+U)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                <polyline points="22,6 12,13 2,6"></polyline>
              </svg>
            </button>
            <button class="bulk-btn" id="bulk-archive-btn" title="Archive (E)" data-i18n-title="Archive (E)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="21 8 21 21 3 21 3 8"></polyline>
                <rect x="1" y="3" width="22" height="5"></rect>
                <line x1="10" y1="12" x2="14" y2="12"></line>
              </svg>
            </button>
            <div class="move-folder-wrapper">
            <button class="bulk-btn" id="bulk-move-btn" title="Move to Folder" data-i18n-title="Move to Folder">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
            </button>
              <div class="move-folder-menu" id="bulk-move-menu" role="menu" style="display: none;"></div>
            </div>
            <button class="bulk-btn" id="bulk-spam-btn" title="Report Spam" data-i18n-title="Report Spam">
              ${SPAM_ICON(14)}
            </button>
            <button class="bulk-btn" id="bulk-trash-btn" title="Delete (#)" data-i18n-title="Delete (#)">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
            <button class="bulk-btn" id="bulk-clear-btn" title="Clear selection" data-i18n-title="Clear selection">✕</button>
          </div>
        </div>
      </div>

      <div class="mail-action-report" id="mail-action-report" role="status" aria-live="polite" style="display: none;"></div>
      <div class="mail-folder-bar" id="mail-folder-bar" style="display: none;"><button class="outbox-btn" id="mail-empty-folder"></button></div>
      <div class="mail-action-report" id="mail-account-problems" role="status" style="display: none;"></div>
      <div class="messages-scroll-area" id="messages-scroll-area"></div>
    `;

    this._bindEvents();
  }

  _updateFilterChips(state) {
    this.container.querySelectorAll(".filter-chip").forEach(chip => {
      const filter = chip.getAttribute("data-filter");
      chip.classList.toggle("active", state.activeFilter === filter);
    });
  }

  _updateBulkToolbar(state) {
    const { selectedMessageIds, messages = [] } = state;
    const count = selectedMessageIds.size;
    const total = messages.length;
    const toolbar = this.container.querySelector("#mail-bulk-actions-toolbar");
    const countLabel = this.container.querySelector("#mail-bulk-selection-count");
    const buttons = this.container.querySelector("#mail-bulk-buttons");
    const selectAll = this.container.querySelector("#mail-select-all");

    if (toolbar) toolbar.style.display = total > 0 && state.activeFolder !== "outbox" ? "flex" : "none";
    if (buttons) buttons.style.display = count > 0 ? "flex" : "none";
    if (countLabel) countLabel.textContent = count > 0 ? tr("{count} selected", { count }) : tr("Select all");
    // M5: checked when every conversation is selected, partial when only some are.
    if (selectAll) {
      selectAll.checked = total > 0 && count >= total;
      selectAll.indeterminate = count > 0 && count < total;
    }
    const spam = this.container.querySelector("#bulk-spam-btn");
    if (spam) spam.title = tr(state.activeFolder === "spam" ? "Not Spam" : "Report Spam");
    // M12: Trash and Spam can be emptied.
    const bar = this.container.querySelector("#mail-folder-bar"), empties = ["trash", "spam"].includes(state.activeFolder) && total > 0 && !state.searchQuery;
    if (bar) bar.style.display = empties ? "flex" : "none";
    const button = this.container.querySelector("#mail-empty-folder");
    if (button && empties) button.textContent = tr(state.activeFolder === "spam" ? "Empty Spam" : "Empty Trash");
    this._renderActionReport(state.actionReport);
    this._renderAccountProblems(state.accounts);
  }

  /** R9, M8: accounts whose mail can't be received now, with the last check that worked, and changes the server doesn't know yet. */
  _renderAccountProblems(accounts = []) {
    const box = this.container.querySelector("#mail-account-problems");
    if (!box) return;
    const lines = accounts.filter(a => a.problem || a.waitingChanges).map(a => {
      const name = esc(a.accountLabel || a.email || "");
      const parts = [];
      if (a.problem) parts.push(esc(tr(a.problem.text)), a.lastSyncAt ? esc(tr("Last checked: {time}.", { time: new Date(a.lastSyncAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) })) : "");
      if (a.waitingChanges) parts.push(esc(tr("Changes the mail server doesn't know yet: {count}", { count: a.waitingChanges })));
      return `<div class="account-problem"><b>${name}</b> ${parts.filter(Boolean).join(" ")}</div>`;
    });
    if (accounts.some(a => a.problem?.code === "SIGN_IN")) lines.push(`<button class="outbox-btn" id="mail-account-settings">${esc(tr("Open Settings"))}</button>`);
    const html = lines.join("");
    if (html === this._problemsShown) return;
    this._problemsShown = html;
    box.innerHTML = html;
    box.style.display = html ? "block" : "none";
    box.querySelector("#mail-account-settings")?.addEventListener("click", () => this._openAccounts());
  }

  _openAccounts() {
    this.store.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch(err => {
      this.log.error("Failed to launch Settings:", err);
    });
  }

  /** The end of the list: older mail (R6), or for a search what the mail servers said (R7). */
  _renderListEnd(state, scrollArea) {
    const box = scrollArea.querySelector(".mail-list-end");
    if (!box) return;
    const { older, serverSearch, activeFolder } = state;
    const why = (problems) => (problems || []).map(p => `<div>${p.label ? `<b>${esc(p.label)}</b> ` : ""}${esc(tr(p.text))}</div>`).join("");
    let html = "", button = Boolean(state.hasMoreMessages);
    if (state.searchQuery) {
      if (serverSearch?.asking) html = esc(tr("Searching the mail servers too…"));
      else if (serverSearch && !serverSearch.complete) html = `<div>${esc(tr("There may be more mails: a mail server could not be searched."))}</div>${why(serverSearch.problems)}`;
      else if (serverSearch?.more) html = esc(tr("There are more matches. Add a word to find the right one."));
    } else if (!state.loadFailed && activeFolder !== "drafts" && state.accounts?.length) button = true;
    if (older?.loading) { html = esc(tr("Loading older mail…")); button = false; }
    else if (older?.problems) html += `<div>${esc(tr("Older mail could not be loaded."))}</div>${why(older.problems)}`;
    else if (older?.done && !state.hasMoreMessages) { html = state.searchQuery ? html : esc(tr("There is no older mail.")); button = false; }
    if (button) html += `<button class="outbox-btn" id="mail-load-older">${esc(tr("Load older mail"))}</button>`;
    if (box._shown === html) return;
    box._shown = html;
    box.innerHTML = html;
    box.querySelector("#mail-load-older")?.addEventListener("click", () => this.store.loadMoreMessages());
  }

  /** Replaces the list; the row a person was looking at stays where it is (R10). */
  _replaceList(scrollArea, html) {
    const top = scrollArea.scrollTop || 0;
    const seen = top > 0 ? [...scrollArea.querySelectorAll(".mail-item-card")].find(card => card.offsetTop + card.offsetHeight > top) : null;
    const id = seen?.getAttribute("data-id"), from = seen ? top - seen.offsetTop : 0;
    scrollArea.innerHTML = `${html}<div class="mail-list-end" role="status"></div>`;
    const now = id ? [...scrollArea.querySelectorAll(".mail-item-card")].find(card => card.getAttribute("data-id") === id) : null;
    if (now) scrollArea.scrollTop = now.offsetTop + from;
  }

  /** M7: how many succeeded, and each failed message by subject with the reason. */
  _renderActionReport(report) {
    const box = this.container.querySelector("#mail-action-report");
    if (!box) return;
    if (report?.notice) {
      box.innerHTML = `<div class="report-title">${esc(report.notice)}</div>${report.open ? `<button class="outbox-btn" id="mail-action-report-open">${esc(tr("Open"))}</button>` : ""}${report.undo ? `<button class="outbox-btn primary" id="mail-action-report-undo">${esc(tr("Undo"))}</button>` : ""}<button class="report-dismiss" id="mail-action-report-dismiss" title="Dismiss" data-i18n-title="Dismiss">✕</button>`;
      box.style.display = "block";
      box.querySelector("#mail-action-report-undo")?.addEventListener("click", () => this.store.undoSend());
      box.querySelector("#mail-action-report-open")?.addEventListener("click", () => {
        this.store.rpc("DesktopAppRegistryRpc.openFile", { filePath: report.open }).catch(err => {
          this.log.warn("The saved file was not opened", { error: err?.message });
          this.store.notice(tr("The file could not be opened. It is in Downloads."));
        });
      });
      box.querySelector("#mail-action-report-dismiss")?.addEventListener("click", () => this.store.dismissActionReport());
      return;
    }
    if (!report) { box.style.display = "none"; box.innerHTML = ""; return; }
    const verb = { archive: tr("Archived"), delete: tr("Deleted"), restore: tr("Restored"), spam: tr("Reported as spam"), move: tr("Moved"), read: tr("Marked read"), unread: tr("Marked unread"), snooze: tr("Snoozed"), flags: tr("Updated") }[report.action] || tr("Updated");
    const lines = [];
    if (report.failed?.length) {
      lines.push(`<div class="report-title">${esc(tr("{verb} {ok} of {total}. These failed:", { verb, ok: report.okCount ?? 0, total: report.total ?? report.failed.length }))}</div>`);
      lines.push(`<ul class="report-failed">${report.failed.slice(0, 20).map(f => `<li><span class="report-subject" ${f.subject ? "data-i18n-skip" : ""}>${esc(f.subject || tr("(No Subject)"))}</span> <span class="report-error">${esc(tr(f.reason?.text || "That did not work. Try again."))}</span></li>`).join("")}${report.failed.length > 20 ? `<li>${esc(tr("and {count} more", { count: report.failed.length - 20 }))}</li>` : ""}</ul>`);
    }
    if (report.localOnly) lines.push(`<div class="report-local">${esc(tr("{count} changed on this device only: this account can't make that change on the server.", { count: report.localOnly }))}</div>`);
    box.innerHTML = `${lines.join("")}<button class="report-dismiss" id="mail-action-report-dismiss" title="Dismiss" data-i18n-title="Dismiss">✕</button>`;
    box.style.display = "block";
    box.querySelector("#mail-action-report-dismiss")?.addEventListener("click", () => this.store.dismissActionReport());
  }

  /** The buttons of a mail in the Outbox. What can't be taken back is asked first. */
  async outboxAction(action, id) {
    const item = (this.store.getState().outboxMessages || []).find(o => o.id === id);
    if (action === "send") {
      const doubt = item?.status === "uncertain";
      if (doubt && !(await this.store.confirm?.(tr("This mail may have arrived already. Send it again?"), { title: tr("Send again") }))) return null;
      return this.store.retryOutbox(id, { sendAgain: doubt });
    }
    if (action === "edit") {
      if (item?.status === "uncertain" && !(await this.store.confirm?.(tr("This mail may have arrived already. Edit it as a new mail?"), { title: tr("Edit") }))) return null;
      return this.store.editOutbox(id);
    }
    if (action === "sent") return this.store.markOutboxSent(id);
    if (action === "delete") {
      if (!(await this.store.confirm?.(tr("Do not send this mail? It goes to Trash."), { title: tr("Delete") }))) return null;
      return this.store.discardOutbox(id);
    }
    return null;
  }

  _renderMessages(state) {
    const { messages, selectedMessageId, isLoading, selectedMessageIds, activeFolder, activeAccountId } = state;
    const scrollArea = this.container.querySelector("#messages-scroll-area");
    if (!scrollArea) return;

    if (isLoading && (!messages || messages.length === 0)) {
      this._lastRenderedIdsOnlyKey = null;
      scrollArea.innerHTML = `
        <div class="loading-state">
          <div class="spinner"></div>
          <span data-i18n="Loading messages...">Loading messages...</span>
        </div>
      `;
      return;
    }

    if (state.activeFolder === "outbox") {
      const outboxList = state.outboxMessages || [];
      if (outboxList.length === 0) {
        scrollArea.innerHTML = `
          <div class="empty-state">
            <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="1.5" class="empty-icon">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
            <div class="empty-title" data-i18n="Outbox is empty">Outbox is empty</div>
            <div class="empty-subtitle" data-i18n="All queued messages have been delivered">All queued messages have been delivered</div>
          </div>
        `;
        return;
      }
      this._lastRenderedIdsOnlyKey = null; // these cards are no messages: the next folder draws its own
      scrollArea.innerHTML = `
        <div class="outbox-header-banner">
          <span>${esc(tr("Not sent yet: {count}", { count: outboxList.length }))}</span>
          ${outboxList.some(o => o.status === "waiting" || o.status === "failed") ? `<button class="outbox-btn primary" id="btn-retry-outbox">${esc(tr("Send all again"))}</button>` : ""}
        </div>
        ${outboxList.map(item => outboxCard(item, (date) => this._formatDate(date))).join("")}
      `;
      scrollArea.querySelector("#btn-retry-outbox")?.addEventListener("click", () => this.store.retryOutbox());
      scrollArea.querySelectorAll(".outbox-btn[data-outbox-action]").forEach(btn => btn.addEventListener("click", () => {
        btn.disabled = true;
        this.outboxAction(btn.getAttribute("data-outbox-action"), btn.getAttribute("data-id")).finally(() => { btn.disabled = false; });
      }));
      return;
    }

    if (state.loadFailed) {
      this._lastRenderedIdsOnlyKey = null;
      scrollArea.innerHTML = `
        <div class="empty-list-view" role="alert">
          <div class="empty-list-title">${esc(tr("The mails could not be loaded"))}</div>
          <div class="empty-list-desc">${esc(tr("Nothing is lost. Try again."))}</div>
          <button class="empty-action-btn" id="mail-list-again">${esc(tr("Try again"))}</button>
        </div>`;
      scrollArea.querySelector("#mail-list-again")?.addEventListener("click", () => this.store.refreshMessages());
      return;
    }

    // Fast path: If the list of message IDs hasn't changed, update selection, checkboxes, and unread classes in-place without destroying DOM!
    const idsOnlyKey = (messages || []).map(m => m.flags?.draft ? `${m.id}@${m.revision}` : m.id).join(",");
    if (this._lastRenderedIdsOnlyKey === idsOnlyKey && scrollArea.querySelector(".mail-item-card")) {
      scrollArea.querySelectorAll(".mail-item-card").forEach(card => {
        const id = card.getAttribute("data-id");
        const msg = (messages || []).find(m => m.id === id);
        const isUnread = Boolean(msg?.flags?.unread);
        const isStarred = Boolean(msg?.flags?.starred);

        // Update selected class
        card.classList.toggle("selected", id === selectedMessageId);

        // Update unread classes and dot in-place
        card.classList.toggle("unread", isUnread);
        const senderName = card.querySelector(".sender-name");
        if (senderName) senderName.classList.toggle("unread", isUnread);
        const subject = card.querySelector(".mail-subject");
        if (subject) subject.classList.toggle("unread", isUnread);
        const unreadDot = card.querySelector(".unread-dot");
        if (!isUnread && unreadDot) {
          unreadDot.remove();
        } else if (isUnread && !unreadDot && senderName) {
          const dot = document.createElement("span");
          dot.className = "unread-dot";
          senderName.parentNode?.insertBefore(dot, senderName);
        }

        // Update star button
        const starBtn = card.querySelector(".star-btn");
        if (starBtn) {
          starBtn.classList.toggle("active", isStarred);
          starBtn.title = isStarred ? tr("Unstar") : tr("Star");
          const poly = starBtn.querySelector("polygon");
          if (poly) poly.setAttribute("fill", isStarred ? "currentColor" : "none");
        }

        // Update checkbox
        const checkbox = card.querySelector(".mail-item-checkbox");
        if (checkbox) {
          checkbox.checked = selectedMessageIds.has(id);
        }
      });
      this._renderListEnd(state, scrollArea);
      return;
    }

    this._lastRenderedIdsOnlyKey = idsOnlyKey;

    if (!messages || messages.length === 0) {
      const isSearch = Boolean(state.searchQuery);
      const hasAccounts = (state.accounts || []).length > 0;

      let emptyTitle = tr("No emails in this view");
      let emptyDesc = tr("When new emails arrive or sync completes, they will appear here automatically.");

      if (!hasAccounts) {
        emptyTitle = tr("No mail accounts connected");
        emptyDesc = tr("Connect an online account to view and send emails.");
      } else if (isSearch) {
        emptyTitle = tr("No matching emails");
        emptyDesc = tr('No messages match "{query}". Try different keywords or clear search filters.', { query: state.searchQuery });
      } else if (activeFolder === "starred") {
        emptyTitle = tr("No starred emails");
        emptyDesc = tr("Star important emails to quickly find them later.");
      } else if (activeFolder === "unread") {
        emptyTitle = tr("All caught up!");
        emptyDesc = tr("You have no unread emails.");
      } else if (activeFolder === "drafts") {
        emptyTitle = tr("No drafts");
        emptyDesc = tr("Unsent drafts will be saved here automatically.");
      } else if (activeFolder === "outbox") {
        emptyTitle = tr("Outbox is empty");
        emptyDesc = tr("All queued messages have been sent.");
      } else if (activeFolder === "sent") {
        emptyTitle = tr("No sent messages");
        emptyDesc = tr("Messages you send will appear here.");
      } else if (activeFolder === "spam") {
        emptyTitle = tr("No spam");
        emptyDesc = tr("Mails reported as spam will appear here.");
      } else if (String(activeFolder).startsWith("folder_")) {
        emptyTitle = tr("This folder is empty");
        emptyDesc = tr("Move mails here to keep them together.");
      } else if (activeFolder === "trash") {
        emptyTitle = tr("Trash is empty");
        emptyDesc = tr("Deleted messages will appear here.");
      } else if (activeFolder === "archive") {
        emptyTitle = tr("Archive is empty");
        emptyDesc = tr("Archived messages will appear here.");
      } else if (state.accounts.some((a) => !a.lastSyncAt && !a.problem && a.syncEnabled !== false && (!state.activeAccountId || state.activeAccountId === "all" || a.accountId === state.activeAccountId))) {
        // Without a connection it is not being checked, and nobody waits for it.
        emptyTitle = tr(state.offline ? "You're offline" : "Getting your mail…");
        emptyDesc = tr(state.offline ? "Mail syncs when you're connected." : "This account is being checked for the first time.");
      } else {
        emptyTitle = tr("Inbox is empty");
        emptyDesc = tr("You're all caught up! No messages in this mailbox.");
      }

      this._replaceList(scrollArea, `
        <div class="empty-list-view">
          <div class="empty-list-icon">
            <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.5">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
              <polyline points="22,6 12,13 2,6"></polyline>
            </svg>
          </div>
          <div class="empty-list-title">${esc(emptyTitle)}</div>
          <div class="empty-list-desc">${esc(emptyDesc)}</div>
          ${!hasAccounts ? `
            <button class="empty-action-btn" id="empty-add-account-btn">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7.5" r="4"></circle>
                <line x1="20" y1="8" x2="20" y2="14"></line>
                <line x1="23" y1="11" x2="17" y2="11"></line>
              </svg>
              <span data-i18n="Connect Online Account">Connect Online Account</span>
            </button>
          ` : `
            <button class="empty-action-btn" id="empty-sync-btn">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"></path>
              </svg>
              <span data-i18n="Sync Mailbox">Sync Mailbox</span>
            </button>
          `}
        </div>
      `);
      scrollArea.querySelector("#empty-sync-btn")?.addEventListener("click", () => this.store.syncNow());
      scrollArea.querySelector("#empty-add-account-btn")?.addEventListener("click", () => this._openAccounts());
      this._renderListEnd(state, scrollArea);
      return;
    }

    this._replaceList(scrollArea, messages.map(msg => {
      const isSelected = msg.id === selectedMessageId;
      const isChecked = selectedMessageIds.has(msg.id);
      const isUnread = Boolean(msg.flags?.unread);
      const isStarred = Boolean(msg.flags?.starred);
      const hasAtt = Boolean(msg.hasAttachments || (msg.attachments && msg.attachments.length > 0));
      const isDraft = Boolean(msg.flags?.draft);
      const people = (list) => (list || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).filter(Boolean).join(", ");
      // A draft is known by who it is for; its sender is always the person themselves.
      const fromDisplay = isDraft ? (people(msg.to) ? tr("To: {list}", { list: people(msg.to) }) : tr("No recipient yet")) : (msg.from?.name || msg.from?.address || tr("Unknown"));
      const initials = this._getInitials(msg.from?.name, msg.from?.address);

      return `
        <div class="mail-item-card ${isSelected ? "selected" : ""} ${isUnread ? "unread" : ""}" data-id="${esc(msg.id)}">
          <div class="mail-item-checkbox-wrapper">
            <input type="checkbox" class="mail-item-checkbox" data-id="${esc(msg.id)}" ${isChecked ? "checked" : ""} aria-label="${esc(tr("Select {subject}", { subject: msg.subject || tr("(No Subject)") }))}" />
          </div>

          <div class="mail-item-avatar">
            ${esc(initials)}
          </div>

          <div class="mail-item-content">
            <div class="mail-item-header">
              <div class="sender-info">
                ${isUnread ? `<span class="unread-dot"></span>` : ""}
                <span class="sender-name ${isUnread ? "unread" : ""}" data-i18n-skip>${esc(fromDisplay)}</span>
                ${(msg.threadCount || 1) > 1 ? `<span class="thread-count-badge" title="${esc(tr("{count} messages in conversation", { count: msg.threadCount }))}">${esc(msg.threadCount)}</span>` : ""}
              </div>
              <div class="header-right">
                ${hasAtt ? `
                  <svg class="attachment-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
                  </svg>
                ` : ""}
                <span class="mail-date">${esc(this._formatDate(msg.date))}</span>
              </div>
            </div>

            <div class="mail-subject ${isUnread ? "unread" : ""}" dir="auto" ${msg.subject ? "data-i18n-skip" : ""}>
              ${esc(msg.subject || tr("(No Subject)"))}
            </div>

            <div class="mail-snippet" dir="auto">
              ${esc(previewText(msg.snippet || ""))}
            </div>

            <div class="mail-hover-actions">
              <button class="hover-action-btn" data-action="toggle-unread" data-id="${esc(msg.id)}" title="${esc(tr(isUnread ? "Mark as Read" : "Mark as Unread"))}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="5" fill="${isUnread ? "none" : "currentColor"}"></circle>
                </svg>
              </button>
              <button class="hover-action-btn star-btn ${isStarred ? "active" : ""}" data-action="star" data-id="${esc(msg.id)}" title="${esc(tr(isStarred ? "Unstar" : "Star"))}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="${isStarred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                </svg>
              </button>
              <button class="hover-action-btn" data-action="archive" data-id="${esc(msg.id)}" title="Archive" data-i18n-title="Archive">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="21 8 21 21 3 21 3 8"></polyline>
                  <rect x="1" y="3" width="22" height="5"></rect>
                  <line x1="10" y1="12" x2="14" y2="12"></line>
                </svg>
              </button>
              <button class="hover-action-btn" data-action="trash" data-id="${esc(msg.id)}" title="Delete" data-i18n-title="Delete">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6"></polyline>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
              </button>
            </div>
          </div>
        </div>
      `;
    }).join(""));

    this._bindMessageEvents(scrollArea);
    this._renderListEnd(state, scrollArea);
  }

  _bindEvents() {
    // The search field is the title bar's (mail.search.set); these filters fill its query.
    // Advanced search popover toggle
    const advBtn = this.container.querySelector("#btn-advanced-search");
    const advPopover = this.container.querySelector("#advanced-search-popover");
    if (advBtn && advPopover) {
      advBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        advPopover.style.display = advPopover.style.display === "none" ? "block" : "none";
      });

      advPopover.addEventListener("click", (e) => {
        e.stopPropagation();
      });

      this.container.querySelector("#adv-submit-btn")?.addEventListener("click", () => {
        const get = (id) => this.container.querySelector(`#adv-${id}`), folder = get("folder-select")?.value;
        const queryStr = searchText({
          from: get("from-input")?.value, to: get("to-input")?.value, cc: get("cc-input")?.value, subject: get("subject-input")?.value, has: get("words-input")?.value, without: get("exclude-input")?.value,
          filename: get("file-input")?.value, larger: get("size-select")?.value, files: get("has-att-checkbox")?.checked, unread: get("unread-checkbox")?.checked, starred: get("starred-checkbox")?.checked,
          within: get("date-select")?.value, until: get("date-ref")?.value, everywhere: folder === "all"
        });

        if (folder && folder !== "all") {
          this.store.setState({ activeFolder: folder, selectedMessageIds: new Set() });
        }

        advPopover.style.display = "none";
        this.store.setSearchQuery(queryStr);
      });

      this.container.querySelector("#adv-reset-btn")?.addEventListener("click", () => {
        for (const field of advPopover.querySelectorAll("input, select")) {
          if (field.getAttribute("type") === "checkbox") field.checked = false;
          else field.value = field.getAttribute("id") === "adv-folder-select" ? "all" : "";
        }
        advPopover.style.display = "none";
        this.store.setSearchQuery("");
      });

      document.addEventListener("click", () => {
        advPopover.style.display = "none";
      });
    }

    this.container.querySelectorAll(".filter-chip").forEach(chip => {
      chip.addEventListener("click", () => {
        const filter = chip.getAttribute("data-filter");
        this.store.setFilter(filter);
      });
    });

    // Bulk actions
    this.container.querySelector("#bulk-read-btn")?.addEventListener("click", () => this.store.markSelectedAsRead(true));
    this.container.querySelector("#bulk-unread-btn")?.addEventListener("click", () => this.store.markSelectedAsRead(false));
    this.container.querySelector("#bulk-archive-btn")?.addEventListener("click", () => this.store.archiveSelectedMessages());
    this.container.querySelector("#bulk-spam-btn")?.addEventListener("click", () => this.store.spamMessages());
    this.container.querySelector("#mail-empty-folder")?.addEventListener("click", () => this.folders?.empty(this.store.getState().activeFolder));
    bindMoveMenu(this.container.querySelector("#bulk-move-btn"), this.container.querySelector("#bulk-move-menu"), {
      esc, targets: () => { const ids = this.store.actionTargets(); return this.folders?.targets(this.store.getState().messages.filter(m => ids.includes(m.id))) || []; },
      move: (to) => this.store.moveMessages(this.store.actionTargets(), to)
    });
    this.container.querySelector("#bulk-trash-btn")?.addEventListener("click", () => this.store.trashSelectedMessages());
    this.container.querySelector("#bulk-clear-btn")?.addEventListener("click", () => this.store.clearSelection());
    this.container.querySelector("#mail-select-all")?.addEventListener("change", () => this.store.toggleSelectAll());
  }

  _bindMessageEvents(scrollArea) {
    scrollArea.querySelectorAll(".mail-item-card").forEach(card => {
      card.addEventListener("click", (e) => {
        if (e.target.closest(".mail-item-checkbox-wrapper") || e.target.closest(".mail-hover-actions")) {
          return;
        }
        const id = card.getAttribute("data-id");
        if (!id) return;
        this.store.selectMessage(id);
        const msg = this.store.getState().messages.find(m => m.id === id);
        if (msg?.flags?.draft && !msg.flags.trashed) this.store.openDraft(id);
      });
    });

    scrollArea.querySelectorAll(".mail-item-checkbox").forEach(checkbox => {
      checkbox.addEventListener("change", (e) => {
        const id = checkbox.getAttribute("data-id");
        if (id) this.store.toggleMessageSelection(id, e.target.checked);
      });
    });

    scrollArea.querySelectorAll(".hover-action-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action");
        const id = btn.getAttribute("data-id");
        if (!id) return;

        if (action === "toggle-unread") {
          const msg = this.store.getState().messages.find(m => m.id === id);
          if (msg) this.store.markRowsRead([id], Boolean(msg.flags?.unread));
        } else if (action === "star") {
          const msg = this.store.getState().messages.find(m => m.id === id);
          if (msg) this.store.setFlags(id, { starred: !msg.flags?.starred });
        } else if (action === "archive") {
          this.store.moveMessages([id], "archive");
        } else if (action === "trash") {
          const msg = this.store.getState().messages.find(m => m.id === id);
          const threadId = msg?.threadId || id;
          this.store.deleteThread(threadId);
        }
      });
    });
  }
}
