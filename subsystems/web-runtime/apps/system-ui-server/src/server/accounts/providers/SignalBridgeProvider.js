import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class SignalBridgeProvider extends BaseAccountProvider {
  static id = "signal";
  static name = "Signal Messenger";
  static icon = "bi bi-chat-square-dots-fill";
  static category = "messaging_chat";
  static supportedServices = ["chat", "contacts"];
  static authMode = "credentials";
  static authType = "qr_pairing";
  static capabilities = ["chat", "contacts"];

  getAuthSpec() {
    return {
      type: "qr_pairing",
      instructions: "Open Signal on your phone > Settings > Linked Devices > Link New Device"
    };
  }

  async validateCredentials(payload) {
    if (!payload?.sessionToken && !payload?.linkingUri && !payload?.qrCode) {
      throw new Error("Missing Signal device linking credentials");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const healthy = Boolean(credentials?.sessionToken || credentials?.paired);
    return {
      healthy,
      services: {
        chat: { healthy, status: healthy ? "connected" : "action_required" },
        contacts: { healthy, status: healthy ? "connected" : "action_required" }
      },
      latencyMs: 30
    };
  }

  toCanonicalChat(signalMsg) {
    return super.toCanonicalChat({
      id: signalMsg.timestamp ? `sig_${signalMsg.timestamp}` : signalMsg.id,
      conversationId: signalMsg.groupId || signalMsg.sourceUuid || signalMsg.sourceNumber || signalMsg.conversationId,
      accountId: signalMsg.accountId,
      senderId: signalMsg.sourceUuid || signalMsg.sourceNumber || "unknown",
      senderName: signalMsg.sourceName || "Contact",
      text: signalMsg.dataMessage?.message || signalMsg.text || "",
      timestamp: signalMsg.timestamp ? new Date(signalMsg.timestamp).toISOString() : new Date().toISOString(),
      status: "delivered",
      providerSpecific: {
        sourceUuid: signalMsg.sourceUuid,
        groupId: signalMsg.groupId,
        isE2EE: true
      }
    });
  }
}
