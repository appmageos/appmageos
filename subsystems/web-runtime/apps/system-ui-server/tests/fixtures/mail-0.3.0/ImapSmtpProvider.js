import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";

export default class ImapSmtpProvider extends BaseAccountProvider {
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
      await this._probeSocket(host, port, useSsl);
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
        // No answer at all is not an account failure (TASK-894, First-Run spec §2 rule 6): only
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

  async _probeSocket(host, port, useTls = true) {
    const net = await import("net");
    const tls = await import("tls");

    return new Promise((resolve, reject) => {
      let socket;
      const timeout = 6000;
      let timer = setTimeout(() => {
        if (socket) socket.destroy();
        reject(new Error("Connection timed out"));
      }, timeout);

      const onConnect = () => {
        clearTimeout(timer);
        if (socket) socket.end();
        resolve(true);
      };

      try {
        if (useTls) {
          socket = tls.default.connect({ host, port, timeout, rejectUnauthorized: false }, onConnect);
        } else {
          socket = net.default.createConnection({ host, port, timeout }, onConnect);
        }
        socket.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async fetchMessages(credentials, options = {}, onTokenRefreshed = null) {
    const creds = credentials || {};
    const host = creds.imapHost;
    const port = Number(creds.imapPort || 993);
    const useSsl = creds.imapSsl !== false;
    const email = creds.email;
    const password = creds.password;

    if (!host || !email || !password) {
      throw new Error("Missing IMAP connection credentials (host, email, or password)");
    }

    const net = await import("net");
    const tls = await import("tls");

    return new Promise((resolve, reject) => {
      let socket;
      const timeout = 12000;
      let timer = setTimeout(() => {
        if (socket) socket.destroy();
        reject(new Error(`IMAP connection timed out (${host}:${port})`));
      }, timeout);

      let buffer = "";
      let tagCount = 0;
      const nextTag = () => `A${++tagCount}`;

      const messages = [];
      let currentTag = "";
      let pendingCallback = null;

      const sendCommand = (cmd, cb) => {
        currentTag = nextTag();
        pendingCallback = cb;
        socket.write(`${currentTag} ${cmd}\r\n`);
      };

      const onConnect = () => {
        // Wait for server greeting
      };

      const connectSocket = () => {
        try {
          if (useSsl) {
            socket = tls.default.connect({ host, port, timeout, rejectUnauthorized: false }, onConnect);
          } else {
            socket = net.default.createConnection({ host, port, timeout }, onConnect);
          }
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      };

      connectSocket();

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");

        // Check if server greeting received
        if (tagCount === 0 && buffer.includes("* OK")) {
          buffer = "";
          // Step 1: Login
          sendCommand(`LOGIN "${email.replace(/"/g, '\\"')}" "${password.replace(/"/g, '\\"')}"`, (err, res) => {
            if (err) {
              clearTimeout(timer);
              socket.end();
              return reject(new Error(`IMAP Login failed: ${err}`));
            }
            // Step 2: Select INBOX
            sendCommand(`SELECT "INBOX"`, (err, res) => {
              if (err) {
                clearTimeout(timer);
                socket.end();
                return reject(new Error(`IMAP Select INBOX failed: ${err}`));
              }
              // Step 3: Search messages
              sendCommand(`UID SEARCH ALL`, (err, searchRes) => {
                if (err) {
                  clearTimeout(timer);
                  socket.end();
                  return resolve({ messages: [] });
                }

                const uidMatch = searchRes.match(/\* SEARCH ([\d\s]+)/);
                const uids = uidMatch ? uidMatch[1].trim().split(/\s+/).filter(Boolean) : [];

                if (uids.length === 0) {
                  clearTimeout(timer);
                  socket.write(`${nextTag()} LOGOUT\r\n`);
                  socket.end();
                  return resolve({ messages: [] });
                }

                // Fetch top 30 latest messages
                const fetchUids = uids.slice(-30).join(",");
                sendCommand(`UID FETCH ${fetchUids} (UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER] BODY.PEEK[TEXT])`, (err, fetchRes) => {
                  clearTimeout(timer);
                  socket.write(`${nextTag()} LOGOUT\r\n`);
                  socket.end();

                  // Parse raw IMAP fetch responses into canonical messages
                  const parsedMsgs = this._parseImapFetchResult(fetchRes, creds.id || "imap_acc");
                  resolve({ messages: parsedMsgs, nextCursor: null });
                });
              });
            });
          });
          return;
        }

        // Process active command response
        if (currentTag && buffer.includes(`${currentTag} `)) {
          const resp = buffer;
          buffer = "";
          const isOk = resp.includes(`${currentTag} OK`);
          const cb = pendingCallback;
          pendingCallback = null;
          if (cb) {
            if (isOk) cb(null, resp);
            else cb(new Error(resp), resp);
          }
        }
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  _parseImapFetchResult(rawBuffer, accountId) {
    const messages = [];
    const chunks = rawBuffer.split(/\* \d+ FETCH/g).filter(Boolean);

    for (const chunk of chunks) {
      try {
        const uidMatch = chunk.match(/UID (\d+)/);
        const uid = uidMatch ? uidMatch[1] : `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const flags = chunk.match(/FLAGS \((.*?)\)/)?.[1] || "";
        const isUnread = !flags.includes("\\Seen");
        const isStarred = flags.includes("\\Flagged");

        // Parse headers
        const subject = (chunk.match(/^Subject:\s*(.*)$/im)?.[1] || "(No Subject)").trim();
        const fromRaw = (chunk.match(/^From:\s*(.*)$/im)?.[1] || "").trim();
        const toRaw = (chunk.match(/^To:\s*(.*)$/im)?.[1] || "").trim();
        const msgIdHeader = (chunk.match(/^Message-ID:\s*(.*)$/im)?.[1] || "").trim();
        const dateHeader = (chunk.match(/^Date:\s*(.*)$/im)?.[1] || "").trim();
        const inReplyTo = (chunk.match(/^In-Reply-To:\s*(.*)$/im)?.[1] || "").trim();
        const references = (chunk.match(/^References:\s*(.*)$/im)?.[1] || "").trim();

        const fromMatch = fromRaw.match(/^(.*?)\s*<(.+?)>$/) || [null, fromRaw, fromRaw];
        const fromName = (fromMatch[1] || "").replace(/"/g, "").trim() || fromMatch[2];
        const fromEmail = fromMatch[2] || fromRaw;

        const toList = toRaw.split(",").map(t => {
          const m = t.trim().match(/^(.*?)\s*<(.+?)>$/) || [null, t.trim(), t.trim()];
          return { name: (m[1] || "").replace(/"/g, "").trim(), address: m[2] };
        }).filter(t => t.address);

        // Body extraction
        let bodyText = "";
        let bodyHtml = "";
        const bodyMatch = chunk.match(/\r\n\r\n([\s\S]*)/);
        if (bodyMatch) {
          const rawBody = bodyMatch[1].replace(/\)\r\n$/, "").trim();
          if (rawBody.includes("<html") || rawBody.includes("<div") || rawBody.includes("<p>")) {
            bodyHtml = rawBody;
            bodyText = rawBody.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          } else {
            bodyText = rawBody;
            bodyHtml = `<pre style="font-family:inherit;white-space:pre-wrap;">${rawBody}</pre>`;
          }
        }

        messages.push({
          id: `imap_${uid}`,
          providerMessageId: uid,
          threadId: inReplyTo || msgIdHeader || `th_imap_${uid}`,
          messageIdHeader: msgIdHeader,
          inReplyTo: inReplyTo || null,
          references: references || null,
          accountId,
          folderId: "inbox",
          from: { name: fromName, address: fromEmail },
          to: toList,
          subject,
          snippet: (bodyText || "").slice(0, 120),
          bodyText,
          bodyHtml: bodyHtml || bodyText,
          date: dateHeader ? new Date(dateHeader).toISOString() : new Date().toISOString(),
          flags: {
            unread: isUnread,
            starred: isStarred,
            draft: false,
            trashed: false,
            archived: false
          }
        });
      } catch (err) {}
    }

    return messages;
  }

  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    const creds = credentials || {};
    const host = creds.smtpHost;
    const port = Number(creds.smtpPort || 587);
    const useSsl = creds.smtpSsl !== false && (port === 465);
    const email = creds.email;
    const password = creds.password;

    if (!host || !email || !password) {
      throw new Error("Missing SMTP connection credentials (host, email, or password)");
    }

    const net = await import("net");
    const tls = await import("tls");
    const crypto = await import("crypto");

    const fromAddress = draft.from || email;
    const toAddresses = (draft.to || []).map(t => typeof t === "string" ? t : (t.address || t.email)).filter(Boolean);
    const ccAddresses = (draft.cc || []).map(t => typeof t === "string" ? t : (t.address || t.email)).filter(Boolean);
    const bccAddresses = (draft.bcc || []).map(t => typeof t === "string" ? t : (t.address || t.email)).filter(Boolean);
    const allRecipients = Array.from(new Set([...toAddresses, ...ccAddresses, ...bccAddresses]));

    if (allRecipients.length === 0) {
      throw new Error("No recipient addresses provided for SMTP delivery");
    }

    const messageId = `<${crypto.randomUUID()}@appmage.online>`;
    const dateStr = new Date().toUTCString();

    let rawMime = `From: ${fromAddress}\r\n`;
    rawMime += `To: ${toAddresses.join(", ")}\r\n`;
    if (ccAddresses.length > 0) rawMime += `Cc: ${ccAddresses.join(", ")}\r\n`;
    rawMime += `Subject: =?UTF-8?B?${Buffer.from(draft.subject || "").toString("base64")}?=\r\n`;
    rawMime += `Date: ${dateStr}\r\n`;
    rawMime += `Message-ID: ${messageId}\r\n`;
    if (draft.inReplyTo) rawMime += `In-Reply-To: ${draft.inReplyTo}\r\n`;
    if (draft.references) rawMime += `References: ${draft.references}\r\n`;
    rawMime += `MIME-Version: 1.0\r\n`;

    const attachments = draft.attachments || [];
    if (attachments.length > 0) {
      const boundary = `====AppMage_SMTP_${crypto.randomBytes(8).toString("hex")}====`;
      rawMime += `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n`;
      rawMime += `--${boundary}\r\n`;
      if (draft.bodyHtml) {
        rawMime += `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(draft.bodyHtml).toString("base64")}\r\n\r\n`;
      } else {
        rawMime += `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(draft.bodyText || "").toString("base64")}\r\n\r\n`;
      }
      for (const att of attachments) {
        rawMime += `--${boundary}\r\n`;
        rawMime += `Content-Type: ${att.contentType || "application/octet-stream"}; name="${att.filename || "attachment"}"\r\n`;
        rawMime += `Content-Disposition: attachment; filename="${att.filename || "attachment"}"\r\n`;
        rawMime += `Content-Transfer-Encoding: base64\r\n\r\n${att.dataBase64 || ""}\r\n\r\n`;
      }
      rawMime += `--${boundary}--\r\n`;
    } else {
      if (draft.bodyHtml) {
        rawMime += `Content-Type: text/html; charset=utf-8\r\n\r\n${draft.bodyHtml}`;
      } else {
        rawMime += `Content-Type: text/plain; charset=utf-8\r\n\r\n${draft.bodyText || ""}`;
      }
    }

    return new Promise((resolve, reject) => {
      let socket;
      const timeout = 15000;
      let timer = setTimeout(() => {
        if (socket) socket.destroy();
        reject(new Error(`SMTP connection timed out (${host}:${port})`));
      }, timeout);

      let step = 0;
      const steps = [
        `EHLO appmage.local`,
        `AUTH LOGIN`,
        Buffer.from(email).toString("base64"),
        Buffer.from(password).toString("base64"),
        `MAIL FROM:<${fromAddress}>`,
        ...allRecipients.map(r => `RCPT TO:<${r}>`),
        `DATA`,
        `${rawMime}\r\n.`,
        `QUIT`
      ];

      const onConnect = () => {
        // Wait for 220 banner
      };

      try {
        if (useSsl) {
          socket = tls.default.connect({ host, port, timeout, rejectUnauthorized: false }, onConnect);
        } else {
          socket = net.default.createConnection({ host, port, timeout }, onConnect);
        }
      } catch (err) {
        clearTimeout(timer);
        return reject(err);
      }

      socket.on("data", (chunk) => {
        const line = chunk.toString("utf-8");
        const code = parseInt(line.slice(0, 3), 10);

        if (code >= 400) {
          clearTimeout(timer);
          socket.write("QUIT\r\n");
          socket.end();
          return reject(new Error(`SMTP Error ${code}: ${line.trim()}`));
        }

        if (step < steps.length) {
          const nextCmd = steps[step++];
          socket.write(`${nextCmd}\r\n`);
        } else {
          clearTimeout(timer);
          socket.end();
          resolve({ success: true, messageId });
        }
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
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
