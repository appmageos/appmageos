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
    description: "Your emails, newest first, across every account (or one accountId/folderId): each one's sender, subject, date and a preview. limit 1 is the latest email; search finds words in them.",
    intents: ["what is my latest email about", "read my newest email", "do I have new mail", "who emailed me", "find the email about", "check my inbox", "summarize the email from", "the email from", "did I get an email from"],
    schema: z.object({
      accountId: z.string().optional(),
      folderId: z.string().optional(),
      virtualFolder: z.string().optional(),
      search: z.string().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      sort: z.string().optional()
    }).optional()
  })
  async getMessages(query = {}) {
    const s = await this.service();
    return s.getMessages(query);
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
    description: "Get conversation thread messages ordered chronologically",
    schema: z.object({
      threadId: z.string()
    })
  })
  async getThread({ threadId }) {
    const s = await this.service();
    return s.getThread(threadId);
  }

  @rpcMethod({ destinations: { to: "none", cc: "none", bcc: "none", attachments: "fetch" }, paths: { "to[]": "none", "cc[]": "none", "bcc[]": "none", "attachments[].path": "read" }, permission: "mail.send",
    description: "Send or queue an outgoing email message. When accountId is no longer connected (ACCOUNT_REMOVED) nothing is sent and the mail is kept in Drafts: ask the person which account to use, never choose one.",
    schema: z.object({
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
      threadId: z.string().optional()
    }).passthrough()
  })
  async sendMail(draft) {
    const s = await this.service();
    return s.sendMail(draft);
  }

  @rpcMethod({ destinations: { subject: "none", bodyText: "none", to: "none", cc: "none", bcc: "none", attachments: "fetch" }, paths: { "to[]": "none", "cc[]": "none", "bcc[]": "none", "attachments[].path": "read" }, permission: "mail.write",
    description: "Save or auto-save a draft email",
    schema: z.object({
      draftId: z.string().optional(),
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
    description: "Batch update flags on multiple messages, on the provider first. includeThread acts on their whole conversations. Returns updated ids, failed [{id, subject, error}] and localOnly ids (changed on this device only).",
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
    description: "Delete or move message to trash",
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
    description: "Delete or move an entire conversation thread to trash",
    schema: z.object({
      threadId: z.string(),
      permanent: z.boolean().optional()
    })
  })
  async deleteThread({ threadId, permanent }) {
    const s = await this.service();
    return s.deleteThread(threadId, permanent);
  }

  @rpcMethod({ permission: "mail.write",
    description: "Batch trash multiple messages (on the provider first), or remove them from this device with permanent. includeThread acts on their whole conversations. Returns deleted ids, failed [{id, subject, error}] and localOnly ids.",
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
    description: "Move messages to inbox, archive, trash or a local folder, on the provider first (archive removes them from the provider's inbox). includeThread moves their whole conversations. Returns moved ids, failed [{id, subject, error}] and localOnly ids (moved on this device only).",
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
    description: "Restore messages from trash back to the inbox, on the provider first. includeThread restores their whole conversations. Returns moved ids, failed [{id, subject, error}] and localOnly ids.",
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
    description: "Create a new custom folder or label",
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
    description: "Delete a custom folder or label",
    schema: z.object({
      folderId: z.string()
    })
  })
  async deleteFolder({ folderId }) {
    const s = await this.service();
    return s.deleteFolder(folderId);
  }

  @rpcMethod({ permission: "mail.write",
    description: "Trigger immediate synchronization for a specific account or all accounts",
    schema: z.object({
      accountId: z.string().optional()
    }).optional()
  })
  async syncNow(payload = {}) {
    const s = await this.service();
    if (payload.accountId) {
      return s.syncAccount(payload.accountId);
    }
    const result = await s.syncAllAccounts();
    return result?.offline ? result : { success: true };
  }

  @rpcMethod({ risk: "read", permission: "mail.read",
    description: "Get queued and failed outbox messages",
    schema: z.object({}).optional()
  })
  async getOutbox() {
    const s = await this.service();
    return s.getOutboxMessages();
  }

  @rpcMethod({ permission: "mail.send",
    description: "Cancel a queued email that has not been sent yet (removes it from the outbox; it is not retried)",
    schema: z.object({ id: z.string().min(1).max(200) })
  })
  async discardOutbox({ id }) {
    const s = await this.service();
    return s.discardOutboxMessage(id);
  }

  @rpcMethod({ risk: "outward", permission: "mail.send",
    description: "Retry sending all queued outbox messages",
    schema: z.object({}).optional()
  })
  async retryOutbox() {
    const s = await this.service();
    return s.retryOutbox();
  }
}
