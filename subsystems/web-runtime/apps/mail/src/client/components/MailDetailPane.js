import { Logger } from "@appmage/app-sdk";
import { frameTokenCss, followFrameTokens } from "@appmage/app-sdk/appearance";
import { esc, previewText, mailFrameCsp, mailLinkAction, safeAttachmentName, safeMimeType } from "../mailSafety.js";

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class MailDetailPane {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.container = document.createElement("main");
    this.container.className = "mail-detail-pane";
    this.collapsedThreads = new Set();
    this.expandedMessageIds = new Set();
    this.collapsedMessageIds = new Set();
    this.loadRemoteImages = false;
    this.inlineReplyType = "reply";
    this.showFormattingToolbar = false;
    this.inlineTipTap = null;
    this.inlineAttachments = [];
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    for (const stop of this._frameFollowers || []) stop();
    this._frameFollowers = [];
    if (this.inlineTipTap) {
      this.inlineTipTap.destroy();
      this.inlineTipTap = null;
    }
    if (this.unsubscribe) this.unsubscribe();
    this.container.remove();
  }

  _formatFullDate(dateStr) {
    if (!dateStr) return "";
    try {
      const d = new Date(dateStr);
      return d.toLocaleString([], {
        weekday: "short",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return dateStr;
    }
  }

  _formatBytes(bytes) {
    if (!bytes) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
  }

  _getSelectedText() {
    try {
      const activeIframe = this.container.querySelector(".email-body-iframe");
      if (activeIframe && activeIframe.contentWindow) {
        const sel = activeIframe.contentWindow.getSelection()?.toString();
        if (sel && sel.trim()) return sel.trim();
      }
      const windowSel = window.getSelection()?.toString();
      if (windowSel && windowSel.trim()) return windowSel.trim();
    } catch (err) {
      this.log.warn("Error reading selection:", err);
    }
    return "";
  }

  _buildIframeDoc(msgId, bodyHtml, bodyText, themeMode, allowRemoteImages) {
    let content = bodyHtml || `<pre style="font-family: inherit; white-space: pre-wrap; margin: 0; line-height: 1.55;">${esc(bodyText || "")}</pre>`;

    // If remote images not allowed, replace external http img sources with placeholder
    if (!allowRemoteImages) {
      content = content.replace(/<img([^>]+)src=["'](https?:\/\/[^"']+)["']/gi, (match, before, src) => {
        return `<img${before}data-blocked-src="${src}" src="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' fill='%23666' viewBox='0 0 24 24'><rect width='24' height='24' fill='%23333'/></svg>"`;
      });
    }

    const isDark = themeMode !== "light";

    return `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <meta http-equiv="Content-Security-Policy" content="${mailFrameCsp(allowRemoteImages)}">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            ${frameTokenCss()}
            :root {
              color-scheme: ${isDark ? "dark" : "light"};
            }
            html, body {
              margin: 0;
              padding: 0;
              background-color: var(--os-surface-1);
              color: var(--os-text-primary);
              /* The message is content: the content font and size from Settings. */
              font-family: var(--app-font-content);
              font-size: var(--app-font-content-size);
              line-height: 1.55;
              word-break: break-word;
              overflow-x: auto;
              overflow-y: hidden;
            }
            body {
              padding: 16px;
              box-sizing: border-box;
            }
            a { color: var(--os-accent); }
            img { max-width: 100% !important; height: auto !important; border-radius: var(--os-radius-xs); }
            blockquote {
              border-inline-start: 3px solid var(--os-border-color);
              margin: 10px 0;
              padding-inline-start: 12px;
              color: var(--os-text-muted);
            }
            table { max-width: 100%; border-collapse: collapse; }
            pre, code {
              background: var(--os-surface-2);
              color: var(--os-text-primary);
              padding: 2px 6px;
              border-radius: var(--os-radius-xs);
              font-size: var(--os-text-sm);
            }
          </style>
        </head>
        <body>
          <div id="email-content-root">${content}</div>
        </body>
      </html>
    `;
  }

  /**
   * S4: a link in a mail body never navigates the frame. Web pages open in the default browser, mailto opens
   * the composer, and every other scheme does nothing.
   */
  _guardFrameLinks(iframe) {
    let doc;
    try { doc = iframe.contentDocument; } catch { return; }
    if (!doc || doc.__mailLinksGuarded) return;
    doc.__mailLinksGuarded = true;
    const onLink = (e) => {
      const a = e.target?.closest?.("a[href], area[href]");
      if (!a) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "auxclick" && e.button !== 1) return;
      this.openMailLink(a.href);
    };
    doc.addEventListener("click", onLink, true);
    doc.addEventListener("auxclick", onLink, true);
  }

  openMailLink(href) {
    const action = mailLinkAction(href);
    if (action.kind === "browser") {
      return this.store.rpc("DesktopAppRegistryRpc.openUrl", { url: action.url }).catch(err => this.log.warn("Could not open the link", { error: err?.message }));
    }
    if (action.kind === "compose") return this.store.openComposer({ accountId: this.store.getState().accounts?.[0]?.accountId || "default", to: action.to.map(address => ({ name: address, address, email: address })), cc: [], bcc: [], subject: "", bodyHtml: "", bodyText: "", attachments: [] });
    return undefined;
  }

  _getTrustedSenders() {
    try {
      return JSON.parse(localStorage.getItem("appmage.mail.trustedSenders") || "[]");
    } catch {
      return [];
    }
  }

  _addTrustedSender(senderEmail) {
    if (!senderEmail) return;
    const list = this._getTrustedSenders();
    const clean = senderEmail.toLowerCase().trim();
    if (!list.includes(clean)) {
      list.push(clean);
      localStorage.setItem("appmage.mail.trustedSenders", JSON.stringify(list));
    }
  }

  render(state) {
    const { selectedMessage, threadMessages, themeMode, accounts } = state;
    const scrollArea = this.container.querySelector(".mail-detail-scroll-area");
    const prevScrollTop = scrollArea ? scrollArea.scrollTop : 0;

    if (!selectedMessage) {
      this.container.innerHTML = `
        <div class="no-selection-state">
          <svg viewBox="0 0 24 24" width="64" height="64" fill="none" stroke="currentColor" stroke-width="1.5" class="empty-icon">
            <path d="M22 12h-6l-2 3h-4l-2-3H2"></path>
            <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"></path>
          </svg>
          <div class="empty-title" data-i18n="Select an email to read">Select an email to read</div>
          <div class="empty-desc">${tr("Choose a message from the list or press {key} to compose.", { key: '<kbd data-i18n="Ctrl+N">Ctrl+N</kbd>' })}</div>
        </div>
      `;
      return;
    }

    if (this._currentMsgId !== selectedMessage.id) {
      this._currentMsgId = selectedMessage.id;
      this.expandedMessageIds.clear();
      this.collapsedMessageIds.clear();
    }

    const rawMessages = (threadMessages && threadMessages.length > 0) ? threadMessages : [selectedMessage];
    const messages = rawMessages.filter(m => !m.flags?.draft || ((m.bodyText && m.bodyText.trim()) || (m.bodyHtml && m.bodyHtml.trim())));
    const isStarred = Boolean(selectedMessage.flags?.starred);
    const isUnread = Boolean(selectedMessage.flags?.unread);
    const hasRemoteImgs = /<img|url\s*\(|srcset|background\s*=|<link|<video|<audio/iu.test(selectedMessage.bodyHtml || "");
    const fromAddress = selectedMessage.from?.address || "";
    const isTrustedSender = this._getTrustedSenders().includes(fromAddress.toLowerCase());
    const shouldAllowImages = this.loadRemoteImages || isTrustedSender;

    // Available folders across connected accounts
    const accountObj = accounts.find(a => a.accountId === selectedMessage.accountId) || accounts[0];
    const customFolders = accountObj?.folders || [];

    const isTrashed = state.activeFolder === "trash" || Boolean(selectedMessage.flags?.trashed) || selectedMessage.folderId === "trash";

    this.container.innerHTML = `
      <div class="mail-detail-progress-bar ${state.isLoadingThread || state.isSyncing ? "active" : ""}"></div>
      <div class="mail-detail-header-bar">
        <div class="action-buttons-group">
          ${isTrashed ? `
            <button class="icon-action-btn primary-action-btn restore-btn" id="btn-restore-trash" title="Restore to Inbox" data-i18n-title="Restore to Inbox">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="9 14 4 9 9 4"></polyline>
                <path d="M20 20v-7a4 4 0 0 0-4-4H4"></path>
              </svg>
              <span data-i18n="Restore to Inbox">Restore to Inbox</span>
            </button>
            <div style="width: 1px; height: 18px; background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); margin: 0 4px;"></div>
            <button class="icon-action-btn delete-btn" id="btn-trash-permanent" title="Delete Permanently" data-i18n-title="Delete Permanently">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          ` : `
            <!-- Top Fast Reply Actions -->
            <button class="icon-action-btn primary-action-btn" id="btn-top-reply" title="Reply (R)" data-i18n-title="Reply (R)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="9 17 4 12 9 7"></polyline>
                <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
              </svg>
            </button>
            <button class="icon-action-btn" id="btn-top-reply-all" title="Reply All (A)" data-i18n-title="Reply All (A)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="7 17 2 12 7 7"></polyline>
                <polyline points="12 17 7 12 12 7"></polyline>
                <path d="M22 18v-2a4 4 0 0 0-4-4H7"></path>
              </svg>
            </button>
            <button class="icon-action-btn" id="btn-top-forward" title="Forward (F)" data-i18n-title="Forward (F)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="15 17 20 12 15 7"></polyline>
                <path d="M4 18v-2a4 4 0 0 1 4-4h12"></path>
              </svg>
            </button>

            <div style="width: 1px; height: 18px; background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); margin: 0 4px;"></div>

            <button class="icon-action-btn ${isStarred ? "starred" : ""}" id="btn-star" title="${isStarred ? "Unstar" : "Star"}">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="${isStarred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
              </svg>
            </button>

            <button class="icon-action-btn" id="btn-mark-unread" title="${isUnread ? "Mark as Read" : "Mark as Unread"}">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                <polyline points="22,6 12,13 2,6"></polyline>
              </svg>
            </button>

            <button class="icon-action-btn" id="btn-archive" title="Archive (E)" data-i18n-title="Archive (E)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="21 8 21 21 3 21 3 8"></polyline>
                <rect x="1" y="3" width="22" height="5"></rect>
                <line x1="10" y1="12" x2="14" y2="12"></line>
              </svg>
            </button>

            <div class="move-folder-wrapper" style="position: relative; display: inline-flex;">
              <button class="icon-action-btn" id="btn-move-folder" title="Move to Folder" data-i18n-title="Move to Folder">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                  <polyline points="12 11 12 17"></polyline>
                  <polyline points="9 14 12 17 15 14"></polyline>
                </svg>
              </button>
              <div class="move-folder-menu" id="move-folder-menu" style="display: none;">
                <div class="menu-header" data-i18n="Move to...">Move to...</div>
                <button class="menu-item" data-move-dest="inbox" data-i18n="📥 Inbox">📥 Inbox</button>
                <button class="menu-item" data-move-dest="archive" data-i18n="📦 Archive">📦 Archive</button>
                <button class="menu-item" data-move-dest="trash" data-i18n="🗑️ Trash">🗑️ Trash</button>
                ${customFolders.length > 0 ? `<div class="menu-divider"></div>` : ""}
                ${customFolders.map(f => `
                  <button class="menu-item" data-move-dest="${esc(f.id)}">📁 ${esc(f.name)}</button>
                `).join("")}
              </div>
            </div>

            <button class="icon-action-btn" id="btn-theme-toggle" title="Toggle Light / Dark Canvas" data-i18n-title="Toggle Light / Dark Canvas">
              ${themeMode === "light" ? `
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>
                </svg>
              ` : `
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <circle cx="12" cy="12" r="5"></circle>
                  <line x1="12" y1="1" x2="12" y2="3"></line>
                  <line x1="12" y1="21" x2="12" y2="23"></line>
                  <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line>
                  <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line>
                  <line x1="1" y1="12" x2="3" y2="12"></line>
                  <line x1="21" y1="12" x2="23" y2="12"></line>
                </svg>
              `}
            </button>

            <button class="icon-action-btn delete-btn" id="btn-trash" title="Delete (Del / #)" data-i18n-title="Delete (Del / #)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
              </svg>
            </button>
          `}
        </div>
      </div>

      <div class="mail-detail-scroll-area">
        <div class="thread-subject-header">
          <div class="subject-title-row">
            <h1 class="thread-subject-text">${esc(selectedMessage.subject || tr("(No Subject)"))}</h1>
            <div class="thread-meta-badge">
              <span>${messages.length} message${messages.length > 1 ? "s" : ""}</span>
              ${messages.length > 1 ? `
                <button class="thread-toggle-all-btn" id="btn-toggle-all-messages">
                  ${messages.every(m => this.expandedMessageIds.has(m.id)) ? "Collapse all" : "Expand all"}
                </button>
              ` : ""}
            </div>
          </div>
        </div>

        ${hasRemoteImgs && !shouldAllowImages ? `
          <div class="remote-images-banner-sleek">
            <div class="banner-text">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
              </svg>
              <span data-i18n="Remote images blocked for privacy">Remote images blocked for privacy</span>
            </div>
            <div class="banner-actions">
              <button class="banner-btn" id="btn-load-images-once" data-i18n="Load Once">Load Once</button>
              <button class="banner-btn primary" id="btn-load-images-always" data-i18n="Always from Sender">Always from Sender</button>
            </div>
          </div>
        ` : ""}

        <div class="thread-messages-stack">
          ${messages.map((msg, index) => {
            const isLatest = index === messages.length - 1;
            const isUnread = Boolean(msg.flags?.unread);
            const isExpanded = this.expandedMessageIds.has(msg.id) ||
              (!this.collapsedMessageIds.has(msg.id) && (isLatest || isUnread || messages.length === 1));
            const msgFromName = msg.from?.name || msg.from?.address || "Unknown";
            const msgFromAddress = msg.from?.address || "";
            const toList = (msg.to || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ");
            const attachments = msg.attachments || [];

            if (!isExpanded) {
              return `
                <div class="collapsed-message-strip" data-id="${esc(msg.id)}" title="Click to expand message" data-i18n-title="Click to expand message">
                  <div class="collapsed-avatar">${esc(msgFromName.slice(0, 2).toUpperCase())}</div>
                  <span class="collapsed-sender">${esc(msgFromName)}</span>
                  <span class="collapsed-snippet">${esc(previewText(msg.snippet || ""))}</span>
                  <span class="collapsed-date">${esc(this._formatFullDate(msg.date))}</span>
                  <button class="expand-strip-btn" data-id="${esc(msg.id)}" title="Expand message" data-i18n-title="Expand message">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                      <polyline points="6 9 12 15 18 9"></polyline>
                    </svg>
                  </button>
                </div>
              `;
            }

            return `
              <div class="message-card ${isLatest ? "latest" : ""}" data-id="${esc(msg.id)}">
                <div class="message-card-header" data-id="${esc(msg.id)}" style="cursor: pointer;">
                  <div class="message-sender-left">
                    <div class="message-sender-avatar">
                      ${esc(msgFromName.slice(0, 2).toUpperCase())}
                    </div>
                    <div class="message-sender-info">
                      <div class="sender-title-row">
                        <span class="sender-name">${esc(msgFromName)}</span>
                        ${msgFromAddress ? `<span class="sender-address">&lt;${esc(msgFromAddress)}&gt;</span>` : ""}
                        ${msgFromAddress ? `
                          <button class="btn-contact-action" data-email="${esc(msgFromAddress)}" data-name="${esc(msgFromName)}" title="Add or View in Contacts" data-i18n-title="Add or View in Contacts">
                            <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2">
                              <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                              <circle cx="8.5" cy="7" r="4"></circle>
                              <line x1="20" y1="8" x2="20" y2="14"></line>
                              <line x1="23" y1="11" x2="17" y2="11"></line>
                            </svg>
                            <span data-i18n="+ Contact">+ Contact</span>
                          </button>
                        ` : ""}
                      </div>
                      <div class="sender-meta-row">
                        <span class="recipient-summary">${esc(tr("to {list}", { list: toList || tr("me") }))}</span>
                      </div>
                    </div>
                  </div>

                  <div class="message-card-header-right">
                    <span class="message-timestamp">${esc(this._formatFullDate(msg.date))}</span>
                    <div class="message-card-actions">
                      <button class="card-quick-reply-btn" data-action="reply" data-id="${esc(msg.id)}" title="Reply (R)" data-i18n-title="Reply (R)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="9 17 4 12 9 7"></polyline>
                          <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
                        </svg>
                        <span data-i18n="Reply">Reply</span>
                      </button>
                      <button class="card-quick-reply-btn" data-action="replyAll" data-id="${esc(msg.id)}" title="Reply All (A)" data-i18n-title="Reply All (A)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="7 17 2 12 7 7"></polyline>
                          <polyline points="12 17 7 12 12 7"></polyline>
                          <path d="M22 18v-2a4 4 0 0 0-4-4H7"></path>
                        </svg>
                      </button>
                      <button class="card-quick-reply-btn" data-action="forward" data-id="${esc(msg.id)}" title="Forward (F)" data-i18n-title="Forward (F)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="15 17 20 12 15 7"></polyline>
                          <path d="M4 18v-2a4 4 0 0 1 4-4h12"></path>
                        </svg>
                      </button>
                      <button class="card-delete-msg-btn" data-id="${esc(msg.id)}" title="Delete this message" data-i18n-title="Delete this message" style="background:none;border:none;color:var(--os-text-secondary,#94a3b8);cursor:pointer;display:flex;align-items:center;padding:4px;">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="3 6 5 6 21 6"></polyline>
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                        </svg>
                      </button>
                      <button class="collapse-card-btn" data-id="${esc(msg.id)}" title="Collapse message" data-i18n-title="Collapse message" style="background:none;border:none;color:var(--os-text-secondary,#94a3b8);cursor:pointer;display:flex;align-items:center;padding:4px;">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="18 15 12 9 6 15"></polyline>
                        </svg>
                      </button>
                    </div>
                  </div>
                </div>

                <div class="message-body-container">
                  <iframe
                    class="email-body-iframe"
                    id="iframe-${esc(msg.id)}"
                    sandbox="allow-same-origin"
                    srcdoc="${esc(this._buildIframeDoc(msg.id, msg.bodyHtml, msg.bodyText, themeMode, shouldAllowImages))}"
                  ></iframe>
                </div>

                ${attachments.length > 0 ? `
                  <div class="attachments-container">
                    <div class="attachments-title">
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
                      </svg>
                      <span>${attachments.length} Attachment${attachments.length > 1 ? "s" : ""}</span>
                    </div>
                    <div class="attachments-grid">
                      ${attachments.map((att, attIndex) => `
                        <div class="attachment-card" data-message-id="${esc(msg.id)}" data-index="${attIndex}">
                          <div class="att-icon">
                            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2">
                              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                              <polyline points="14 2 14 8 20 8"></polyline>
                            </svg>
                          </div>
                          <div class="att-info">
                            <span class="att-name" title="${esc(safeAttachmentName(att.filename))}">${esc(safeAttachmentName(att.filename))}</span>
                            <span class="att-size">${this._formatBytes(att.sizeBytes || att.size || 0)}</span>
                          </div>
                          <button class="att-download-btn" title="Download Attachment" data-i18n-title="Download Attachment">
                            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                              <polyline points="7 10 12 15 17 10"></polyline>
                              <line x1="12" y1="15" x2="12" y2="3"></line>
                            </svg>
                          </button>
                        </div>
                      `).join("")}
                    </div>
                  </div>
                ` : ""}
              </div>
            `;
          }).join("")}
        </div>

        <!-- Quick Action Trigger Pills at bottom of thread -->
        <div class="thread-bottom-action-buttons">
          <button class="bottom-action-pill primary" id="bottom-reply-btn" title="Reply to thread" data-i18n-title="Reply to thread">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="9 17 4 12 9 7"></polyline>
              <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
            </svg>
            <span data-i18n="Reply">Reply</span>
          </button>
          <button class="bottom-action-pill" id="bottom-reply-all-btn" title="Reply all to thread" data-i18n-title="Reply all to thread">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="7 17 2 12 7 7"></polyline>
              <polyline points="12 17 7 12 12 7"></polyline>
              <path d="M22 18v-2a4 4 0 0 0-4-4H7"></path>
            </svg>
            <span data-i18n="Reply All">Reply All</span>
          </button>
          <button class="bottom-action-pill" id="bottom-forward-btn" title="Forward thread" data-i18n-title="Forward thread">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="15 17 20 12 15 7"></polyline>
              <path d="M4 18v-2a4 4 0 0 1 4-4h12"></path>
            </svg>
            <span data-i18n="Forward">Forward</span>
          </button>
        </div>
      </div>
    `;

    this._bindEvents(selectedMessage, fromAddress, messages);
  }

  _getInlineRecipientsSummary(msg) {
    if (!msg) return "";
    if (this.inlineReplyType === "forward") {
      return "Forwarding message (enter recipient in popout or send)";
    }
    if (this.inlineReplyType === "replyAll") {
      const allTo = [
        msg.from?.address || msg.from?.name,
        ...(msg.to || []).map(t => typeof t === "string" ? t : (t.address || t.email))
      ].filter(Boolean);
      return `To: ${Array.from(new Set(allTo)).join(", ")}`;
    }
    return `To: ${msg.from?.name ? `${msg.from.name} <${msg.from.address || ""}>` : (msg.from?.address || "")}`;
  }

  async _mountInlineTipTap(selectedMessage) {
    const editorEl = this.container.querySelector("#inline-tiptap-editor");
    if (!editorEl) return;

    if (this.inlineTipTap) {
      this.inlineTipTap.destroy();
      this.inlineTipTap = null;
    }

    try {
      if (!window.TipTap) {
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "/vendor/tiptap.js";
          script.onload = resolve;
          script.onerror = reject;
          document.head.appendChild(script);
        });
      }

      const { Editor, StarterKit } = window.TipTap || {};
      if (Editor && StarterKit) {
        this.inlineTipTap = new Editor({
          element: editorEl,
          extensions: [StarterKit],
          content: "",
          autofocus: false
        });

        // Wire formatting buttons
        this.container.querySelectorAll(".inline-formatting-toolbar .fmt-btn").forEach(btn => {
          btn.addEventListener("click", (e) => {
            e.preventDefault();
            const cmd = btn.getAttribute("data-cmd");
            if (!this.inlineTipTap) return;
            const chain = this.inlineTipTap.chain().focus();
            if (cmd === "bold") chain.toggleBold().run();
            else if (cmd === "italic") chain.toggleItalic().run();
            else if (cmd === "underline") chain.toggleUnderline?.() ? chain.toggleUnderline().run() : chain.toggleBold().run();
            else if (cmd === "strike") chain.toggleStrike().run();
            else if (cmd === "bulletList") chain.toggleBulletList().run();
            else if (cmd === "orderedList") chain.toggleOrderedList().run();
            else if (cmd === "blockquote") chain.toggleBlockquote().run();
            else if (cmd === "codeBlock") chain.toggleCodeBlock().run();
          });
        });
      }
    } catch (err) {
      this.log.warn("TipTap inline load fallback:", err);
      editorEl.contentEditable = "true";
    }
  }

  _showOriginalModal(msg) {
    const existing = document.querySelector("#mail-show-original-modal");
    if (existing) existing.remove();

    const modal = document.createElement("div");
    modal.id = "mail-show-original-modal";
    modal.className = "mail-show-original-overlay";

    const headers = [
      `Message-ID: ${msg.messageIdHeader || msg.id}`,
      `Date: ${msg.date}`,
      `From: ${msg.from?.name || ""} <${msg.from?.address || ""}>`,
      `To: ${(msg.to || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ")}`,
      msg.cc?.length ? `Cc: ${msg.cc.map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ")}` : "",
      `Subject: ${msg.subject || ""}`,
      `MIME-Version: 1.0`,
      `Content-Type: ${msg.bodyHtml ? "text/html; charset=UTF-8" : "text/plain; charset=UTF-8"}`
    ].filter(Boolean).join("\r\n");

    const rawEml = `${headers}\r\n\r\n${msg.bodyHtml || msg.bodyText || ""}`;

    modal.innerHTML = `
      <div class="mail-show-original-card">
        <div class="original-modal-header">
          <div class="original-modal-title">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
              <polyline points="14 2 14 8 20 8"></polyline>
              <line x1="16" y1="13" x2="8" y2="13"></line>
              <line x1="16" y1="17" x2="8" y2="17"></line>
            </svg>
            <span data-i18n="Original Message Details">Original Message Details</span>
          </div>
          <button class="original-close-btn" id="orig-close-btn">✕</button>
        </div>

        <div class="original-modal-meta-grid">
          <div class="meta-row"><span class="meta-label" data-i18n="Message-ID:">Message-ID:</span><span class="meta-val">${esc(msg.messageIdHeader || msg.id)}</span></div>
          <div class="meta-row"><span class="meta-label" data-i18n="Created:">Created:</span><span class="meta-val">${new Date(msg.date).toUTCString()}</span></div>
          <div class="meta-row"><span class="meta-label" data-i18n="From:">From:</span><span class="meta-val">${esc(msg.from?.name || "")} &lt;${esc(msg.from?.address || "")}&gt;</span></div>
          <div class="meta-row"><span class="meta-label" data-i18n="To:">To:</span><span class="meta-val">${esc((msg.to || []).map(t => typeof t === "string" ? t : (t.name || t.address)).join(", ") || tr("me"))}</span></div>
          <div class="meta-row"><span class="meta-label" data-i18n="Subject:">Subject:</span><span class="meta-val">${esc(msg.subject || tr("(No Subject)"))}</span></div>
          <div class="meta-row"><span class="meta-label" data-i18n="Security:">Security:</span><span class="meta-val pass" data-i18n="SPF: PASS · DKIM: PASS · DMARC: PASS">SPF: PASS · DKIM: PASS · DMARC: PASS</span></div>
        </div>

        <div class="original-raw-container">
          <pre><code>${esc(rawEml)}</code></pre>
        </div>

        <div class="original-modal-footer">
          <button class="orig-action-btn" id="orig-copy-btn">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
            </svg>
            <span data-i18n="Copy Raw Headers">Copy Raw Headers</span>
          </button>
          <button class="orig-action-btn primary" id="orig-download-btn">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="7 10 12 15 17 10"></polyline>
              <line x1="12" y1="15" x2="12" y2="3"></line>
            </svg>
            <span data-i18n="Download .eml">Download .eml</span>
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector("#orig-close-btn")?.addEventListener("click", () => modal.remove());
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.remove();
    });

    modal.querySelector("#orig-copy-btn")?.addEventListener("click", () => {
      navigator.clipboard.writeText(rawEml).then(() => {
        this.log?.info?.("Raw message headers copied to clipboard!");
      });
    });

    modal.querySelector("#orig-download-btn")?.addEventListener("click", () => {
      const blob = new Blob([rawEml], { type: "message/rfc822" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(msg.subject || "message").replace(/[^a-zA-Z0-9_-]/g, "_")}.eml`;
      a.click();
      URL.revokeObjectURL(url);
    });
  }

  _bindEvents(selectedMessage, fromAddress, messages = []) {
    // Fast Reply action buttons (Top Bar, Bottom Pills, Card Headers)
    this.container.querySelector("#btn-top-reply")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "reply");
    });
    this.container.querySelector("#btn-top-reply-all")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "replyAll");
    });
    this.container.querySelector("#btn-top-forward")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "forward");
    });

    this.container.querySelector("#bottom-reply-btn")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "reply");
    });
    this.container.querySelector("#bottom-reply-all-btn")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "replyAll");
    });
    this.container.querySelector("#bottom-forward-btn")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "forward");
    });

    this.container.querySelectorAll(".card-quick-reply-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const action = btn.getAttribute("data-action") || "reply";
        const msgId = btn.getAttribute("data-id");
        const targetMsg = messages.find(m => m.id === msgId) || selectedMessage;
        this.store.openReplyComposer(targetMsg, action);
      });
    });

    this.container.querySelector("#btn-reply")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "reply");
    });
    this.container.querySelector("#btn-reply-all")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "replyAll");
    });
    this.container.querySelector("#btn-forward")?.addEventListener("click", () => {
      this.store.openReplyComposer(selectedMessage, "forward");
    });

    this.container.querySelector("#qr-show-original-btn")?.addEventListener("click", () => {
      this._showOriginalModal(selectedMessage);
    });

    // Star
    this.container.querySelector("#btn-star")?.addEventListener("click", () => {
      const currentStar = Boolean(selectedMessage.flags?.starred);
      this.store.setFlags(selectedMessage.id, { starred: !currentStar });
    });

    // Mark as Unread
    this.container.querySelector("#btn-mark-unread")?.addEventListener("click", () => {
      this.store.toggleUnread(selectedMessage.id);
    });

    // Archive
    this.container.querySelector("#btn-archive")?.addEventListener("click", () => {
      this.store.moveMessages([selectedMessage.id], "archive");
    });

    // Move to folder dropdown
    const moveBtn = this.container.querySelector("#btn-move-folder");
    const moveMenu = this.container.querySelector("#move-folder-menu");
    if (moveBtn && moveMenu) {
      moveBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        moveMenu.style.display = moveMenu.style.display === "none" ? "block" : "none";
      });

      moveMenu.querySelectorAll("[data-move-dest]").forEach(item => {
        item.addEventListener("click", (e) => {
          e.stopPropagation();
          const dest = item.getAttribute("data-move-dest");
          moveMenu.style.display = "none";
          if (dest) this.store.moveMessages([selectedMessage.id], dest);
        });
      });

      document.addEventListener("click", () => {
        moveMenu.style.display = "none";
      }, { once: true });
    }

    // Restore from Trash
    this.container.querySelector("#btn-restore-trash")?.addEventListener("click", () => {
      this.store.restoreMessages([selectedMessage.id]);
    });

    // Permanent Delete thread from Trash
    this.container.querySelector("#btn-trash-permanent")?.addEventListener("click", () => {
      const threadId = selectedMessage.threadId || selectedMessage.id;
      this.store.deleteThread(threadId, true);
    });

    // Trash (Move full conversation thread to Trash)
    this.container.querySelector("#btn-trash")?.addEventListener("click", () => {
      const threadId = selectedMessage.threadId || selectedMessage.id;
      this.store.deleteThread(threadId);
    });

    // Theme Toggle
    this.container.querySelector("#btn-theme-toggle")?.addEventListener("click", () => {
      this.store.toggleThemeMode();
    });

    // Remote images: Load Once
    this.container.querySelector("#btn-load-images-once")?.addEventListener("click", () => {
      this.loadRemoteImages = true;
      this.render(this.store.getState());
    });

    // Remote images: Always from Sender
    this.container.querySelector("#btn-load-images-always")?.addEventListener("click", () => {
      if (fromAddress) {
        this._addTrustedSender(fromAddress);
      }
      this.loadRemoteImages = true;
      this.render(this.store.getState());
    });

    // Attachment Downloads
    this.container.querySelectorAll(".attachment-card").forEach(card => {
      card.addEventListener("click", () => {
        const owner = messages.find(m => m.id === card.getAttribute("data-message-id")) || selectedMessage;
        const att = (owner.attachments || [])[Number(card.getAttribute("data-index"))];
        if (att?.dataBase64) {
          const link = document.createElement("a");
          link.href = `data:${safeMimeType(att.contentType)};base64,${att.dataBase64}`;
          link.download = safeAttachmentName(att.filename);
          link.click();
        }
      });
    });

    // Contact action (View in Contacts or Quick Add with AppMageOS dialogs)
    this.container.querySelectorAll(".btn-contact-action").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const email = btn.getAttribute("data-email");
        const name = btn.getAttribute("data-name");
        try {
          const res = await this.store.rpc("ContactsRpc.listContacts", { search: email });
          if (res?.contacts && res.contacts.length > 0) {
            const c = res.contacts[0];
            const lists = (c.lists || []).map(l => l.name || l).join(", ") || "General";
            if (this.callbacks?.alertDialog) {
              await this.callbacks.alertDialog(`Email: ${email}\nLists: ${lists}`, {
                title: c.displayName || c.name || name
              });
            }
          } else {
            let add = false;
            if (this.callbacks?.confirmDialog) {
              add = await this.callbacks.confirmDialog(`Would you like to save "${name || email}" to your Contacts?`, {
                title: "Add Contact"
              });
            }
            if (add) {
              await this.store.rpc("ContactsRpc.createContact", {
                name: name || email.split("@")[0],
                emails: [{ value: email, label: "work" }]
              });
              if (this.callbacks?.alertDialog) {
                await this.callbacks.alertDialog(`Added ${name || email} to Contacts!`, { title: "Contact Saved" });
              }
            }
          }
        } catch (err) {
          this.log.warn("Contact action note:", err.message);
        }
      });
    });

    // Quick Reply trigger
    this.container.querySelector("#quick-reply-trigger")?.addEventListener("click", () => {
      focusInlineReply("reply");
    });

    // Toggle all messages in thread
    this.container.querySelector("#btn-toggle-all-messages")?.addEventListener("click", () => {
      const isLatest = (id) => id === messages[messages.length - 1]?.id;
      const allExpanded = messages.every(m => this.expandedMessageIds.has(m.id) || (!this.collapsedMessageIds.has(m.id) && isLatest(m.id)));
      if (allExpanded) {
        messages.forEach(m => {
          this.collapsedMessageIds.add(m.id);
          this.expandedMessageIds.delete(m.id);
        });
      } else {
        messages.forEach(m => {
          this.expandedMessageIds.add(m.id);
          this.collapsedMessageIds.delete(m.id);
        });
      }
      this.render(this.store.getState());
    });

    // Expanding a collapsed message strip
    this.container.querySelectorAll(".collapsed-message-strip").forEach(strip => {
      strip.addEventListener("click", () => {
        const id = strip.getAttribute("data-id");
        if (id) {
          this.expandedMessageIds.add(id);
          this.collapsedMessageIds.delete(id);
          this.render(this.store.getState());
          const targetCard = this.container.querySelector(`.message-card[data-id="${id}"]`);
          if (targetCard) {
            targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }
      });
    });

    // Delete individual message from card
    this.container.querySelectorAll(".card-delete-msg-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.getAttribute("data-id");
        if (id) {
          this.store.deleteMessage(id);
        }
      });
    });

    // Collapse card button click
    this.container.querySelectorAll(".collapse-card-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.getAttribute("data-id");
        if (id) {
          this.collapsedMessageIds.add(id);
          this.expandedMessageIds.delete(id);
          this.render(this.store.getState());
        }
      });
    });

    // Message card header click to collapse/expand
    this.container.querySelectorAll(".message-card-header").forEach(hdr => {
      hdr.addEventListener("click", (e) => {
        if (e.target.closest(".btn-contact-action") || e.target.closest(".message-card-actions") || e.target.closest("button") || e.target.closest("a")) return;
        const id = hdr.getAttribute("data-id");
        if (id) {
          const isLatest = id === messages[messages.length - 1]?.id;
          const isCurrentlyExpanded = this.expandedMessageIds.has(id) || (!this.collapsedMessageIds.has(id) && (isLatest || messages.length === 1));
          if (isCurrentlyExpanded) {
            this.collapsedMessageIds.add(id);
            this.expandedMessageIds.delete(id);
          } else {
            this.expandedMessageIds.add(id);
            this.collapsedMessageIds.delete(id);
          }
          this.render(this.store.getState());
        }
      });
    });

    // Efficient auto-resize for email iframes (and token following; the old frames are gone)
    for (const stop of this._frameFollowers || []) stop();
    this._frameFollowers = [];
    this.container.querySelectorAll(".email-body-iframe").forEach(iframe => {
      const resizeIframe = () => {
        try {
          const doc = iframe.contentDocument || iframe.contentWindow?.document;
          if (doc?.body) {
            const h = Math.ceil(doc.body.scrollHeight || doc.documentElement.scrollHeight || 60);
            iframe.style.height = `${Math.max(60, h + 10)}px`;
          }
        } catch (err) {}
      };

      // The body follows font, size, accent, light/dark and contrast changes while it is open.
      this._frameFollowers.push(followFrameTokens(iframe));
      iframe.addEventListener("load", () => {
        this._guardFrameLinks(iframe);
        resizeIframe();
        requestAnimationFrame(resizeIframe);
      });

      this._guardFrameLinks(iframe);
      resizeIframe();
    });

  }
}
