// What a change in Chat answers with: ids, state and names, never what is written in the chat. Who wants to read a chat
// uses the methods for reading, which say so. Only the fields named here go out, so a new one is held back until
// somebody decides that it holds nothing of what was written.
import { CHAT_OUTBOX_REASONS } from "./ChatOutbox.js";

const GOES_OUT = new Set([
  // what was done, or why not, in our own words
  "success", "code", "error", "values", "results", "status", "reason", "conflict", "exists", "resolved", "requested", "throttled", "queued", "fetched", "moved", "merged", "updated", "repaired", "total", "chats",
  "removed", "deleted", "discarded", "mode", "fromStart", "createdConversation", "revision", "attempts", "nextAttemptAt", "outbox",
  // which one, and who
  "id", "sourceId", "conversationId", "messageId", "blobId", "contactId", "memberId", "providerConversationId", "providerMessageId", "lastMessageId", "replyToMessageId", "threadRootMessageId", "mergedInto", "avatarBlobId",
  "senderId", "senderIdentityId", "senderContactId", "createdByIdentityId", "jid", "phone", "number", "title", "name",
  // a conversation, its messages and their parts
  "conversation", "message", "messages", "draft", "draftExists", "parts", "file", "kind", "ordinal", "messageType", "mimeType", "durationMs", "localState", "mediaState", "failureReason", "downloadAttempts", "lastErrorClass", "lastErrorCode",
  "isArchived", "isBlocked", "isMuted", "muteUntil", "isPinned", "pinnedRank", "markedUnread", "localHidden", "unreadCount", "mentionCount", "mentionsSelf", "isForwarded", "isFromSelf", "isStarred", "securityMode",
  "createdAt", "updatedAt", "sentAt", "receivedAt", "editedAt", "deletedAt", "lastActivityAt",
]);

/** The same answer with the fields above only. Why a message waits is said in the outbox's fixed words. */
export function withoutContent(answer) {
  if (Array.isArray(answer)) return answer.map(withoutContent);
  if (!answer || typeof answer !== "object") return answer;
  const out = Object.fromEntries(Object.entries(answer).filter(([name]) => GOES_OUT.has(name)).map(([name, value]) => [name, withoutContent(value)]));
  if (Object.hasOwn(CHAT_OUTBOX_REASONS, answer.code ?? "") && answer.text === CHAT_OUTBOX_REASONS[answer.code]) out.text = answer.text;
  return out;
}
