import { OsAppShellBase, command, state, contractError, escapeHtml, textFieldOf } from "@appmage/app-sdk";
import { waitingToOpenText } from "@appmage/app-sdk/waiting-to-open";
import { MailStateStore } from "../MailStateStore.js";
import { MailFolders } from "../MailFolders.js";
import { PRINT_STYLE, printableMail } from "../printMail.js";
import { MailFileView } from "./MailFileView.js";
import { MailRulesDialog } from "./MailRulesDialog.js";
import { MailSettingsDialog } from "./MailSettingsDialog.js";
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
    const { reason = null, neededBytes = null, freeBytes = null } = value.waiting || {};
    return { phase: !this._mailLoaded ? "loading" : value.waiting ? "waiting" : "ready", waiting: value.waiting ? { reason, neededBytes, freeBytes } : null, loading: Boolean(value.isLoading), syncing: Boolean(value.isSyncing),
      accountCount: value.accounts?.length || 0, folder: value.activeFolder || null, accountId: value.activeAccountId || null,
      filter: value.activeFilter || null, query: String(value.searchQuery || "").slice(0, 256), queryTruncated: String(value.searchQuery || "").length > 256,
      messageCount: value.messages?.length || 0, loadFailed: Boolean(value.loadFailed), noOlderMail: Boolean(value.older?.done), searchComplete: value.searchQuery ? value.serverSearch?.complete ?? null : null,
      accountProblems: (value.accounts || []).filter(a => a.problem).map(a => ({ accountId: a.accountId, code: a.problem.code, lastCheckedAt: a.lastSyncAt || null })), changesWaitingForServer: (value.accounts || []).reduce((sum, a) => sum + (a.waitingChanges || 0), 0), selectedMessageId: value.selectedMessageId || null, selectionCount: value.selectedMessageIds?.size || 0,
      composer: { open: Boolean(value.composer?.isOpen), mode: value.composer?.mode || null, dirty: Boolean(value.composer?.isDirty) },
      dataVerification: "view-state-only" };
  });

  composeNewMail = command({
    id: "mail.compose.open", risk: "local-write", description: "Open a blank local composer through the same callback as New Message. Does not save or send mail; refuses an existing composer.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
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
    description: "Read the open composer's draft as the person sees it: its draftId and account, recipients (To, Cc, Bcc), attached files, subject and the text written so far (up to 8000 characters; bodyHtml too when it is formatted). Use it to finish or rewrite a draft that is open on screen.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(_input, result) { return { passed: this.store.getState().composer?.isOpen === true && Boolean(result?.accountId), scope: "open-composer" }; }
  }, function () {
    if (!this.store.getState().composer?.isOpen || !this.composerModal) throw contractError("CONTROL_NOT_ACTIONABLE", "No draft is open in Mail");
    return this.composerModal.readOpenDraft();
  });

  composerWrite = command({
    id: "mail.composer.write", destinations: { body: "none", subject: "none" }, risk: "local-write",
    description: "Replace the open composer's text (and its subject when given) with the finished draft, as typing would; the draft is saved, never sent. Blank lines separate paragraphs; with format markdown bold, italic, lists, headings, quotes, code and links (web and mail addresses) are formatted, <u> underlines. The signature and the mail that is answered stay below it. Read it first with mail.composer.read and keep what the person wrote.",
    inputSchema: { type: "object", properties: { body: { type: "string", maxLength: 20000 }, subject: { type: "string", maxLength: 300 }, format: { type: "string", enum: ["text", "markdown"] } }, required: ["body"], additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(input) { const norm = t => String(t || "").replace(/\s+/g, " ").trim(), now = norm(this.composerModal?.readOpenDraft().body); return { passed: input.format === "markdown" ? now !== "" : now.startsWith(norm(input.body).slice(0, 200)), scope: "open-composer" }; }
  }, async function (input) {
    if (!this.store.getState().composer?.isOpen || !this.composerModal) throw contractError("CONTROL_NOT_ACTIONABLE", "No draft is open in Mail");
    if (!String(input.body ?? "").trim()) throw contractError("INVALID_COMMAND_INPUT", "body is the draft's text and cannot be empty");
    return { ...(await this.composerModal.writeOpenDraft(input)), saved: "autosave", sent: false };
  });

  _openComposer() {
    if (!this.store?.getState().composer?.isOpen || !this.composerModal) throw contractError("CONTROL_NOT_ACTIONABLE", "No draft is open in Mail");
    return this.composerModal;
  }

  openMail = command({
    id: "mail.message.open", risk: "local-write", intents: ["open that mail in the window", "show me this email"], description: "Show one mail in the Mail window, as clicking it does; it is marked as read. messageId comes from MailRpc.getMessages and can be of any folder. A draft opens in the composer.",
    inputSchema: { type: "object", properties: { messageId: { type: "string", maxLength: 512 } }, required: ["messageId"], additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify({ messageId }) { const { selectedMessageId, composer } = this.store.getState(); return { passed: selectedMessageId === messageId || composer?.draft?.draftId === messageId, scope: "view-message-only" }; }
  }, async function ({ messageId }) {
    if (!(await this.store.openMessage(messageId))) throw contractError("CONTROL_NOT_ACTIONABLE", this.store.getState().actionReport?.notice || "The mail was not opened");
    return { opened: true };
  });

  openReply = command({
    id: "mail.reply.open", destinations: { body: "none" }, risk: "local-write", intents: ["reply to this mail", "answer everyone", "forward this mail"],
    description: "Open an answer to a mail in the composer, as Reply, Reply All and Forward do: people, subject, the quoted mail and, for forward, its files are filled in. type is reply, replyAll or forward. body is written above the signature and the quoted mail. Without messageId it is the open mail. A draft that is open is saved and closed first. Sends nothing.",
    inputSchema: { type: "object", properties: { messageId: { type: "string", maxLength: 512 }, type: { type: "string", enum: ["reply", "replyAll", "forward"] }, body: { type: "string", maxLength: 20000 } }, additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify({ type = "reply" }) { const { composer } = this.store.getState(); return { passed: composer?.isOpen === true && Boolean(type === "forward" ? composer.draft?.isForward : composer.draft?.isReply), scope: "open-composer" }; }
  }, async function ({ messageId, type = "reply", body = "" }) {
    const { selectedMessage, messages, threadMessages } = this.store.getState();
    const mail = messageId ? [...threadMessages, ...messages].find(m => m.id === messageId) || { id: messageId, bodyOmitted: true } : selectedMessage;
    if (!mail) throw contractError("CONTROL_NOT_ACTIONABLE", "No mail is open; give a messageId from MailRpc.getMessages");
    if (mail.flags?.draft) throw contractError("INVALID_COMMAND_INPUT", "That is a draft; mail.draft.open goes on with it");
    if (!(await this.store.openReplyComposer(mail, type, { body }))) throw contractError("CONTROL_NOT_ACTIONABLE", this.store.getState().actionReport?.notice || "The draft that is open could not be saved, so it stays");
    return { opened: true, type, sent: false };
  });

  composerSender = command({
    id: "mail.composer.sender.set", risk: "local-write", intents: ["send this draft from my work account"], description: "Choose the account the open draft is sent from, as From does; the signature follows. accountId comes from MailRpc.getInboxes. Sends nothing.",
    inputSchema: { type: "object", properties: { accountId: { type: "string", maxLength: 256 } }, required: ["accountId"], additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify({ accountId }, result) { return { passed: result?.accountId === accountId, scope: "open-composer" }; }
  }, function ({ accountId }) {
    const composer = this._openComposer();
    if (!this.store.getState().accounts.some(a => a.accountId === accountId)) throw contractError("INVALID_COMMAND_INPUT", "There is no such account; MailRpc.getInboxes lists them");
    return { ...composer.setSender(accountId), sent: false };
  });

  composerSignature = command({
    id: "mail.composer.signature.set", paths: { name: "none" }, risk: "local-write", intents: ["use my other signature in this mail", "leave the signature out"], description: "Choose the signature of the open draft, as the composer's Signature menu does. name is one of the sender's signatures from MailRpc.getMailSettings; without a name it is the account's usual one; none true takes the signature out.",
    inputSchema: { type: "object", properties: { name: { type: "string", maxLength: 200 }, none: { type: "boolean" } }, additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(_input, result) { return { passed: this.store.getState().composer?.isOpen === true && Boolean(result?.accountId), scope: "open-composer" }; }
  }, function ({ name = "", none = false }) {
    const composer = this._openComposer(), chosen = none ? { text: "" } : this.store.signaturesOf(composer._sender()).find(s => s.name === name);
    if (!chosen) throw contractError("INVALID_COMMAND_INPUT", "The sender has no such signature; MailRpc.getMailSettings lists them");
    return { ...composer.useSignature(chosen.text), sent: false };
  });

  composerTemplate = command({
    id: "mail.composer.template.insert", risk: "local-write", intents: ["put my template into this mail"], description: "Put a saved template into the open draft, as choosing it under Templates does. templateId comes from MailRpc.getTemplates. A subject that is there stays. Sends nothing.",
    inputSchema: { type: "object", properties: { templateId: { type: "string", maxLength: 256 } }, required: ["templateId"], additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(_input, result) { return { passed: this.store.getState().composer?.isOpen === true && Boolean(result?.accountId), scope: "open-composer" }; }
  }, async function ({ templateId }) {
    this._openComposer();
    const template = ((await this.store.rpc("MailRpc.getTemplates", {}))?.templates || []).find(t => t.id === templateId);
    if (!template) throw contractError("INVALID_COMMAND_INPUT", "There is no such template; MailRpc.getTemplates lists them");
    return { ...this._openComposer().insertTemplate(template), sent: false };
  });

  setView = command({
    id: "mail.view.set", risk: "local-write", everyday: true, intents: ["show only unread mail", "make the mail sidebar small", "write the mail in full size"],
    description: "Change how the Mail window shows things, as its own buttons do; only what is given changes. filter: which mails the open list shows. background: light or dark behind the text of a mail. sidebar: full or icons. composer: docked beside the mails or full. conversation: unfold or fold every mail of the open one.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["all", "unread", "starred", "attachments"] }, background: { type: "string", enum: ["dark", "light"] }, sidebar: { type: "string", enum: ["full", "icons"] }, composer: { type: "string", enum: ["docked", "full"] }, conversation: { type: "string", enum: ["unfolded", "folded"] } }, additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify(input) { const now = this._viewNow(); return { passed: ["filter", "background", "sidebar", "composer"].every(k => input[k] === undefined || now[k] === input[k]), scope: "view-only" }; }
  }, async function ({ filter, background, sidebar, composer, conversation }) {
    if (composer) { this._openComposer(); this.store.setComposerMode(composer === "full" ? "full" : "dock"); }
    if (background) this.store.setThemeMode(background);
    if (sidebar) this.sidebar.setCollapsed(sidebar === "icons");
    if (conversation) {
      if (!this.store.getState().selectedMessage) throw contractError("CONTROL_NOT_ACTIONABLE", "No mail is open");
      this.detailPane.unfoldAll(conversation === "unfolded");
    }
    if (filter) await this.store.setFilter(filter);
    return this._viewNow();
  });

  _viewNow() {
    const { activeFilter, themeMode, composer } = this.store.getState();
    return { filter: activeFilter, background: themeMode === "light" ? "light" : "dark", sidebar: this.sidebar?.isCollapsed ? "icons" : "full", composer: !composer?.isOpen ? null : composer.mode === "full" ? "full" : "docked" };
  }

  setSelection = command({
    id: "mail.selection.set", risk: "local-write", everyday: true, intents: ["select all mails in the list", "clear the mail selection"], description: "Mark rows of the open list, as their checkboxes do: rows all or none, or exactly the messageIds given. It only marks them. To archive, move or delete mails use the MailRpc methods with their ids.",
    inputSchema: { type: "object", properties: { rows: { type: "string", enum: ["all", "none"] }, messageIds: { type: "array", items: { type: "string", maxLength: 512 }, maxItems: 500 } }, additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify(_input, result) { return { passed: this.store.getState().selectedMessageIds.size === result?.selected, scope: "view-selection-only" }; }
  }, function ({ rows, messageIds }) {
    if (Boolean(rows) === Boolean(messageIds)) throw contractError("INVALID_COMMAND_INPUT", "Give either rows or messageIds");
    const { messages } = this.store.getState();
    if (messageIds?.some(id => !messages.some(m => m.id === id))) throw contractError("INVALID_COMMAND_INPUT", "The open list does not show all of these mails");
    if (rows === "all") this.store.selectAllMessages(); else this.store.setState({ selectedMessageIds: new Set(messageIds || []) });
    return { selected: this.store.getState().selectedMessageIds.size };
  });

  showPictures = command({
    id: "mail.pictures.show", risk: "outward", intents: ["load the pictures of this mail"], description: "Load the remote pictures of the open conversation, as Load Once does; always true also loads them from now on for mails of this sender. It tells the sender that and when the mail was read, so do it only when the person asks.",
    inputSchema: { type: "object", properties: { always: { type: "boolean" } }, additionalProperties: false },
    enabled() { return this.mailIsOpen() && Boolean(this.store.getState().selectedMessage); },
    verify(_input, result) { return { passed: result?.shown === true, scope: "open-conversation" }; }
  }, function ({ always = false }) {
    if (!this.detailPane.showPictures({ always })) throw contractError("CONTROL_NOT_ACTIONABLE", "No picture is held back in the open conversation");
    return { shown: true, always };
  });

  draftOpen = command({
    id: "mail.draft.open", risk: "local-write", intents: ["open my draft", "go on with the draft"], description: "Open a saved draft in the composer where it was left, as clicking it in Drafts does. messageId comes from MailRpc.getMessages with virtualFolder drafts. A draft already open is saved and closed first. Sends nothing.",
    inputSchema: { type: "object", properties: { messageId: { type: "string", maxLength: 256 } }, required: ["messageId"], additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify(input) { return { passed: this.store.getState().composer?.draft?.draftId === input.messageId, scope: "open-composer" }; }
  }, async function ({ messageId }) {
    if (!(await this.store.openDraft(messageId))) throw contractError("CONTROL_NOT_ACTIONABLE", "That is not a saved draft, or the open one could not be saved");
    return { opened: true, sent: false };
  });

  composerRecipients = command({
    id: "mail.composer.recipients.set", destinations: { to: "none", cc: "none", bcc: "none" }, risk: "local-write", intents: ["change who the draft goes to", "add someone in cc"],
    description: "Set who the open draft goes to: each list given (to, cc, bcc; email addresses) replaces that field, a list left out stays as it is. The draft is saved, never sent.",
    inputSchema: { type: "object", properties: { to: { type: "array", items: { type: "string", maxLength: 320 }, maxItems: 100 }, cc: { type: "array", items: { type: "string", maxLength: 320 }, maxItems: 100 }, bcc: { type: "array", items: { type: "string", maxLength: 320 }, maxItems: 100 } }, additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(input, result) { return { passed: ["to", "cc", "bcc"].every(f => !input[f] || JSON.stringify(result?.[f]) === JSON.stringify(input[f])), scope: "open-composer" }; }
  }, function (input) { return { ...this._openComposer().setRecipients(input), sent: false }; });

  composerAttach = command({
    id: "mail.composer.attach", paths: { path: "read" }, destinations: { path: "none" }, risk: "local-write", intents: ["attach a file to the draft"],
    description: "Attach a file from the home folder to the open draft, as the Attach button does. The draft is saved, never sent.",
    inputSchema: { type: "object", properties: { path: { type: "string", maxLength: 4096 } }, required: ["path"], additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(input, result) { return { passed: (result?.attachments || []).some(a => a.filename === input.path.split("/").pop()), scope: "open-composer" }; }
  }, async function ({ path }) { return { ...(await this._openComposer().attachPath(path)), sent: false }; });

  composerDetach = command({
    id: "mail.composer.attachment.remove", paths: { filename: "none" }, risk: "local-write", description: "Take a file off the open draft by its name, as its ✕ does. The file itself is untouched.",
    inputSchema: { type: "object", properties: { filename: { type: "string", maxLength: 512 } }, required: ["filename"], additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify(_input, result) { return { passed: Array.isArray(result?.attachments), scope: "open-composer" }; }
  }, function ({ filename }) {
    const left = this._openComposer().removeAttachment(filename);
    if (!left) throw contractError("INVALID_COMMAND_INPUT", "No file with that name is attached");
    return { ...left, sent: false };
  });

  composerClose = command({
    id: "mail.composer.close", risk: "local-write", description: "Save the open draft and close the composer, as its ✕ or Escape does. The draft stays in Drafts; nothing is sent.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify() { return { passed: !this.store.getState().composer?.isOpen, scope: "open-composer" }; }
  }, async function () {
    this._openComposer();
    if (!(await this.store.closeComposer())) throw contractError("CONTROL_NOT_ACTIONABLE", "The draft could not be saved, so it stays open");
    return { closed: true, saved: true, sent: false };
  });

  composerDiscard = command({
    id: "mail.composer.discard", risk: "local-write", intents: ["discard the draft"],
    sameAction: { "MailRpc.moveMessages": "The word discard makes the command ask; the draft goes to the Trash, where it can be taken back." }, description: "Discard the open draft, as the composer's bin button does: it closes and the draft goes to Trash, where it can be restored.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return Boolean(this.mailIsOpen() && this.store.getState().composer?.isOpen); },
    verify() { return { passed: !this.store.getState().composer?.isOpen, scope: "open-composer" }; }
  }, async function () {
    if (!(await this._openComposer().discard())) throw contractError("CONTROL_NOT_ACTIONABLE", "The draft was not discarded and stays open");
    return { discarded: true, inTrash: true };
  });

  // The title bar's search and Sync are these commands, so a person, the UI Controller and
  // the Assistant all take the same path.
  searchMail = command({
    id: "mail.search.set", risk: "local-write", everyday: true, description: "Search the open mailbox, as typing in the title bar's search does (from:, to:, cc:, subject:, filename:, larger:5M, is:unread, has:attachment, in:sent, label: and a minus before a word work). An empty query clears the search.",
    inputSchema: { type: "object", properties: { query: { type: "string", maxLength: 512 } }, required: ["query"], additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify(input) { return { passed: (this.store.getState().searchQuery || "") === input.query, scope: "view-search-only" }; }
  }, async function ({ query }) { await this.store.setSearchQuery(query); return { query, searched: true }; });

  syncMail = command({
    id: "mail.sync.now", risk: "local-write", evidence: "result", intents: ["check for new mail", "get my new mails now"], description: "Check every mail account for new mail now, as the title bar's Sync button does; resolves once the check has finished. problems names the accounts that could not be checked and why; running true means it still goes on. Mail already waiting in the Outbox is sent too, as at every check.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen(); }
  }, async function () { return { requested: true, ...(await this.store.syncNow()), sent: false }; });

  openFolder = command({
    id: "mail.folder.open", intents: ["show my sent mail", "open my drafts"], paths: { folder: "none" }, risk: "local-write", description: "Show a folder in the Mail window, as clicking it in the sidebar does. folder is all-inboxes, inbox, unread, starred, snoozed, sent, drafts, outbox, archive, spam, trash or a folder id from MailRpc.getInboxes; accountId limits it to one account.",
    inputSchema: { type: "object", properties: { folder: { type: "string", maxLength: 256 }, accountId: { type: "string", maxLength: 256 } }, required: ["folder"], additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify(input) { return { passed: this.store.getState().activeFolder === input.folder, scope: "view-folder-only" }; }
  }, async function ({ folder, accountId }) {
    const owner = this.store.getState().accounts.find(a => (!accountId || a.accountId === accountId) && (a.folders || []).some(f => f.id === folder));
    if (!Object.hasOwn(OsMailApp.FOLDER_TITLES, folder) && !owner) throw contractError("INVALID_COMMAND_INPUT", "There is no such folder; MailRpc.getInboxes lists them");
    await this.store.setFolder(folder, folder.startsWith("folder_") ? owner.accountId : accountId || "all");
    return { folder, shown: this.store.getState().messages.length };
  });

  olderMail = command({
    id: "mail.list.older", risk: "local-write", intents: ["load older mail"], evidence: "result", description: "Load older mail into the open list, as the button at its end does: from this computer first, then from the mail servers. added is the number of new rows, done means there is none older, problems says which server could not be asked.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen(); }
  }, async function () { return this.store.loadMoreMessages(); });

  printMail = command({
    id: "mail.conversation.print", risk: "local-write", evidence: "result", description: "Open the system's print window for the open conversation. The person chooses the printer there, or Print to File to make a PDF; nothing is printed before that.",
    intents: ["print this email", "save this email as pdf"],
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen() && Boolean(this.store.getState().selectedMessage); }
  }, function () { return { printWindowOpened: this.printConversation() }; });

  saveMail = command({
    id: "mail.message.save", risk: "local-write", evidence: "result", description: "Save the open mail itself as a file (.eml) in Downloads. For a file that came in a mail use mail.attachment.save. MailRpc.saveMail does it for any mail.",
    intents: ["save this email as a file"],
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen() && Boolean(this.store.getState().selectedMessage); }
  }, async function () {
    const saved = await this.store.saveMailAsFile(this.store.getState().selectedMessage);
    if (!saved) throw contractError("CONTROL_NOT_ACTIONABLE", this.store.getState().actionReport?.notice || "The mail was not saved");
    return saved;
  });

  openRules = command({
    id: "mail.rules.open", risk: "local-write", description: "Open Rules: what happens by itself with new mails, and what the rules did. fromOpenMail starts a rule for the sender of the open mail; nothing is saved before the person says so. MailRpc.previewRule and saveRule do it without the window.",
    inputSchema: { type: "object", properties: { fromOpenMail: { type: "boolean" } }, additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify() { return { passed: this.rulesDialog.isOpen, scope: "mail-rules-dialog" }; }
  }, async function ({ fromOpenMail = false } = {}) {
    const mail = fromOpenMail ? this.store.getState().selectedMessage : null;
    if (fromOpenMail && !mail?.from?.address) throw contractError("CONTROL_NOT_ACTIONABLE", "No mail is open");
    await this.rulesDialog.open(mail ? { match: { from: mail.from.address } } : null);
    return { opened: true };
  });

  openSettings = command({
    id: "mail.settings.open", intents: ["open my mail signature settings", "change how long I can undo sending"], risk: "local-write", description: "Open Signature and Sending: the signature of each account and how long Send can be undone. MailRpc.setMailSettings changes them without the window.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen(); },
    verify() { return { passed: this.settingsDialog.isOpen, scope: "mail-settings-dialog" }; }
  }, function () {
    if (!this.settingsDialog.open(this.store.getState().composer?.draft?.accountId || this.store.getState().activeAccountId)) throw contractError("CONTROL_NOT_ACTIONABLE", "Connect a mail account first");
    return { opened: true };
  });

  undoSend = command({
    id: "mail.send.undo", intents: ["undo sending this mail", "take back the mail I just sent"], risk: "local-write", description: "Take back the mail that was just sent from the composer, as the Undo button does; it opens again as a draft. Works only during the seconds before it goes.",
    inputSchema: { type: "object", additionalProperties: false },
    enabled() { return this.mailIsOpen() && Boolean(this.store.getState().actionReport?.undo); },
    verify() { return { passed: this.store.getState().composer?.isOpen === true, scope: "open-composer" }; }
  }, async function () {
    if (!(await this.store.undoSend())) throw contractError("CONTROL_NOT_ACTIONABLE", "The mail is on its way already");
    return { undone: true, sent: false };
  });

  /** W15 */
  printConversation() {
    const { selectedMessage, threadMessages } = this.store.getState();
    if (!selectedMessage) return false;
    const messages = (threadMessages?.length ? threadMessages : [selectedMessage]).filter((m) => m.id === selectedMessage.id || !m.flags?.draft);
    const page = document.createElement("div");
    page.innerHTML = /* html-ok: escaped and sanitised in printMail.js */ printableMail(messages, (date) => this.detailPane._formatFullDate(date));
    this._printPreview(page, PRINT_STYLE);
    return true;
  }

  saveFile = command({
    id: "mail.attachment.save", risk: "local-write", intents: ["save the attachment", "save the file in the mail"], evidence: "result", description: "Save a file of a mail to Downloads, as clicking it in the mail does. index is its place among the mail's attachments, from 0; messageId comes from MailRpc.getMessages.",
    inputSchema: { type: "object", properties: { messageId: { type: "string", maxLength: 512 }, index: { type: "integer", minimum: 0 } }, required: ["messageId", "index"], additionalProperties: false },
    enabled() { return this.mailIsOpen(); }
  }, async function ({ messageId, index }) {
    const { messages, threadMessages } = this.store.getState();
    const message = [...threadMessages, ...messages].find(m => m.id === messageId) || await this.store.rpc("MailRpc.getMessage", { messageId });
    if (!message?.attachments?.[index]) throw contractError("INVALID_COMMAND_INPUT", "That mail has no such file");
    const saved = await this.store.saveAttachment(message, index);
    if (!saved) throw contractError("CONTROL_NOT_ACTIONABLE", this.store.getState().actionReport?.notice || "The file was not saved");
    return saved;
  });

  static FOLDER_TITLES = Object.freeze({ "all-inboxes": "All Inboxes", unread: "Unread", starred: "Starred", drafts: "Drafts", sent: "Sent", outbox: "Outbox", archive: "Archive", trash: "Trash", spam: "Spam", inbox: "Inbox", snoozed: "Snoozed" });

  titlebarSpec() {
    const state = () => this.store?.getState() || {};
    return {
      title: { text: () => OsMailApp.FOLDER_TITLES[state().activeFolder] || (state().accounts || []).flatMap(a => a.folders || []).find(f => f.id === state().activeFolder)?.name || "Mail" },
      center: { id: "mail.search.set", kind: "search", command: "mail.search.set", param: "query", placeholder: "Search mail...", shortcut: "Ctrl+F",
        priority: 90, minWidth: 140, maxWidth: 320, value: () => state().searchQuery || "" },
      trailing: [
        { id: "mail.sync.now", kind: "button", command: "mail.sync.now", icon: () => (state().isSyncing ? "arrow-repeat" : "arrow-clockwise"), label: "Sync Inboxes", priority: 60 },
        { id: "mail.compose.open", kind: "button", command: "mail.compose.open", icon: "pencil-square", label: "New Message", showLabel: true, priority: 92 }
      ]
    };
  }

  /** Loaded, and the mails can be used: not while Mail waits for free space. */
  mailIsOpen() { return Boolean(this._mailLoaded && this.store && !this.store.getState().waiting); }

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
      inset-inline-end: 8px;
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
      animation: mail-report-in var(--os-motion-duration-fast) var(--os-motion-easing-standard);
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
    .mail-list-end { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 14px 12px; text-align: center; font-size: var(--os-text-xs); color: var(--os-text-secondary); }
    .mail-list-end:empty { display: none; }
    .mail-action-report .account-problem { margin-block-end: 4px; }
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
      inset-inline-end: 12px;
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
      background: var(--os-surface-0, var(--bs-body-bg));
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
    [dir="rtl"] .account-chevron-btn:not(.expanded) svg, [dir="rtl"] .icon-action-btn:is(#btn-top-reply, #btn-top-reply-all, #btn-top-forward) svg, [dir="rtl"] .card-quick-reply-btn svg, [dir="rtl"] .bottom-action-pill svg { transform: scaleX(-1); }
    .composer-content-area .ProseMirror :is(p, h1, h2, h3, li, blockquote) { text-align: start; }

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
      inset-inline-start: 8px;
      inset-inline-end: 8px;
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
      inset-inline-end: 0;
      max-block-size: min(60vh, 420px);
      overflow-y: auto;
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
    .mail-settings-root { position: absolute; inset: 0; z-index: 200; display: flex; align-items: center; justify-content: center; padding: 16px; background: color-mix(in srgb, var(--os-scrim-color) 55%, transparent); }
    .mail-settings-card { display: flex; flex-direction: column; gap: 8px; inline-size: min(460px, 100%); max-block-size: 100%; overflow-y: auto; padding: 20px; background: var(--os-surface-1); border: 1px solid var(--os-border-color); border-radius: var(--os-card-radius); box-shadow: var(--os-shadow-lg); font-size: var(--os-text-sm); }
    .mail-settings-card h2 { margin: 0 0 4px; font-size: var(--os-text-md); }
    .mail-settings-card textarea { resize: vertical; font-family: inherit; }
    .mail-signature-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .mail-signature-row select { flex: 1 1 140px; min-inline-size: 0; }
    .mail-blocked-senders { display: flex; flex-direction: column; gap: 6px; max-block-size: 160px; overflow-y: auto; }
    .mail-blocked-address { flex: 1 1 140px; min-inline-size: 0; overflow-wrap: anywhere; align-self: center; }
    .mail-settings-card.mail-rules-card { inline-size: min(620px, 100%); }
    .mail-rule { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 0; border-block-end: 1px solid var(--os-border-color); }
    .mail-rule-text { flex: 1 1 220px; min-inline-size: 0; display: flex; flex-direction: column; overflow-wrap: anywhere; }
    .mail-rule-text span, .mail-rules-done li, .mail-rule-found { font-size: var(--os-text-sm); color: var(--os-text-secondary); }
    .mail-rule-problem { color: var(--os-danger) !important; }
    .mail-rules-done, .mail-rule-found ul { margin: 0; padding-inline-start: 18px; max-block-size: 180px; overflow-y: auto; overflow-wrap: anywhere; }
    .mail-rule-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 8px; }
    .mail-rule-grid label { display: flex; flex-direction: column; gap: 4px; }
    .mail-rule-check { display: flex; align-items: center; gap: 8px; }
    .mail-settings-card.mail-file-card { inline-size: min(820px, 100%); block-size: 100%; }
    .mail-file-head { display: flex; flex-direction: column; gap: 2px; font-size: var(--os-text-sm); color: var(--os-text-secondary); overflow-wrap: anywhere; }
    .mail-file-head b { color: var(--os-text-primary); }
    .mail-file-frame { flex: 1 1 200px; min-block-size: 160px; inline-size: 100%; border: 1px solid var(--os-border-color); border-radius: var(--os-radius-sm); }
    .mail-file-files { display: flex; flex-wrap: wrap; gap: 6px; max-block-size: 120px; overflow-y: auto; }
    .mail-file-files button { max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; }
    .mail-settings-error { color: var(--os-danger); min-block-size: 1.2em; }
    .move-folder-wrapper { position: relative; display: inline-flex; }
    .mail-folder-bar { justify-content: flex-end; padding: 6px 10px 0; }
    .subfolder-row { display: flex; align-items: center; min-inline-size: 0; }
    .subfolder-row .subfolder-item { flex: 1 1 auto; min-inline-size: 0; }
    .remove-folder-btn { opacity: 0; background: none; border: none; color: var(--os-text-secondary); cursor: pointer; padding: 4px 6px; border-radius: var(--os-button-radius); transition: opacity 120ms; }
    .subfolder-row:hover .remove-folder-btn, .remove-folder-btn:focus-visible { opacity: 1; }
    .remove-folder-btn:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
    .move-folder-menu .menu-item:hover, .move-folder-menu .menu-item:focus-visible {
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
      inset-inline-end: 28px;
      bottom: 28px;
      width: 820px;
      max-width: calc(100vw - 56px);
      height: 640px;
      max-height: calc(100vh - 56px);
    }
    .mail-composer-window.fullscreen {
      top: 16px;
      inset-inline-start: 20px;
      inset-inline-end: 20px;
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
      border-inline-start: 3px solid color-mix(in srgb, var(--os-accent) 40%, transparent);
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
    .composer-menu-wrapper { position: relative; display: inline-flex; }
    .move-folder-menu.composer-menu { inset-block: auto calc(100% + 6px); inset-inline: 0 auto; inline-size: min(300px, 80vw); }
    .footer-right .move-folder-menu.composer-menu { inset-inline: auto 0; }
    .move-folder-menu.composer-menu.snooze-menu { inset-block: calc(100% + 4px) auto; inset-inline: auto 0; }
    .composer-menu .menu-item { justify-content: space-between; }
    .composer-menu .menu-row { display: flex; align-items: center; }
    .composer-menu .menu-row .menu-item { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
    .composer-menu .menu-remove { flex: none; padding: 6px 8px; background: none; border: none; border-radius: var(--os-radius-sm); color: var(--os-text-secondary); cursor: pointer; }
    .composer-menu .menu-remove:hover, .composer-menu .menu-remove:focus-visible { background: var(--os-surface-1); color: var(--os-danger); }
    .composer-menu .menu-item span + span { color: var(--os-text-secondary); font-size: var(--os-text-xs); }
    .send-later-own { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 10px; }
    .send-later-own input { flex: 1 1 110px; min-inline-size: 0; padding: 6px 8px; border: 1px solid var(--os-border-color); border-radius: var(--os-radius-sm); background: var(--os-surface-1); color: var(--os-text-primary); font: inherit; }
    .menu-note { margin: 0; padding: 6px 10px; font-size: var(--os-text-xs); color: var(--os-text-secondary); white-space: normal; }
    .outbox-header-banner { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 10px 14px; font-size: var(--os-text-xs); font-weight: 500; background: color-mix(in srgb, var(--os-accent) 10%, transparent); border-block-end: 1px solid color-mix(in srgb, var(--os-accent) 20%, transparent); }
    .mail-item-card.outbox-card { border-inline-start: 3px solid var(--os-warning); cursor: default; }
    .mail-item-card.outbox-card.sending { border-inline-start-color: var(--os-accent); }
    .outbox-reason { margin-block-start: 4px; font-size: var(--os-text-xs); color: var(--os-text-secondary); white-space: normal; }
    .outbox-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-block-start: 8px; }
    .outbox-btn { font-size: var(--os-text-xs); padding: 4px 10px; border-radius: var(--os-button-radius); border: 1px solid color-mix(in srgb, var(--os-text-primary) 20%, transparent); background: transparent; color: var(--os-text-primary); cursor: pointer; transition: background 120ms ease; }
    .outbox-btn:hover { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
    .outbox-btn:active { background: color-mix(in srgb, var(--os-text-primary) 18%, transparent); }
    .outbox-btn.primary { background: var(--os-accent); border-color: transparent; color: var(--os-on-color); }
    .outbox-btn:disabled { opacity: 0.5; cursor: default; }
    .draft-status-pill { font-size: var(--os-text-2xs); color: var(--os-text-secondary); }
    .draft-status-pill.failed { color: var(--os-warning); }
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
      inset-inline-start: 0;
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
    .recipient-pill.invalid { background: color-mix(in srgb, var(--os-danger) 18%, transparent); color: var(--os-danger); text-decoration: underline wavy; }
    .suggestion-item:hover, .suggestion-item.active {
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
      background: color-mix(in srgb, var(--os-surface-0, var(--bs-body-bg)) 94%, transparent);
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

  menuEntries() {
    return [
      {
        label: "File",
        items: [
          { id: "mail.compose.open", label: "New Message", shortcut: "Ctrl+N", action: () => this.composeMailFromHuman() },
          { id: "mail.sync", label: "Sync Inboxes", shortcut: "F5", action: () => this.titlebarCommand("mail.sync.now", {}).catch(() => null) },
          { id: "mail.print", label: "Print…", shortcut: "Ctrl+P", action: () => this.titlebarCommand("mail.conversation.print", {}).catch(() => null) },
          { id: "mail.message.save", label: "Save Mail as File", action: () => this.titlebarCommand("mail.message.save", {}).catch(() => null) },
          { separator: true },
          { label: "Close Window", action: () => window.AppMageWindow?.control("close") }
        ]
      },
      {
        label: "Edit",
        items: [
          { id: "mail.selection.all", label: "Select All", shortcut: "Ctrl+A", action: () => this.store?.selectAllMessages() },
          { id: "mail.selection.clear", label: "Clear Selection", action: () => this.store?.clearSelection() },
          { separator: true },
          { id: "mail.rules", label: "Rules…", action: () => this.titlebarCommand("mail.rules.open", {}).catch(() => null) },
          { id: "mail.rules.fromMail", label: "Make a Rule from This Mail…", action: () => this.titlebarCommand("mail.rules.open", { fromOpenMail: true }).catch(() => null) },
          { id: "mail.settings", label: "Signature and Sending…", action: () => this.titlebarCommand("mail.settings.open", {}).catch(() => null) }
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
    ];
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Mail"));

    this.setMenuModel(this.menuEntries());

    const workspace = this.el("div", "mail-app-workspace");
    this.workspaceHost.appendChild(workspace);

    this.store = new MailStateStore(this.appClient);
    this.folders = new MailFolders(this.store, { prompt: (msg, opts) => this.promptDialog(msg, opts), confirm: (msg, opts) => this.confirmDialog(msg, opts), alert: (msg, opts) => this.alertDialog(msg, opts) });
    this.sidebar = new MailSidebar(this.store, this.folders);
    this.messageList = new MailMessageList(this.store, this.folders);
    this.detailPane = new MailDetailPane(this.store, {
      folders: this.folders,
      print: () => this.titlebarCommand("mail.conversation.print", {}).catch(() => null),
      confirmDialog: (msg, opts) => this.confirmDialog(msg, opts),
      alertDialog: (msg, opts) => this.alertDialog(msg, opts),
      showDialog: (type, msg, opts) => this.showDialog(type, msg, opts)
    });
    this.composerModal = new MailComposerModal(this.store, this.appClient);
    this.store.confirm = (message, options) => this.confirmDialog(message, options);
    this.store.openSettings = () => this.titlebarCommand("mail.settings.open", {}).catch(() => null);
    this.store.prompt = (message, options) => this.promptDialog(message, options);
    this.composerModal.onSaveState = () => this.unsavedWorkChanged();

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
    this.settingsDialog = new MailSettingsDialog(this.store);
    this.settingsDialog.mount(workspace);
    this.rulesDialog = new MailRulesDialog(this.store);
    this.rulesDialog.mount(workspace);
    this.fileView = new MailFileView(this.store, {
      document: ({ bodyHtml, bodyText }) => this.detailPane._buildIframeDoc("file", bodyHtml, bodyText, this.store.getState().themeMode, false),
      guard: (iframe) => this.detailPane._guardFrameLinks(iframe), date: (text) => this.detailPane._formatFullDate(text), size: (bytes) => this.detailPane._formatBytes(bytes)
    });
    this.fileView.mount(workspace);

    this._initResizers(workspace, resizer1, resizer2);

    // Fullscreen No-Accounts Overlay
    this.overlayEl = this.el("div", "mail-no-accounts-fullscreen-overlay");
    this.overlayEl.style.display = "none";
    workspace.appendChild(this.overlayEl);

    this._mailSubscription = this.store.subscribe((state) => {
      this._updateOverlay(state);
      for (const notify of this._mailObservers) notify();
      this.unsavedWorkChanged();
    });

    this._bindGlobalKeybindings();

    // Support deep-linking via app:open-tab socket events or initial URL parameters
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._openMailTab = async (data) => {
        const windowId = new URLSearchParams(window.location.search).get("windowInstanceId");
        if (data?.appId === "org.appmage.Mail" && data.windowInstanceId === windowId) {
          await this.store.opened();
          if (data.mail || data.to || data.tab === "compose") {
            void this.openMailFromLink(data.mail || { to: data.to ? [data.to] : [] });
          } else if (data.filePath) {
            void this.fileView.open(String(data.filePath));
          } else if (data.messageId) {
            // A mail notification clicked (OSNotificationService.activate): open that mail.
            void this.openMessageWhenLoaded(String(data.messageId));
          }
        }
      };
      this._mailSocket = socket;
      socket.on("app:open-tab", this._openMailTab);
    }

    const linked = this.launchIntent.mail || (this.launchIntent.to ? { to: [this.launchIntent.to] } : null);
    const messageParam = this.launchParameter("messageId");

    await this.store.loadInitialData();
    this._mailLoaded = true;
    for (const notify of this._mailObservers) notify();
    if (linked || messageParam) await this.store.opened();
    if (this.launchIntent.file) await this.fileView.open(String(this.launchIntent.file));
    if (linked) {
      await this.openMailFromLink(linked);
    } else if (messageParam) {
      await this.openMessageWhenLoaded(messageParam);
    }
  }

  /**
   * A mail link, Email in Contacts or a search result: opens the composer filled in, and sends nothing.
   * The text can come from a web page (client/core/LinkTargets.js has cleaned it), so only the fields the
   * composer shows are taken, and never an attachment. A draft that is open is saved, never lost.
   */
  async openMailFromLink({ to = [], cc = [], bcc = [], subject = "", body = "", linkId = null } = {}) {
    // A window that just opened gets the same link twice: with its launch ticket and as an event.
    const key = linkId || JSON.stringify([to, cc, bcc, subject, body]);
    if (this._linkOpening === key) return false;
    this._linkOpening = key;
    if (!linkId) setTimeout(() => { if (this._linkOpening === key) this._linkOpening = null; }, 1000);
    for (let tries = 0; !this._mailLoaded && tries < 50; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!this._mailLoaded || this.store?._disposed) return false;
    const people = (list) => list.map((address) => ({ name: String(address), address: String(address), email: String(address) }));
    // A mail that is open is saved as a draft first; when it can't be, it stays and says why.
    return this.store.openComposer({
      accountId: this.store.getState().accounts?.[0]?.accountId || "default",
      to: people(to), cc: people(cc), bcc: people(bcc), subject: String(subject),
      // Plain text: the composer escapes it.
      bodyHtml: "", bodyText: String(body), attachments: []
    });
  }

  /** Opens one mail by id once the first load is done (a notification click can arrive before it). */
  async openMessageWhenLoaded(messageId) {
    for (let tries = 0; !this._mailLoaded && tries < 50; tries += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!this._mailLoaded || this.store?._disposed) return false;
    return this.store.openMessage(messageId);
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
      // From right to left the first pane is on the right, so pulling to the left makes it wider.
      const deltaX = (e.clientX - startX) * (getComputedStyle(workspace).direction === "rtl" ? -1 : 1);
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

    if (state.waiting) {
      const { title, lines } = waitingToOpenText(state.waiting, (key, values) => this.t(key, values));
      this.overlayEl.style.display = "flex";
      this.overlayEl.innerHTML = `
        <div class="mail-no-accounts-modal-card" role="status">
          <h2 class="mail-no-acc-title">${escapeHtml(title)}</h2>
          ${lines.map((line) => `<p class="mail-no-acc-desc">${escapeHtml(line)}</p>`).join("")}
        </div>
      `;
    } else if (!hasAccounts && !state.isLoading) {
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
              <div class="chip-dot imap"></div>
              <span data-i18n="Custom IMAP / SMTP">Custom IMAP / SMTP</span>
            </div>
          </div>
          ${Object.values(state.notYet || {}).map((text) => `<p class="mail-no-acc-desc">${escapeHtml(globalThis.translationManager?.t(text) ?? text)}</p>`).join("")}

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

  /** A dialog or the notice covers everything the menu's keys act on; a mail that is being written keeps them while typing. */
  menuKeysPaused(event) {
    const state = this.store?.getState() || {};
    return Boolean(this.settingsDialog?.isOpen || this.rulesDialog?.isOpen || this.fileView?.isOpen || state.waiting || (state.composer?.isOpen && textFieldOf(event)));
  }

  _bindGlobalKeybindings() {
    this._mailKeydown = (e) => {
      if (this.settingsDialog?.isOpen || this.rulesDialog?.isOpen || this.fileView?.isOpen) return;
      if (this.store?.getState().waiting) return; // the notice covers everything these keys act on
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

      if (e.key === "F5") { e.preventDefault(); this.store?.syncNow(); return; }
      if (isInput) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "[") { e.preventDefault(); this.sidebar?.setCollapsed(!this.sidebar.isCollapsed); return; }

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
        if (!(e.key === "n" || e.key === "r" || e.key === "p")) return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key === "n") {
        e.preventDefault();
        this.composeMailFromHuman();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "p") {
        e.preventDefault();
        this.titlebarCommand("mail.conversation.print", {}).catch(() => null);
      } else if (e.key === "p") {
        return;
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
      } else if (e.key === "!") {
        if (state.selectedMessageId || state.selectedMessageIds?.size) {
          e.preventDefault();
          this.store?.spamMessages();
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

  // Closing waits until the open draft is stored (the shared close guard); only when it can't be is the person asked.
  unsavedWork() {
    if (!this.composerModal?.hasUnstored()) return [];
    return [{ id: "draft", title: this.store.getState().composer?.draft?.subject || this.t("New Message") }];
  }
  async settleUnsavedWork() { await this.composerModal.saveForLeaving(); }
  async saveUnsavedWork() { return this.composerModal.saveForLeaving(); }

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
    this.settingsDialog?.destroy();
    this.fileView?.destroy();
    this.rulesDialog?.destroy();
    this.store?.destroy();
    super.destroy();
  }
}
