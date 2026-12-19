import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class TelegramBridgeProvider extends BaseAccountProvider {
  static id = "telegram";
  static name = "Telegram";
  static icon = "bi bi-telegram";
  static category = "messaging_chat";
  static supportedServices = ["chat", "contacts"];
  static authMode = "credentials";
  static authType = "phone_code";
  static capabilities = ["chat", "contacts"];

  getAuthSpec() {
    return {
      type: "phone_code",
      fields: [
        { name: "phoneNumber", label: "Phone Number (with country code)", type: "tel", placeholder: "+1234567890", required: true },
        { name: "authCode", label: "Telegram Login Code", type: "text", placeholder: "12345", required: false },
        { name: "password", label: "2-Step Verification Password (if enabled)", type: "password", required: false }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.phoneNumber && !payload?.sessionString && !payload?.authCode) {
      throw new Error("Missing Telegram authentication details");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const healthy = Boolean(credentials?.sessionString || credentials?.phoneNumber);
    return {
      healthy,
      services: {
        chat: { healthy, status: healthy ? "connected" : "action_required" },
        contacts: { healthy, status: healthy ? "connected" : "action_required" }
      },
      latencyMs: 35
    };
  }

  toCanonicalChat(tgMsg) {
    return super.toCanonicalChat({
      id: tgMsg.id ? `tg_${tgMsg.id}` : tgMsg.messageId,
      conversationId: tgMsg.peerId || tgMsg.chatId || tgMsg.conversationId,
      accountId: tgMsg.accountId,
      senderId: tgMsg.fromId || tgMsg.senderId || "unknown",
      senderName: tgMsg.senderName || "User",
      text: tgMsg.message || tgMsg.text || "",
      timestamp: tgMsg.date ? new Date(tgMsg.date * 1000).toISOString() : new Date().toISOString(),
      status: tgMsg.status || (tgMsg.out ? "delivered" : (tgMsg.read ? "read" : "delivered")),
      providerSpecific: {
        isChannel: Boolean(tgMsg.isChannel),
        views: tgMsg.views,
        forwardFrom: tgMsg.fwdFrom
      }
    });
  }
}
