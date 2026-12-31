import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class TelegramBridgeProvider extends BaseAccountProvider {
  static id = "telegram";
  static name = "Telegram";
  static icon = "bi bi-telegram";
  /** Nothing receives or sends its messages yet, so it is not offered, and an account of it is not "connected". */
  static offered = false;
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

  async verifyConnection() {
    const off = { healthy: false, status: "action_required" };
    return { healthy: false, services: { chat: off, contacts: off }, error: "Telegram can't be connected yet." };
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
