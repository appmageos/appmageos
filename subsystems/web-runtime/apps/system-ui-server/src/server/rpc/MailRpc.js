import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class MailRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Mail"];

  async service() {
    return this.appServer.getService("UnifiedMailService");
  }

  @rpcMethod({ private: "none", risk: "read", permission: "mail.read",
    description: "Get unified inbox summaries, virtual metrics, and per-account status",
    schema: z.object({}).optional()
  })
  async getInboxes() {
    const s = await this.service();
    return s.getInboxes();
  }

  @rpcMethod({ risk: "read", paths: { virtualFolder: "none" }, permission: "mail.read",
    description: "Your emails, newest first, across every account (or one accountId/folderId): each one's sender, subject, date and a preview. limit 1 is the latest email; search finds words in them. It reads the mail that is already here; MailRpc.syncNow fetches new mail from the servers.",
    intents: ["what is my latest email about", "list my emails", "read my newest email", "do I have new mail", "who emailed me", "find the email about", "check my inbox", "summarize the email from", "the email from", "did I get an email from"],
    schema: z.object({
      accountId: z.string().optional(),
      folderId: z.string().optional(),
      virtualFolder: z.string().optional(),
      search: z.string().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      sort: z.string().optional(),
      isUnread: z.boolean().optional(),
      isStarred: z.boolean().optional(),
      hasAttachment: z.boolean().optional()
    }).optional()
  })
  async getMessages(query = {}) {
    const s = await this.service();
    return s.getMessages(query);
  }

  @rpcMethod({ risk: "read", paths: { virtualFolder: "none" }, permission: "mail.read",
    description: "Search every email, also older ones that are only on the mail server: words, \"exact words\", -without, from:, to:, cc:, subject:, has:attachment, filename:, larger:5M, smaller:, is:unread, is:read, is:starred, after:2026-01-31, before:, in: (inbox, sent, drafts, archive, trash, spam, snoozed, all, anywhere, or a folder by name), label:; a minus before any of them for not. Returns { messages, complete, more, problems }; complete false means a mail server could not be asked, so say that there may be more.",
    intents: ["search my mail for", "find an old email", "find the email with the invoice"],
    schema: z.object({
      search: z.string().min(1).max(500),
      accountId: z.string().optional(),
      folderId: z.string().optional(),
      virtualFolder: z.string().optional(),
      limit: z.number().int().positive().max(200).optional(),
      isUnread: z.boolean().optional(),
      isStarred: z.boolean().optional(),
      hasAttachment: z.boolean().optional()
    })
  })
  async searchMail(input) {
    const s = await this.service();
    return s.searchMail(input);
  }

  @rpcMethod({ paths: { virtualFolder: "none" }, permission: "mail.read", risk: "local-write", evidence: "result",
    description: "Load older email of a folder (inbox, sent, archive, trash, spam, starred, unread, or a folderId from getInboxes) from the mail server. Returns { added, done, problems }; done means there is none older. Then read it with getMessages.",
    schema: z.object({ virtualFolder: z.string().optional(), folderId: z.string().optional(), accountId: z.string().optional() }).optional()
  })
  async loadOlder(input) {
    const s = await this.service();
    return s.loadOlder(input || {});
  }

  @rpcMethod({ risk: "read", permission: "mail.read",
    description: "One email in full (its body), by messageId from getMessages",
    intents: ["read that email to me", "what does the email say"],
    schema: z.object({
      messageId: z.string()
    })
  })
  async getMessage({ messageId }) {
    const s = await this.service();
    return s.getMessage(messageId);
  }

  @rpcMethod({ risk: "read", permission: "mail.read",
    description: "The mails of a conversation, oldest first, without those in Trash; inTrash gives only those in Trash.",
    schema: z.object({
      threadId: z.string(),
      inTrash: z.boolean().optional()
    })
  })
  async getThread({ threadId, inTrash }) {
    const s = await this.service();
    return inTrash === true ? s.getTrashedThread(threadId) : s.getThread(threadId);
  }

  @rpcMethod({ destinations: { to: "none", cc: "none", bcc: "none", attachments: "fetch" }, paths: { "to[]": "none", "cc[]": "none", "bcc[]": "none", "attachments[].path": "read" }, permission: "mail.send",
    description: "Send an email, or with sendAt (ISO time with its zone, within a year) later: it waits in the Outbox, and this computer has to be on then, with the person signed in; say so. success: true means the mail server took it. queued: true means it did not go yet and waits in the Outbox, with the reason. draftId sends a saved draft: give its people, subject and text as they are to go, and its attachments when it has files (from getMessage; [] leaves them out); the mail it answers goes along by itself. The same draft is never sent twice. repeated: true means this very mail is still being sent, waits in the Outbox or went in the last two minutes, and was not sent again. When accountId is no longer connected (ACCOUNT_REMOVED) nothing is sent and the mail is kept in Drafts: ask the person which account to use, never choose one.",
    schema: z.object({
      draftId: z.string().optional(),
      revision: z.number().int().optional(),
      accountId: z.string(),
      to: z.array(z.any()),
      subject: z.string(),
      bodyText: z.string().optional(),
      bodyHtml: z.string().optional(),
      cc: z.array(z.any()).optional(),
      bcc: z.array(z.any()).optional(),
      attachments: z.array(z.any()).optional(),
      inReplyTo: z.string().optional(),
      references: z.string().optional(),
      threadId: z.string().optional(),
      sendAt: z.string().max(40).optional(),
      undo: z.boolean().optional()
    }).passthrough()
  })
  async sendMail(draft) {
    const s = await this.service();
    return s.sendMail(draft);
  }

  @rpcMethod({ destinations: { subject: "none", bodyText: "none", to: "none", cc: "none", bcc: "none", attachments: "fetch" }, paths: { "to[]": "none", "cc[]": "none", "bcc[]": "none", "attachments[].path": "read" }, permission: "mail.write",
    intents: ["write an email", "draft an email", "send an email", "answer the email", "start a new mail"],
    description: "Save a draft email (a new one, or an existing one by draftId): recipients, subject, text and files (attachments: [{path}] from the home folder). It appears in Drafts and is never sent. Returns its id and revision.",
    schema: z.object({
      draftId: z.string().optional(),
      revision: z.number().int().optional(),
      accountId: z.string(),
      to: z.array(z.any()).optional(),
      subject: z.string().optional(),
      bodyText: z.string().optional(),
      bodyHtml: z.string().optional(),
      cc: z.array(z.any()).optional(),
      bcc: z.array(z.any()).optional(),
      attachments: z.array(z.any()).optional(),
      inReplyTo: z.string().optional(),
      references: z.string().optional(),
      threadId: z.string().optional()
    }).passthrough()
  })
  async saveDraft(draft) {
    const s = await this.service();
    return s.saveDraft(draft);
  }

  @rpcMethod({ paths: { filename: "none" }, permission: "mail.write", agent: false, risk: "local-write",
    description: "Start storing a file the person attached in the composer. Returns its attachment id and an uploadId; send the content with appendAttachment, then finishAttachment.",
    schema: z.object({ sizeBytes: z.number().int().nonnegative(), filename: z.string().max(1024).optional() })
  })
  async beginAttachment({ sizeBytes, filename }) {
    const s = await this.service();
    return s.beginAttachment({ sizeBytes, filename });
  }

  @rpcMethod({ permission: "mail.write", agent: false, risk: "local-write",
    description: "The next piece of a file being attached (index 0, 1, 2, ... in order; base64 with its SHA-256).",
    schema: z.object({
      uploadId: z.string().uuid(),
      index: z.number().int().nonnegative(),
      contentBase64: z.string().min(1).max(6 * 1024 * 1024),
      chunkSha256: z.string().regex(/^sha256:[a-f0-9]{64}$/u)
    })
  })
  async appendAttachment(piece) {
    const s = await this.service();
    return s.appendAttachment(piece);
  }

  @rpcMethod({ permission: "mail.write", agent: false, risk: "local-write",
    description: "Finish storing a file being attached. Its id goes into the draft's attachments.",
    schema: z.object({ uploadId: z.string().uuid(), sizeBytes: z.number().int().positive() })
  })
  async finishAttachment(input) {
    const s = await this.service();
    return s.finishAttachment(input);
  }

  @rpcMethod({ risk: "read", permission: "mail.read", agent: false,
    description: "Read a file of a mail, piece by piece from offset: { sizeBytes, offset, contentBase64 }, or { pending: true } while it still arrives from the mail server (ask again). index is its place in the mail's attachments.",
    schema: z.object({ messageId: z.string(), index: z.number().int().nonnegative(), offset: z.number().int().nonnegative().optional() })
  })
  async readAttachment(input) {
    const s = await this.service();
    return s.readAttachment(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", evidence: "result",
    description: "Save a whole email as a file (.eml) in the Downloads folder, with its files. Returns { path, name }, or { pending: true } while it still arrives: ask again.",
    intents: ["save this email as a file", "export this email"],
    schema: z.object({ messageId: z.string() })
  })
  async saveMail(input) {
    const s = await this.service();
    return s.saveMail(input);
  }

  @rpcMethod({ risk: "read", paths: { path: "read" }, permission: "mail.read",
    description: "Read an email kept as a file (.eml): who, subject, date, text and the names of its files. It is not added to an account.",
    intents: ["read this eml file"],
    schema: z.object({ path: z.string().min(1).max(4096) })
  })
  async readMailFile(input) {
    const s = await this.service();
    return s.readMailFile(input);
  }

  @rpcMethod({ paths: { path: "read" }, permission: "mail.write", risk: "local-write", evidence: "result",
    description: "Save a file of an email that is kept as a file (.eml) to the Downloads folder (index: its place in readMailFile's attachments, from 0). Returns { path, name }",
    schema: z.object({ path: z.string().min(1).max(4096), index: z.number().int().nonnegative() })
  })
  async saveMailFileAttachment(input) {
    const s = await this.service();
    return s.saveMailFileAttachment(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", evidence: "result",
    description: "Save a file of an email to the Downloads folder (index: its place in the email's attachments, from 0). Returns { path, name }, or { pending: true } while it still arrives: ask again.",
    intents: ["save the attachment", "download the file from that email"],
    schema: z.object({ messageId: z.string(), index: z.number().int().nonnegative() })
  })
  async saveAttachment(input) {
    const s = await this.service();
    return s.saveAttachment(input);
  }

  @rpcMethod({ permission: "mail.write", evidence: "result",
    description: "Update read, starred, or archive flags on a message",
    schema: z.object({
      messageId: z.string(),
      flags: z.record(z.boolean())
    })
  })
  async setFlags({ messageId, flags }) {
    const s = await this.service();
    return s.setFlags(messageId, flags);
  }

  @rpcMethod({ permission: "mail.write", evidence: "result",
    description: "Batch update flags on multiple messages, on the provider first. includeThread acts on their whole conversations. Returns updated ids, waiting ids (the server is told later), failed [{id, subject, error}] and localOnly ids (changed on this device only).",
    schema: z.object({
      messageIds: z.array(z.string()),
      flags: z.record(z.boolean()),
      includeThread: z.boolean().optional()
    })
  })
  async batchSetFlags({ messageIds, flags, includeThread }) {
    const s = await this.service();
    return s.batchSetFlags(messageIds, flags, { includeThread: includeThread === true });
  }

  @rpcMethod({ permission: "mail.write",
    intents: ["delete the email"],
    description: "Move a mail to Trash, on the mail server too. permanent deletes it for good instead, there and here; without a connection that is refused and it is in Trash.",
    schema: z.object({
      messageId: z.string(),
      permanent: z.boolean().optional()
    })
  })
  async deleteMessage({ messageId, permanent }) {
    const s = await this.service();
    return s.deleteMessage(messageId, permanent);
  }

  @rpcMethod({ permission: "mail.write",
    description: "Move a whole conversation to Trash, on the mail server too. permanent deletes what of it is in Trash for good, there and here, of messageIds only those (their ids: getThread with inTrash), else those the question before it counted; when nothing of it is in Trash it moves to Trash instead (permanent: false). failed names what was not deleted.",
    schema: z.object({
      threadId: z.string(),
      messageIds: z.array(z.string()).optional(),
      permanent: z.boolean().optional()
    })
  })
  async deleteThread({ threadId, permanent, messageIds }) {
    const s = await this.service();
    return s.deleteThread(threadId, permanent, messageIds || null);
  }

  @rpcMethod({ permission: "mail.write",
    description: "Batch trash multiple messages (on the provider first), or with permanent delete them for good, there and here. includeThread acts on their whole conversations, with permanent only on what of them is in Trash, as counted in the question before it. Returns deleted ids, waiting ids (the server is told later), failed [{id, subject, error}] and localOnly ids.",
    schema: z.object({
      messageIds: z.array(z.string()),
      permanent: z.boolean().optional(),
      includeThread: z.boolean().optional()
    })
  })
  async batchDeleteMessages({ messageIds, permanent, includeThread }) {
    const s = await this.service();
    return s.batchDeleteMessages(messageIds, permanent, { includeThread: includeThread === true });
  }

  @rpcMethod({ permission: "mail.write",
    description: "Move messages to inbox, archive, trash, spam (report as spam) or a folder of their account (its id from getInboxes), on the provider first (archive removes them from the provider's inbox). includeThread moves their whole conversations. Returns moved ids, waiting ids (the server is told later), failed [{id, subject, error}] and localOnly ids (moved on this device only).",
    schema: z.object({
      messageIds: z.array(z.string()),
      targetFolderId: z.string(),
      includeThread: z.boolean().optional()
    })
  })
  async moveMessages({ messageIds, targetFolderId, includeThread }) {
    const s = await this.service();
    return s.moveMessages(messageIds, targetFolderId, { includeThread: includeThread === true });
  }

  @rpcMethod({ permission: "mail.write",
    description: "Restore messages from trash back to the inbox, on the provider first. includeThread restores their whole conversations. Returns moved ids, waiting ids (the server is told later), failed [{id, subject, error}] and localOnly ids.",
    schema: z.object({
      messageIds: z.array(z.string()),
      includeThread: z.boolean().optional()
    })
  })
  async restoreMessages({ messageIds, includeThread }) {
    const s = await this.service();
    return s.restoreMessages(messageIds, { includeThread: includeThread === true });
  }

  @rpcMethod({ paths: { parentPath: "none" }, permission: "mail.write",
    description: "Create a folder in an email account (a label in Gmail), on the mail server. \"Work/Clients\" is one inside another. Returns it with its id.",
    intents: ["make a mail folder", "create a label for these emails"],
    schema: z.object({
      accountId: z.string(),
      name: z.string(),
      parentPath: z.string().optional()
    })
  })
  async createFolder({ accountId, name, parentPath }) {
    const s = await this.service();
    return s.createFolder(accountId, name, parentPath);
  }

  @rpcMethod({ permission: "mail.write", check: "MailRpc.getInboxes",
    description: "Delete a folder of an email account, on the mail server: a Gmail label at once (its emails stay), any other folder only when it is empty.",
    schema: z.object({
      folderId: z.string()
    })
  })
  async deleteFolder({ folderId }) {
    const s = await this.service();
    return s.deleteFolder(folderId);
  }

  @rpcMethod({ destinations: { address: "fetch" }, permission: "mail.send", risk: "outward", evidence: "result",
    description: "Leave the mailing list of an email. address must be the one in that email's unsubscribe.address (getMessage); show it to the person first. way web: the list is asked there; mail: an email goes to it; page: nothing was sent, the person has to finish on the page in open.",
    intents: ["unsubscribe from this newsletter", "stop these emails", "leave this mailing list"],
    schema: z.object({ messageId: z.string(), address: z.string().min(3).max(2000) })
  })
  async unsubscribe(input) {
    const s = await this.service();
    return s.unsubscribe(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "destructive", evidence: "result",
    description: "Delete for good every email in Trash or in Spam, of one accountId or all accounts, also on the mail server. It can't be undone. Returns { deleted, problems }.",
    intents: ["empty the trash", "delete all spam"],
    schema: z.object({ folder: z.enum(["trash", "spam"]), accountId: z.string().optional() })
  })
  async emptyFolder(input) {
    const s = await this.service();
    return s.emptyFolder(input);
  }

  @rpcMethod({ private: "mail", risk: "read", permission: "mail.read", description: "The signature of each email account (signatures, by accountId; moreSignatures: others the person can choose, as { name, text }), the blocked senders (blocked), and the seconds a mail sent from the Mail window can be undone (undoSeconds, 0 is off)" })
  async getMailSettings() {
    const s = await this.service();
    return s.getSettings();
  }

  @rpcMethod({ destinations: { signature: "none", "moreSignatures[].text": "none", "moreSignatures[].name": "none" }, permission: "mail.write", risk: "local-write", check: "MailRpc.getMailSettings",
    description: "Set the signature of an email account (plain text, several lines; empty removes it; needs accountId), its other signatures (moreSignatures, the whole list), or how long Send can be undone (undoSeconds: 0, 5, 10 or 30)",
    intents: ["set my email signature", "change my signature", "turn off undo send"],
    schema: z.object({ accountId: z.string().optional(), signature: z.string().max(4000).optional(), moreSignatures: z.array(z.object({ name: z.string().min(1).max(100), text: z.string().max(4000) })).max(20).optional(), undoSeconds: z.union([z.literal(0), z.literal(5), z.literal(10), z.literal(30)]).optional() })
  })
  async setMailSettings(input) {
    const s = await this.service();
    return s.setSettings(input);
  }

  @rpcMethod({ destinations: { address: "none" }, permission: "mail.write", risk: "local-write", check: "MailRpc.getMailSettings",
    description: "Block a sender: new mails from this exact address go to Spam when this computer checks for mail. alsoHere: true moves the ones in the inbox now, too. MailRpc.unblockSender undoes it; mails already in Spam stay there.",
    intents: ["block this sender", "I don't want mails from this address"],
    schema: z.object({ address: z.string().min(3).max(320), alsoHere: z.boolean().optional() })
  })
  async blockSender(input) {
    const s = await this.service();
    return s.blockSender(input);
  }

  @rpcMethod({ destinations: { address: "none" }, permission: "mail.write", risk: "local-write", check: "MailRpc.getMailSettings", description: "Let mails from a blocked sender into the inbox again", intents: ["unblock this sender"], schema: z.object({ address: z.string().min(3).max(320) }) })
  async unblockSender(input) {
    const s = await this.service();
    return s.unblockSender(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", evidence: "result",
    description: "Snooze emails: their conversations leave the inbox and come back at until (ISO time with its zone, within a year) with a notice. Without until they come back now. It is only so on this computer: other mail programs still show them in the inbox.",
    intents: ["snooze this email until tomorrow", "remind me of this email on Monday"],
    schema: z.object({ messageIds: z.array(z.string()).min(1).max(200), until: z.string().max(40).nullable().optional() })
  })
  async snoozeMails(input) {
    const s = await this.service();
    return s.snoozeMails(input);
  }

  @rpcMethod({ risk: "read", permission: "mail.read", description: "The person's mail rules (rules) and the last things they did, newest first (done: at, rule, subject, from, did, to, failed)", intents: ["which mail rules do I have", "why did this mail move"] })
  async getRules() {
    const s = await this.service();
    return s.getRules();
  }

  @rpcMethod({ risk: "read", destinations: { "match.from": "none", "match.to": "none" }, permission: "mail.read",
    description: "Which mails in the inbox a mail rule would be for ({ count, more, messages }); changes nothing. Show it to the person before saveRule. match: from, to, subject, words (as in searchMail), files; all of them must fit. folderId: the folder it would move to.",
    schema: z.object({ match: z.object({ from: z.string().max(300).optional(), to: z.string().max(300).optional(), subject: z.string().max(300).optional(), words: z.string().max(500).optional(), files: z.boolean().optional() }), folderId: z.string().max(200).optional() })
  })
  async previewRule(input) {
    const s = await this.service();
    return s.previewRule(input);
  }

  @rpcMethod({ destinations: { "match.from": "none", "match.to": "none", name: "none" }, permission: "mail.write", risk: "local-write", evidence: "result", check: "MailRpc.getRules",
    description: "Make a mail rule, or change the one with this id. It is used on this computer for new mails in the inbox that fit match (see previewRule): move (archive, or the id of one of the person's own folders from getInboxes), read: true marks them read, star: true stars them. A rule can't delete or send mail. on: false keeps it unused. useNow: true also uses it on what is in the inbox now, only when the person asked for that. Preview first and tell the person how many mails fit.",
    intents: ["make a mail rule", "always move mails from this sender to a folder", "sort my mail automatically"],
    schema: z.object({ id: z.string().max(100).optional(), name: z.string().max(100).optional(), on: z.boolean().optional(), match: z.object({ from: z.string().max(300).optional(), to: z.string().max(300).optional(), subject: z.string().max(300).optional(), words: z.string().max(500).optional(), files: z.boolean().optional() }), move: z.string().max(200).nullable().optional(), read: z.boolean().optional(), star: z.boolean().optional(), useNow: z.boolean().optional() })
  })
  async saveRule(input) {
    const s = await this.service();
    return s.saveRule(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", check: "MailRpc.getRules", description: "Delete a mail rule by its id; mails it moved stay where they are", schema: z.object({ id: z.string().min(1).max(100) }) })
  async deleteRule(input) {
    const s = await this.service();
    return s.deleteRule(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", check: "MailRpc.getRules",
    description: "Undo one thing a mail rule did (id from getRules().done): the mail is in the inbox again, unread and without its star, as far as the rule changed that. The rule stays; a label it gave stays too.",
    intents: ["put back the mail the rule moved"],
    schema: z.object({ id: z.number().int().positive() })
  })
  async undoRule(input) {
    const s = await this.service();
    return s.undoRule(input);
  }

  @rpcMethod({ risk: "read", permission: "mail.read", description: "The texts the person keeps for later mails (templates): id, name, subject and bodyHtml of each", intents: ["use my template", "which email templates do I have"] })
  async getTemplates() {
    const s = await this.service();
    return s.getTemplates();
  }

  @rpcMethod({ destinations: { name: "none", subject: "none", bodyText: "none", bodyHtml: "none" }, permission: "mail.write", risk: "local-write", check: "MailRpc.getTemplates",
    description: "Keep a text for later mails under a name (bodyText: plain text), or replace the one with this id",
    intents: ["save this as an email template"],
    schema: z.object({ id: z.string().max(100).optional(), name: z.string().min(1).max(100), subject: z.string().max(500).optional(), bodyText: z.string().max(200000).optional(), bodyHtml: z.string().max(200000).optional() })
  })
  async saveTemplate(input) {
    const s = await this.service();
    return s.saveTemplate(input);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write", check: "MailRpc.getTemplates", description: "Delete one of the texts the person keeps for later mails (a template), by its id from MailRpc.getTemplates", intents: ["delete my mail text", "delete my email template"], schema: z.object({ id: z.string().min(1).max(100) }) })
  async deleteTemplate(input) {
    const s = await this.service();
    return s.deleteTemplate(input);
  }

  @rpcMethod({ permission: "mail.write",
    description: "Check for new mail now, for one account or all. Returns success, and per account the problem ({ code, text }) when it could not be checked.",
    intents: ["check for new mail", "get my new mails now", "fetch my mail"],
    schema: z.object({
      accountId: z.string().optional()
    }).optional()
  })
  async syncNow(payload = {}) {
    const s = await this.service();
    return s.syncNow(payload?.accountId || null);
  }

  @rpcMethod({ risk: "read", permission: "mail.read",
    description: "The emails that are not sent yet: each one's draft, status (waiting = goes by itself at its time or when it can, failed = needs a correction, uncertain = may have arrived, sending) and the reason.",
    schema: z.object({}).optional()
  })
  async getOutbox() {
    const s = await this.service();
    return s.getOutboxMessages();
  }

  @rpcMethod({ permission: "mail.send",
    description: "Cancel an email in the Outbox: it is not sent any more and goes to Trash. Refused while it is being sent.",
    schema: z.object({ id: z.string().min(1).max(200) })
  })
  async discardOutbox({ id }) {
    const s = await this.service();
    return s.discardOutboxMessage(id);
  }

  @rpcMethod({ permission: "mail.send", risk: "outward",
    description: "Send the emails in the Outbox now: one by id, or without an id every one that did not go (then the list comes back). One with status uncertain may have arrived already: it goes only by id with sendAgain: true, after the person said so.",
    schema: z.object({ id: z.string().min(1).max(200).optional(), sendAgain: z.boolean().optional() }).optional()
  })
  async retryOutbox(input = {}) {
    const s = await this.service();
    return s.retryOutbox(input || {});
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write",
    description: "Take an email out of the Outbox back to Drafts, to correct it; returns its draftId. It is not sent until someone sends that draft. Refused while it is being sent.",
    schema: z.object({ id: z.string().min(1).max(200) })
  })
  async editOutbox({ id }) {
    const s = await this.service();
    return s.editOutboxMessage(id);
  }

  @rpcMethod({ permission: "mail.write", risk: "local-write",
    description: "Say that an Outbox email with status uncertain did arrive: it moves to Sent and is not sent again. Only when the person knows it.",
    schema: z.object({ id: z.string().min(1).max(200) })
  })
  async markOutboxSent({ id }) {
    const s = await this.service();
    return s.markOutboxSent(id);
  }
}
