import { Logger } from "@appmage/app-sdk";
import { esc, previewText } from "../mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class MailMessageList {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store) {
    this.store = store;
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
              <label data-i18n="Search in">Search in</label>
              <select id="adv-folder-select" class="adv-select">
                <option value="all" data-i18n="All Mail">All Mail</option>
                <option value="inbox" data-i18n="Inbox">Inbox</option>
                <option value="starred" data-i18n="Starred">Starred</option>
                <option value="sent" data-i18n="Sent">Sent</option>
                <option value="drafts" data-i18n="Drafts">Drafts</option>
                <option value="archive" data-i18n="Archive">Archive</option>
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
            Unread
          </button>
          <button class="filter-chip ${state.activeFilter === "starred" ? "active" : ""}" data-filter="starred">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
            </svg>
            Starred
          </button>
          <button class="filter-chip ${state.activeFilter === "attachments" ? "active" : ""}" data-filter="attachments">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
              <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
            </svg>
            Files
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
    this._renderActionReport(state.actionReport);
  }

  /** M7: how many succeeded, and each failed message by subject with the provider's error. */
  _renderActionReport(report) {
    const box = this.container.querySelector("#mail-action-report");
    if (!box) return;
    if (!report) { box.style.display = "none"; box.innerHTML = ""; return; }
    const verb = { archive: tr("Archived"), delete: tr("Deleted"), restore: tr("Restored"), move: tr("Moved"), read: tr("Marked read"), unread: tr("Marked unread"), flags: tr("Updated") }[report.action] || tr("Updated");
    const lines = [];
    if (report.failed?.length) {
      lines.push(`<div class="report-title">${esc(tr("{verb} {ok} of {total}. These failed:", { verb, ok: report.okCount ?? 0, total: report.total ?? report.failed.length }))}</div>`);
      lines.push(`<ul class="report-failed">${report.failed.slice(0, 20).map(f => `<li><span class="report-subject">${esc(f.subject || tr("(No Subject)"))}</span> <span class="report-error">${esc(f.error || "")}</span></li>`).join("")}${report.failed.length > 20 ? `<li>${esc(tr("and {count} more", { count: report.failed.length - 20 }))}</li>` : ""}</ul>`);
    }
    if (report.localOnly) lines.push(`<div class="report-local">${esc(tr("{count} changed on this device only: this account can't make that change on the server.", { count: report.localOnly }))}</div>`);
    box.innerHTML = `${lines.join("")}<button class="report-dismiss" id="mail-action-report-dismiss" title="Dismiss" data-i18n-title="Dismiss">✕</button>`;
    box.style.display = "block";
    box.querySelector("#mail-action-report-dismiss")?.addEventListener("click", () => this.store.dismissActionReport());
  }

  _renderMessages(state) {
    const { messages, selectedMessageId, isLoading, selectedMessageIds, activeFolder, activeAccountId } = state;
    const scrollArea = this.container.querySelector("#messages-scroll-area");
    if (!scrollArea) return;

    if (isLoading && (!messages || messages.length === 0)) {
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
      scrollArea.innerHTML = `
        <div class="outbox-header-banner" style="padding: 10px 14px; background: color-mix(in srgb, var(--os-accent) 10%, transparent); border-bottom: 1px solid color-mix(in srgb, var(--os-accent) 20%, transparent); display: flex; justify-content: space-between; align-items: center;">
          <span style="font-size: var(--os-text-xs); font-weight: 500;">${outboxList.length} message${outboxList.length > 1 ? "s" : ""} queued</span>
          <button class="retry-outbox-btn" id="btn-retry-outbox" style="font-size: var(--os-text-2xs); padding: 3px 8px; border-radius: var(--os-radius-xs); border: 1px solid color-mix(in srgb, var(--os-text-primary) 20%, transparent); background: var(--os-accent); color: var(--os-on-color); cursor: pointer;" data-i18n="🔄 Retry Outbox">🔄 Retry Outbox</button>
        </div>
        ${outboxList.map(item => `
          <div class="mail-item-card outbox-card" data-id="${esc(item.id)}" style="border-left: 3px solid var(--os-warning);">
            <div class="mail-item-content">
              <div class="mail-item-header">
                <span class="sender-name">${esc(tr("To: {list}", { list: (item.draft?.to || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ") || tr("Recipient") }))}</span>
                <span class="mail-date">${new Date(item.created_at || Date.now()).toLocaleTimeString()}</span>
              </div>
              <div class="mail-subject">${esc(item.draft?.subject || tr("(No Subject)"))}</div>
              <div class="mail-snippet outbox-error" style="color: var(--os-warning);">⚠️ ${esc(item.last_error ? tr(item.last_error) : tr("Queued for retry"))}</div>
            </div>
          </div>
        `).join("")}
      `;
      scrollArea.querySelector("#btn-retry-outbox")?.addEventListener("click", () => {
        this.store.retryOutbox();
      });
      return;
    }

    // Fast path: If the list of message IDs hasn't changed, update selection, checkboxes, and unread classes in-place without destroying DOM!
    const idsOnlyKey = (messages || []).map(m => m.id).join(",");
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
          starBtn.title = isStarred ? "Unstar" : "Star";
          const poly = starBtn.querySelector("polygon");
          if (poly) poly.setAttribute("fill", isStarred ? "currentColor" : "none");
        }

        // Update checkbox
        const checkbox = card.querySelector(".mail-item-checkbox");
        if (checkbox) {
          checkbox.checked = selectedMessageIds.has(id);
        }
      });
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
        emptyDesc = tr("Connect an online account (Google, Microsoft, IMAP) to view and send emails.");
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
      } else if (activeFolder === "trash") {
        emptyTitle = tr("Trash is empty");
        emptyDesc = tr("Deleted messages will appear here.");
      } else if (activeFolder === "archive") {
        emptyTitle = tr("Archive is empty");
        emptyDesc = tr("Archived messages will appear here.");
      } else {
        emptyTitle = tr("Inbox is empty");
        emptyDesc = tr("You're all caught up! No messages in this mailbox.");
      }

      scrollArea.innerHTML = `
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
      `;
      return;
    }

    scrollArea.innerHTML = messages.map(msg => {
      const isSelected = msg.id === selectedMessageId;
      const isChecked = selectedMessageIds.has(msg.id);
      const isUnread = Boolean(msg.flags?.unread);
      const isStarred = Boolean(msg.flags?.starred);
      const hasAtt = Boolean(msg.hasAttachments || (msg.attachments && msg.attachments.length > 0));
      const fromDisplay = msg.from?.name || msg.from?.address || tr("Unknown");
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
                <span class="sender-name ${isUnread ? "unread" : ""}">${esc(fromDisplay)}</span>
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

            <div class="mail-subject ${isUnread ? "unread" : ""}">
              ${esc(msg.subject || tr("(No Subject)"))}
            </div>

            <div class="mail-snippet">
              ${esc(previewText(msg.snippet || ""))}
            </div>

            <div class="mail-hover-actions">
              <button class="hover-action-btn" data-action="toggle-unread" data-id="${esc(msg.id)}" title="${isUnread ? "Mark as Read" : "Mark as Unread"}">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="5" fill="${isUnread ? "none" : "currentColor"}"></circle>
                </svg>
              </button>
              <button class="hover-action-btn star-btn ${isStarred ? "active" : ""}" data-action="star" data-id="${esc(msg.id)}" title="${isStarred ? "Unstar" : "Star"}">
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
    }).join("");

    this._bindMessageEvents(scrollArea);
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
        const fromVal = this.container.querySelector("#adv-from-input")?.value?.trim();
        const toVal = this.container.querySelector("#adv-to-input")?.value?.trim();
        const subVal = this.container.querySelector("#adv-subject-input")?.value?.trim();
        const wordsVal = this.container.querySelector("#adv-words-input")?.value?.trim();
        const excludeVal = this.container.querySelector("#adv-exclude-input")?.value?.trim();
        const dateVal = this.container.querySelector("#adv-date-select")?.value;
        const dateRef = this.container.querySelector("#adv-date-ref")?.value;
        const hasAtt = this.container.querySelector("#adv-has-att-checkbox")?.checked;
        const isUnread = this.container.querySelector("#adv-unread-checkbox")?.checked;
        const isStarred = this.container.querySelector("#adv-starred-checkbox")?.checked;
        const folder = this.container.querySelector("#adv-folder-select")?.value;

        const parts = [];
        if (fromVal) parts.push(`from:${fromVal}`);
        if (toVal) parts.push(`to:${toVal}`);
        if (subVal) parts.push(`subject:${subVal}`);
        if (wordsVal) parts.push(wordsVal);
        if (excludeVal) parts.push(`-${excludeVal}`);
        if (hasAtt) parts.push(`has:attachment`);
        if (isUnread) parts.push(`is:unread`);
        if (isStarred) parts.push(`is:starred`);

        if (dateVal) {
          const ref = dateRef ? new Date(dateRef) : new Date();
          let pastDays = 1;
          if (dateVal === "3d") pastDays = 3;
          else if (dateVal === "1w") pastDays = 7;
          else if (dateVal === "2w") pastDays = 14;
          else if (dateVal === "1m") pastDays = 30;
          else if (dateVal === "6m") pastDays = 180;
          else if (dateVal === "1y") pastDays = 365;
          ref.setDate(ref.getDate() - pastDays);
          parts.push(`after:${ref.toISOString().split("T")[0]}`);
        }

        if (folder && folder !== "all") {
          this.store.setState({ activeFolder: folder, selectedMessageIds: new Set() });
        }

        const queryStr = parts.join(" ");
        advPopover.style.display = "none";
        this.store.setSearchQuery(queryStr);
      });

      this.container.querySelector("#adv-reset-btn")?.addEventListener("click", () => {
        if (this.container.querySelector("#adv-from-input")) this.container.querySelector("#adv-from-input").value = "";
        if (this.container.querySelector("#adv-to-input")) this.container.querySelector("#adv-to-input").value = "";
        if (this.container.querySelector("#adv-subject-input")) this.container.querySelector("#adv-subject-input").value = "";
        if (this.container.querySelector("#adv-words-input")) this.container.querySelector("#adv-words-input").value = "";
        if (this.container.querySelector("#adv-exclude-input")) this.container.querySelector("#adv-exclude-input").value = "";
        if (this.container.querySelector("#adv-date-select")) this.container.querySelector("#adv-date-select").value = "";
        if (this.container.querySelector("#adv-date-ref")) this.container.querySelector("#adv-date-ref").value = "";
        if (this.container.querySelector("#adv-folder-select")) this.container.querySelector("#adv-folder-select").value = "all";
        if (this.container.querySelector("#adv-has-att-checkbox")) this.container.querySelector("#adv-has-att-checkbox").checked = false;
        if (this.container.querySelector("#adv-unread-checkbox")) this.container.querySelector("#adv-unread-checkbox").checked = false;
        if (this.container.querySelector("#adv-starred-checkbox")) this.container.querySelector("#adv-starred-checkbox").checked = false;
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
        if (id) this.store.selectMessage(id);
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

    scrollArea.querySelector("#empty-sync-btn")?.addEventListener("click", () => {
      this.store.syncNow();
    });

    scrollArea.querySelector("#empty-add-account-btn")?.addEventListener("click", () => {
      this.store.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch(err => {
        this.log.error("Failed to launch Settings:", err);
      });
    });
  }
}
