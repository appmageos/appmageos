import { Logger, escapeHtml } from "@appmage/app-sdk";
import { folderLabel, isOwnFolder } from "../MailFolders.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export const SPAM_ICON = (size) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"></polygon><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;

export class MailSidebar {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, folders = null) {
    this.store = store;
    this.folders = folders; // MailFolders
    this.container = document.createElement("aside");
    this.container.className = "os-sidebar mail-sidebar";
    this.isCollapsed = localStorage.getItem("appmage.mail.sidebarCollapsed") === "true";
    try {
      const savedExp = JSON.parse(localStorage.getItem("appmage.mail.expandedAccounts") || "[]");
      this.expandedAccounts = new Set(savedExp);
    } catch {
      this.expandedAccounts = new Set();
    }
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    if (this.unsubscribe) this.unsubscribe();
    this.container.remove();
  }

  render(state) {
    const { inboxes, accounts, activeFolder, activeAccountId, isSyncing } = state;
    const sidebarKey = `${activeFolder}_${activeAccountId}_${isSyncing}_${this.isCollapsed}_${JSON.stringify(inboxes || {})}_${(accounts || []).map(a => `${a.accountId}:${a.accountLabel}:${a.unreadCount}:${a.syncStatus}:${this.expandedAccounts.has(a.accountId)}:${(a.folders || []).map(f => `${f.id}=${f.name}=${f.unreadCount}`).join("|")}`).join(",")}_${state.outboxCount || 0}`;
    if (this._lastSidebarKey === sidebarKey) {
      return;
    }
    this._lastSidebarKey = sidebarKey;

    this.container.classList.toggle("collapsed", this.isCollapsed);

    if (this.isCollapsed) {
      this.container.style.width = "58px";
      this.container.style.flex = "0 0 58px";
    } else {
      const savedWidth = parseInt(localStorage.getItem("appmage.mail.sidebarWidth") || "210", 10);
      this.container.style.width = `${savedWidth}px`;
      this.container.style.flex = `0 0 ${savedWidth}px`;
    }

    this.container.innerHTML = `
      <div class="mail-sidebar-header">
        <button class="icon-btn sidebar-toggle-btn" id="sidebar-toggle-btn" title="${tr(this.isCollapsed ? 'Restore Sidebar (Ctrl+[)' : 'Collapse Sidebar (Ctrl+[)')}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="3" y="3" width="18" height="18" rx="3"></rect>
            <path d="M9 3v18"></path>
          </svg>
        </button>
        ${!this.isCollapsed ? `
          <div class="mail-brand">
            <svg class="mail-brand-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="2" y="4" width="20" height="16" rx="3"></rect>
              <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"></path>
            </svg>
            <span class="mail-brand-title" data-i18n="Mail">Mail</span>
          </div>
        ` : ""}
      </div>

      ${!this.isCollapsed ? `<div class="os-sidebar-heading sidebar-section-title" data-i18n="MAILBOXES">MAILBOXES</div>` : ""}
      <div class="nav-list">
        <button class="os-sidebar-item nav-item ${activeFolder === "all-inboxes" && activeAccountId === "all" ? "active" : ""}" data-folder="all-inboxes" data-account="all" title="All Inboxes" data-i18n-title="All Inboxes">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"></polyline>
            <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="All Inboxes">All Inboxes</span>` : ""}
          ${inboxes.allInboxesUnread > 0 ? `<span class="badge unread-badge ${this.isCollapsed ? "dot-badge" : ""}">${escapeHtml(this.isCollapsed ? "" : inboxes.allInboxesUnread)}</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "starred" ? "active" : ""}" data-folder="starred" data-account="all" title="Starred" data-i18n-title="Starred">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Starred">Starred</span>` : ""}
          ${!this.isCollapsed && inboxes.allStarred > 0 ? `<span class="os-sidebar-badge badge count-badge">${escapeHtml(inboxes.allStarred)}</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "unread" ? "active" : ""}" data-folder="unread" data-account="all" title="Unread" data-i18n-title="Unread">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="6" fill="currentColor"></circle>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Unread">Unread</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "sent" ? "active" : ""}" data-folder="sent" data-account="all" title="Sent" data-i18n-title="Sent">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="22" y1="2" x2="11" y2="13"></line>
            <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Sent">Sent</span>` : ""}
        </button>

        ${inboxes.allSnoozed > 0 || activeFolder === "snoozed" ? `<button class="os-sidebar-item nav-item ${activeFolder === "snoozed" ? "active" : ""}" data-folder="snoozed" data-account="all" title="Snoozed" data-i18n-title="Snoozed">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Snoozed">Snoozed</span><span class="os-sidebar-badge badge count-badge">${escapeHtml(inboxes.allSnoozed || 0)}</span>` : ""}
        </button>` : ""}

        <button class="os-sidebar-item nav-item ${activeFolder === "drafts" ? "active" : ""}" data-folder="drafts" data-account="all" title="Drafts" data-i18n-title="Drafts">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
            <line x1="16" y1="13" x2="8" y2="13"></line>
            <line x1="16" y1="17" x2="8" y2="17"></line>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Drafts">Drafts</span>` : ""}
          ${!this.isCollapsed && inboxes.allDrafts > 0 ? `<span class="os-sidebar-badge badge count-badge">${escapeHtml(inboxes.allDrafts)}</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "outbox" ? "active" : ""}" data-folder="outbox" data-account="all" title="Outbox (Queued / Failed)" data-i18n-title="Outbox (Queued / Failed)">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M22 12h-6l-2 3h-4l-2-3H2"></path>
            <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Outbox">Outbox</span>` : ""}
          ${(state.outboxCount || 0) > 0 ? `<span class="badge unread-badge outbox-badge">${escapeHtml(state.outboxCount)}</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "archive" ? "active" : ""}" data-folder="archive" data-account="all" title="Archive" data-i18n-title="Archive">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="21 8 21 21 3 21 3 8"></polyline>
            <rect x="1" y="3" width="22" height="5"></rect>
            <line x1="10" y1="12" x2="14" y2="12"></line>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Archive">Archive</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "spam" && activeAccountId === "all" ? "active" : ""}" data-folder="spam" data-account="all" title="Spam" data-i18n-title="Spam">
          ${SPAM_ICON(16)}
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Spam">Spam</span>` : ""}
        </button>

        <button class="os-sidebar-item nav-item ${activeFolder === "trash" ? "active" : ""}" data-folder="trash" data-account="all" title="Trash" data-i18n-title="Trash">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
          </svg>
          ${!this.isCollapsed ? `<span class="nav-item-label" data-i18n="Trash">Trash</span>` : ""}
        </button>
      </div>

      ${!this.isCollapsed ? `
        <div class="sidebar-section-header">
          <span class="os-sidebar-heading sidebar-section-title" data-i18n="ACCOUNTS">ACCOUNTS</span>
          <button class="icon-btn add-account-btn" id="sidebar-add-account-btn" title="Add Online Account" data-i18n-title="Add Online Account">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
          </button>
        </div>
      ` : ""}

      <div class="accounts-tree">
        ${accounts.length === 0 ? (!this.isCollapsed ? `
          <div class="empty-accounts-card">
            <div class="empty-acc-text" data-i18n="No mail accounts connected.">No mail accounts connected.</div>
            <button class="nudge-add-account-btn" id="nudge-add-account-btn">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7" r="4"></circle>
                <line x1="20" y1="8" x2="20" y2="14"></line>
                <line x1="23" y1="11" x2="17" y2="11"></line>
              </svg>
              <span data-i18n="Add Online Account">Add Online Account</span>
            </button>
          </div>
        ` : "") : accounts.map(acc => {
          const isExpanded = this.expandedAccounts.has(acc.accountId);
          if (this.isCollapsed) {
            return `
              <div class="account-group-collapsed">
                <button class="account-header-btn collapsed-acc-btn ${activeAccountId === acc.accountId ? "active" : ""}" data-folder="all-inboxes" data-account="${escapeHtml(acc.accountId)}" title="${escapeHtml(acc.accountLabel || acc.email)}">
                  <div class="provider-avatar ${escapeHtml(acc.providerId)}">
                    ${escapeHtml((acc.accountLabel || "M")[0].toUpperCase())}
                  </div>
                  ${acc.unreadCount > 0 ? `<span class="badge unread-badge dot-badge"></span>` : ""}
                </button>
              </div>
            `;
          }
          return `
            <div class="account-group" data-account-id="${escapeHtml(acc.accountId)}">
              <div class="account-header-row ${activeAccountId === acc.accountId && activeFolder === "all-inboxes" ? "active" : ""}">
                <button class="account-chevron-btn ${isExpanded ? "expanded" : ""}" data-toggle-account="${escapeHtml(acc.accountId)}" title="${escapeHtml(tr(isExpanded ? "Collapse" : "Expand"))}">
                  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </button>
                <button class="account-header-btn" data-folder="all-inboxes" data-account="${escapeHtml(acc.accountId)}">
                  <div class="provider-avatar ${escapeHtml(acc.providerId)}">
                    ${escapeHtml((acc.accountLabel || "M")[0].toUpperCase())}
                  </div>
                  <span class="account-label" title="${escapeHtml(acc.email)}">${escapeHtml(acc.accountLabel || acc.email)}</span>
                  ${acc.unreadCount > 0 ? `<span class="os-sidebar-badge badge unread-badge">${escapeHtml(acc.unreadCount)}</span>` : ""}
                </button>
                <button class="icon-btn new-folder-mini-btn" data-new-folder-account="${escapeHtml(acc.accountId)}" title="Create Folder" data-i18n-title="Create Folder">
                  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2">
                    <line x1="12" y1="5" x2="12" y2="19"></line>
                    <line x1="5" y1="12" x2="19" y2="12"></line>
                  </svg>
                </button>
              </div>

              ${isExpanded ? `
                <div class="account-subfolders">
                  ${(acc.folders || []).map(f => {
                    const isFolderActive = activeFolder === f.id && activeAccountId === acc.accountId;
                    let iconSvg = `
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                      </svg>
                    `;
                    if (f.role === "inbox") {
                      iconSvg = `
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12"></polyline>
                          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path>
                        </svg>
                      `;
                    } else if (f.role === "sent") {
                      iconSvg = `
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <line x1="22" y1="2" x2="11" y2="13"></line>
                          <polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>
                        </svg>
                      `;
                    } else if (f.role === "drafts") {
                      iconSvg = `
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                          <polyline points="14 2 14 8 20 8"></polyline>
                          <line x1="16" y1="13" x2="8" y2="13"></line>
                        </svg>
                      `;
                    } else if (f.role === "archive") {
                      iconSvg = `
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="21 8 21 21 3 21 3 8"></polyline>
                          <rect x="1" y="3" width="22" height="5"></rect>
                          <line x1="10" y1="12" x2="14" y2="12"></line>
                        </svg>
                      `;
                    } else if (f.role === "spam") {
                      iconSvg = SPAM_ICON(14);
                    } else if (f.role === "trash") {
                      iconSvg = `
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="3 6 5 6 21 6"></polyline>
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                      `;
                    }

                    return `
                      <div class="subfolder-row">
                      <button class="os-sidebar-item nav-item subfolder-item ${isFolderActive ? "active" : ""}" data-folder="${escapeHtml(f.id)}" data-account="${escapeHtml(acc.accountId)}">
                        ${iconSvg}
                        <span class="nav-item-label" title="${escapeHtml(folderLabel(f))}">${escapeHtml(folderLabel(f))}</span>
                        ${f.unreadCount > 0 ? `<span class="os-sidebar-badge badge ${f.role === "inbox" ? "unread-badge" : "count-badge"}">${escapeHtml(f.unreadCount)}</span>` : ""}
                      </button>
                      ${isOwnFolder(f) ? `<button class="icon-btn remove-folder-btn" data-remove-folder="${escapeHtml(f.id)}" title="${escapeHtml(tr("Remove folder {name}", { name: f.name }))}" aria-label="${escapeHtml(tr("Remove folder {name}", { name: f.name }))}">✕</button>` : ""}
                      </div>
                    `;
                  }).join("")}
                  <button class="create-folder-inline-btn" data-new-folder-account="${escapeHtml(acc.accountId)}">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                      <line x1="12" y1="5" x2="12" y2="19"></line>
                      <line x1="5" y1="12" x2="19" y2="12"></line>
                    </svg>
                    <span data-i18n="New Folder...">New Folder...</span>
                  </button>
                </div>
              ` : ""}
            </div>
          `;
        }).join("")}
      </div>
    `;

    this._bindEvents();
  }

  setCollapsed(collapsed) {
    this.isCollapsed = collapsed;
    localStorage.setItem("appmage.mail.sidebarCollapsed", collapsed ? "true" : "false");
    this.render(this.store.getState());
  }

  _bindEvents() {
    this.container.querySelector("#sidebar-toggle-btn")?.addEventListener("click", () => {
      this.setCollapsed(!this.isCollapsed);
    });

    const openAccounts = () => {
      this.store.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch(err => {
        this.log.error("Failed to launch Settings:", err);
      });
    };

    this.container.querySelector("#sidebar-add-account-btn")?.addEventListener("click", openAccounts);
    this.container.querySelector("#nudge-add-account-btn")?.addEventListener("click", openAccounts);

    // Chevron collapse / expand toggle
    this.container.querySelectorAll(".account-chevron-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const accId = btn.getAttribute("data-toggle-account");
        if (this.expandedAccounts.has(accId)) {
          this.expandedAccounts.delete(accId);
        } else {
          this.expandedAccounts.add(accId);
        }
        try {
          localStorage.setItem("appmage.mail.expandedAccounts", JSON.stringify(Array.from(this.expandedAccounts)));
        } catch {}
        this.render(this.store.getState());
      });
    });

    // Create folder buttons
    this.container.querySelectorAll("[data-new-folder-account]").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const accId = btn.getAttribute("data-new-folder-account");
        if (await this.folders?.create(accId)) {
          this.expandedAccounts.add(accId);
          this.render(this.store.getState());
        }
      });
    });
    this.container.querySelectorAll("[data-remove-folder]").forEach(btn => btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.folders?.remove(btn.getAttribute("data-remove-folder"));
    }));

    this.container.querySelectorAll(".nav-item, .account-header-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        const folder = btn.getAttribute("data-folder");
        const account = btn.getAttribute("data-account");
        if (folder) {
          this.store.setFolder(folder, account || "all");
        }
      });
    });
  }
}
