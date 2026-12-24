import { OsAppShellBase, command, state, contractError, textFieldOf } from "@appmage/app-sdk";
import { MailStateStore } from "../MailStateStore.js";
import { MailSidebar } from "./MailSidebar.js";
import { MailMessageList } from "./MailMessageList.js";
import { MailDetailPane } from "./MailDetailPane.js";
import { MailComposerModal } from "./MailComposerModal.js";

export class OsMailApp extends OsAppShellBase {
  mailState = state({
    id: "mail.state", description: "Read the actual Mail view, selection and composer state without message bodies, recipients or subjects.",
    subscribe(notify) { this._mailObservers.add(notify); return () => this._mailObservers.delete(notify); }
  }, function () {
    const value = this.store?.getState() || {};
    return { phase: this._mailLoaded ? "ready" : "loading", loading: Boolean(value.isLoading), syncing: Boolean(value.isSyncing),
      accountCount: value.accounts?.length || 0, folder: value.activeFolder || null, accountId: value.activeAccountId || null,
      filter: value.activeFilter || null, query: String(value.searchQuery || "").slice(0, 256), queryTruncated: String(value.searchQuery || "").length > 256,
      messageCount: value.messages?.length || 0, selectedMessageId: value.selectedMessageId || null, selectionCount: value.selectedMessageIds?.size || 0,
      composer: { open: Boolean(value.composer?.isOpen), mode: value.composer?.mode || null, dirty: Boolean(value.composer?.isDirty) },
      dataVerification: "view-state-only" };
  });

  composeNewMail = command({
    id: "mail.compose.open", risk: "local-write", description: "Open a blank local composer through the same callback as New Message. Does not save or send mail; refuses an existing composer.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this._mailLoaded && this.store); },
    verify() { return { passed: this.store.getState().composer.isOpen === true && this.composerModal?.container?.style.display !== "none"
      && Boolean(this.composerModal?.container?.querySelector(".mail-composer-window")), scope: "local-composer-rendered" }; }
  }, function () {
    if (this.store.getState().composer?.isOpen) throw contractError("CONTROL_NOT_ACTIONABLE", "Close or save the current composer before opening another");
    this.store.openComposer(); return { opened: true, saved: false, sent: false };
  });

  // s01 (2026-12-10): "Finish this for me." with a half-written draft open: the Assistant could see that a composer
  // was open but not what it said, so it asked which mail was meant. It reads and writes the open draft like the
  // person typing in it; saving is the composer's own autosave, sending stays the person's.
  composerRead = command({
    id: "mail.composer.read", risk: "read", private: "mail",
    description: "Read the open composer's draft as the person sees it: recipients, subject and the text written so far (up to 8000 characters). Use it to finish or rewrite a draft that is open on screen.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this._mailLoaded && this.store?.getState().composer?.isOpen); },
    verify(_input, result) { return { passed: typeof result?.body === "string", scope: "open-composer" }; }
  }, function () {
    if (!this.store.getState().composer?.isOpen || !this.composerModal) throw contractError("CONTROL_NOT_ACTIONABLE", "No draft is open in Mail");
    return this.composerModal.readOpenDraft();
  });

  composerWrite = command({
    id: "mail.composer.write", destinations: { body: "none", subject: "none" }, risk: "local-write",
    description: "Replace the open composer's text (and its subject when given) with the finished draft, as typing would; the draft is saved, never sent. Blank lines separate paragraphs. Read it first with mail.composer.read and keep what the person wrote.",
    inputSchema: { type: "object", properties: { body: { type: "string", maxLength: 20000 }, subject: { type: "string", maxLength: 300 } }, required: ["body"], additionalProperties: false },
    enabled() { return Boolean(this._mailLoaded && this.store?.getState().composer?.isOpen); },
    verify(input, result) { const norm = t => String(t || "").replace(/\s+/g, " ").trim(); return { passed: norm(result?.body).startsWith(norm(input.body).slice(0, 200)), scope: "open-composer" }; }
  }, function (input) {
    if (!this.store.getState().composer?.isOpen || !this.composerModal) throw contractError("CONTROL_NOT_ACTIONABLE", "No draft is open in Mail");
    if (!String(input.body ?? "").trim()) throw contractError("INVALID_COMMAND_INPUT", "body is the draft's text and cannot be empty");
    return { ...this.composerModal.writeOpenDraft(input), saved: "autosave", sent: false };
  });

  // The title bar's search and Sync are these commands, so a person, the UI Controller and
  // the Assistant all take the same path.
  searchMail = command({
    id: "mail.search.set", risk: "local-write", description: "Search the open mailbox, as typing in the title bar's search does (from:, to:, subject:, is:unread, has:attachment work). An empty query clears the search.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 512 } }, required: ["query"], additionalProperties: false },
    enabled() { return Boolean(this._mailLoaded && this.store); },
    verify(input) { return { passed: (this.store.getState().searchQuery || "") === input.query, scope: "view-search-only" }; }
  }, async function ({ query }) { await this.store.setSearchQuery(query); return { query, searched: true }; });

  syncMail = command({
    id: "mail.sync.now", risk: "outward", evidence: "result", description: "Check every mail account for new mail now, as the title bar's Sync button does; resolves once the check has finished. Sends nothing.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this._mailLoaded && this.store); }
  }, async function () { await this.store.syncNow(); return { requested: true, sent: false }; });

  static FOLDER_TITLES = Object.freeze({ "all-inboxes": "All Inboxes", unread: "Unread", starred: "Starred", drafts: "Drafts", sent: "Sent", outbox: "Outbox", archive: "Archive", trash: "Trash", inbox: "Inbox" });

  titlebarSpec() {
    const state = () => this.store?.getState() || {};
    return {
      title: { text: () => OsMailApp.FOLDER_TITLES[state().activeFolder] || "Mail" },
      center: { id: "mail.search.set", kind: "search", command: "mail.search.set", param: "query", placeholder: "Search mail...", shortcut: "Ctrl+F",
        priority: 90, minWidth: 140, maxWidth: 320, value: () => state().searchQuery || "" },
      trailing: [
        { id: "mail.sync.now", kind: "button", command: "mail.sync.now", icon: () => (state().isSyncing ? "arrow-repeat" : "arrow-clockwise"), label: "Sync Inboxes", priority: 60 },
        { id: "mail.compose.open", kind: "button", command: "mail.compose.open", icon: "pencil-square", label: "New Message", showLabel: true, priority: 92 }
      ]
    };
  }

  composeMailFromHuman() {
    return this.composeNewMail({}).catch(error => this.log.warn("Mail composer operation failed", { code: error.code, message: error.message }));
  }

  static styles = `${OsAppShellBase.styles}
    .mail-app-workspace {
      display: flex;
      flex-direction: row;
      inline-size: 100%;
      block-size: 100%;
      background: var(--os-surface-0, var(--bs-body-bg, #141418));
      color: var(--os-text-primary, var(--bs-body-color, #ffffff));
      font-family: var(--os-font-family, var(--app-font-ui, system-ui, -apple-system, sans-serif));
      overflow: hidden;
      position: relative;
    }

    /* Left Sidebar */
    .mail-sidebar {
      inline-size: var(--os-sidebar-width);
      min-inline-size: var(--os-sidebar-width);
      max-inline-size: var(--os-sidebar-width);
      border-inline-end: 1px solid var(--os-border-color, var(--bs-border-color, rgba(255, 255, 255, 0.08)));
      padding: 16px 12px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      overflow-y: auto;
      flex-shrink: 0;
    }
    .mail-sidebar-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 4px;
    }
    .mail-brand {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .mail-brand-icon {
      color: var(--os-accent, #6366f1);
    }
    .mail-brand-title {
      font-size: var(--os-text-md);
      font-weight: 700;
      letter-spacing: -0.2px;
    }
    .new-message-btn {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 14px;
      border-radius: var(--os-button-radius);
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      color: var(--os-on-color);
      border: none;
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      box-shadow: 0 4px 12px color-mix(in srgb, var(--os-accent) 30%, transparent);
      transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .new-message-btn:hover {
      transform: translateY(-1px);
      box-shadow: 0 6px 16px color-mix(in srgb, var(--os-accent) 40%, transparent);
    }
    .shortcut-tag {
      font-size: calc(var(--os-text-base) * 0.714);
      padding: 2px 5px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-scrim-color) 25%, transparent);
      font-weight: 500;
      opacity: 0.85;
    }
    .nav-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .badge {
      font-size: var(--os-text-2xs);
      font-weight: 600;
      padding: 2px 7px;
      border-radius: var(--os-radius-sm);
    }
    .unread-badge {
      background: var(--os-accent, #6366f1);
      color: var(--os-on-color);
    }
    .count-badge {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-text-secondary, #94a3b8);
    }
    .dot-badge {
      position: absolute;
      top: 6px;
      right: 8px;
      width: 8px;
      height: 8px;
      min-width: 8px;
      padding: 0;
      border-radius: 50%;
    }
    .sidebar-toggle-btn {
      padding: 6px;
      border-radius: var(--os-button-radius);
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .sidebar-toggle-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
    }
    .new-message-btn.compact-fab {
      width: 40px;
      height: 40px;
      padding: 0;
      border-radius: var(--os-radius-md);
      justify-content: center;
      margin: 0 auto 10px auto;
    }

    /* Collapsed Sidebar Rail Mode */
    .mail-sidebar.collapsed {
      width: 58px !important;
      min-width: 58px !important;
      padding: 12px 6px;
      align-items: center;
    }
    .mail-sidebar.collapsed .mail-sidebar-header {
      justify-content: center;
      padding: 0 0 8px 0;
    }
    .mail-sidebar.collapsed .nav-item {
      padding: 10px 0;
      justify-content: center;
      position: relative;
    }
    .mail-sidebar.collapsed .nav-item svg {
      width: 18px;
      height: 18px;
    }
    .collapsed-acc-btn {
      justify-content: center;
      padding: 8px 0;
      position: relative;
    }

    .sidebar-section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 12px 6px;
      margin-top: 4px;
    }
    .add-account-btn {
      width: 22px;
      height: 22px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: none;
      border: none;
      border-radius: var(--os-radius-xs);
      color: var(--os-text-secondary, #94a3b8);
      cursor: pointer;
      padding: 0;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .add-account-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-primary, #ffffff);
    }

    .accounts-tree {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .account-header-btn {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 8px;
      border-radius: var(--os-button-radius);
      background: none;
      border: none;
      width: 100%;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      text-align: start;
    }
    .account-header-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .provider-avatar {
      width: 20px;
      height: 20px;
      border-radius: 50%;
      background: var(--os-accent);
      color: var(--os-on-color);
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .account-label {
      flex: 1 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .empty-accounts-card {
      padding: 12px;
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
      border: 1px dashed color-mix(in srgb, var(--os-text-primary) 15%, transparent);
      border-radius: var(--os-card-radius);
      display: flex;
      flex-direction: column;
      gap: 8px;
      align-items: center;
      text-align: center;
    }
    .empty-acc-text {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #94a3b8);
      line-height: 1.4;
    }
    .nudge-add-account-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: var(--os-button-radius);
      background: var(--os-accent, #6366f1);
      color: var(--os-on-color);
      border: none;
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .nudge-add-account-btn:hover {
      filter: brightness(1.15);
      transform: translateY(-1px);
    }
    .add-account-btn {
      padding: 2px 4px;
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      border-radius: var(--os-button-radius);
      cursor: pointer;
    }
    .add-account-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
    }

    /* Middle List Pane */
    .mail-message-list-pane {
      inline-size: 340px;
      min-inline-size: 300px;
      max-inline-size: 400px;
      background: var(--os-surface-1, #1c1c24);
      border-inline-end: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      display: flex;
      flex-direction: column;
      overflow: hidden;
      flex-shrink: 0;
    }
    .message-list-header {
      position: relative;
      z-index: 50;
      padding: 12px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .search-box-wrapper {
      position: relative;
      display: flex;
      align-items: center;
    }
    .filter-chips-row {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
    }
    .filter-chip {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 10px;
      border-radius: var(--os-radius-md);
      font-size: var(--os-text-xs);
      font-weight: 500;
      background: var(--os-surface-0, #141418);
      color: var(--os-text-secondary, #94a3b8);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      white-space: nowrap;
    }
    .filter-chip:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-primary, #ffffff);
    }
    .filter-chip.active {
      background: color-mix(in srgb, var(--os-accent, #6366f1) 20%, transparent);
      color: var(--os-accent, #818cf8);
      border-color: var(--os-accent, #6366f1);
    }
    .bulk-actions-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 8px;
      background: var(--os-surface-2, rgba(255, 255, 255, 0.06));
      border-radius: var(--os-radius-sm);
      font-size: var(--os-text-xs);
    }
    .bulk-buttons {
      display: flex;
      gap: 4px;
    }
    .mail-select-all-label { display: inline-flex; align-items: center; cursor: pointer; padding-inline-end: 6px; }
    .bulk-actions-toolbar .selection-count { flex: 1; color: var(--os-text-secondary); }
    .mail-action-report {
      position: relative;
      margin: 6px 8px 0;
      padding: 8px 28px 8px 10px;
      border-radius: var(--os-radius-sm);
      border: 1px solid color-mix(in srgb, var(--os-warning) 40%, transparent);
      background: color-mix(in srgb, var(--os-warning) 12%, transparent);
      font-size: var(--os-text-xs);
      animation: mail-report-in 160ms ease-out;
    }
    @keyframes mail-report-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
    .mail-action-report .report-title { font-weight: 600; margin-bottom: 4px; }
    .mail-action-report .report-failed { margin: 0; padding-inline-start: 18px; }
    .mail-action-report .report-error { color: var(--os-text-secondary); }
    .mail-action-report .report-dismiss {
      position: absolute; inset-block-start: 6px; inset-inline-end: 6px;
      background: none; border: none; color: inherit; cursor: pointer; border-radius: var(--os-radius-xs);
    }
    .mail-action-report .report-dismiss:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
    .bulk-btn {
      background: none;
      border: none;
      color: var(--os-text-primary, #ffffff);
      padding: 4px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
    }
    .bulk-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    }
    .messages-scroll-area {
      flex: 1 1 0%;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
    }
    .loading-state, .empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 48px 24px;
      min-height: 260px;
      margin: auto;
      gap: 12px;
      width: 100%;
      box-sizing: border-box;
    }
    .loading-state {
      color: var(--os-text-secondary, #94a3b8);
      font-size: var(--os-text-sm);
    }
    .spinner {
      width: 28px;
      height: 28px;
      border: 3px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      border-top-color: var(--os-accent, #6366f1);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    .empty-icon {
      color: var(--os-text-secondary, #64748b);
      opacity: 0.6;
      margin-bottom: 4px;
    }
    .empty-title {
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 600;
      color: var(--os-text-primary, #f1f5f9);
    }
    .empty-desc {
      font-size: var(--os-text-sm);
      color: var(--os-text-secondary, #94a3b8);
      max-width: 280px;
      line-height: 1.5;
    }
    .no-selection-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      height: 100%;
      padding: 40px;
      gap: 14px;
      color: var(--os-text-secondary, #94a3b8);
    }
    .no-selection-state .empty-icon {
      width: 64px;
      height: 64px;
      color: var(--os-text-secondary, #64748b);
      opacity: 0.35;
    }
    .no-selection-state .empty-title {
      font-size: var(--os-text-lg);
      font-weight: 600;
      color: var(--os-text-primary, #e2e8f0);
    }
    .no-selection-state .empty-desc {
      font-size: calc(var(--os-text-base) * 0.964);
      color: var(--os-text-secondary, #94a3b8);
    }
    .no-selection-state kbd {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      padding: 2px 6px;
      border-radius: var(--os-radius-xs);
      font-size: var(--os-text-xs);
      font-family: inherit;
    }
    .mail-item-card {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 12px 14px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.04));
      cursor: pointer;
      position: relative;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .mail-item-card:hover {
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
    }
    .mail-item-card.selected {
      background: color-mix(in srgb, var(--os-accent, #6366f1) 16%, transparent);
      border-inline-start: 3px solid var(--os-accent, #6366f1);
    }
    .mail-item-avatar {
      width: 34px;
      height: 34px;
      border-radius: 50%;
      background: var(--os-accent);
      color: var(--os-on-color);
      font-size: var(--os-text-xs);
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .mail-item-content {
      flex: 1 1 0%;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .mail-item-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .sender-info {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .unread-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--os-accent, #6366f1);
      flex-shrink: 0;
    }
    .sender-name {
      font-size: var(--os-text-sm);
      color: var(--os-text-primary, #ffffff);
      font-weight: 500;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sender-name.unread {
      font-weight: 700;
    }
    .thread-count-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 1px 5px;
      min-width: 16px;
      height: 15px;
      box-sizing: border-box;
      border-radius: var(--os-radius-sm);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--os-text-secondary, #94a3b8);
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 600;
      line-height: 1;
      margin-inline-start: 4px;
      flex-shrink: 0;
    }
    .mail-item-card.unread .thread-count-badge {
      background: color-mix(in srgb, var(--os-accent) 18%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-accent) 35%, transparent);
      color: var(--os-accent);
      font-weight: 700;
    }
    .header-right {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .attachment-icon {
      color: var(--os-text-secondary, #64748b);
    }
    .mail-date {
      font-size: var(--os-text-2xs);
      color: var(--os-text-secondary, #94a3b8);
    }
    .mail-subject {
      font-size: var(--os-text-sm);
      color: var(--os-text-primary, #f8fafc);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mail-subject.unread {
      font-weight: 600;
    }
    .mail-snippet {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #94a3b8);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 1.4;
    }
    .mail-hover-actions {
      position: absolute;
      right: 12px;
      bottom: 8px;
      display: none;
      background: var(--os-surface-1, #1c1c24);
      padding: 2px 4px;
      border-radius: var(--os-radius-xs);
      box-shadow: 0 2px 8px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
      gap: 4px;
    }
    .mail-item-card:hover .mail-hover-actions {
      display: flex;
    }
    .hover-action-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
    }
    .hover-action-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-on-color);
    }
    .hover-action-btn.starred {
      color: var(--os-warning);
    }

    /* Right Detail Pane */
    .mail-detail-progress-bar {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 2.5px;
      background: linear-gradient(90deg, var(--os-accent), var(--os-accent), var(--os-accent));
      background-size: 200% 100%;
      z-index: 50;
      opacity: 0;
      transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
      pointer-events: none;
    }
    .mail-detail-progress-bar.active {
      opacity: 1;
      animation: mailProgressAnim 1.2s infinite linear;
    }
    @keyframes mailProgressAnim {
      0% { background-position: 200% 0; }
      100% { background-position: -200% 0; }
    }

    .mail-detail-pane {
      flex: 1 1 0%;
      display: flex;
      flex-direction: column;
      background: var(--os-surface-base, #13131a);
      position: relative;
      overflow: hidden;
    }
    .mail-detail-header-bar {
      padding: 10px 16px;
      border-bottom: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: var(--os-surface-1, #1a1a20);
    }
    .action-buttons-group {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .action-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: var(--os-button-radius);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      color: var(--os-text-primary, #ffffff);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .action-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    }
    .icon-action-btn {
      padding: 6px;
      border-radius: var(--os-button-radius);
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      cursor: pointer;
    }
    .icon-action-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
    }
    .icon-action-btn.starred {
      color: var(--os-warning);
    }
    .delete-btn:hover {
      color: var(--os-danger);
      background: color-mix(in srgb, var(--os-danger) 15%, transparent);
    }
    /* Resizers */
    .pane-resizer {
      width: 4px;
      cursor: col-resize;
      background: transparent;
      position: relative;
      flex-shrink: 0;
      z-index: 10;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .pane-resizer::after {
      content: "";
      position: absolute;
      top: 0;
      bottom: 0;
      left: -3px;
      right: -3px;
    }
    .pane-resizer:hover, .pane-resizer.dragging {
      background: var(--os-accent, #6366f1);
    }

    /* Advanced Search Popover */
    .advanced-search-toggle-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-inline-start: auto;
      padding: 4px 8px;
      color: var(--os-text-secondary, #94a3b8);
      background: none;
      border: none;
      border-radius: var(--os-radius-xs);
      font-size: var(--os-text-xs);
      cursor: pointer;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .advanced-search-toggle-btn:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 1px; }
    .advanced-search-toggle-btn:hover {
      color: var(--os-text-primary, #ffffff);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .advanced-search-popover {
      position: absolute;
      top: 48px;
      left: 8px;
      right: 8px;
      box-sizing: border-box;
      background: var(--os-surface-2, #23232c);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.14));
      border-radius: var(--os-radius-md, 10px);
      box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
      padding: 14px;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-height: calc(100vh - 160px);
      overflow-y: auto;
    }
    .adv-search-title {
      font-size: var(--os-text-sm);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
      margin-bottom: 2px;
    }
    .adv-form-grid {
      display: flex;
      flex-direction: column;
      gap: 8px;
      width: 100%;
      box-sizing: border-box;
    }
    .adv-form-group {
      display: flex;
      flex-direction: column;
      gap: 3px;
      width: 100%;
      box-sizing: border-box;
    }
    .adv-form-group label {
      font-size: var(--os-text-2xs);
      font-weight: 500;
      color: var(--os-text-secondary, #94a3b8);
    }
    .adv-input, .adv-select {
      width: 100%;
      box-sizing: border-box;
      padding: 6px 10px;
      border-radius: var(--os-radius-sm);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      background: var(--os-surface-0, #141418);
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-xs);
      outline: none;
    }
    .adv-input:focus, .adv-select:focus {
      border-color: var(--os-accent, #6366f1);
    }
    .adv-date-row {
      display: flex;
      gap: 6px;
      width: 100%;
      box-sizing: border-box;
    }
    .adv-date-row .adv-select {
      flex: 1 1 50%;
    }
    .adv-date-row .adv-input {
      flex: 1 1 50%;
    }
    .adv-form-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .checkboxes-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 12px;
      margin-top: 4px;
    }
    .adv-checkbox-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #cbd5e1);
      cursor: pointer;
      user-select: none;
    }
    .adv-actions-row {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }
    .adv-reset-btn {
      padding: 6px 12px;
      background: none;
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-text-secondary, #94a3b8);
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      cursor: pointer;
    }
    .adv-reset-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      color: var(--os-on-color);
    }
    .adv-search-btn {
      padding: 6px 14px;
      background: var(--os-accent, #6366f1);
      color: var(--os-on-color);
      border: none;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
    }
    .adv-search-btn:hover {
      filter: brightness(1.15);
    }

    /* Move Folder Dropdown */
    .move-folder-menu {
      position: absolute;
      top: calc(100% + 4px);
      right: 0;
      background: var(--os-surface-2, #23232c);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-sm);
      box-shadow: 0 8px 24px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
      padding: 6px;
      min-width: 160px;
      z-index: 30;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .move-folder-menu .menu-header {
      font-size: var(--os-text-2xs);
      font-weight: 600;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px 8px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }
    .move-folder-menu .menu-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: var(--os-radius-sm);
      background: none;
      border: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-xs);
      cursor: pointer;
      text-align: start;
      width: 100%;
    }
    .move-folder-menu .menu-item:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .move-folder-menu .menu-divider {
      height: 1px;
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      margin: 4px 0;
    }

    /* Sleek Remote Images Banner */
    .remote-images-banner-sleek {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 12px;
      border-radius: var(--os-radius-sm);
      background: color-mix(in srgb, var(--os-warning) 8%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-warning) 20%, transparent);
      color: var(--os-warning);
      font-size: var(--os-text-xs);
      min-height: 28px;
      box-sizing: border-box;
    }
    .remote-images-banner-sleek .banner-text {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: var(--os-text-xs);
    }
    .remote-images-banner-sleek .banner-actions {
      display: flex;
      gap: 6px;
    }
    .remote-images-banner-sleek .banner-btn {
      padding: 3px 8px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: #e2e8f0;
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      font-size: var(--os-text-2xs);
      font-weight: 500;
      cursor: pointer;
    }
    .remote-images-banner-sleek .banner-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
    .remote-images-banner-sleek .banner-btn.primary {
      background: var(--os-warning);
      color: var(--os-scrim-color);
      border-color: var(--os-warning);
      font-weight: 600;
    }

    /* Sidebar account tree collapsible */
    .account-header-row {
      display: flex;
      align-items: center;
      gap: 4px;
      padding-inline-end: 4px;
    }
    .account-chevron-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .account-chevron-btn.expanded {
      transform: rotate(90deg);
    }
    .new-folder-mini-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
      opacity: 0;
      transition: opacity var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .account-header-row:hover .new-folder-mini-btn {
      opacity: 1;
    }
    .create-folder-inline-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px 6px 28px;
      background: none;
      border: none;
      color: var(--os-accent, #818cf8);
      font-size: var(--os-text-xs);
      cursor: pointer;
      width: 100%;
    }
    .create-folder-inline-btn:hover {
      background: color-mix(in srgb, var(--os-accent) 8%, transparent);
    }

    .mail-detail-scroll-area {
      flex: 1 1 0%;
      overflow-y: auto;
      padding: 24px 32px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      height: 100%;
      box-sizing: border-box;
    }
    .thread-subject-header {
      padding: 4px 0 8px;
    }
    .subject-title-row {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .thread-subject-text {
      font-size: var(--os-text-lg);
      font-weight: 700;
      color: var(--os-text-primary, #ffffff);
      margin: 0;
      line-height: 1.3;
    }
    .thread-meta-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: var(--os-radius-md);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-text-secondary, #94a3b8);
      font-size: var(--os-text-2xs);
      font-weight: 500;
    }
    .thread-toggle-all-btn {
      background: color-mix(in srgb, var(--os-accent) 15%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-accent) 30%, transparent);
      border-radius: var(--os-button-radius);
      color: var(--os-accent);
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      padding: 1px 6px;
      cursor: pointer;
      margin-inline-start: 6px;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .thread-toggle-all-btn:hover {
      background: color-mix(in srgb, var(--os-accent) 28%, transparent);
      color: var(--os-on-color);
    }

    .thread-messages-stack {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .collapsed-message-strip {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 16px;
      border-radius: var(--os-radius-sm);
      background: var(--os-surface-1, #181822);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.06));
      cursor: pointer;
      margin-bottom: 8px;
      transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .collapsed-message-strip:hover {
      background: color-mix(in srgb, var(--os-text-primary) 4%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    }
    .collapsed-avatar {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-2xs);
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .collapsed-sender {
      font-size: var(--os-text-sm);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
      min-width: 120px;
    }
    .collapsed-snippet {
      font-size: var(--os-text-sm);
      color: var(--os-text-secondary, #94a3b8);
      flex: 1 1 0%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .collapsed-date {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #64748b);
      margin-inline-start: 8px;
    }
    .expand-strip-btn {
      background: transparent;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      cursor: pointer;
      display: flex;
      align-items: center;
      padding: 4px;
    }
    .message-card {
      background: var(--os-surface-1, #181824);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.08));
      border-radius: var(--os-card-radius);
      padding: 16px 20px;
      margin-bottom: 12px;
      box-shadow: 0 2px 10px color-mix(in srgb, var(--os-shadow-color) 20%, transparent);
      display: flex;
      flex-direction: column;
      gap: 12px;
      transition: border-color var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .message-card.latest {
      border-color: color-mix(in srgb, var(--os-accent) 30%, transparent);
    }
    .message-card-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
    }
    .message-sender-left {
      display: flex;
      align-items: center;
      gap: 12px;
      flex: 1 1 0%;
      min-width: 0;
    }
    .message-sender-avatar {
      width: 40px;
      height: 40px;
      border-radius: 50%;
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      color: var(--os-on-color);
      font-size: var(--os-text-sm);
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      box-shadow: 0 2px 6px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
    }
    .message-sender-info {
      flex: 1 1 0%;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .sender-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .sender-name {
      font-size: var(--os-text-base);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
    }
    .sender-address {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #94a3b8);
    }
    .sender-meta-row {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #64748b);
    }
    .message-card-header-right {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }
    .message-card-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .card-quick-reply-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: var(--os-button-radius);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-secondary, #94a3b8);
      font-size: var(--os-text-xs);
      cursor: pointer;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }
    .card-quick-reply-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--os-on-color);
    }
    .btn-contact-action {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: var(--os-radius-md);
      background: color-mix(in srgb, var(--os-accent) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-accent) 25%, transparent);
      color: var(--os-accent);
      font-size: var(--os-text-2xs);
      font-weight: 500;
      cursor: pointer;
      line-height: 1.2;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
      vertical-align: middle;
    }
    .btn-contact-action:hover {
      background: color-mix(in srgb, var(--os-accent) 24%, transparent);
      border-color: color-mix(in srgb, var(--os-accent) 45%, transparent);
      color: var(--os-on-color);
    }

    .empty-list-view {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      text-align: center;
      padding: 48px 24px;
      margin: auto 0;
      width: 100%;
      box-sizing: border-box;
      gap: 8px;
    }
    .empty-list-icon {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      background: color-mix(in srgb, var(--os-accent) 8%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-accent) 15%, transparent);
      color: var(--os-accent, #818cf8);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 8px;
    }
    .empty-list-title {
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
    }
    .empty-list-desc {
      font-size: var(--os-text-sm);
      color: var(--os-text-secondary, #94a3b8);
      max-width: 260px;
      line-height: 1.5;
      margin-bottom: 12px;
    }
    .empty-action-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 7px 14px;
      border-radius: var(--os-button-radius);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .empty-action-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
    }
    .empty-action-btn:active {
      transform: scale(0.98);
    }

    .message-timestamp {
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #64748b);
    }
    .thread-bottom-action-buttons {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 12px 0 16px 0;
    }
    .bottom-action-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 8px 18px;
      border-radius: var(--os-radius-lg);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-sm);
      font-weight: 500;
      cursor: pointer;
      transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast);
    }
    .bottom-action-pill:hover {
      background: color-mix(in srgb, var(--os-text-primary) 14%, transparent);
      transform: translateY(-1px);
    }
    .bottom-action-pill.primary {
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      border: none;
      box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
      color: var(--os-on-color);
      font-weight: 600;
    }
    .message-body-container {
      width: 100%;
      min-height: 80px;
    }
    .email-body-iframe {
      width: 100%;
      border: none;
      min-height: 80px;
      background: transparent;
    }
    .attachments-container {
      border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      padding-top: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .attachments-title {
      font-size: var(--os-text-xs);
      font-weight: 600;
      color: var(--os-text-secondary, #94a3b8);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .attachments-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .attachment-card {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      border-radius: var(--os-card-radius);
      background: var(--os-surface-0, #141418);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      cursor: pointer;
    }
    .attachment-card:hover {
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
    }
    .att-name {
      font-size: var(--os-text-xs);
      font-weight: 500;
      color: var(--os-text-primary, #ffffff);
    }
    .att-size {
      font-size: var(--os-text-2xs);
      color: var(--os-text-secondary, #94a3b8);
    }
    /* Gmail-Style Inline Reply Box */
    .gmail-inline-reply-container {
      margin-top: 12px;
      margin-bottom: 32px;
      background: var(--os-surface-1, #1a1a24);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-md, 12px);
      box-shadow: 0 4px 20px color-mix(in srgb, var(--os-shadow-color) 25%, transparent);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transition: border-color var(--os-motion-duration-base) var(--os-motion-easing-standard), box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .gmail-inline-reply-container:focus-within {
      border-color: var(--os-accent);
      box-shadow: 0 6px 28px color-mix(in srgb, var(--os-accent) 20%, transparent);
    }
    .inline-reply-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 14px;
      background: color-mix(in srgb, var(--os-text-primary) 3%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .inline-reply-type-dropdown {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-primary, #ffffff);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-radius: var(--os-radius-sm);
      font-size: var(--os-text-xs);
      font-weight: 500;
      padding: 4px 8px;
      outline: none;
      cursor: pointer;
    }
    .inline-reply-recipients {
      flex: 1;
      margin-inline-start: 12px;
      font-size: var(--os-text-xs);
      color: var(--os-text-secondary, #94a3b8);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .inline-reply-header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .inline-header-btn {
      background: transparent;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 6px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }
    .inline-header-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
    }
    .inline-formatting-toolbar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 6px 12px;
      background: color-mix(in srgb, var(--os-text-primary) 2%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .fmt-btn {
      background: transparent;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px 8px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      cursor: pointer;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }
    .fmt-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-on-color);
    }
    .fmt-divider {
      width: 1px;
      height: 16px;
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      margin: 0 4px;
    }
    .inline-reply-content-area {
      min-height: 90px;
      max-height: 320px;
      overflow-y: auto;
      padding: 12px 16px;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-base);
      line-height: 1.55;
    }
    .inline-reply-content-area .ProseMirror {
      outline: none;
      min-height: 70px;
    }
    .inline-reply-content-area .ProseMirror p.is-editor-empty:first-child::before {
      content: "Write your reply here...";
      color: var(--os-text-secondary, #64748b);
      pointer-events: none;
      float: inline-start;
      height: 0;
    }
    .inline-reply-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 14px;
      background: color-mix(in srgb, var(--os-text-primary) 2%, transparent);
      border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .inline-footer-left {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .inline-send-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 7px 18px;
      border-radius: var(--os-button-radius);
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      color: var(--os-on-color);
      border: none;
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      box-shadow: 0 2px 8px color-mix(in srgb, var(--os-accent) 35%, transparent);
      transition: filter var(--os-motion-duration-fast), transform var(--os-motion-duration-fast);
    }
    .inline-send-btn:hover {
      filter: brightness(1.15);
      transform: translateY(-1px);
    }
    .inline-send-btn:active {
      transform: translateY(0);
    }
    .inline-send-btn.sending {
      opacity: 0.7;
      pointer-events: none;
    }
    .inline-tool-btn {
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-secondary, #94a3b8);
      width: 32px;
      height: 32px;
      border-radius: var(--os-radius-sm);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
    }
    .inline-tool-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      color: var(--os-on-color);
    }
    .inline-toast-msg {
      font-size: var(--os-text-xs);
      padding: 4px 10px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-danger) 90%, transparent);
      color: var(--os-on-color);
    }

    /* Show Original Modal */
    .mail-show-original-overlay {
      position: fixed;
      inset: 0;
      background: color-mix(in srgb, var(--os-scrim-color) 70%, transparent);
      backdrop-filter: blur(8px);
      z-index: 9999;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      animation: fadeIn var(--os-motion-duration-fast) var(--os-motion-easing-standard);
    }
    .mail-show-original-card {
      width: 100%;
      max-width: 860px;
      max-height: 85vh;
      background: var(--os-surface-1, #1e1e28);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.15));
      border-radius: var(--os-card-radius);
      box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .original-modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 20px;
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      background: var(--os-surface-2, #242432);
    }
    .original-modal-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: calc(var(--os-text-base) * 1.071);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
    }
    .original-close-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      font-size: var(--os-button-size);
      cursor: pointer;
      padding: 4px 8px;
      border-radius: var(--os-button-radius);
    }
    .original-close-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-on-color);
    }
    .original-modal-meta-grid {
      padding: 16px 20px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px 16px;
      background: color-mix(in srgb, var(--os-scrim-color) 20%, transparent);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .meta-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: calc(var(--os-text-base) * 0.893);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .meta-label {
      font-weight: 600;
      color: var(--os-text-secondary, #94a3b8);
      min-width: 80px;
    }
    .meta-val {
      color: var(--os-text-primary, #e2e8f0);
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .meta-val.pass {
      color: var(--os-success);
      font-weight: 600;
    }
    .original-raw-container {
      flex: 1 1 0%;
      overflow: auto;
      padding: 16px 20px;
      background: var(--os-surface-0, #141418);
      font-family: var(--app-font-terminal);
      font-size: var(--os-text-xs);
      line-height: 1.5;
      color: var(--os-text-muted);
    }
    .original-raw-container pre {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .original-modal-footer {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 10px;
      padding: 14px 20px;
      border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      background: var(--os-surface-1, #1e1e28);
    }
    .orig-action-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: var(--os-button-radius);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-text-primary, #ffffff);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      font-size: var(--os-text-xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
    }
    .orig-action-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    }
    .orig-action-btn.primary {
      background: var(--os-accent, #6366f1);
      border-color: var(--os-accent, #6366f1);
      font-weight: 600;
    }

    .no-selection-state {
      flex: 1 1 0%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      color: var(--os-text-secondary, #64748b);
    }
    .empty-title {
      font-size: var(--os-text-md);
      font-weight: 600;
      color: var(--os-text-primary, #ffffff);
    }
    .empty-desc {
      font-size: var(--os-text-sm);
    }

    /* Composer Floating Window */
    .mail-composer-root {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 100;
    }
    .mail-composer-window {
      pointer-events: auto;
      position: absolute;
      background: var(--os-surface-1, #1e1e28);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-radius-md);
      box-shadow: 0 12px 32px color-mix(in srgb, var(--os-shadow-color) 60%, transparent);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .mail-composer-window.docked {
      right: 28px;
      bottom: 28px;
      width: 820px;
      max-width: calc(100vw - 56px);
      height: 640px;
      max-height: calc(100vh - 56px);
    }
    .mail-composer-window.fullscreen {
      top: 16px;
      left: 20px;
      right: 20px;
      bottom: 20px;
    }
    .composer-header {
      padding: 10px 14px;
      background: var(--os-surface-2, #252532);
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .composer-title-wrapper {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: var(--os-text-sm);
      font-weight: 600;
    }
    .composer-window-actions {
      display: flex;
      gap: 6px;
    }
    .win-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px;
      border-radius: var(--os-radius-xs);
      cursor: pointer;
    }
    .win-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      color: var(--os-on-color);
    }
    .composer-body {
      flex: 1 1 0%;
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      padding: 8px 14px;
      gap: 6px;
    }
    .composer-field-row {
      display: flex;
      align-items: center;
      gap: 8px;
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      padding: 6px 0;
    }
    .composer-field-row.hidden {
      display: none;
    }
    .field-label {
      font-size: var(--os-text-xs);
      font-weight: 600;
      color: var(--os-text-secondary, #94a3b8);
      width: 40px;
    }
    .composer-select {
      background: transparent;
      border: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-sm);
      outline: none;
    }
    .recipient-pills-input {
      position: relative;
      flex: 1 1 0%;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
    }
    .recipient-pill-list { display: contents; }
    .recipient-pill {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: var(--os-radius-md);
      background: color-mix(in srgb, var(--os-accent) 20%, transparent);
      color: var(--os-accent);
      font-size: var(--os-text-xs);
      font-weight: 500;
    }
    .pill-remove {
      background: none;
      border: none;
      color: inherit;
      font-size: calc(var(--os-text-base) * 0.714);
      cursor: pointer;
      padding: 0;
    }
    .pill-text-input {
      flex: 1 1 120px;
      background: transparent;
      border: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-field-size);
      outline: none;
    }
    .recipient-toggles {
      display: flex;
      gap: 4px;
    }
    .toggle-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      padding: 2px 4px;
    }
    .composer-subject-input {
      width: 100%;
      background: transparent;
      border: none;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-field-size);
      font-weight: 600;
      outline: none;
    }
    .composer-editor-toolbar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 0;
      border-bottom: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .fmt-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 4px 6px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs);
      cursor: pointer;
    }
    .fmt-btn:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      color: var(--os-on-color);
    }
    .fmt-divider {
      width: 1px;
      height: 14px;
      background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
      margin: 0 4px;
    }
    .composer-content-area {
      flex: 1 1 0%;
      min-height: 280px;
      background: transparent;
      color: var(--os-text-primary, #ffffff);
      font-size: var(--os-text-base);
      line-height: 1.6;
      outline: none;
      overflow-y: auto;
    }
    .composer-content-area .ProseMirror {
      outline: none;
      min-height: 280px;
    }
    .composer-content-area .ProseMirror p {
      margin-bottom: 0.7em;
      line-height: 1.6;
    }
    .composer-content-area .ProseMirror h1, .composer-content-area .ProseMirror h2, .composer-content-area .ProseMirror h3 {
      margin: 0.6em 0 0.3em;
      font-weight: 700;
      color: var(--os-on-color);
    }
    .composer-content-area .ProseMirror ul, .composer-content-area .ProseMirror ol {
      padding-inline-start: 20px;
      margin-bottom: 0.7em;
    }
    .composer-content-area .ProseMirror blockquote {
      border-left: 3px solid color-mix(in srgb, var(--os-accent) 40%, transparent);
      margin: 0.8em 0;
      padding-inline-start: 12px;
      color: var(--os-text-muted);
    }
    .composer-content-area .ProseMirror pre {
      background: color-mix(in srgb, var(--os-scrim-color) 40%, transparent);
      padding: 8px 12px;
      border-radius: var(--os-radius-sm);
      font-family: var(--app-font-terminal);
      margin-bottom: 0.7em;
      overflow-x: auto;
    }
    .composer-content-area .ProseMirror code {
      background: color-mix(in srgb, var(--os-scrim-color) 30%, transparent);
      padding: 2px 4px;
      border-radius: var(--os-radius-xs);
      font-family: var(--app-font-terminal);
      font-size: 0.9em;
    }
    .attachments-upload-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding: 4px 0;
      border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);
    }
    .composer-attachments-row { display: flex; flex-wrap: wrap; gap: 6px; max-block-size: 96px; overflow-y: auto; flex-shrink: 0; }
    .composer-attachments-row:empty { display: none; }
    .att-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: var(--os-radius-xs);
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      font-size: var(--os-text-2xs);
      color: var(--os-text-primary);
    }
    .att-chip-remove {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      cursor: pointer;
    }
    .composer-footer {
      padding: 10px 14px;
      background: var(--os-surface-2, #252532);
      border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .footer-left {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .send-btn {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 14px;
      border-radius: var(--os-button-radius);
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      color: var(--os-on-color);
      border: none;
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
    }
    .save-draft-btn {
      padding: 8px 12px;
      border-radius: var(--os-button-radius);
      background: color-mix(in srgb, var(--os-text-primary) 6%, transparent);
      color: var(--os-text-primary, #ffffff);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      font-size: var(--os-text-xs);
      cursor: pointer;
    }
    .discard-btn {
      background: none;
      border: none;
      color: var(--os-text-secondary, #94a3b8);
      padding: 6px;
      border-radius: var(--os-button-radius);
      cursor: pointer;
    }
    .discard-btn:hover {
      color: var(--os-danger);
      background: color-mix(in srgb, var(--os-danger) 15%, transparent);
    }
    .contact-autocomplete-dropdown {
      position: absolute;
      top: calc(100% + 4px);
      left: 0;
      min-width: 280px;
      max-width: 100%;
      z-index: 10000;
      background: var(--os-surface-2, #252532);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-radius: var(--os-radius-sm);
      box-shadow: 0 8px 24px color-mix(in srgb, var(--os-shadow-color) 50%, transparent);
      max-height: 200px;
      overflow-y: auto;
    }
    .suggestion-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      cursor: pointer;
    }
    .suggestion-item:hover {
      background: color-mix(in srgb, var(--os-text-primary) 8%, transparent);
    }
    .sugg-avatar {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: var(--os-accent);
      color: var(--os-on-color);
      font-size: calc(var(--os-text-base) * 0.714);
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .sugg-info {
      display: flex;
      flex-direction: column;
    }
    .sugg-name {
      font-size: var(--os-text-xs);
      font-weight: 600;
      color: var(--os-on-color);
    }
    .sugg-email {
      font-size: var(--os-text-2xs);
      color: var(--os-text-secondary, #94a3b8);
    }
    @keyframes spin {
      100% { transform: rotate(360deg); }
    }
    /* Fullscreen No Accounts Overlay */
    .mail-no-accounts-fullscreen-overlay {
      position: absolute;
      inset: 0;
      z-index: 100;
      background: rgba(15, 17, 26, 0.94);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      animation: fadeIn var(--os-motion-duration-base) var(--os-motion-easing-standard);
    }
    .mail-no-accounts-modal-card {
      max-width: 520px;
      width: 100%;
      background: var(--os-surface-1, #1c1c24);
      border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
      border-radius: var(--os-card-radius);
      box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 60%, transparent), 0 0 0 1px color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      padding: 36px 32px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 16px;
    }
    .mail-no-acc-icon-badge {
      width: 72px;
      height: 72px;
      border-radius: var(--os-radius-lg);
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--os-on-color);
      box-shadow: 0 12px 28px color-mix(in srgb, var(--os-accent) 40%, transparent);
      margin-bottom: 8px;
    }
    .mail-no-acc-title {
      font-size: calc(var(--os-text-base) * 1.571);
      font-weight: 700;
      color: var(--os-text-primary, #ffffff);
      margin: 0;
      letter-spacing: -0.02em;
    }
    .mail-no-acc-desc {
      font-size: var(--os-text-base);
      color: var(--os-text-secondary, #94a3b8);
      line-height: 1.6;
      margin: 0;
      max-width: 420px;
    }
    .mail-providers-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      justify-content: center;
      margin: 8px 0;
    }
    .mail-provider-chip {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      background: color-mix(in srgb, var(--os-text-primary) 5%, transparent);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
      border-radius: var(--os-radius-lg);
      font-size: var(--os-text-xs);
      font-weight: 500;
      color: var(--os-text-primary, #e2e8f0);
    }
    .chip-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
    }
    .chip-dot.google { background: #ea4335; }
    .chip-dot.microsoft { background: #00a4ef; }
    .chip-dot.imap { background: var(--os-success); }
    .mail-no-acc-actions {
      display: flex;
      gap: 12px;
      width: 100%;
      margin-top: 12px;
    }
    .mail-cta-btn {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 12px 20px;
      border-radius: var(--os-button-radius);
      font-size: var(--os-button-size);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: all var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
      border: none;
    }
    .mail-cta-btn.primary {
      background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%);
      color: var(--os-on-color);
      box-shadow: 0 4px 14px color-mix(in srgb, var(--os-accent) 40%, transparent);
    }
    .mail-cta-btn.primary:hover {
      filter: brightness(1.15);
      transform: translateY(-2px);
      box-shadow: 0 6px 20px color-mix(in srgb, var(--os-accent) 50%, transparent);
    }
    .mail-cta-btn.secondary {
      background: color-mix(in srgb, var(--os-text-primary) 7%, transparent);
      color: var(--os-text-primary, #e2e8f0);
      border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    }
    .mail-cta-btn.secondary:hover {
      background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
      border-color: color-mix(in srgb, var(--os-text-primary) 20%, transparent);
    }
  `;

  constructor(config = {}) {
    super({
      appId: "org.appmage.Mail",
      title: "Mail",
      tabsEnabled: false,
      titlebar: (app) => app.titlebarSpec(),
      menuEnabled: true,
      ...config
    });
    this.store = null;
    this.sidebar = null;
    this.messageList = null;
    this.detailPane = null;
    this.composerModal = null;
    this.overlayEl = null;
    this._mailObservers = new Set();
    this._mailLoaded = false;
    this.applyStyles("OsMailApp-style", this.constructor.styles);
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Mail"));

    this.setMenuModel([
      {
        label: "File",
        items: [
          { id: "mail.compose.open", label: "New Message", shortcut: "Ctrl+N", action: () => this.composeMailFromHuman() },
          { id: "mail.sync", label: "Sync Inboxes", shortcut: "F5", action: () => this.titlebarCommand("mail.sync.now", {}).catch(() => null) },
          { separator: true },
          { label: "Close Window", action: () => window.AppMageWindow?.control("close") }
        ]
      },
      {
        label: "Edit",
        items: [
          { id: "mail.selection.all", label: "Select All", shortcut: "Ctrl+A", action: () => this.store?.selectAllMessages() },
          { id: "mail.selection.clear", label: "Clear Selection", action: () => this.store?.clearSelection() }
        ]
      },
      {
        label: "View",
        items: [
          { id: "mail.theme.toggle", label: "Toggle Light/Dark Theme", action: () => this.store?.toggleThemeMode() },
          { id: "mail.filter.unread", label: "Filter: Unread", action: () => this.store?.setFilter("unread") },
          { id: "mail.filter.starred", label: "Filter: Starred", action: () => this.store?.setFilter("starred") },
          { id: "mail.filter.all", label: "Filter: All", action: () => this.store?.setFilter("all") }
        ]
      }
    ]);

    const workspace = this.el("div", "mail-app-workspace");
    this.workspaceHost.appendChild(workspace);

    this.store = new MailStateStore(this.appClient);
    this.sidebar = new MailSidebar(this.store);
    this.messageList = new MailMessageList(this.store);
    this.detailPane = new MailDetailPane(this.store, {
      confirmDialog: (msg, opts) => this.confirmDialog(msg, opts),
      alertDialog: (msg, opts) => this.alertDialog(msg, opts),
      showDialog: (type, msg, opts) => this.showDialog(type, msg, opts)
    });
    this.composerModal = new MailComposerModal(this.store, this.appClient);

    // Initial widths from localStorage
    const savedSidebarWidth = parseInt(localStorage.getItem("appmage.mail.sidebarWidth") || "240", 10);
    const savedListWidth = parseInt(localStorage.getItem("appmage.mail.listWidth") || "350", 10);

    this.sidebar.container.style.width = `${savedSidebarWidth}px`;
    this.sidebar.container.style.flex = `0 0 ${savedSidebarWidth}px`;

    this.messageList.container.style.width = `${savedListWidth}px`;
    this.messageList.container.style.flex = `0 0 ${savedListWidth}px`;

    this.detailPane.container.style.flex = "1 1 0%";

    const resizer1 = this.el("div", "pane-resizer");
    resizer1.setAttribute("data-resizer", "sidebar");

    const resizer2 = this.el("div", "pane-resizer");
    resizer2.setAttribute("data-resizer", "list");
    // On a phone the folders become a drawer and the list and the message show one at a time.
    resizer1.setAttribute("data-os-adaptive", "splitter");
    resizer2.setAttribute("data-os-adaptive", "splitter");
    this.messageList.container.setAttribute("data-os-adaptive", "list");
    this.messageList.container.setAttribute("data-os-open-items", ".mail-item-card");
    this.detailPane.container.setAttribute("data-os-adaptive", "detail");

    this.sidebar.mount(workspace);
    workspace.appendChild(resizer1);
    this.messageList.mount(workspace);
    workspace.appendChild(resizer2);
    this.detailPane.mount(workspace);
    this.composerModal.mount(workspace);

    this._initResizers(workspace, resizer1, resizer2);

    // Fullscreen No-Accounts Overlay
    this.overlayEl = this.el("div", "mail-no-accounts-fullscreen-overlay");
    this.overlayEl.style.display = "none";
    workspace.appendChild(this.overlayEl);

    this._mailSubscription = this.store.subscribe((state) => {
      this._updateOverlay(state);
      for (const notify of this._mailObservers) notify();
    });

    this._bindGlobalKeybindings();

    // Support deep-linking via app:open-tab socket events or initial URL parameters
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openMailTab = (data) => {
        const windowId = new URLSearchParams(window.location.search).get("windowInstanceId");
        if (data?.appId === "org.appmage.Mail" && data.windowInstanceId === windowId) {
          if (data.to || data.tab === "compose") {
            this.store.openComposer({ to: data.to ? [data.to] : [] });
          } else if (data.messageId) {
            // A mail notification clicked (OSNotificationService.activate): open that mail.
            void this.openMessageWhenLoaded(String(data.messageId));
          }
        }
      };
      this._mailSocket = socket;
      socket.on("app:open-tab", this._openMailTab);
    }

    const toParam = this.launchIntent.to;
    const messageParam = this.launchParameter("messageId");

    await this.store.loadInitialData();
    this._mailLoaded = true;
    for (const notify of this._mailObservers) notify();
    if (toParam) {
      this.store.openComposer({ to: [toParam] });
    } else if (messageParam) {
      await this.openMessageWhenLoaded(messageParam);
    }
  }

  /** Opens one mail by id once the first load is done (a notification click can arrive before it). */
  async openMessageWhenLoaded(messageId) {
    for (let tries = 0; !this._mailLoaded && tries < 50; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!this.store.state.messages?.some((message) => message.id === messageId)) {
      this.log.info("The notified mail is not in the open folder", { found: false });
      return false;
    }
    await this.store.selectMessage(messageId);
    return true;
  }

  _initResizers(workspace, resizer1, resizer2) {
    let activeDrag = null;
    let startX = 0;
    let startWidth = 0;

    const onMouseDown = (e, type) => {
      e.preventDefault();
      activeDrag = type;
      startX = e.clientX;
      if (type === "sidebar") {
        startWidth = this.sidebar.container.getBoundingClientRect().width;
        resizer1.classList.add("dragging");
      } else if (type === "list") {
        startWidth = this.messageList.container.getBoundingClientRect().width;
        resizer2.classList.add("dragging");
      }
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    };

    const onMouseMove = (e) => {
      if (!activeDrag) return;
      const deltaX = e.clientX - startX;
      if (activeDrag === "sidebar") {
        const newWidth = Math.max(160, Math.min(380, Math.round(startWidth + deltaX)));
        this.sidebar.container.style.width = `${newWidth}px`;
        this.sidebar.container.style.flex = `0 0 ${newWidth}px`;
      } else if (activeDrag === "list") {
        const newWidth = Math.max(240, Math.min(600, Math.round(startWidth + deltaX)));
        this.messageList.container.style.width = `${newWidth}px`;
        this.messageList.container.style.flex = `0 0 ${newWidth}px`;
      }
    };

    const onMouseUp = () => {
      if (activeDrag === "sidebar") {
        const finalWidth = Math.round(this.sidebar.container.getBoundingClientRect().width);
        localStorage.setItem("appmage.mail.sidebarWidth", String(finalWidth));
        resizer1.classList.remove("dragging");
      } else if (activeDrag === "list") {
        const finalWidth = Math.round(this.messageList.container.getBoundingClientRect().width);
        localStorage.setItem("appmage.mail.listWidth", String(finalWidth));
        resizer2.classList.remove("dragging");
      }
      activeDrag = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };

    resizer1.addEventListener("mousedown", (e) => onMouseDown(e, "sidebar"));
    resizer2.addEventListener("mousedown", (e) => onMouseDown(e, "list"));
    this._mailResizeCleanup = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (activeDrag) { document.body.style.cursor = ""; document.body.style.userSelect = ""; activeDrag = null; }
    };
  }

  _updateOverlay(state) {
    if (!this.overlayEl) return;
    const hasAccounts = Array.isArray(state.accounts) && state.accounts.length > 0;

    if (!hasAccounts && !state.isLoading) {
      this.overlayEl.style.display = "flex";
      this.overlayEl.innerHTML = `
        <div class="mail-no-accounts-modal-card">
          <div class="mail-no-acc-icon-badge">
            <svg viewBox="0 0 24 24" width="36" height="36" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
              <polyline points="22,6 12,13 2,6"></polyline>
            </svg>
          </div>

          <h2 class="mail-no-acc-title" data-i18n="No Mail Accounts Connected">No Mail Accounts Connected</h2>
          <p class="mail-no-acc-desc" data-i18n="To read, send, and synchronize your emails, you need to connect at least one online email account.">To read, send, and synchronize your emails, you need to connect at least one online email account.</p>

          <div class="mail-providers-grid">
            <div class="mail-provider-chip">
              <div class="chip-dot google"></div>
              <span data-i18n="Google / Gmail">Google / Gmail</span>
            </div>
            <div class="mail-provider-chip">
              <div class="chip-dot microsoft"></div>
              <span data-i18n="Microsoft 365">Microsoft 365</span>
            </div>
            <div class="mail-provider-chip">
              <div class="chip-dot imap"></div>
              <span data-i18n="Custom IMAP / SMTP">Custom IMAP / SMTP</span>
            </div>
          </div>

          <div class="mail-no-acc-actions">
            <button class="mail-cta-btn primary" id="fs-add-account-btn">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7" r="4"></circle>
                <line x1="20" y1="8" x2="20" y2="14"></line>
                <line x1="23" y1="11" x2="17" y2="11"></line>
              </svg>
              <span data-i18n="Add Online Account">Add Online Account</span>
            </button>

            <button class="mail-cta-btn secondary" id="fs-refresh-btn">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="23 4 23 10 17 10"></polyline>
                <polyline points="1 20 1 14 7 14"></polyline>
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
              </svg>
              <span data-i18n="Check Again">Check Again</span>
            </button>
          </div>
        </div>
      `;

      this.overlayEl.querySelector("#fs-add-account-btn")?.addEventListener("click", () => {
        this.store.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts" }).catch(err => {
          this.log.error("Failed to launch Settings:", err);
        });
      });

      this.overlayEl.querySelector("#fs-refresh-btn")?.addEventListener("click", () => {
        this.store.syncNow();
      });
    } else {
      this.overlayEl.style.display = "none";
    }
  }

  _bindGlobalKeybindings() {
    this._mailKeydown = (e) => {
      const isInput = Boolean(textFieldOf(e));
      const state = this.store?.getState() || {};
      const messages = state.messages || [];
      const currentIdx = messages.findIndex(m => m.id === state.selectedMessageId);

      if (e.key === "Escape") {
        if (state.composer?.isOpen) {
          e.preventDefault();
          this.store?.closeComposer();
        } else if (state.searchQuery) {
          e.preventDefault();
          this.store?.setSearchQuery("");
        } else if (state.selectedMessageIds?.size && !isInput) {
          // Mail usage.md M6: Escape clears the selection.
          e.preventDefault();
          this.store?.clearSelection();
        }
        return;
      }

      if (isInput) return;

      // Mail usage.md M6: Ctrl+A, x, Shift+I and Shift+U.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        this.store?.selectAllMessages();
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === "x" && state.selectedMessageId) {
          e.preventDefault();
          this.store?.toggleMessageSelection(state.selectedMessageId);
          return;
        }
        if (e.shiftKey && (e.key === "I" || e.key === "U")) {
          e.preventDefault();
          this.store?.markSelectedAsRead(e.key === "I");
          return;
        }
      }
      if (e.ctrlKey || e.metaKey || e.altKey) {
        if (!(e.key === "n" || e.key === "r")) return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key === "n") {
        e.preventDefault();
        this.composeMailFromHuman();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "r") {
        e.preventDefault();
        this.store?.syncNow();
      } else if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        if (messages.length > 0) {
          const nextIdx = currentIdx < messages.length - 1 ? currentIdx + 1 : 0;
          this.store?.selectMessage(messages[nextIdx].id);
        }
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        if (messages.length > 0) {
          const prevIdx = currentIdx > 0 ? currentIdx - 1 : messages.length - 1;
          this.store?.selectMessage(messages[prevIdx].id);
        }
      } else if (e.key === "c") {
        e.preventDefault();
        this.composeMailFromHuman();
      } else if (e.key === "r") {
        if (state.selectedMessage) {
          e.preventDefault();
          this.store?.openReplyComposer(state.selectedMessage, "reply");
        }
      } else if (e.key === "a") {
        if (state.selectedMessage) {
          e.preventDefault();
          this.store?.openReplyComposer(state.selectedMessage, "replyAll");
        }
      } else if (e.key === "f") {
        if (state.selectedMessage) {
          e.preventDefault();
          this.store?.openReplyComposer(state.selectedMessage, "forward");
        }
      } else if (e.key === "e" || e.key === "y") {
        if (state.selectedMessageId || state.selectedMessageIds?.size) {
          e.preventDefault();
          this.store?.archiveSelectedMessages();
        }
      } else if (e.key === "#" || e.key === "Delete") {
        if (state.selectedMessageId || state.selectedMessageIds?.size) {
          e.preventDefault();
          this.store?.trashSelectedMessages();
        }
      } else if (e.key === "s") {
        if (state.selectedMessage) {
          e.preventDefault();
          this.store?.toggleMessageFlag(state.selectedMessage.id, "starred", !state.selectedMessage.flags?.starred);
        }
      } else if (e.key === "u") {
        if (state.selectedMessage) {
          e.preventDefault();
          this.store?.markRowsRead([state.selectedMessage.id], Boolean(state.selectedMessage.flags?.unread));
        }
      } else if (e.key === "/") {
        e.preventDefault();
        this.titlebar?.openSearch();
      }
    };
    window.addEventListener("keydown", this._mailKeydown);
  }

  destroy() {
    this._mailLoaded = false;
    this._mailSubscription?.(); this._mailSubscription = null;
    this._mailObservers.clear();
    this._mailSocket?.off?.("app:open-tab", this._openMailTab);
    this._mailSocket = null; this._openMailTab = null;
    if (this._mailKeydown) window.removeEventListener("keydown", this._mailKeydown);
    this._mailResizeCleanup?.(); this._mailResizeCleanup = null;
    if (this.sidebar) this.sidebar.destroy();
    if (this.messageList) this.messageList.destroy();
    if (this.detailPane) this.detailPane.destroy();
    if (this.composerModal) this.composerModal.destroy();
    this.store?.destroy();
    super.destroy();
  }
}
