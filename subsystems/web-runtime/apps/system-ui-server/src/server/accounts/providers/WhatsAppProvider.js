import { BaseAccountProvider } from "../BaseAccountProvider.js";

export default class WhatsAppProvider extends BaseAccountProvider {
  static id = "whatsapp";
  static name = "WhatsApp (Experimental Sandboxed Bridge)";
  static icon = "bi bi-whatsapp";
  static category = "messaging_chat";
  static supportedServices = ["chat", "contacts"];
  static authMode = "credentials";
  static authType = "qr_pairing";
  static capabilities = ["chat", "contacts"];

  getAuthSpec() {
    return {
      type: "qr_pairing",
      instructions: "Open WhatsApp on your phone > Settings / Menu > Linked Devices > Link a Device"
    };
  }

  async validateCredentials(payload) {
    if (!payload?.sessionToken && !payload?.pairingCode && !payload?.qrCode && !payload?.accountId) {
      throw new Error("Missing WhatsApp multi-device pairing confirmation");
    }
    return true;
  }

  async verifyConnection(account, credentials, appServer) {
    const bridgeManager = await appServer?.getService?.("WhatsAppBridgeManager");
    if (bridgeManager) {
      const status = await bridgeManager.getStatus(account.id);
      const healthy = status?.status === "connected" || status?.isPaired;
      return {
        healthy,
        status: healthy ? "connected" : "action_required",
        services: {
          chat: { healthy, status: healthy ? "connected" : "action_required" },
          contacts: { healthy, status: healthy ? "connected" : "action_required" }
        },
        latencyMs: 15
      };
    }

    const healthy = Boolean(credentials?.sessionToken || credentials?.paired);
    return {
      healthy,
      status: healthy ? "connected" : "action_required",
      services: {
        chat: { healthy, status: healthy ? "connected" : "action_required" },
        contacts: { healthy, status: healthy ? "connected" : "action_required" }
      },
      latencyMs: 20
    };
  }

  async revoke(account, credentials, appServer) {
    const bridgeManager = await appServer?.getService?.("WhatsAppBridgeManager");
    if (bridgeManager) {
      await bridgeManager.removeAccount(account.id);
    }
  }

  toCanonicalChat(waMsg) {
    return super.toCanonicalChat({
      id: waMsg.id || waMsg.key?.id,
      conversationId: waMsg.conversationId || waMsg.key?.remoteJid,
      accountId: waMsg.accountId,
      senderId: waMsg.senderId || (waMsg.key?.fromMe ? "me" : (waMsg.key?.participant || waMsg.key?.remoteJid || "unknown")),
      senderName: waMsg.senderName || waMsg.pushName || "Contact",
      text: waMsg.text || waMsg.message?.conversation || waMsg.message?.extendedTextMessage?.text || "",
      timestamp: waMsg.timestamp || (waMsg.messageTimestamp ? new Date(Number(waMsg.messageTimestamp) * 1000).toISOString() : new Date().toISOString()),
      status: waMsg.status || (waMsg.key?.fromMe ? "delivered" : "read"),
      providerSpecific: {
        remoteJid: waMsg.key?.remoteJid || waMsg.conversationId,
        isGroup: (waMsg.key?.remoteJid || waMsg.conversationId || "").endsWith("@g.us"),
        broadcast: (waMsg.key?.remoteJid || waMsg.conversationId || "").endsWith("@broadcast")
      }
    });
  }

  toProviderChatMessage(canonicalChat) {
    return {
      conversationId: canonicalChat.conversationId,
      text: canonicalChat.text,
      quotedMessageId: canonicalChat.replyToId
    };
  }

  async fetchContacts(credentials, cursor, onTokenRefreshed, appServer, account) {
    const bridgeManager = await appServer?.getService?.("WhatsAppBridgeManager");
    if (!bridgeManager) return { contacts: [] };
    const accountId = account?.id || credentials?.accountId || "default";
    const waContacts = await bridgeManager.getContacts(accountId);
    const normalized = (waContacts || []).map(c => ({
      providerContactId: c.id,
      name: c.name || c.phone || "WhatsApp Contact",
      photoUrl: c.photoUrl || null,
      phones: c.phone ? [{ value: c.phone.startsWith("+") ? c.phone : `+${c.phone}`, label: "Mobile" }] : [],
      emails: [],
      organizations: [],
      notes: [],
      providerSpecific: {
        jid: c.id,
        phoneJid: c.phoneJid || null,
        lid: c.lid || (c.id?.endsWith("@lid") ? c.id : null)
      }
    }));
    return { contacts: normalized };
  }
}
