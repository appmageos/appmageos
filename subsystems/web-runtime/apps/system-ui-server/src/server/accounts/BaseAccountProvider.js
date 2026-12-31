import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";

export class BaseAccountProvider extends BaseClass {
  constructor(appServer = null) {
    super(appServer);
  }

  static id = "base";
  static name = "Base Provider";
  static icon = "bi bi-cloud";
  static category = "standard_protocols";
  static supportedServices = [];
  static authMode = "credentials"; // "oauth2" | "api_key" | "credentials" | "service_account" | "cli_session"
  static authType = "credentials"; // Backward compatibility alias
  static capabilities = [];

  get id() { return this.constructor.id; }
  get name() { return this.constructor.name; }
  get icon() { return this.constructor.icon; }
  get category() { return this.constructor.category; }
  get supportedServices() { return this.constructor.supportedServices || []; }
  get authMode() { return this.constructor.authMode || this.constructor.authType || "credentials"; }
  get authType() { return this.authMode; }
  get capabilities() { return this.constructor.capabilities || []; }

  /** Why nobody can connect this kind of account yet: { code, text } (text is a translation key), or null. Settings shows it and a sign-in is refused with it. */
  unavailableReason() { return null; }

  /** What a person should know before signing in with it (a translation key), or null. Settings shows it at the sign-in and again when access was refused. */
  signInNote() { return null; }

  getAuthSpec() {
    return {
      mode: this.authMode,
      type: this.authMode,
      fields: []
    };
  }

  async validateCredentials(payload) {
    if (!payload && this.authMode !== "cli_session") {
      throw new Error("Missing credentials payload");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const services = (account?.services ? Object.keys(account.services).filter(s => account.services[s]?.enabled) : this.supportedServices).reduce((acc, s) => {
      acc[s] = { healthy: true, status: "connected" };
      return acc;
    }, {});

    return {
      healthy: true,
      services,
      latencyMs: 10
    };
  }

  async refreshToken(account, credentials) {
    return credentials;
  }

  toCanonicalMessage(raw) {
    return {
      id: raw.id || `msg_${Date.now()}`,
      threadId: raw.threadId || raw.id,
      accountId: raw.accountId,
      providerId: this.id,
      from: raw.from || { name: "", address: "" },
      to: raw.to || [],
      cc: raw.cc || [],
      subject: raw.subject || "(No Subject)",
      snippet: raw.snippet || (raw.bodyText ? raw.bodyText.slice(0, 100) : ""),
      bodyText: raw.bodyText || "",
      bodyHtml: raw.bodyHtml || "",
      attachments: raw.attachments || [],
      date: raw.date || new Date().toISOString(),
      flags: {
        unread: Boolean(raw.flags?.unread ?? true),
        starred: Boolean(raw.flags?.starred ?? false),
        draft: Boolean(raw.flags?.draft ?? false),
        archived: Boolean(raw.flags?.archived ?? false),
        trashed: Boolean(raw.flags?.trashed ?? false)
      },
      providerSpecific: raw.providerSpecific || {}
    };
  }

  toProviderMessage(canonicalDraft) {
    return {
      subject: canonicalDraft.subject,
      bodyText: canonicalDraft.bodyText,
      bodyHtml: canonicalDraft.bodyHtml,
      to: canonicalDraft.to,
      cc: canonicalDraft.cc,
      attachments: canonicalDraft.attachments
    };
  }

  toCanonicalEvent(raw) {
    return {
      id: raw.id || `evt_${Date.now()}`,
      accountId: raw.accountId,
      calendarId: raw.calendarId || "primary",
      providerId: this.id,
      title: raw.title || "(No Title)",
      description: raw.description || "",
      location: raw.location || "",
      start: raw.start || new Date().toISOString(),
      end: raw.end || new Date(Date.now() + 3600000).toISOString(),
      allDay: Boolean(raw.allDay),
      recurrence: raw.recurrence || null,
      status: raw.status || "confirmed",
      color: raw.color || "#3b82f6",
      alerts: raw.alerts || [15],
      attendees: raw.attendees || [],
      organizer: raw.organizer || null,
      providerSpecific: raw.providerSpecific || {}
    };
  }

  toProviderEvent(canonicalEvent) {
    return {
      title: canonicalEvent.title,
      description: canonicalEvent.description,
      location: canonicalEvent.location,
      start: canonicalEvent.start,
      end: canonicalEvent.end,
      allDay: canonicalEvent.allDay,
      attendees: canonicalEvent.attendees
    };
  }

  toCanonicalContact(raw) {
    return {
      id: raw.id || `ct_${Date.now()}`,
      accountId: raw.accountId,
      addressBookId: raw.addressBookId || "default",
      providerId: this.id,
      displayName: raw.displayName || `${raw.firstName || ""} ${raw.lastName || ""}`.trim() || "Unknown",
      firstName: raw.firstName || "",
      lastName: raw.lastName || "",
      emails: raw.emails || [],
      phones: raw.phones || [],
      addresses: raw.addresses || [],
      organization: raw.organization || "",
      jobTitle: raw.jobTitle || "",
      avatarUrl: raw.avatarUrl || null,
      notes: raw.notes || "",
      starred: Boolean(raw.starred),
      providerSpecific: raw.providerSpecific || {}
    };
  }

  toCanonicalChat(raw) {
    return {
      id: raw.id || `chat_${Date.now()}`,
      conversationId: raw.conversationId || raw.peerId,
      accountId: raw.accountId,
      providerId: this.id,
      sender: raw.sender || { name: "", address: "" },
      text: raw.text || "",
      attachments: raw.attachments || [],
      timestamp: raw.timestamp || Date.now(),
      status: raw.status || "delivered"
    };
  }
}
