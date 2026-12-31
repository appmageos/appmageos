import { Logger } from "@appmage/app-sdk";
import { frameTokenCss, followFrameTokens } from "@appmage/app-sdk/appearance";
import { askWhere } from "@appmage/app-sdk/contact-places";
import { readAttachment } from "../attachmentUpload.js";
import { bindMoveMenu } from "../MailFolders.js";
import { askToUnsubscribe } from "../unsubscribe.js";
import { changeBlock } from "../blockSender.js";
import { SNOOZE, bindSendLater, longTime } from "../sendLater.js";

const CLOCK = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>`;
import { SPAM_ICON } from "./MailSidebar.js";
import { esc, previewText, mailFrameCsp, mailLinkAction, safeAttachmentName, safeMimeType } from "../mailSafety.js";

const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
// Something a mail would load from elsewhere: an address in a place that loads, not a link to click.
const REMOTE = /(?:<(?:img|video|audio|source|input|image|link)\b[^>]*?(?:src|srcset|href|poster)\s*=\s*["']?\s*(?:https?:)?\/\/)|url\s*\(\s*["']?\s*(?:https?:)?\/\/|\bbackground\s*=\s*["']?\s*(?:https?:)?\/\/|@import/iu;
/** A content id as both the mail's text and its part write it. */
const cidName = (cid) => { const plain = String(cid || "").replace(/^<|>$/gu, ""); try { return decodeURIComponent(plain); } catch { return plain; } };
const dataUrl = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 8192) binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return `data:${blob.type};base64,${btoa(binary)}`;
};

const tr = (key, values) => globalThis.translationManager?.t(key, values) ?? key;

export class MailDetailPane {
  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  constructor(store, callbacks = {}) {
    this.store = store;
    this.callbacks = callbacks;
    this.folders = callbacks.folders || null; // MailFolders
    this.container = document.createElement("main");
    this.container.className = "mail-detail-pane";
    this.expandedMessageIds = new Set();
    this.collapsedMessageIds = new Set();
    this._imagesFor = null; // the conversation "Load Once" was chosen for (S3)
    this._pictures = new Map(); // pictures that are part of a mail: "message id/cid" -> data URL, or "" while it is fetched
    this._frameHeights = new Map();
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  mount(parentEl) {
    parentEl.appendChild(this.container);
    this.render(this.store.getState());
  }

  destroy() {
    for (const stop of this._frameFollowers || []) stop();
    this._frameFollowers = [];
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

  /** Asks where the sender is saved (Contacts usage.md), then saves. */
  async _saveSender({ email, name }) {
    const displayName = name || email.split("@")[0];
    const sources = await this.store.rpc("ContactsRpc.listSources", {}).catch(() => []);
    const sourceId = await askWhere({ showDialog: this.callbacks.showDialog, name: name || email, sources, t: tr });
    if (!sourceId) return;
    try {
      await this.store.rpc("ContactsRpc.createContact", { displayName, emails: [{ value: email, label: "work" }], sourceId });
    } catch (error) {
      this.log.warn("The sender could not be saved in Contacts", { code: error.code, error: error.message });
      await this.callbacks.alertDialog(tr("The contact couldn't be saved. Check what you typed and try again."), { title: tr("Add to Contacts") });
      return;
    }
    await this.callbacks.alertDialog(tr("{name} is in Contacts now.", { name: displayName }), { title: tr("Add to Contacts") });
  }

  _buildIframeDoc(msgId, bodyHtml, bodyText, themeMode, allowRemoteImages) {
    let content = (bodyHtml && this._withOwnPictures(msgId, bodyHtml)) || `<pre style="font-family: inherit; white-space: pre-wrap; unicode-bidi: plaintext; margin: 0; line-height: 1.55;">${esc(bodyText || "")}</pre>`;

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
          <div id="email-content-root" dir="auto">${content}</div>
        </body>
      </html>
    `;
  }

  /** R8: `cid:` names a picture sent with the mail. It is put in once it is here; until then the place stays empty. */
  _withOwnPictures(msgId, html) {
    if (!this._pictures?.size) return html;
    return html.replace(/(["'(])cid:([^"'()\s>]+)/giu, (whole, before, cid) => {
      const url = this._pictures.get(`${msgId}/${cidName(cid)}`);
      return url ? before + url : whole;
    });
  }

  /** Fetches the pictures the shown mails refer to, once each, and draws again when they are here. */
  _loadOwnPictures(messages) {
    const wanted = [];
    for (const msg of messages) {
      const used = new Set([...String(msg.bodyHtml || "").matchAll(/["'(]cid:([^"'()\s>]+)/giu)].map(m => cidName(m[1])));
      (msg.attachments || []).forEach((att, index) => {
        const key = `${msg.id}/${cidName(att.cid)}`;
        if (!att.cid || !used.has(cidName(att.cid)) || this._pictures.has(key)) return;
        if (!/^image\/(?:png|jpe?g|gif|webp|bmp)$/iu.test(att.contentType || "") || att.sizeBytes > MAX_PICTURE_BYTES) return;
        this._pictures.set(key, "");
        wanted.push(readAttachment((method, args) => this.store.rpc(method, args), { messageId: msg.id, index, contentType: att.contentType.toLowerCase() })
          .then(dataUrl).then(url => { this._pictures.set(key, url); }, error => this.log.warn("A picture of the mail was not read", { code: error?.code, error: error?.message })));
      });
    }
    if (wanted.length) Promise.all(wanted).then(() => { if (this.container.isConnected !== false) this.render(this.store.getState()); });
  }

  /** S3: remote pictures show for the conversation they were allowed for, and for mails of a trusted sender. Nothing else. */
  _imagesAllowed(msg) {
    return (this._imagesFor && this._imagesFor === (msg.threadId || msg.id)) || this._getTrustedSenders().includes(String(msg.from?.address || "").toLowerCase().trim());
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
    const { selectedMessage, threadMessages, themeMode } = state;
    const scrollArea = this.container.querySelector(".mail-detail-scroll-area");

    if (!selectedMessage) {
      if (this._drawn === "none") return;
      this._drawn = "none"; this._currentMsgId = null; this._imagesFor = null;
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

    const conversation = selectedMessage.threadId || selectedMessage.id;
    const sameConversation = this._currentMsgId !== null && this._conversation === conversation;
    const prevScrollTop = sameConversation && scrollArea ? scrollArea.scrollTop : 0;
    this._currentMsgId = selectedMessage.id;
    if (!sameConversation) {
      this._conversation = conversation;
      this.expandedMessageIds.clear();
      this.collapsedMessageIds.clear();
      this._imagesFor = null;
      this._pictures.clear();
      this._frameHeights.clear();
    }

    const rawMessages = (threadMessages && threadMessages.length > 0) ? threadMessages : [selectedMessage];
    const messages = rawMessages.filter(m => m.id === selectedMessage.id || !m.flags?.draft || ((m.bodyText && m.bodyText.trim()) || (m.bodyHtml && m.bodyHtml.trim())));
    const isDraft = Boolean(selectedMessage.flags?.draft);
    const isStarred = Boolean(selectedMessage.flags?.starred);
    const isUnread = Boolean(selectedMessage.flags?.unread);
    // A mail that was unread when it was opened stays unfolded when it is read.
    for (const m of messages) if (m.flags?.unread && !this.collapsedMessageIds.has(m.id)) this.expandedMessageIds.add(m.id);
    const latestId = messages[messages.length - 1]?.id;
    const unfolded = (m) => this.expandedMessageIds.has(m.id) || (!this.collapsedMessageIds.has(m.id) && m.id === latestId);
    const blocked = messages.filter(m => unfolded(m) && REMOTE.test(m.bodyHtml || "") && !this._imagesAllowed(m));
    const fromAddress = blocked[blocked.length - 1]?.from?.address || "";
    this._blockedFrom = blocked.length ? fromAddress : null;

    const isTrashed = state.activeFolder === "trash" || Boolean(selectedMessage.flags?.trashed) || selectedMessage.folderId === "trash";

    const canSnooze = !isTrashed && !selectedMessage.flags?.draft && !selectedMessage.flags?.archived && (!selectedMessage.folderId || selectedMessage.folderId === "inbox");
    const isBlocked = (address) => (state.blockedSenders || []).includes(address.toLowerCase()), mine = (address) => (state.accounts || []).some(a => String(a.email).toLowerCase() === address.toLowerCase());
    const inSpam = state.activeFolder === "spam" || selectedMessage.folderId === "spam";

    // R10: what is on screen already is not drawn again, so the place in the text, a selection and an open menu stay.
    const drawn = JSON.stringify([selectedMessage.id, themeMode, isTrashed, isDraft, inSpam, state.blockedSenders, selectedMessage.snoozedUntil, canSnooze, blocked.map(m => m.id),
      messages.map(m => [m.id, m.revision, m.subject, m.date, m.from, m.to, m.cc, m.unsubscribe, (m.bodyHtml || "").length, (m.bodyText || "").length, Boolean(m.bodyOmitted), Boolean(m.flags?.draft), unfolded(m), this._imagesAllowed(m), (m.attachments || []).map(a => [a.filename, a.sizeBytes])]),
      [...this._pictures].map(([key, url]) => [key, url.length])]);
    if (drawn === this._drawn) {
      this._showFlags(isStarred, isUnread, state.isLoadingThread || state.isSyncing);
      return;
    }
    this._drawn = drawn;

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
            ${isDraft ? `<button class="icon-action-btn primary-action-btn" id="btn-continue-draft" data-i18n="Continue writing">Continue writing</button>` : `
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
            `}

            <div style="width: 1px; height: 18px; background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); margin: 0 4px;"></div>

            <button class="icon-action-btn ${isStarred ? "starred" : ""}" id="btn-star" title="${esc(tr(isStarred ? "Unstar" : "Star"))}">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="${isStarred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
              </svg>
            </button>

            <button class="icon-action-btn" id="btn-mark-unread" title="${esc(tr(isUnread ? "Mark as Read" : "Mark as Unread"))}">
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

            ${selectedMessage.snoozedUntil ? `<button class="icon-action-btn" id="btn-unsnooze" title="${esc(tr("Back to Inbox Now"))}" aria-label="${esc(tr("Back to Inbox Now"))}">${CLOCK}<span>${esc(tr("Until {time}", { time: longTime(selectedMessage.snoozedUntil) }))}</span></button>`
              : canSnooze ? `<div class="composer-menu-wrapper"><button class="icon-action-btn" id="btn-snooze" title="${esc(tr("Snooze"))}" aria-label="${esc(tr("Snooze"))}">${CLOCK}</button>
              <div class="move-folder-menu composer-menu snooze-menu" id="snooze-menu" role="menu" style="display: none;"></div></div>` : ""}

            <button class="icon-action-btn" id="btn-spam" title="${esc(tr(inSpam ? "Not Spam" : "Report Spam"))}" aria-label="${esc(tr(inSpam ? "Not Spam" : "Report Spam"))}">${SPAM_ICON(16)}${inSpam ? `<span>${esc(tr("Not Spam"))}</span>` : ""}</button>

            <div class="move-folder-wrapper" style="position: relative; display: inline-flex;">
              <button class="icon-action-btn" id="btn-move-folder" title="Move to Folder" data-i18n-title="Move to Folder">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
                  <polyline points="12 11 12 17"></polyline>
                  <polyline points="9 14 12 17 15 14"></polyline>
                </svg>
              </button>
              <div class="move-folder-menu" id="move-folder-menu" role="menu" style="display: none;">
              </div>
            </div>

            <button class="icon-action-btn" id="btn-print" title="Print (Ctrl+P)" data-i18n-title="Print (Ctrl+P)">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
            </button>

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
            <h1 class="thread-subject-text" dir="auto" ${selectedMessage.subject ? "data-i18n-skip" : ""}>${esc(selectedMessage.subject || tr("(No Subject)"))}</h1>
            <div class="thread-meta-badge">
              <span>${esc(tr("Messages: {count}", { count: messages.length }))}</span>
              ${messages.length > 1 ? `
                <button class="thread-toggle-all-btn" id="btn-toggle-all-messages">
                  ${esc(tr(messages.every(m => this.expandedMessageIds.has(m.id)) ? "Collapse all" : "Expand all"))}
                </button>
              ` : ""}
            </div>
          </div>
        </div>

        ${blocked.length ? `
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
            const isExpanded = unfolded(msg);
            const msgFromName = msg.from?.name || msg.from?.address || tr("Unknown");
            const msgFromAddress = msg.from?.address || "";
            const toList = (msg.to || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ");
            const ccList = (msg.cc || []).map(t => typeof t === "string" ? t : (t.name || t.address || t.email)).join(", ");
            // A picture shown in the text is not listed a second time.
            const attachments = (msg.attachments || []).map((att, index) => ({ att, index })).filter(({ att }) => !(att.inline && att.cid && this._pictures.get(`${msg.id}/${cidName(att.cid)}`)));
            const height = this._frameHeights.get(msg.id);

            if (!isExpanded) {
              return `
                <div class="collapsed-message-strip" data-id="${esc(msg.id)}" title="Click to expand message" data-i18n-title="Click to expand message">
                  <div class="collapsed-avatar" data-i18n-skip>${esc(msgFromName.slice(0, 2).toUpperCase())}</div>
                  <span class="collapsed-sender" data-i18n-skip>${esc(msgFromName)}</span>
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
                    <div class="message-sender-avatar" data-i18n-skip>
                      ${esc(msgFromName.slice(0, 2).toUpperCase())}
                    </div>
                    <div class="message-sender-info">
                      <div class="sender-title-row">
                        <span class="sender-name" data-i18n-skip>${esc(msgFromName)}</span>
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
                        ${msg.unsubscribe && !inSpam ? (msg.unsubscribe.done ? `<span class="sender-address">${esc(tr("Unsubscribed"))}</span>`
                          : `<button class="btn-contact-action btn-unsubscribe" data-id="${esc(msg.id)}">${esc(tr("Unsubscribe"))}</button>`) : ""}
                        ${msgFromAddress && !mine(msgFromAddress) && !msg.flags?.draft ? `<button class="btn-contact-action btn-block" data-id="${esc(msg.id)}">${esc(tr(isBlocked(msgFromAddress) ? "Unblock" : "Block"))}</button>` : ""}
                      </div>
                      <div class="sender-meta-row">
                        <span class="recipient-summary">${esc(tr("to {list}", { list: toList || tr("me") }))}</span>
                        ${ccList ? `<span class="recipient-summary">${esc(tr("Cc: {list}", { list: ccList }))}</span>` : ""}
                      </div>
                    </div>
                  </div>

                  <div class="message-card-header-right">
                    <span class="message-timestamp">${esc(this._formatFullDate(msg.date))}</span>
                    <div class="message-card-actions">
                      <button class="card-quick-reply-btn" data-action="reply"${msg.flags?.draft ? ` style="display: none"` : ""} data-id="${esc(msg.id)}" title="Reply (R)" data-i18n-title="Reply (R)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="9 17 4 12 9 7"></polyline>
                          <path d="M20 18v-2a4 4 0 0 0-4-4H4"></path>
                        </svg>
                        <span data-i18n="Reply">Reply</span>
                      </button>
                      <button class="card-quick-reply-btn" data-action="replyAll"${msg.flags?.draft ? ` style="display: none"` : ""} data-id="${esc(msg.id)}" title="Reply All (A)" data-i18n-title="Reply All (A)">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2">
                          <polyline points="7 17 2 12 7 7"></polyline>
                          <polyline points="12 17 7 12 12 7"></polyline>
                          <path d="M22 18v-2a4 4 0 0 0-4-4H7"></path>
                        </svg>
                      </button>
                      <button class="card-quick-reply-btn" data-action="forward"${msg.flags?.draft ? ` style="display: none"` : ""} data-id="${esc(msg.id)}" title="Forward (F)" data-i18n-title="Forward (F)">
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
                  ${msg.bodyOmitted ? `<div class="loading-state"><span data-i18n="Loading messages...">Loading messages...</span></div>` : `<iframe
                    class="email-body-iframe"
                    id="iframe-${esc(msg.id)}"
                    sandbox="allow-same-origin"
                    srcdoc="${esc(this._buildIframeDoc(msg.id, msg.bodyHtml, msg.bodyText, themeMode, this._imagesAllowed(msg)))}"
                    data-id="${esc(msg.id)}"${height ? ` style="height: ${esc(height)}px"` : ""}
                  ></iframe>`}
                </div>

                ${attachments.length > 0 ? `
                  <div class="attachments-container">
                    <div class="attachments-title">
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"></path>
                      </svg>
                      <span>${esc(tr("Attachments: {count}", { count: attachments.length }))}</span>
                    </div>
                    <div class="attachments-grid">
                      ${attachments.map(({ att, index }) => `
                        <div class="attachment-card" data-message-id="${esc(msg.id)}" data-index="${esc(index)}">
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
        <div class="thread-bottom-action-buttons"${isDraft ? ` style="display: none"` : ""}>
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

    this._bindEvents(selectedMessage, messages);
    const area = this.container.querySelector(".mail-detail-scroll-area");
    if (area && prevScrollTop) area.scrollTop = prevScrollTop;
    this._loadOwnPictures(messages.filter(unfolded));
  }

  /** The star and the read mark change without drawing the mail again. */
  _showFlags(isStarred, isUnread, busy) {
    this.container.querySelector(".mail-detail-progress-bar")?.classList.toggle("active", Boolean(busy));
    const star = this.container.querySelector("#btn-star");
    if (star) {
      star.classList.toggle("starred", isStarred);
      star.title = isStarred ? tr("Unstar") : tr("Star");
      star.querySelector("svg")?.setAttribute("fill", isStarred ? "currentColor" : "none");
    }
    const read = this.container.querySelector("#btn-mark-unread");
    if (read) read.title = isUnread ? tr("Mark as Read") : tr("Mark as Unread");
  }

  /** M12. Like Empty Trash it asks first: nothing brings these mails back. */
  async deleteForGood(message) {
    const threadId = message.threadId || message.id, ids = await this.store.trashedOf(threadId);
    if (!ids) return null;
    if (!(await this.callbacks.confirmDialog?.(ids.length === 1 ? tr("Delete this mail for good? It is deleted on the mail server too. This can't be undone.") : tr("Delete {count} mails of this conversation for good? They are deleted on the mail server too. This can't be undone.", { count: ids.length }), { title: tr("Delete Permanently"), confirmLabel: tr("Delete for good") }))) return null;
    return this.store.deleteThread(threadId, true, ids);
  }

  /** S3. Remote pictures of the open conversation, once or from now on for this sender. Null when it blocks none; else whose they are. */
  showPictures({ always = false } = {}) {
    const from = this._blockedFrom, { selectedMessage } = this.store.getState();
    if (from === null || from === undefined || !selectedMessage) return null;
    if (always && from) this._addTrustedSender(from); else this._imagesFor = selectedMessage.threadId || selectedMessage.id;
    this.render(this.store.getState());
    return { from };
  }

  /** Unfolds or folds every mail of the open conversation. */
  unfoldAll(unfold) {
    const { selectedMessage, threadMessages } = this.store.getState();
    for (const { id } of threadMessages?.length ? threadMessages : [selectedMessage].filter(Boolean)) {
      (unfold ? this.expandedMessageIds : this.collapsedMessageIds).add(id);
      (unfold ? this.collapsedMessageIds : this.expandedMessageIds).delete(id);
    }
    this.render(this.store.getState());
  }

  _bindEvents(selectedMessage, messages = []) {
    this.container.querySelector("#btn-continue-draft")?.addEventListener("click", () => this.store.openDraft(selectedMessage.id));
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

    // Star
    this.container.querySelector("#btn-star")?.addEventListener("click", () => {
      const { selectedMessage: now } = this.store.getState();
      this.store.setFlags(selectedMessage.id, { starred: !(now?.id === selectedMessage.id ? now : selectedMessage).flags?.starred });
    });

    // Mark as Unread
    this.container.querySelector("#btn-mark-unread")?.addEventListener("click", () => {
      this.store.toggleUnread(selectedMessage.id);
    });

    // Archive
    this.container.querySelector("#btn-archive")?.addEventListener("click", () => {
      this.store.moveMessages([selectedMessage.id], "archive");
    });

    this.container.querySelector("#btn-unsnooze")?.addEventListener("click", () => this.store.snooze([selectedMessage.id], null));
    bindSendLater(this.container.querySelector("#btn-snooze"), this.container.querySelector("#snooze-menu"), { esc, rpc: (...call) => this.store.rpc(...call), words: SNOOZE, send: (until) => this.store.snooze([selectedMessage.id], until) });

    this.container.querySelector("#btn-print")?.addEventListener("click", () => this.callbacks.print?.());
    this.container.querySelector("#btn-spam")?.addEventListener("click", () => this.store.spamMessages([selectedMessage.id]));

    bindMoveMenu(this.container.querySelector("#btn-move-folder"), this.container.querySelector("#move-folder-menu"), {
      esc, targets: () => this.folders?.targets([selectedMessage]) || [], move: (to) => this.store.moveMessages([selectedMessage.id], to)
    });

    // Restore from Trash
    this.container.querySelector("#btn-restore-trash")?.addEventListener("click", () => {
      this.store.restoreMessages([selectedMessage.id]);
    });

    // Permanent Delete thread from Trash
    this.container.querySelector("#btn-trash-permanent")?.addEventListener("click", () => this.deleteForGood(selectedMessage));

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
    this.container.querySelector("#btn-load-images-once")?.addEventListener("click", () => this.showPictures());

    // Remote images: Always from Sender
    this.container.querySelector("#btn-load-images-always")?.addEventListener("click", () => this.showPictures({ always: true }));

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
        } else if (att) void this.store.saveAttachment(owner, Number(card.getAttribute("data-index")));
      });
    });

    // Contact action (View in Contacts or Quick Add with AppMageOS dialogs)
    this.container.querySelectorAll(".btn-unsubscribe").forEach(btn => btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const msg = messages.find(m => m.id === btn.getAttribute("data-id"));
      if (msg) void askToUnsubscribe({ store: this.store, message: msg, confirm: this.callbacks.confirmDialog, log: this.log });
    }));

    this.container.querySelectorAll(".btn-block").forEach(btn => btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const msg = messages.find(m => m.id === btn.getAttribute("data-id"));
      if (msg?.from?.address) void changeBlock({ store: this.store, address: msg.from.address, confirm: this.callbacks.confirmDialog, log: this.log });
    }));

    this.container.querySelectorAll(".btn-contact-action:not(.btn-unsubscribe):not(.btn-block)").forEach(btn => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const email = btn.getAttribute("data-email");
        const name = btn.getAttribute("data-name");
        try {
          const res = await this.store.rpc("ContactsRpc.listContacts", { search: email });
          if (res?.contacts && res.contacts.length > 0) {
            const c = res.contacts[0];
            const lists = (c.lists || []).map(l => l.name || l).join(", ") || tr("General");
            if (this.callbacks?.alertDialog) {
              await this.callbacks.alertDialog(`${email}\n${tr("Lists: {lists}", { lists })}`, {
                title: c.displayName || c.name || name
              });
            }
          } else {
            await this._saveSender({ email, name });
          }
        } catch (err) {
          this.log.warn("The contact was not shown or saved", { code: err?.code, error: err?.message });
          await this.callbacks?.alertDialog?.(tr("That did not work. Try again."), { title: tr("Contacts") });
        }
      });
    });

    // Toggle all messages in thread
    this.container.querySelector("#btn-toggle-all-messages")?.addEventListener("click", () => {
      const isLatest = (id) => id === messages[messages.length - 1]?.id;
      const allExpanded = messages.every(m => this.expandedMessageIds.has(m.id) || (!this.collapsedMessageIds.has(m.id) && isLatest(m.id)));
      this.unfoldAll(!allExpanded);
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
            const height = Math.max(60, h + 10);
            iframe.style.height = `${height}px`;
            this._frameHeights.set(iframe.getAttribute("data-id"), height);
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
