// `chat`: conversations across connected messengers (ChatRpc), one definition for os-cfg and the
// Assistant's `os` tool (CliGroup.js). To message a person by name, `contacts message`.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const limit = (n) => z.number().int().positive().max(200).default(n);

export const CHAT_CLI = defineCliGroup({
  namespace: "chat",
  rpcClass: "ChatRpc",
  description: "Chats across connected messengers",
  docs: "agent.data",
  reference: "summary",
  samples: { sourceId: "whatsapp-1" },
  commands: {
    list: { description: "Conversations", risk: "read", private: "chats", effect: "read", quick: true, flags: { unread: "-u, --unread", archived: "-a, --archived", source: "-s, --source <sourceId>" }, intents: ["unread messages", "new messages", "my chats"], args: z.object({ unread: z.boolean().default(false), archived: z.boolean().default(false), source: z.string().optional() }), to: (a) => ({ rpc: "ChatRpc.getConversations", params: { unreadOnly: a.unread, isArchived: a.archived, sourceId: a.source } }) },
    messages: { description: "Messages in a conversation", risk: "read", private: "chats", effect: "read", flags: { limit: "-l, --limit <n>" }, examples: [{ cmd: "chat messages conv-9 --limit 10" }], args: z.object({ conversationId: z.string().min(1), limit: limit(30) }), positional: ["conversationId"], to: (a) => ({ rpc: "ChatRpc.getMessages", params: a }) },
    search: { description: "Search chats", risk: "read", private: "chats", effect: "read", flags: { limit: "-l, --limit <n>" }, intents: ["find the message"], examples: [{ cmd: "chat search train tickets" }], args: z.object({ query: z.string().min(1), limit: limit(20) }), positional: ["query"], to: (a) => ({ rpc: "ChatRpc.searchChat", params: a }) },
    send: { description: "Send a message", risk: "outward", effect: "outward", quick: true, intents: ["send a message", "text", "whatsapp", "reply to", "tell her", "tell him"], examples: [{ args: { conversationId: "conv-9", text: "Running 10 minutes late" } }], args: z.object({ conversationId: z.string().min(1), text: z.string().min(1) }), positional: ["conversationId", "text"], to: (a) => ({ rpc: "ChatRpc.sendMessage", params: a }) },
    resync: { allowance: asksAgain("exchanges data with an online account"), description: "Rebuild one chat source's local cache from its provider (no logout, no remote deletes)", risk: "local-write",
      args: ["sourceId"], rpc: "resyncSourceFromStart", params: (a) => ({ sourceId: a.sourceId }) },
  },
});
