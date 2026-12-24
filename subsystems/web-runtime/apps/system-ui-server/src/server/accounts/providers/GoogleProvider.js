import { guestsAfter } from "../guestList.js";
import { randomBytes } from "node:crypto";
import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection, providerAnswerError } from "../accountFailure.js";
import { serverSecret } from "../../../../../user-session-server/src/runtime-kit/index.js";

export default class GoogleProvider extends BaseAccountProvider {
  static id = "google";
  static name = "Google (Gmail, Calendar, Contacts, Chat)";
  static icon = "bi bi-google";
  static category = "email_productivity";
  static supportedServices = ["mail", "calendar", "contacts", "chat", "files"];
  static authMode = "oauth2";
  static authType = "oauth2";
  static capabilities = ["mail", "calendar", "contacts", "chat", "files"];

  /**
   * What the guests of an event get when it changes. `choices`: each notifyAttendees value this account follows, as it
   * writes it. `quietReachesGuests`: without a mail Google still puts the event, and every change of it, in the calendar of
   * a guest who has a Google account, so "none" is no private change.
   */
  guestNotices = Object.freeze({ choices: Object.freeze({ all: "all", external_only: "externalOnly", none: "none" }), quietReachesGuests: true });

  /** The query of a calendar write that carries the person's choice; without one all guests are told. */
  _sendUpdates(notifyAttendees) {
    const { choices } = this.guestNotices;
    return `sendUpdates=${Object.hasOwn(choices, notifyAttendees ?? "") ? choices[notifyAttendees] : choices.all}`;
  }

  clientId = process.env.APPMAGE_GOOGLE_CLIENT_ID || "315582913888-pis9h0li13ek4vocs4d7i1cdlaq6ivlp.apps.googleusercontent.com";
  // Secrets are injected into the service environment (or supplied for the
  // one OAuth transaction); they must never be compiled into the app or
  // returned by the provider catalog RPC.
  clientSecret = serverSecret("APPMAGE_GOOGLE_CLIENT_SECRET");

  getAuthSpec() {
    return {
      type: "oauth2",
      authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      userInfoUrl: "https://www.googleapis.com/oauth2/v3/userinfo",
      clientId: this.clientId,
      requiresClientSecret: true,
      pkce: true,
      scopes: {
        identity: ["openid", "email", "profile"],
        mail: ["https://mail.google.com/"],
        calendar: ["https://www.googleapis.com/auth/calendar"],
        contacts: [
          "https://www.googleapis.com/auth/contacts",
          "https://www.googleapis.com/auth/contacts.other.readonly"
        ],
        chat: ["https://www.googleapis.com/auth/chat.spaces"],
        files: ["https://www.googleapis.com/auth/drive.readonly"]
      }
    };
  }

  async validateCredentials(payload) {
    if (!payload?.accessToken && !payload?.code && !payload?.refreshToken) {
      throw new Error("Invalid Google OAuth credentials");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    if (!creds.accessToken && !creds.refreshToken) {
      return {
        healthy: false,
        status: "action_required",
        message: "No credentials found for account",
        services: this._buildServiceStatus(account, false, "action_required"),
        latencyMs: 0
      };
    }

    const startTime = Date.now();
    let currentToken = creds.accessToken;
    let verified = false;
    let verifiedData = null;

    // Step 1: Live HTTPS check against Google's UserInfo API
    if (currentToken) {
      try {
        verifiedData = await this._httpGet("https://www.googleapis.com/oauth2/v3/userinfo", currentToken);
        verified = Boolean(verifiedData?.email || verifiedData?.sub);
      } catch (err) {
        // Access token may be expired; will attempt refresh below. Without a refresh token, no
        // answer at all is not a rejection.
        if (!creds.refreshToken && !isExplicitRejection(err)) throw err;
      }
    }

    // Step 2: If expired, attempt real live refresh against Google OAuth token endpoint
    if (!verified && creds.refreshToken) {
      try {
        const renewed = await this.refreshToken(account, creds);
        currentToken = renewed.accessToken;
        verifiedData = await this._httpGet("https://www.googleapis.com/oauth2/v3/userinfo", currentToken);
        verified = Boolean(verifiedData?.email || verifiedData?.sub);
      } catch (err) {
        // Only the provider saying no means signing in again; no answer at all is not an account
        // failure (First-Run spec §2 rule 6): the caller keeps the account as it is.
        if (!isExplicitRejection(err)) throw err;
        return {
          healthy: false,
          status: "action_required",
          message: `OAuth token verification and refresh failed: ${err.message}`,
          services: this._buildServiceStatus(account, false, "action_required"),
          latencyMs: Date.now() - startTime
        };
      }
    }

    const latencyMs = Date.now() - startTime;
    const serviceHealth = {};

    for (const service of this.supportedServices) {
      const isEnabled = account?.services?.[service]?.enabled ?? true;
      if (!isEnabled) {
        serviceHealth[service] = { healthy: true, status: "disabled" };
      } else if (!verified) {
        serviceHealth[service] = { healthy: false, status: "action_required" };
      } else {
        serviceHealth[service] = {
          healthy: true,
          status: "connected",
          lastChecked: new Date().toISOString()
        };
      }
    }

    return {
      healthy: verified,
      status: verified ? "connected" : "action_required",
      user: verifiedData?.email || account.username,
      services: serviceHealth,
      latencyMs
    };
  }

  async refreshToken(account, credentials) {
    if (!credentials?.refreshToken) throw new Error("No Google refresh token available");

    const authSpec = this.getAuthSpec();
    const clientId = this.clientId || authSpec.clientId;
    const clientSecret = this.clientSecret || authSpec.clientSecret;

    const postData = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
      client_id: clientId,
      client_secret: clientSecret
    }).toString();

    const res = await this._httpPost("https://oauth2.googleapis.com/token", postData, "application/x-www-form-urlencoded");
    if (!res?.access_token) {
      throw new Error(res?.error_description || res?.error || "Failed to refresh Google token");
    }

    return {
      ...credentials,
      accessToken: res.access_token,
      expiresAt: Date.now() + ((res.expires_in || 3600) * 1000),
      idToken: res.id_token || credentials.idToken
    };
  }

  _buildServiceStatus(account, healthy, status) {
    const s = {};
    for (const service of this.supportedServices) {
      s[service] = { healthy, status };
    }
    return s;
  }

  async _httpGet(urlStr, bearerToken) {
    const https = await import("https");
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const req = https.default.request(parsed, {
        method: "GET",
        headers: {
          "Authorization": `Bearer ${bearerToken}`,
          "Accept": "application/json",
          "User-Agent": "AppMageOS-AccountService/1.0"
        },
        timeout: 8000
      }, (res) => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(providerAnswerError(res.statusCode, json));
          } catch (e) {
            reject(new Error(`Invalid response: ${data.slice(0, 100)}`));
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" })); });
      req.end();
    });
  }

  async _httpPost(urlStr, body, contentType = "application/json", accessToken = null) {
    const https = await import("https");
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const headers = {
        "Content-Type": contentType,
        "Content-Length": Buffer.byteLength(body),
        "Accept": "application/json",
        "User-Agent": "AppMageOS-AccountService/1.0"
      };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const req = https.default.request(parsed, {
        method: "POST",
        headers,
        timeout: 10000
      }, (res) => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try {
            const json = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(providerAnswerError(res.statusCode, json));
          } catch (e) {
            reject(new Error(`Invalid response: ${data.slice(0, 100)}`));
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" })); });
      req.write(body);
      req.end();
    });
  }

  async _httpPatch(urlStr, body, contentType = "application/json", accessToken = null, extraHeaders = {}) {
    const https = await import("https");
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const headers = {
        "Content-Type": contentType,
        "Content-Length": Buffer.byteLength(body),
        "Accept": "application/json",
        "User-Agent": "AppMageOS-AccountService/1.0",
        ...extraHeaders
      };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const req = https.default.request(parsed, {
        method: "PATCH",
        headers,
        timeout: 10000
      }, (res) => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          try {
            const json = data ? JSON.parse(data) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(providerAnswerError(res.statusCode, json));
          } catch (e) {
            reject(new Error(`Invalid response: ${data.slice(0, 100)}`));
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" })); });
      req.write(body);
      req.end();
    });
  }

  async _httpDelete(urlStr, accessToken = null) {
    const https = await import("https");
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const headers = {
        "Accept": "application/json",
        "User-Agent": "AppMageOS-AccountService/1.0"
      };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const req = https.default.request(parsed, {
        method: "DELETE",
        headers,
        timeout: 10000
      }, (res) => {
        let data = "";
        res.on("data", chunk => data += chunk);
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300 || res.statusCode === 404) {
            resolve({ success: true, statusCode: res.statusCode });
          } else {
            try {
              const json = JSON.parse(data);
              reject(providerAnswerError(res.statusCode, json));
            } catch {
              reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 100)}`));
            }
          }
        });
      });
      req.on("error", reject);
      req.on("timeout", () => { req.destroy(); reject(Object.assign(new Error("Request timed out"), { name: "TimeoutError", code: "ETIMEDOUT" })); });
      req.end();
    });
  }

  toCanonicalMessage(gmailMsg) {
    return super.toCanonicalMessage({
      id: gmailMsg.id,
      threadId: gmailMsg.threadId,
      accountId: gmailMsg.accountId,
      from: gmailMsg.from || { name: "Sender", address: "sender@gmail.com" },
      to: gmailMsg.to || [],
      subject: gmailMsg.subject || gmailMsg.snippet || "(No Subject)",
      snippet: gmailMsg.snippet || "",
      bodyHtml: gmailMsg.bodyHtml || "",
      bodyText: gmailMsg.bodyText || "",
      date: gmailMsg.internalDate ? new Date(Number(gmailMsg.internalDate)).toISOString() : gmailMsg.date,
      flags: {
        unread: gmailMsg.flags?.unread !== undefined ? Boolean(gmailMsg.flags.unread) : (gmailMsg.labelIds ? gmailMsg.labelIds.includes("UNREAD") : true),
        starred: gmailMsg.flags?.starred !== undefined ? Boolean(gmailMsg.flags.starred) : (gmailMsg.labelIds ? gmailMsg.labelIds.includes("STARRED") : false),
        archived: gmailMsg.flags?.archived !== undefined ? Boolean(gmailMsg.flags.archived) : (gmailMsg.labelIds ? !gmailMsg.labelIds.includes("INBOX") : false)
      },
      providerSpecific: {
        labelIds: gmailMsg.labelIds || [],
        historyId: gmailMsg.historyId
      }
    });
  }

  toProviderMessage(canonicalDraft) {
    return {
      raw: Buffer.from(
        `From: ${canonicalDraft.from?.address || "me"}\r\n` +
        `To: ${(canonicalDraft.to || []).map(t => t.address || t).join(", ")}\r\n` +
        `Subject: ${canonicalDraft.subject}\r\n\r\n` +
        `${canonicalDraft.bodyText || canonicalDraft.bodyHtml || ""}`
      ).toString("base64url")
    };
  }

  async fetchMessages(credentials, options = {}, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google access token or refresh token available for Mail sync");
    }

    let token = credentials.accessToken;
    const maxResults = options.limit || 50;
    const query = options.query || "";

    const executeList = async (accessToken) => {
      const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
      return this._httpGet(url, accessToken);
    };

    let listRes;
    try {
      listRes = await executeList(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        listRes = await executeList(token);
      } else {
        throw err;
      }
    }

    const messagesSummary = listRes.messages || [];
    const knownIds = options.knownIds ? new Set(options.knownIds) : null;
    // Fast incremental sync: Only fetch full message payloads for unseen messages
    const itemsToFetch = knownIds ? messagesSummary.filter(item => !knownIds.has(`gmsg_${item.id}`) && !knownIds.has(item.id)) : messagesSummary;
    const detailedMessages = [];
    const batchSize = 10;

    for (let i = 0; i < itemsToFetch.length; i += batchSize) {
      const chunk = itemsToFetch.slice(i, i + batchSize);
      const chunkResults = await Promise.all(chunk.map(async (item) => {
        try {
          const msgDetail = await this._httpGet(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=full`, token);
          const headers = msgDetail.payload?.headers || [];
          const getHeader = (name) => headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value || "";

          let bodyText = "";
          let bodyHtml = "";

          const parseParts = (part) => {
            if (part.mimeType === "text/plain" && part.body?.data) {
              bodyText += Buffer.from(part.body.data, "base64url").toString("utf-8");
            } else if (part.mimeType === "text/html" && part.body?.data) {
              bodyHtml += Buffer.from(part.body.data, "base64url").toString("utf-8");
            }
            if (part.parts) {
              for (const sub of part.parts) parseParts(sub);
            }
          };

          if (msgDetail.payload) parseParts(msgDetail.payload);
          if (!bodyText && !bodyHtml && msgDetail.snippet) {
            bodyText = msgDetail.snippet;
          }

          const fromHeader = getHeader("From");
          const fromMatch = fromHeader.match(/^(.*?)\s*<(.+?)>$/) || [null, fromHeader, fromHeader];
          const fromName = (fromMatch[1] || "").replace(/"/g, "").trim() || fromMatch[2];
          const fromEmail = fromMatch[2] || fromHeader;

          const toHeaders = (getHeader("To") || "").split(",").map(t => t.trim()).filter(Boolean).map(t => {
            const m = t.match(/^(.*?)\s*<(.+?)>$/) || [null, t, t];
            return { name: (m[1] || "").replace(/"/g, "").trim(), address: m[2] };
          });

          const labels = msgDetail.labelIds || [];
          const isUnread = labels.includes("UNREAD");
          const isStarred = labels.includes("STARRED");
          const isDraft = labels.includes("DRAFT");
          const isTrash = labels.includes("TRASH");

          let folderRole = "inbox";
          if (labels.includes("INBOX")) folderRole = "inbox";
          else if (labels.includes("SENT")) folderRole = "sent";
          else if (isDraft) folderRole = "drafts";
          else if (isTrash) folderRole = "trash";
          else if (labels.includes("SPAM")) folderRole = "spam";

          return {
            id: `gmsg_${msgDetail.id}`,
            providerMessageId: msgDetail.id,
            threadId: `gth_${msgDetail.threadId}`,
            messageIdHeader: getHeader("Message-ID"),
            inReplyTo: getHeader("In-Reply-To"),
            references: getHeader("References"),
            from: { name: fromName, address: fromEmail },
            to: toHeaders,
            subject: getHeader("Subject") || "(No Subject)",
            snippet: msgDetail.snippet || "",
            bodyText,
            bodyHtml: bodyHtml || bodyText,
            date: new Date(Number(msgDetail.internalDate || Date.now())).toISOString(),
            folderId: folderRole,
            flags: {
              unread: isUnread,
              starred: isStarred,
              draft: isDraft,
              trashed: isTrash,
              archived: !labels.includes("INBOX") && !isTrash && !isDraft
            },
            sizeBytes: msgDetail.sizeEstimate || 0
          };
        } catch (err) {
          return null;
        }
      }));

      for (const m of chunkResults) {
        if (m) detailedMessages.push(m);
      }
    }

    return {
      messages: detailedMessages,
      nextCursor: listRes.nextPageToken || null
    };
  }

  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google credentials available for sending mail");
    }

    let token = credentials.accessToken;

    const fromAddress = draft.from || credentials.email || credentials.user || "me";
    const toAddresses = (draft.to || []).map(t => typeof t === "string" ? t : (t.address || t.email)).join(", ");
    const ccAddresses = (draft.cc || []).map(t => typeof t === "string" ? t : (t.address || t.email)).join(", ");
    const bccAddresses = (draft.bcc || []).map(t => typeof t === "string" ? t : (t.address || t.email)).join(", ");
    
    const messageId = `<${crypto.randomUUID()}@appmage.online>`;
    const dateStr = new Date().toUTCString();

    const formatMsgId = (id) => {
      if (!id) return "";
      const trimmed = id.trim();
      if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
      return `<${trimmed}>`;
    };

    let rawMime = `From: ${fromAddress}\r\n`;
    rawMime += `To: ${toAddresses}\r\n`;
    if (ccAddresses) rawMime += `Cc: ${ccAddresses}\r\n`;
    if (bccAddresses) rawMime += `Bcc: ${bccAddresses}\r\n`;
    rawMime += `Subject: =?UTF-8?B?${Buffer.from(draft.subject || "").toString("base64")}?=\r\n`;
    rawMime += `Date: ${dateStr}\r\n`;
    rawMime += `Message-ID: ${messageId}\r\n`;
    if (draft.inReplyTo) {
      rawMime += `In-Reply-To: ${formatMsgId(draft.inReplyTo)}\r\n`;
    }
    if (draft.references) {
      const refs = Array.isArray(draft.references) ? draft.references.map(formatMsgId).join(" ") : draft.references.split(/\s+/).map(formatMsgId).join(" ");
      rawMime += `References: ${refs}\r\n`;
    }
    rawMime += `MIME-Version: 1.0\r\n`;
    
    const attachments = draft.attachments || [];
    if (attachments.length > 0) {
      // The global `crypto` is Web Crypto, without randomBytes: s07 on the default VM 2026-12-11, the first mail with a file
      // failed "crypto.randomBytes is not a function" and was queued in the outbox.
      const boundary = `====AppMage_Boundary_${randomBytes(8).toString("hex")}====`;
      rawMime += `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n`;
      
      // Text / HTML body part
      rawMime += `--${boundary}\r\n`;
      if (draft.bodyHtml) {
        rawMime += `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(draft.bodyHtml).toString("base64")}\r\n\r\n`;
      } else {
        rawMime += `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(draft.bodyText || "").toString("base64")}\r\n\r\n`;
      }

      // Attachment parts
      for (const att of attachments) {
        const contentType = att.contentType || "application/octet-stream";
        const filename = att.filename || "attachment";
        const base64Data = att.dataBase64 || (att.data ? Buffer.from(att.data).toString("base64") : "");
        rawMime += `--${boundary}\r\n`;
        rawMime += `Content-Type: ${contentType}; name="${filename}"\r\n`;
        rawMime += `Content-Disposition: attachment; filename="${filename}"\r\n`;
        rawMime += `Content-Transfer-Encoding: base64\r\n\r\n`;
        rawMime += `${String(base64Data).replace(/.{1,76}/gu, "$&\r\n")}\r\n`; // MIME lines stay under 78 characters
      }
      rawMime += `--${boundary}--\r\n`;
    } else {
      if (draft.bodyHtml) {
        rawMime += `Content-Type: text/html; charset=utf-8\r\n\r\n${draft.bodyHtml}`;
      } else {
        rawMime += `Content-Type: text/plain; charset=utf-8\r\n\r\n${draft.bodyText || ""}`;
      }
    }

    let cleanThreadId = draft.providerThreadId || draft.threadId || "";
    if (cleanThreadId.startsWith("gth_")) cleanThreadId = cleanThreadId.slice(4);
    if (cleanThreadId.startsWith("th_")) cleanThreadId = ""; // local synthetic thread id

    const payload = JSON.stringify({
      raw: Buffer.from(rawMime).toString("base64url"),
      ...(cleanThreadId ? { threadId: cleanThreadId } : {})
    });

    const executeSend = async (accessToken) => {
      return this._httpPost("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", payload, "application/json", accessToken);
    };

    try {
      return await executeSend(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication") || err.message.includes("missing required authentication")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return await executeSend(token);
      }
      throw err;
    }
  }

  /** The local ids for a message Gmail accepted from messages/send ({ id, threadId }), matching fetchMessages. */
  localIdsForSent(sendResult) {
    if (!sendResult?.id) return null;
    return { id: `gmsg_${sendResult.id}`, providerMessageId: sendResult.id, threadId: sendResult.threadId ? `gth_${sendResult.threadId}` : null };
  }

  /** Runs one Gmail call with the stored token, renewing it once on an authentication failure. Errors are thrown, never swallowed. */
  async _withGmailToken(credentials, onTokenRefreshed, call) {
    if (!credentials?.accessToken && !credentials?.refreshToken) throw new Error("No Google credentials available for Mail");
    try {
      return await call(credentials.accessToken);
    } catch (err) {
      if (!/401|invalid authentication|missing required authentication/iu.test(String(err?.message || ""))) throw err;
      const renewed = await this.refreshToken({ id: "temp" }, credentials);
      if (onTokenRefreshed) await onTokenRefreshed(renewed);
      return await call(renewed.accessToken);
    }
  }

  _gmailMessageUrl(providerMessageId, action = "") {
    return `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(String(providerMessageId))}${action ? `/${action}` : ""}`;
  }

  /**
   * Read, starred, archived and trashed state on Gmail (Mail usage.md M2). archived maps to the INBOX
   * label, trashed to the trash/untrash endpoints. Throws when Gmail refuses, so callers never record
   * a change Gmail did not make.
   */
  async setFlags(credentials, providerMessageId, flags = {}, onTokenRefreshed = null) {
    const addLabelIds = [];
    const removeLabelIds = [];
    if (flags.unread === false) removeLabelIds.push("UNREAD");
    if (flags.unread === true) addLabelIds.push("UNREAD");
    if (flags.starred === true) addLabelIds.push("STARRED");
    if (flags.starred === false) removeLabelIds.push("STARRED");
    if (flags.archived === true) removeLabelIds.push("INBOX");
    if (flags.archived === false) addLabelIds.push("INBOX");
    let result = null;
    if (flags.trashed === true || flags.trashed === false) {
      const action = flags.trashed ? "trash" : "untrash";
      result = await this._withGmailToken(credentials, onTokenRefreshed, (token) => this._httpPost(this._gmailMessageUrl(providerMessageId, action), "", "application/json", token));
    }
    if (addLabelIds.length || removeLabelIds.length) {
      const payload = JSON.stringify({ addLabelIds, removeLabelIds });
      result = await this._withGmailToken(credentials, onTokenRefreshed, (token) => this._httpPost(this._gmailMessageUrl(providerMessageId, "modify"), payload, "application/json", token));
    }
    return result;
  }

  /** Moves one message between Gmail's inbox, archive and trash (usage.md M2). Custom folders are not Gmail labels here. */
  async moveMessage(credentials, providerMessageId, targetFolderId, onTokenRefreshed = null) {
    if (targetFolderId === "archive") return this.setFlags(credentials, providerMessageId, { archived: true }, onTokenRefreshed);
    if (targetFolderId === "trash") return this.setFlags(credentials, providerMessageId, { trashed: true }, onTokenRefreshed);
    if (targetFolderId === "inbox") {
      await this.setFlags(credentials, providerMessageId, { trashed: false }, onTokenRefreshed);
      return this.setFlags(credentials, providerMessageId, { archived: false }, onTokenRefreshed);
    }
    throw Object.assign(new Error(`Gmail has no folder "${targetFolderId}" to move to`), { code: "MAIL_MOVE_UNSUPPORTED" });
  }

  /** Ids of the messages in Gmail's inbox (newest first); complete is false when the inbox has more than were listed. */
  async listInboxIds(credentials, { limit = 500 } = {}, onTokenRefreshed = null) {
    const ids = new Set();
    let pageToken = null;
    do {
      const url = `https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=INBOX&maxResults=${Math.min(500, limit)}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
      const res = await this._withGmailToken(credentials, onTokenRefreshed, (token) => this._httpGet(url, token));
      for (const m of res?.messages || []) ids.add(m.id);
      pageToken = res?.nextPageToken || null;
    } while (pageToken && ids.size < limit);
    return { ids, complete: !pageToken };
  }

  async fetchContacts(credentials, cursor = null, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google access token or refresh token available for Contacts sync");
    }

    const fields = "names,emailAddresses,phoneNumbers,organizations,photos,biographies";
    let token = credentials.accessToken;

    const executeRequest = async (accessToken) => {
      let url = `https://people.googleapis.com/v1/people/me/connections?personFields=${fields}&pageSize=1000`;
      if (cursor) {
        url += `&syncToken=${encodeURIComponent(cursor)}`;
      }
      try {
        return await this._httpGet(url, accessToken);
      } catch (err) {
        if (cursor && (err.message?.includes("410") || err.message?.includes("expired") || err.message?.includes("syncToken"))) {
          url = `https://people.googleapis.com/v1/people/me/connections?personFields=${fields}&pageSize=1000`;
          return await this._httpGet(url, accessToken);
        }
        throw err;
      }
    };

    let response;
    try {
      if (!token && credentials.refreshToken) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (typeof onTokenRefreshed === "function") await onTokenRefreshed(renewed);
      }
      response = await executeRequest(token);
    } catch (err) {
      if (credentials?.refreshToken && (err.message?.includes("invalid authentication") || err.message?.includes("401") || err.message?.includes("UNAUTHENTICATED") || err.message?.includes("Expected OAuth 2"))) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (typeof onTokenRefreshed === "function") await onTokenRefreshed(renewed);
        response = await executeRequest(token);
      } else {
        throw err;
      }
    }

    const connections = response.connections || [];
    let otherConnections = [];
    try {
      const otherRes = await this._httpGet("https://people.googleapis.com/v1/otherContacts?readMask=names,emailAddresses,phoneNumbers,photos&pageSize=1000", token);
      otherConnections = otherRes.otherContacts || [];
      this.log.info(`Fetched ${otherConnections.length} otherContacts from Google People API`);
    } catch (err) {
      this.log.warn(`otherContacts fetch note: ${err.message}`);
    }

    const allPeople = [...connections, ...otherConnections];
    const normalized = allPeople.map(person => {
      const name = person.names?.[0]?.displayName || "";
      const phones = (person.phoneNumbers || []).map(p => ({
        value: p.value,
        label: p.type || "mobile"
      }));
      const emails = (person.emailAddresses || []).map(e => ({
        value: e.value,
        label: e.type || "work"
      }));
      const organizations = (person.organizations || []).map(o => ({
        name: o.name || "",
        title: o.title || ""
      }));
      const notes = (person.biographies || []).map(b => ({
        text: b.value || ""
      }));
      const photoUrl = person.photos?.[0]?.url || null;

      return {
        providerContactId: person.resourceName,
        etag: person.etag || null,
        name: name || emails[0]?.value || phones[0]?.value || "Google Contact",
        photoUrl,
        phones,
        emails,
        organizations,
        notes
      };
    });

    return {
      contacts: normalized,
      nextSyncCursor: response.nextSyncToken || response.nextPageToken || null
    };
  }

  // ==========================================
  // GOOGLE CALENDAR API INTEGRATION
  // ==========================================

  async fetchCalendars(credentials, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google access token or refresh token available for Calendar sync");
    }

    let token = credentials.accessToken;
    const execute = async (accessToken) => {
      return this._httpGet("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=100", accessToken);
    };

    let res;
    try {
      if (!token && credentials.refreshToken) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
      }
      res = await execute(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        res = await execute(token);
      } else {
        throw err;
      }
    }

    const items = res.items || [];
    return items.map(item => {
      const isOwner = item.accessRole === "owner";
      const isWriter = item.accessRole === "writer" || isOwner;
      const isReader = item.accessRole === "reader" || isWriter;

      const capabilities = {
        read: isReader,
        create: isWriter,
        update: isWriter,
        delete: isOwner,
        respondToInvites: isReader,
        inviteAttendees: isWriter,
        recurrence: isWriter,
        editOccurrence: isWriter,
        editFollowingOccurrences: isWriter,
        reminders: true,
        conferenceLinks: true,
        createConference: isWriter,
        attachments: false,
        freeBusy: true,
        specialEventTypes: ["default", "focusTime", "outOfOffice", "workingLocation", "birthday"]
      };

      return {
        providerCalendarId: item.id,
        name: item.summaryOverride || item.summary || "Google Calendar",
        description: item.description || null,
        timezone: item.timeZone || "UTC",
        color: item.backgroundColor || "#3b82f6",
        foregroundColor: item.foregroundColor || "#ffffff",
        isPrimary: Boolean(item.primary),
        isVisible: item.selected !== false,
        isHidden: Boolean(item.hidden),
        accessRole: item.accessRole || "reader",
        capabilities,
        etag: item.etag
      };
    });
  }

  async fetchCalendarEvents(credentials, providerCalendarId, cursor = null, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google credentials available for Calendar sync");
    }

    let token = credentials.accessToken;
    const execute = async (accessToken) => {
      let url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events?maxResults=250`;
      if (cursor) {
        url += `&syncToken=${encodeURIComponent(cursor)}`;
      } else {
        url += `&singleEvents=false&showDeleted=true`;
      }
      try {
        return await this._httpGet(url, accessToken);
      } catch (err) {
        if (cursor && (err.message?.includes("410") || err.message?.includes("expired") || err.message?.includes("syncToken"))) {
          // HTTP 410 Sync Token Expired: Fallback to full sync
          this.log.warn("Calendar sync token expired (410), requesting full resync...");
          url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events?maxResults=250&singleEvents=false&showDeleted=true`;
          const fullRes = await this._httpGet(url, accessToken);
          fullRes.isFullResync = true;
          return fullRes;
        }
        throw err;
      }
    };

    let res;
    try {
      if (!token && credentials.refreshToken) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
      }
      res = await execute(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        res = await execute(token);
      } else {
        throw err;
      }
    }

    const items = res.items || [];
    const events = items.map(item => this._googleEventToCanonical(item));

    return {
      events,
      nextSyncToken: res.nextSyncToken || null,
      nextPageToken: res.nextPageToken || null,
      isFullResync: Boolean(res.isFullResync)
    };
  }

  async createCalendarEvent(credentials, providerCalendarId, canonicalEvent, onTokenRefreshed = null, { notifyAttendees } = {}) {
    let token = credentials.accessToken;
    const body = JSON.stringify(this._canonicalToGoogleEvent(canonicalEvent));
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => this._httpPost(url, body, "application/json", accessToken);

    try {
      const gEvent = await execute(token);
      return this._googleEventToCanonical(gEvent);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        const gEvent = await execute(token);
        return this._googleEventToCanonical(gEvent);
      }
      throw err;
    }
  }

  async updateCalendarEvent(credentials, providerCalendarId, providerEventId, patch, scope = "event", onTokenRefreshed = null, { notifyAttendees, guestsBefore = null } = {}) {
    let token = credentials.accessToken;
    const change = this._canonicalToGoogleEvent(patch);
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => (change.attendees
      ? this._patchGuests(url, accessToken, (event) => ({ ...change, attendees: this._keepAnswers(change.attendees, event, guestsBefore) }))
      : this._httpPatch(url, JSON.stringify(change), "application/json", accessToken));

    try {
      const gEvent = await execute(token);
      return this._googleEventToCanonical(gEvent);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        const gEvent = await execute(token);
        return this._googleEventToCanonical(gEvent);
      }
      throw err;
    }
  }

  async deleteCalendarEvent(credentials, providerCalendarId, providerEventId, onTokenRefreshed = null, { notifyAttendees } = {}) {
    let token = credentials.accessToken;
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => this._httpDelete(url, accessToken);

    try {
      return await execute(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return await execute(token);
      }
      throw err;
    }
  }

  /**
   * Change an event's guests. The account replaces the list as a whole, so `change` gets the event as it is there now and
   * returns what to send. If a guest answered in between, the account refuses (412) and it is done again on the new list.
   */
  async _patchGuests(url, accessToken, change) {
    for (let attempt = 1; ; attempt += 1) {
      const event = await this._httpGet(url.split("?")[0], accessToken);
      try { return await this._httpPatch(url, JSON.stringify(change(event)), "application/json", accessToken, event.etag ? { "If-Match": event.etag } : {}); }
      catch (error) { if (error.status !== 412 || attempt === 3) throw error; }
    }
  }

  /** The guests after the change made here, those on the event already with their answers and notes; undefined when the list can't be seen in full. */
  _keepAnswers(wanted, { attendees = [], attendeesOmitted, guestsCanSeeOtherGuests, organizer }, before) {
    if (attendeesOmitted || (guestsCanSeeOtherGuests === false && !organizer?.self)) return undefined;
    return guestsAfter(attendees, wanted, before);
  }

  async respondCalendarEvent(credentials, providerCalendarId, providerEventId, response, onTokenRefreshed = null) {
    let token = credentials.accessToken;
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}`;

    const execute = async (accessToken) => this._patchGuests(url, accessToken, ({ attendees = [], attendeesOmitted, guestsCanSeeOtherGuests }) => {
      const own = attendees.find((guest) => guest.self);
      if (!own) throw Object.assign(new Error("This account is not a guest of the event"), { status: 400 });
      const answered = { ...own, responseStatus: response };
      // A list this person can't see in full is never sent back as if it were all of it.
      return attendeesOmitted || guestsCanSeeOtherGuests === false ? { attendeesOmitted: true, attendees: [answered] } : { attendees: attendees.map((guest) => (guest === own ? answered : guest)) };
    });

    try {
      const gEvent = await execute(token);
      return this._googleEventToCanonical(gEvent);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("invalid authentication")) {
        const renewed = await this.refreshToken({}, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        const gEvent = await execute(token);
        return this._googleEventToCanonical(gEvent);
      }
      throw err;
    }
  }

  _googleEventToCanonical(g) {
    const isAllDay = Boolean(g.start?.date);
    const startDate = isAllDay ? g.start.date : null;
    const endDate = isAllDay ? g.end.date : null;
    const startAtUtc = !isAllDay && g.start?.dateTime ? new Date(g.start.dateTime).toISOString() : null;
    const endAtUtc = !isAllDay && g.end?.dateTime ? new Date(g.end.dateTime).toISOString() : null;

    let recurrence = null;
    if (Array.isArray(g.recurrence) && g.recurrence.length > 0) {
      recurrence = { rrule: g.recurrence };
    }

    let conference = null;
    if (g.conferenceData || g.hangoutLink) {
      const joinUrl = g.hangoutLink || g.conferenceData?.entryPoints?.find(e => e.entryPointType === "video")?.uri || null;
      if (joinUrl) {
        conference = {
          type: "google_meet",
          joinUrl,
          phoneNumbers: (g.conferenceData?.entryPoints || []).filter(e => e.entryPointType === "phone").map(e => e.uri),
          accessCode: g.conferenceData?.entryPoints?.[0]?.pin || null
        };
      }
    }

    const attendees = (g.attendees || []).map(a => ({
      providerAttendeeId: a.id || null,
      email: a.email || "",
      displayName: a.displayName || a.email || "",
      role: a.optional ? "optional" : "required",
      responseStatus: a.responseStatus || "needs_action",
      isSelf: Boolean(a.self),
      isOrganizer: Boolean(a.organizer),
      comment: a.comment || null,
      additionalGuests: a.additionalGuests || 0
    }));

    const reminders = [];
    if (g.reminders?.useDefault) {
      reminders.push({ method: "os_notification", minutesBefore: 10, providerManaged: true });
    } else if (Array.isArray(g.reminders?.overrides)) {
      for (const ov of g.reminders.overrides) {
        reminders.push({
          method: ov.method === "email" ? "email" : "os_notification",
          minutesBefore: parseInt(ov.minutes || 10, 10),
          providerManaged: true
        });
      }
    }

    // Determine current user response status
    const selfAttendee = attendees.find(a => a.isSelf);
    const userResponse = selfAttendee ? selfAttendee.responseStatus : null;

    // Special event kinds
    let eventKind = "default";
    if (g.eventType === "focusTime") eventKind = "focus_time";
    else if (g.eventType === "outOfOffice") eventKind = "out_of_office";
    else if (g.eventType === "workingLocation") eventKind = "working_location";
    else if (g.eventType === "birthday") eventKind = "birthday";

    return {
      providerEventId: g.id,
      providerEtag: g.etag || null,
      providerSequence: g.sequence || 0,
      providerUpdatedAt: g.updated || null,
      icalUid: g.iCalUID || null,
      eventKind,
      status: g.status === "cancelled" ? "cancelled" : (g.status === "tentative" ? "tentative" : "confirmed"),
      title: g.summary || "(No Title)",
      description: g.description || null,
      location: g.location || null,
      allDay: isAllDay,
      startDate,
      endDate,
      startAtUtc,
      endAtUtc,
      startTimezone: g.start?.timeZone || "UTC",
      endTimezone: g.end?.timeZone || "UTC",
      organizerName: g.organizer?.displayName || g.organizer?.email || null,
      organizerEmail: g.organizer?.email || null,
      creatorName: g.creator?.displayName || g.creator?.email || null,
      creatorEmail: g.creator?.email || null,
      // Who may have written it, for telling the person's own entries from others' (UnifiedCalendarService).
      creatorIsSelf: g.creator?.self === true,
      organizerIsSelf: g.organizer?.self === true,
      othersWrite: g.guestsCanModify === true || !["default", "focusTime", "outOfOffice", "workingLocation"].includes(g.eventType || "default"),
      visibility: g.visibility || "default",
      availability: g.transparency === "transparent" ? "free" : "busy",
      conference,
      recurrence,
      recurringParentProviderId: g.recurringEventId || null,
      originalStartAt: g.originalStartTime?.dateTime ? new Date(g.originalStartTime.dateTime).toISOString() : null,
      originalStartDate: g.originalStartTime?.date || null,
      isRecurringMaster: Boolean(recurrence && !g.recurringEventId),
      isRecurrenceException: Boolean(g.recurringEventId),
      userResponse,
      attendees,
      reminders,
      deletedAt: g.status === "cancelled" ? (g.updated || new Date().toISOString()) : null
    };
  }

  _canonicalToGoogleEvent(canonical) {
    const g = {};
    if (canonical.title !== undefined) g.summary = canonical.title;
    if (canonical.description !== undefined) g.description = canonical.description;
    if (canonical.location !== undefined) g.location = canonical.location;
    if (canonical.visibility !== undefined) g.visibility = canonical.visibility;
    if (canonical.availability !== undefined) {
      g.transparency = canonical.availability === "free" ? "transparent" : "opaque";
    }

    if (canonical.allDay) {
      g.start = { date: canonical.startDate };
      g.end = { date: canonical.endDate || canonical.startDate };
    } else if (canonical.startAtUtc) {
      g.start = { dateTime: canonical.startAtUtc, timeZone: canonical.startTimezone || "UTC" };
      g.end = { dateTime: canonical.endAtUtc || canonical.startAtUtc, timeZone: canonical.endTimezone || "UTC" };
    }

    if (canonical.recurrence?.rrule) {
      g.recurrence = Array.isArray(canonical.recurrence.rrule) ? canonical.recurrence.rrule : [canonical.recurrence.rrule];
    }

    if (Array.isArray(canonical.attendees)) {
      g.attendees = canonical.attendees.map(a => ({
        email: a.email,
        displayName: a.displayName || undefined,
        optional: a.role === "optional",
        responseStatus: !a.responseStatus || a.responseStatus === "needs_action" ? "needsAction" : a.responseStatus
      }));
    }

    if (Array.isArray(canonical.reminders)) {
      g.reminders = {
        useDefault: false,
        overrides: canonical.reminders.map(r => ({
          method: r.method === "email" ? "email" : "popup",
          minutes: r.minutesBefore || 10
        }))
      };
    }

    // Set AppMageOS correlation ID in Google private extended properties
    if (canonical.id) {
      g.extendedProperties = {
        private: {
          appmageEventId: canonical.id
        }
      };
    }

    return g;
  }
}
