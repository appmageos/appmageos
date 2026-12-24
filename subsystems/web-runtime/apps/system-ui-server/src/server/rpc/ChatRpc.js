import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class ChatRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Chat"];

  async service() {
    return this.appServer.getService("UnifiedChatService");
  }

  @rpcMethod({ private: "none", risk: "read", permission: "messages.read",
    description: "List configured chat sources and online account channels",
    schema: z.object({}).optional()
  })
  async getSources() {
    const s = await this.service();
    return s.getSources();
  }

  @rpcMethod({ permission: "messages.write",
    description: "Prioritize resolving a conversation's pending message content (e.g. WhatsApp history-sync stubs) ahead of the rest of the backlog -- fired when a conversation is opened or scrolled into view",
    schema: z.object({ conversationId: z.string() })
  })
  async requestConversationBackfill({ conversationId }) {
    const s = await this.service();
    return s.requestConversationBackfill(conversationId);
  }

  @rpcMethod({ permission: "messages.write", agent: false,
    description: "Ask the provider (e.g. WhatsApp) for real history older than what's synced locally -- fired when the local 'load older' query comes back empty/exhausted but more may genuinely exist upstream",
    schema: z.object({
      conversationId: z.string(),
      oldestProviderMessageId: z.string(),
      oldestSentAt: z.string().optional()
    })
  })
  async requestOlderHistory({ conversationId, oldestProviderMessageId, oldestSentAt }) {
    const s = await this.service();
    return s.requestOlderHistory(conversationId, oldestProviderMessageId, oldestSentAt);
  }

  @rpcMethod({ permission: "messages.write", agent: false,
    description: "One-time, non-destructive repair of a source's conversation metadata (real last-activity time, real display names) using already-synced local + live bridge data -- corrects state left over from bugs already fixed, without purging or re-syncing anything",
    schema: z.object({ sourceId: z.string() })
  })
  async repairConversationMetadata({ sourceId }) {
    const s = await this.service();
    return s.repairConversationMetadata(sourceId);
  }

  @rpcMethod({ permission: "messages.write", agent: false,
    description: "Ask WhatsApp for a fresh history-sync notification (reconnect with sync counters reset) without purging or waiting on anything -- strictly additive, safe to call repeatedly, unlike resyncSourceFromStart",
    schema: z.object({ sourceId: z.string() })
  })
  async requestFreshHistorySync({ sourceId }) {
    const s = await this.service();
    return s.requestFreshHistorySync(sourceId);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Clear one provider's local canonical Chat cache and request a full replay without deleting remote data or credentials",
    schema: z.object({ sourceId: z.string() })
  })
  async resyncSourceFromStart({ sourceId }) {
    const s = await this.service();
    return s.resyncSourceFromStart(sourceId);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "List conversations with multi-dimensional filtering, searching, and provider routing",
    schema: z.object({
      isArchived: z.boolean().nullish(),
      sourceId: z.string().nullish(),
      providerType: z.string().nullish(),
      contactId: z.string().nullish(),
      unreadOnly: z.boolean().nullish(),
      readOnly: z.boolean().nullish(),
      isPinned: z.boolean().nullish(),
      isBlocked: z.boolean().nullish(),
      isMuted: z.boolean().nullish(),
      kind: z.string().nullish(),
      sortOrder: z.string().nullish(),
      limit: z.number().nullish(),
      offset: z.number().nullish()
    }).optional()
  })
  async getConversations(query = {}) {
    const s = await this.service();
    return s.getConversations(query);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "Get specific conversation details",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async getConversation({ conversationId }) {
    const s = await this.service();
    return s.getConversation(conversationId);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "Get message stream for a specific conversation with optional pagination",
    schema: z.object({
      conversationId: z.string(),
      limit: z.number().optional(),
      beforeTimestamp: z.string().optional(),
      threadRootMessageId: z.string().optional()
    })
  })
  async getMessages(payload) {
    const s = await this.service();
    return s.getMessages(payload.conversationId, payload);
  }

  @rpcMethod({ destinations: { media: "fetch" }, paths: { "media[].filePath": "read", "media[].path": "read" }, permission: "messages.send",
    description: "Send a chat message across provider bridges (WhatsApp, Signal, Telegram, Teams)",
    schema: z.object({
      conversationId: z.string(),
      text: z.string().nullish(),
      media: z.array(z.any()).nullish(),
      replyToId: z.string().nullish(),
      threadRootMessageId: z.string().nullish()
    })
  })
  async sendMessage(payload) {
    const s = await this.service();
    return s.sendMessage(payload);
  }

  @rpcMethod({ permission: "messages.write", evidence: "result",
    risk: "local-write",
    description: "Fetch the media bytes for one message whose attachment is still metadata-only (user opened an attachment)",
    schema: z.object({ messageId: z.string() })
  })
  async requestMessageMedia({ messageId }) {
    const s = await this.service();
    return s.requestMessageMedia(messageId);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Ask the provider to resolve one conversation's avatar (fired when the UI encounters an unknown avatar)",
    schema: z.object({ conversationId: z.string() })
  })
  async requestConversationAvatar({ conversationId }) {
    const s = await this.service();
    return s.requestConversationAvatar(conversationId);
  }

  @rpcMethod({ private: "none", risk: "read", permission: "messages.read",
    description: "Resolve a placeholder-titled conversation's real display name via the provider (business profile / verified name), fired on conversation open",
    schema: z.object({ conversationId: z.string() })
  })
  async resolveConversationName({ conversationId }) {
    const s = await this.service();
    return s.resolveConversationName(conversationId);
  }

  @rpcMethod({ permission: "messages.send", check: "ChatRpc.getMessages",
    description: "Edit a previously sent message",
    schema: z.object({
      messageId: z.string(),
      newText: z.string()
    })
  })
  async editMessage({ messageId, newText }) {
    const s = await this.service();
    return s.editMessage(messageId, newText);
  }

  @rpcMethod({ permission: "messages.write", check: "ChatRpc.getMessages",
    description: "Delete a message",
    schema: z.object({
      messageId: z.string()
    })
  })
  async deleteMessage({ messageId }) {
    const s = await this.service();
    return s.deleteMessage(messageId);
  }

  @rpcMethod({ risk: "outward", permission: "messages.write",
    description: "Add an emoji reaction to a message",
    schema: z.object({
      messageId: z.string(),
      reaction: z.string()
    })
  })
  async addReaction({ messageId, reaction }) {
    const s = await this.service();
    return s.addReaction(messageId, reaction);
  }

  @rpcMethod({ permission: "messages.write", check: "ChatRpc.getMessages",
    description: "Remove an emoji reaction from a message",
    schema: z.object({
      messageId: z.string(),
      reaction: z.string()
    })
  })
  async removeReaction({ messageId, reaction }) {
    const s = await this.service();
    return s.removeReaction(messageId, reaction);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Mark conversation messages as read",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async markConversationRead({ conversationId }) {
    const s = await this.service();
    return s.markConversationRead(conversationId);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Pin or unpin a conversation",
    schema: z.object({
      conversationId: z.string(),
      isPinned: z.boolean()
    })
  })
  async setConversationPinned({ conversationId, isPinned }) {
    const s = await this.service();
    return s.setConversationPinned(conversationId, isPinned);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "Get all pinned messages in a conversation",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async getPinnedMessages({ conversationId }) {
    const s = await this.service();
    return s.getPinnedMessages(conversationId);
  }

  @rpcMethod({ permission: "messages.send",
    description: "Pin a specific message in an active conversation",
    schema: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      duration: z.number().optional()
    })
  })
  async pinMessage({ conversationId, messageId, duration }) {
    const s = await this.service();
    return s.pinMessage(conversationId, messageId, duration);
  }

  @rpcMethod({ permission: "messages.send",
    description: "Unpin a specific message in an active conversation",
    schema: z.object({
      conversationId: z.string(),
      messageId: z.string()
    })
  })
  async unpinMessage({ conversationId, messageId }) {
    const s = await this.service();
    return s.unpinMessage(conversationId, messageId);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Archive or unarchive a conversation",
    schema: z.object({
      conversationId: z.string(),
      isArchived: z.boolean()
    })
  })
  async setConversationArchived({ conversationId, isArchived }) {
    const s = await this.service();
    return s.setConversationArchived(conversationId, isArchived);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Mute or unmute a conversation",
    schema: z.object({
      conversationId: z.string(),
      isMuted: z.boolean(),
      muteUntil: z.string().optional()
    })
  })
  async setConversationMuted({ conversationId, isMuted, muteUntil }) {
    const s = await this.service();
    return s.setConversationMuted(conversationId, isMuted, muteUntil);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Block or unblock a direct conversation at its provider",
    schema: z.object({
      conversationId: z.string(),
      isBlocked: z.boolean()
    })
  })
  async setConversationBlocked({ conversationId, isBlocked }) {
    const s = await this.service();
    return s.setConversationBlocked(conversationId, isBlocked);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Create or get a direct message conversation with a contact or phone number",
    schema: z.object({
      contactId: z.string().nullish(),
      phone: z.string().nullish(),
      email: z.string().nullish(),
      sourceId: z.string().nullish(),
      title: z.string().nullish()
    })
  })
  async createDirectConversation(payload) {
    const s = await this.service();
    return s.createDirectConversation(payload);
  }

  @rpcMethod({ permission: "messages.send", risk: "outward", check: "ChatRpc.getMessages",
    description: "Send a contact a text over one chat source: their direct conversation there, created first when there is none (as New chat does)",
    schema: z.object({
      contactId: z.string(),
      sourceId: z.string(),
      text: z.string().min(1),
      phone: z.string().nullish(),
      title: z.string().nullish()
    })
  })
  async messageContact(payload) {
    const s = await this.service();
    return s.messageContact(payload);
  }

  @rpcMethod({ permission: "messages.write",
    description: "Create a new group conversation",
    schema: z.object({
      title: z.string(),
      topic: z.string().nullish(),
      participantIdentities: z.array(z.string()).nullish(),
      sourceId: z.string().nullish()
    })
  })
  async createGroupConversation(payload) {
    const s = await this.service();
    return s.createGroupConversation(payload);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "Get draft message for a conversation",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async getDraft({ conversationId }) {
    const s = await this.service();
    return s.getDraft(conversationId);
  }

  @rpcMethod({ destinations: { text: "none", attachments: "none" }, paths: { "attachments[].filePath": "read", "attachments[].path": "read" }, permission: "messages.write",
    description: "Save or clear draft message for a conversation",
    schema: z.object({
      conversationId: z.string(),
      text: z.string().nullish(),
      replyToMessageId: z.string().nullish(),
      attachments: z.array(z.any()).nullish()
    })
  })
  async saveDraft({ conversationId, text, replyToMessageId, attachments }) {
    const s = await this.service();
    return s.saveDraft(conversationId, text || "", replyToMessageId || null, attachments || []);
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "Full-text search across chat messages and attachments",
    schema: z.object({
      query: z.string(),
      limit: z.number().optional()
    })
  })
  async searchChat({ query, limit }) {
    const s = await this.service();
    return s.searchChat(query, limit);
  }

  @rpcMethod({ permission: "messages.send",
    description: "Send a quick reply directly from an OS desktop notification toast",
    schema: z.object({
      conversationId: z.string(),
      text: z.string()
    })
  })
  async quickReply({ conversationId, text }) {
    const s = await this.service();
    return s.quickReply(conversationId, text);
  }

  @rpcMethod({ permission: "messages.send",
    description: "Send live typing or recording presence to remote chat partner",
    schema: z.object({
      conversationId: z.string(),
      presence: z.string()
    })
  })
  async sendPresence({ conversationId, presence }) {
    const s = await this.service();
    const conv = await s.getConversation(conversationId);
    if (conv?.sourceId?.includes("whatsapp")) {
      const bm = await this.appServer.getService("WhatsAppBridgeManager");
      return bm?.sendPresence(conv.sourceId.replace("source_", ""), {
        conversationId: conv.providerConversationId || conv.id,
        presence
      });
    }
    return { success: true };
  }

  @rpcMethod({ permission: "messages.read", risk: "outward", evidence: "result",
    description: "Verify if a phone number or contact exists on WhatsApp",
    schema: z.object({
      phone: z.string(),
      accountId: z.string().optional()
    })
  })
  async verifyContact({ phone, accountId }) {
    const bm = await this.appServer.getService("WhatsAppBridgeManager");
    const targetAccount = accountId || "default";
    return bm?.onWhatsApp(targetAccount, { phone });
  }

  @rpcMethod({ risk: "outward", permission: "messages.write",
    description: "Create a new group chat",
    schema: z.object({
      subject: z.string(),
      participants: z.array(z.string()),
      sourceId: z.string().optional()
    })
  })
  async createGroup({ subject, participants, sourceId }) {
    const bm = await this.appServer.getService("WhatsAppBridgeManager");
    const targetAccount = sourceId ? sourceId.replace("source_", "") : "default";
    return bm?.createGroup(targetAccount, { subject, participants });
  }
}
