import { ChatOpening } from "../chat/ChatOpening.js";
import { withoutContent } from "../chat/WithoutContent.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class ChatRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Chat"];

  async service() {
    // While Chat's data can't be opened every use says why; the registry's own error has only the words.
    const opening = ChatOpening.of(this.appServer);
    if (opening.waits) throw opening.waits;
    return this.appServer.getService("UnifiedChatService").catch((error) => { throw opening.waits || error; });
  }

  @rpcMethod({ private: "none", risk: "read", permission: "messages.read",
    description: "List configured chat sources and online account channels",
    schema: z.object({}).optional()
  })
  async getSources() {
    const s = await this.service();
    return s.getSources();
  }

  // The person's answer, like ContactsRpc.decideSource: nobody gives it for them.
  @rpcMethod({ permission: "messages.write", asksPerson: "do rpc:ChatRpc.answerDeletedChats {sourceId, remove}", risk: "destructive", check: "ChatRpc.getSources",
    description: "Answer for chats that were deleted on the phone and wait (getSources: deletedOnPhone): take them out of the list here too, or keep them. Ask the person first",
    schema: z.object({ sourceId: z.string(), remove: z.boolean() })
  })
  async answerDeletedChats({ sourceId, remove }) {
    const s = await this.service();
    return withoutContent(await s.answerDeletedChats(sourceId, remove));
  }

  // Nobody else sees it: only fetches.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Prioritize resolving a conversation's pending message content (e.g. WhatsApp history-sync stubs) ahead of the rest of the backlog -- fired when a conversation is opened or scrolled into view",
    schema: z.object({ conversationId: z.string() })
  })
  async requestConversationBackfill({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.requestConversationBackfill(conversationId));
  }

  // Nobody else sees it: only fetches.
  @rpcMethod({ permission: "messages.write", risk: "local-write", agent: false,
    description: "Ask the provider (e.g. WhatsApp) for real history older than what's synced locally -- fired when the local 'load older' query comes back empty/exhausted but more may genuinely exist upstream",
    schema: z.object({
      conversationId: z.string(),
      oldestProviderMessageId: z.string(),
      oldestSentAt: z.string().optional()
    })
  })
  async requestOlderHistory({ conversationId, oldestProviderMessageId, oldestSentAt }) {
    const s = await this.service();
    return withoutContent(await s.requestOlderHistory(conversationId, oldestProviderMessageId, oldestSentAt));
  }

  // Nobody else sees it: only this computer.
  @rpcMethod({ permission: "messages.write", risk: "local-write", agent: false,
    description: "One-time, non-destructive repair of a source's conversation metadata (real last-activity time, real display names) using already-synced local + live bridge data -- corrects state left over from bugs already fixed, without purging or re-syncing anything",
    schema: z.object({ sourceId: z.string() })
  })
  async repairConversationMetadata({ sourceId }) {
    const s = await this.service();
    return withoutContent(await s.repairConversationMetadata(sourceId));
  }

  // Nobody else sees it: only fetches.
  @rpcMethod({ permission: "messages.write", risk: "local-write", agent: false,
    description: "Ask WhatsApp for a fresh history-sync notification (reconnect with sync counters reset) without purging or waiting on anything -- strictly additive, safe to call repeatedly, unlike resyncSourceFromStart",
    schema: z.object({ sourceId: z.string() })
  })
  async requestFreshHistorySync({ sourceId }) {
    const s = await this.service();
    return withoutContent(await s.requestFreshHistorySync(sourceId));
  }

  // Nobody else sees it: only this computer; WhatsApp sends the history again.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Clear one provider's local canonical Chat cache and request a full replay without deleting remote data or credentials",
    schema: z.object({ sourceId: z.string() })
  })
  async resyncSourceFromStart({ sourceId }) {
    const s = await this.service();
    return withoutContent(await s.resyncSourceFromStart(sourceId));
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
      fromMessageId: z.string().optional().describe("everything from a little before this message up to now; empty when it is not there or more than 3000 messages back"),
      threadRootMessageId: z.string().optional()
    })
  })
  async getMessages(payload) {
    const s = await this.service();
    return s.getMessages(payload.conversationId, payload);
  }

  // Nobody else sees it: only a file here.
  @rpcMethod({ permission: "messages.write", risk: "local-write", agent: false,
    description: "Keep what the person recorded in Chat as a voice message file for the message box. Sends nothing.",
    schema: z.object({ data: z.string().max(15_000_000), durationMs: z.number().nullish(), recordingId: z.string().uuid().nullish() })
  })
  async saveVoiceNote(payload) {
    return withoutContent(await (await this.service()).saveVoiceNote(payload));
  }

  // Nobody else sees it: only a file here.
  @rpcMethod({ permission: "messages.write", risk: "local-write", agent: false,
    description: "Keep what Chat's page recorded since the last piece, so that a crash does not lose it. Sends nothing.",
    schema: z.object({ recordingId: z.string().uuid(), conversationId: z.string(), from: z.number().int().min(0).max(100_000), durationMs: z.number().min(0), data: z.string().min(1).max(15_000_000) })
  })
  async keepVoicePiece(payload) {
    return withoutContent(await (await this.service()).keepVoicePiece(payload));
  }

  @rpcMethod({ permission: "messages.write", risk: "destructive", agent: false,
    description: "Delete a voice message recording (blobId) that was thrown away and that no message or draft uses, and the pieces kept while it was made (recordingId).",
    schema: z.object({ blobId: z.string().nullish(), recordingId: z.string().uuid().nullish() })
  })
  async discardVoiceNote(payload) {
    return withoutContent(await (await this.service()).discardVoiceNote(payload));
  }

  @rpcMethod({ destinations: { media: "fetch" }, paths: { "media[].filePath": "read", "media[].path": "read" }, permission: "messages.send", risk: "outward",
    description: "Send a message to one conversation, with files from the home folder (media: [{filePath}]) when given; several files go as several messages. success: true means the chat service took it (not that the person has it). queued: true means it waits and goes by itself; otherwise status and reason say why it did not go. sendKey: the same key never sends twice.",
    schema: z.object({
      sendKey: z.string().min(8).max(100).nullish(),
      draftRevision: z.number().int().nullish(),
      conversationId: z.string(),
      text: z.string().nullish(),
      media: z.array(z.any()).nullish(),
      replyToId: z.string().nullish(),
      threadRootMessageId: z.string().nullish()
    })
  })
  async sendMessage(payload) {
    const s = await this.service();
    return withoutContent(await s.sendMessage(payload));
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "The messages that are not sent yet, of one conversation or of all: each with outbox.status (waiting = goes by itself, failed = needs a decision, uncertain = may have arrived, sending) and outbox.reason.",
    schema: z.object({ conversationId: z.string().optional() }).optional()
  })
  async getUnsentMessages(input) {
    const s = await this.service();
    return s.getUnsentMessages(input?.conversationId || null);
  }

  @rpcMethod({ permission: "messages.send", risk: "outward",
    description: "Send a message that was not sent again, now. One with outbox.status uncertain may have arrived already: it goes only with sendAgain: true, after the person said so.",
    schema: z.object({ messageId: z.string(), sendAgain: z.boolean().optional() })
  })
  async retryMessage({ messageId, sendAgain }) {
    const s = await this.service();
    return withoutContent(await s.retryMessage(messageId, { sendAgain: sendAgain === true }));
  }

  // Nobody else sees it: only the mark here.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Say that a message with outbox.status uncertain did arrive: it counts as sent and is not sent again. Only when the person knows it.",
    schema: z.object({ messageId: z.string() })
  })
  async markMessageSent({ messageId }) {
    const s = await this.service();
    return withoutContent(await s.markMessageSent(messageId));
  }

  // Nobody else sees it: only fetches.
  @rpcMethod({ permission: "messages.write", evidence: "result",
    risk: "local-write",
    description: "Fetch the file of one message that is not on this computer yet (the user opened it). fetched is false with a code (OFFLINE, GONE, FAILED) and the reason when it can't be had",
    schema: z.object({ messageId: z.string() })
  })
  async requestMessageMedia({ messageId }) {
    const s = await this.service();
    return withoutContent(await s.requestMessageMedia(messageId));
  }

  // Nobody else sees it: only fetches.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Ask the provider to resolve one conversation's avatar (fired when the UI encounters an unknown avatar)",
    schema: z.object({ conversationId: z.string() })
  })
  async requestConversationAvatar({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.requestConversationAvatar(conversationId));
  }

  @rpcMethod({ private: "chats", risk: "read", permission: "messages.read",
    description: "Resolve a placeholder-titled conversation's real display name via the provider (business profile / verified name), fired on conversation open",
    schema: z.object({ conversationId: z.string() })
  })
  async resolveConversationName({ conversationId }) {
    const s = await this.service();
    return s.resolveConversationName(conversationId);
  }

  @rpcMethod({ permission: "messages.send", risk: "outward", check: "ChatRpc.getMessages",
    description: "Edit a previously sent message. One that is not sent yet is only changed here; retryMessage sends it.",
    schema: z.object({
      messageId: z.string(),
      newText: z.string()
    })
  })
  async editMessage({ messageId, newText }) {
    const s = await this.service();
    return withoutContent(await s.editMessage(messageId, newText));
  }

  @rpcMethod({ permission: "messages.write", risk: "destructive", check: "ChatRpc.getMessages",
    description: "Delete a message for everyone (only the person's own), or with onlyForMe any message just for the person, here and on their phone. One that is not sent yet is taken back: nobody gets it. Refused while it is being sent.",
    schema: z.object({
      messageId: z.string(),
      onlyForMe: z.boolean().nullish()
    })
  })
  async deleteMessage({ messageId, onlyForMe }) {
    const s = await this.service();
    return withoutContent(await s.deleteMessage(messageId, { onlyForMe: onlyForMe === true }));
  }

  @rpcMethod({ permission: "messages.write", risk: "destructive", check: "ChatRpc.getMessages",
    description: "Delete all messages of a conversation for the person, here and on their phone; the others keep theirs. Refused while a message in it is not sent yet.",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async clearConversation({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.clearConversation(conversationId));
  }

  @rpcMethod({ permission: "messages.write", risk: "destructive", check: "ChatRpc.getConversations",
    description: "Delete a conversation for the person, with its messages and draft, here and on their phone; the others keep theirs. A new message brings it back, empty but for that message. Refused while a message in it is not sent yet.",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async deleteConversation({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.deleteConversation(conversationId));
  }

  @rpcMethod({ permission: "messages.write", risk: "outward",
    description: "Add an emoji reaction to a message",
    schema: z.object({
      messageId: z.string(),
      reaction: z.string()
    })
  })
  async addReaction({ messageId, reaction }) {
    const s = await this.service();
    return withoutContent(await s.addReaction(messageId, reaction));
  }

  @rpcMethod({ permission: "messages.write", risk: "destructive", check: "ChatRpc.getMessages",
    description: "Remove an emoji reaction from a message",
    schema: z.object({
      messageId: z.string(),
      reaction: z.string()
    })
  })
  async removeReaction({ messageId, reaction }) {
    const s = await this.service();
    return withoutContent(await s.removeReaction(messageId, reaction));
  }

  @rpcMethod({ permission: "messages.write", risk: "outward",
    description: "Mark conversation messages as read",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async markConversationRead({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.markConversationRead(conversationId));
  }

  // Nobody else sees it: only the person's own chat list, here and on their phone.
  @rpcMethod({ permission: "messages.write", risk: "local-write", evidence: "result", intents: ["mark this chat as unread", "remind me to answer this chat"],
    description: "Mark a conversation as unread, so that the person comes back to it. It stays so until they open it. Read receipts already given stay given.",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async markConversationUnread({ conversationId }) {
    const s = await this.service();
    return withoutContent(await s.markConversationUnread(conversationId));
  }

  // Nobody else sees it: only the person's own chat list.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Pin or unpin a conversation",
    schema: z.object({
      conversationId: z.string(),
      isPinned: z.boolean()
    })
  })
  async setConversationPinned({ conversationId, isPinned }) {
    const s = await this.service();
    return withoutContent(await s.setConversationPinned(conversationId, isPinned));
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

  @rpcMethod({ permission: "messages.send", risk: "outward",
    description: "Pin a specific message in an active conversation",
    schema: z.object({
      conversationId: z.string(),
      messageId: z.string(),
      duration: z.number().optional()
    })
  })
  async pinMessage({ conversationId, messageId, duration }) {
    const s = await this.service();
    return withoutContent(await s.pinMessage(conversationId, messageId, duration));
  }

  @rpcMethod({ permission: "messages.send", risk: "outward",
    description: "Unpin a specific message in an active conversation",
    schema: z.object({
      conversationId: z.string(),
      messageId: z.string()
    })
  })
  async unpinMessage({ conversationId, messageId }) {
    const s = await this.service();
    return withoutContent(await s.unpinMessage(conversationId, messageId));
  }

  // Nobody else sees it: only the person's own chat list.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Archive or unarchive a conversation",
    schema: z.object({
      conversationId: z.string(),
      isArchived: z.boolean()
    })
  })
  async setConversationArchived({ conversationId, isArchived }) {
    const s = await this.service();
    return withoutContent(await s.setConversationArchived(conversationId, isArchived));
  }

  // Nobody else sees it: only the person's own notifications.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "Mute a conversation for a length (muteFor), until a time (muteUntil, local time when no zone is given) or always, or unmute it. A muted one shows no notifications.",
    schema: z.object({
      conversationId: z.string(),
      isMuted: z.boolean(),
      muteFor: z.enum(["8h", "1w", "always"]).nullish(),
      muteUntil: z.string().nullish()
    })
  })
  async setConversationMuted({ conversationId, isMuted, muteFor, muteUntil }) {
    const s = await this.service();
    return withoutContent(await s.setConversationMuted(conversationId, isMuted, muteUntil, muteFor));
  }

  @rpcMethod({ permission: "messages.write", risk: "outward",
    intents: ["block this person in chat", "unblock a chat"], description: "Block or unblock a direct conversation at its provider",
    schema: z.object({
      conversationId: z.string(),
      isBlocked: z.boolean()
    })
  })
  async setConversationBlocked({ conversationId, isBlocked }) {
    const s = await this.service();
    return withoutContent(await s.setConversationBlocked(conversationId, isBlocked));
  }

  // Nobody else sees it: an empty chat here; WhatsApp is asked whether the number exists, the other person is not told.
  @rpcMethod({ permission: "messages.write", risk: "local-write",
    description: "The direct conversation with a contact or phone number, made when there is none. On WhatsApp it needs a phone number (with country code, or the contact's own); otherwise success is false with a code: NO_NUMBER, BAD_NUMBER, NOT_ON_WHATSAPP",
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
    return withoutContent(await s.createDirectConversation(payload));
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
    return withoutContent(await s.messageContact(payload));
  }

  @rpcMethod({ risk: "read", permission: "messages.read",
    description: "What is half-written in a conversation (text, attachments, the message it answers) with its revision; null when nothing is.",
    schema: z.object({
      conversationId: z.string()
    })
  })
  async getDraft({ conversationId }) {
    const s = await this.service();
    void s.takeBackRecordings({ conversationId }).catch(() => {}); // comes as a change of the draft
    return s.getDraft(conversationId);
  }

  // Nobody else sees it: only this computer.
  @rpcMethod({ destinations: { text: "none", attachments: "none" }, paths: { "attachments[].filePath": "read", "attachments[].path": "read" }, permission: "messages.write", risk: "local-write",
    description: "Write a message into a conversation's box for the person to send; sends nothing. When something else is half-written there it is kept and the answer has its revision: read it with ChatRpc.getDraft, and replace it only with that revision. An empty text with that revision clears it.",
    schema: z.object({
      conversationId: z.string(),
      text: z.string().nullish(),
      replyToMessageId: z.string().nullish(),
      attachments: z.array(z.any()).nullish(),
      revision: z.number().int().nullish()
    })
  })
  async saveDraft({ conversationId, text, replyToMessageId, attachments, revision }) {
    const s = await this.service();
    return withoutContent(await s.saveDraft(conversationId, text || "", replyToMessageId || null, attachments || [], revision || 0));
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

  @rpcMethod({ permission: "messages.send", risk: "outward",
    intents: ["answer a chat message from its notification"], description: "Send a quick reply directly from an OS desktop notification toast",
    schema: z.object({
      conversationId: z.string(),
      text: z.string()
    })
  })
  async quickReply({ conversationId, text }) {
    const s = await this.service();
    return withoutContent(await s.quickReply(conversationId, text));
  }

  @rpcMethod({ permission: "messages.send", risk: "outward",
    description: "Send live typing or recording presence to remote chat partner",
    schema: z.object({
      conversationId: z.string(),
      presence: z.string()
    })
  })
  async sendPresence({ conversationId, presence }) {
    return withoutContent(await (await this.service()).sendPresence({ conversationId, presence }));
  }

  @rpcMethod({ permission: "messages.read", risk: "outward", evidence: "result",
    intents: ["does this number have WhatsApp", "is this number on WhatsApp"], description: "Is a phone number on WhatsApp? Asked with the account of conversationId, or accountId, or the only WhatsApp account. exists says it; success: false with the reason when it could not be checked. Never starts a connection.",
    schema: z.object({
      phone: z.string(),
      conversationId: z.string().optional(),
      accountId: z.string().optional()
    })
  })
  async verifyContact(payload) {
    return withoutContent(await (await this.service()).verifyContact(payload));
  }

  @rpcMethod({ permission: "messages.send", risk: "outward",
    intents: ["make a group with these people", "start a group chat"], description: "Make a WhatsApp group with a name and the phone numbers of the people in it. They see it at once. Answers with the conversation, or with success: false and the reason; UNKNOWN means it may have been made.",
    schema: z.object({
      title: z.string().min(1).max(100),
      participants: z.array(z.string()).min(1).max(256),
      sourceId: z.string().nullish()
    })
  })
  async createGroup(payload) {
    const s = await this.service();
    return withoutContent(await s.createGroup(payload));
  }

  @rpcMethod({ intents: ["who is in this whatsapp group", "members of the group chat"], permission: "messages.read", risk: "read",
    description: "Who is in a WhatsApp group now: members (id, phone, name, admin, isSelf) and isAdmin, whether the person is one. success: false with the reason when it can't be asked. Never starts a connection.",
    schema: z.object({ conversationId: z.string() })
  })
  async getGroupMembers(payload) {
    return (await this.service()).getGroupMembers(payload);
  }

  @rpcMethod({ intents: ["add someone to the whatsapp group", "add to the group chat"], permission: "messages.send", risk: "outward",
    description: "Add people to a WhatsApp group by their phone numbers. They and the group see it at once. results says for each number whether WhatsApp took it, and why not (not an admin, the person's privacy setting); success only when it took everyone.",
    schema: z.object({ conversationId: z.string(), phones: z.array(z.string()).min(1).max(256) })
  })
  async addGroupMembers(payload) {
    return withoutContent(await (await this.service()).addGroupMembers(payload));
  }

  @rpcMethod({ intents: ["remove someone from the whatsapp group"], permission: "messages.send", risk: "destructive",
    description: "Remove one person from a WhatsApp group; only an admin can. memberId and name are from ChatRpc.getGroupMembers: name is that member's phone, or the id when they have none; their name works only when it is from Contacts (fromContacts) and no other member has it. The group sees it at once.",
    schema: z.object({ conversationId: z.string(), memberId: z.string().regex(/^[^@\s]+@(?:s\.whatsapp\.net|lid)$/u), name: z.string().min(1).max(200) })
  })
  async removeGroupMember(payload) {
    return withoutContent(await (await this.service()).removeGroupMember(payload));
  }

  @rpcMethod({ intents: ["leave the whatsapp group", "leave this group chat"], permission: "messages.send", risk: "outward",
    description: "Leave a WhatsApp group. The others see it at once, and only a member can add the person again. The chat stays on this computer.",
    schema: z.object({ conversationId: z.string() })
  })
  async leaveGroup(payload) {
    return withoutContent(await (await this.service()).leaveGroup(payload));
  }
}
