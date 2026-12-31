import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";
import { ImapMailbox } from "../../mail/boxes/ImapMailbox.js";
import { ImapSession } from "../../mail/boxes/ImapSession.js";
import { buildMimeMessage, mailbox } from "../../mail/mimeMessage.js";
import { sendOverSmtp } from "../../mail/smtpSend.js";

export default class ImapSmtpProvider extends BaseAccountProvider {
  /** An extra certificate authority for tests; people add theirs to the computer's trust store. */
  constructor({ ca } = {}) { super(); this._ca = ca; }

  static id = "imap-smtp";
  static name = "Custom Email (IMAP / SMTP / POP3)";
  static icon = "bi bi-envelope-at-fill";
  static category = "standard_protocols";
  static supportedServices = ["mail"];
  static authMode = "credentials";
  static authType = "credentials";
  static capabilities = ["mail"];

  getAuthSpec() {
    return {
      type: "form_fields",
      fields: [
        { name: "email", label: "Email Address", type: "email", required: true },
        { name: "password", label: "Password / App Password", type: "password", required: true },
        { name: "imapHost", label: "Incoming IMAP Server", type: "text", placeholder: "imap.example.com", required: true },
        { name: "imapPort", label: "IMAP Port", type: "number", default: 993 },
        { name: "imapSsl", label: "IMAP SSL/TLS", type: "boolean", default: true },
        { name: "smtpHost", label: "Outgoing SMTP Server", type: "text", placeholder: "smtp.example.com", required: true },
        { name: "smtpPort", label: "SMTP Port", type: "number", default: 587 },
        { name: "smtpSsl", label: "SMTP SSL/TLS", type: "boolean", default: true }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.email || !payload?.password || !payload?.imapHost || !payload?.smtpHost) {
      throw new Error("Missing required IMAP/SMTP connection settings");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    const host = creds.imapHost || account.config?.imapHost;
    const port = Number(creds.imapPort || account.config?.imapPort || 993);
    const useSsl = (creds.imapSsl ?? account.config?.imapSsl) !== false;

    if (!host || !creds.email) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing IMAP host or email",
        services: { mail: { healthy: false, status: "action_required" } },
        latencyMs: 0
      };
    }

    const startTime = Date.now();
    try {
      const session = await ImapSession.open({ host, port, ssl: useSsl, user: creds.email, password: creds.password, ca: this._ca });
      session.close();
      const latencyMs = Date.now() - startTime;
      return {
        healthy: true,
        status: "connected",
        user: creds.email,
        services: {
          mail: { healthy: true, status: "connected", lastChecked: new Date().toISOString() }
        },
        latencyMs
      };
    } catch (err) {
        // No answer at all is not an account failure (First-Run spec §2 rule 6): only
        // the provider rejecting the credentials marks the account; the caller keeps it as is.
        if (!isExplicitRejection(err)) throw err;
      return {
        healthy: false,
        status: "action_required",
        message: `IMAP connection failed (${host}:${port}): ${err.message}`,
        services: {
          mail: { healthy: false, status: "action_required", error: err.message }
        },
        latencyMs: Date.now() - startTime
      };
    }
  }

  /** The mailbox MailSync reads and changes. */
  async openMailbox(credentials) {
    const { imapHost: host, imapPort, imapSsl, email: user, password } = credentials || {};
    if (!host || !user || !password) throw new Error("Missing IMAP connection credentials (host, email, or password)");
    return ImapMailbox.open({ host, port: Number(imapPort || 993), ssl: imapSsl !== false, user, password, ca: this._ca });
  }

  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    const creds = credentials || {};
    const host = creds.smtpHost;
    const port = Number(creds.smtpPort || 587);
    const email = creds.email;
    const password = creds.password;

    if (!host || !email || !password) {
      throw new Error("Missing SMTP connection credentials (host, email, or password)");
    }

    const recipients = [...new Set([...(draft.to || []), ...(draft.cc || []), ...(draft.bcc || [])].map(r => mailbox(r).address).filter(Boolean))];
    if (recipients.length === 0) throw new Error("No recipient addresses provided for SMTP delivery");
    const from = draft.from || email;
    const { raw, messageId } = buildMimeMessage({ ...draft, from });
    await sendOverSmtp({ host, port, user: email, password, from: mailbox(from).address, recipients, raw, ca: this._ca });
    return { success: true, messageId };
  }

  toCanonicalMessage(imapMsg) {
    return super.toCanonicalMessage({
      id: imapMsg.uid ? `imap_${imapMsg.uid}` : imapMsg.id,
      threadId: imapMsg.messageId || imapMsg.id,
      accountId: imapMsg.accountId,
      from: imapMsg.from || { name: "", address: "" },
      to: imapMsg.to || [],
      subject: imapMsg.subject || "(No Subject)",
      snippet: imapMsg.bodyText ? imapMsg.bodyText.slice(0, 100) : "",
      bodyText: imapMsg.bodyText || "",
      bodyHtml: imapMsg.bodyHtml || "",
      date: imapMsg.date || new Date().toISOString(),
      flags: {
        unread: !(imapMsg.flags || []).includes("\\Seen"),
        starred: (imapMsg.flags || []).includes("\\Flagged"),
        draft: (imapMsg.flags || []).includes("\\Draft")
      },
      providerSpecific: {
        uid: imapMsg.uid,
        mailbox: imapMsg.mailbox || "INBOX"
      }
    });
  }
}
