import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection, providerAnswerError } from "../accountFailure.js";

export default class MicrosoftProvider extends BaseAccountProvider {
  static id = "microsoft";
  static name = "Microsoft (Outlook, Office 365, Teams)";
  static icon = "bi bi-microsoft";
  static category = "email_productivity";
  static supportedServices = ["mail", "calendar", "contacts", "chat", "files"];
  static authMode = "oauth2";
  static authType = "oauth2";
  static capabilities = ["mail", "calendar", "contacts", "chat", "files"];

  getAuthSpec() {
    return {
      type: "oauth2",
      authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      pkce: true,
      scopes: {
        mail: ["Mail.ReadWrite", "Mail.Send"],
        calendar: ["Calendars.ReadWrite"],
        contacts: ["Contacts.ReadWrite"],
        chat: ["Chat.ReadWrite", "ChatMessage.Send"],
        files: ["Files.ReadWrite.All"]
      }
    };
  }

  async validateCredentials(payload) {
    if (!payload?.accessToken && !payload?.code && !payload?.refreshToken) {
      throw new Error("Invalid Microsoft OAuth credentials");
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

    if (currentToken) {
      try {
        verifiedData = await this._httpGet("https://graph.microsoft.com/v1.0/me", currentToken);
        verified = Boolean(verifiedData?.mail || verifiedData?.userPrincipalName || verifiedData?.id);
      } catch (err) {
        // Without a refresh token, no answer at all is not a rejection.
        if (!creds.refreshToken && !isExplicitRejection(err)) throw err;
      }
    }

    if (!verified && creds.refreshToken) {
      try {
        const renewed = await this.refreshToken(account, creds);
        currentToken = renewed.accessToken;
        verifiedData = await this._httpGet("https://graph.microsoft.com/v1.0/me", currentToken);
        verified = Boolean(verifiedData?.mail || verifiedData?.userPrincipalName || verifiedData?.id);
      } catch (err) {
        // Only the provider saying no means signing in again; no answer at all is not an account
        // failure (First-Run spec §2 rule 6): the caller keeps the account as it is.
        if (!isExplicitRejection(err)) throw err;
        return {
          healthy: false,
          status: "action_required",
          message: `Microsoft Graph authentication failed: ${err.message}`,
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
      user: verifiedData?.mail || verifiedData?.userPrincipalName || account.username,
      services: serviceHealth,
      latencyMs
    };
  }

  async refreshToken(account, credentials) {
    if (!credentials?.refreshToken) throw new Error("No Microsoft refresh token available");

    const authSpec = this.getAuthSpec();
    const clientId = this.clientId || authSpec.clientId || "appmage-os-desktop";
    const clientSecret = this.clientSecret || authSpec.clientSecret || "";

    const postData = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {})
    }).toString();

    const res = await this._httpPost(authSpec.tokenUrl, postData, "application/x-www-form-urlencoded");
    if (!res?.access_token) {
      throw new Error(res?.error_description || res?.error || "Failed to refresh Microsoft token");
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

  async _httpPost(urlStr, body, contentType = "application/json") {
    const https = await import("https");
    return new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const req = https.default.request(parsed, {
        method: "POST",
        headers: {
          "Content-Type": contentType,
          "Content-Length": Buffer.byteLength(body),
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
      req.write(body);
      req.end();
    });
  }

  toCanonicalMessage(msMsg) {
    return super.toCanonicalMessage({
      id: msMsg.id,
      threadId: msMsg.conversationId || msMsg.id,
      accountId: msMsg.accountId,
      from: msMsg.from?.emailAddress ? { name: msMsg.from.emailAddress.name, address: msMsg.from.emailAddress.address } : { name: "Sender", address: "sender@outlook.com" },
      to: (msMsg.toRecipients || []).map(r => ({ name: r.emailAddress?.name || "", address: r.emailAddress?.address || "" })),
      subject: msMsg.subject || "(No Subject)",
      snippet: msMsg.bodyPreview || "",
      bodyHtml: msMsg.body?.contentType === "html" ? msMsg.body?.content : "",
      bodyText: msMsg.body?.contentType === "text" ? msMsg.body?.content : (msMsg.bodyPreview || ""),
      date: msMsg.receivedDateTime || msMsg.createdDateTime || new Date().toISOString(),
      flags: {
        unread: !msMsg.isRead,
        starred: msMsg.flag?.flagStatus === "flagged",
        draft: Boolean(msMsg.isDraft)
      },
      providerSpecific: {
        parentFolderId: msMsg.parentFolderId,
        inferenceClassification: msMsg.inferenceClassification
      }
    });
  }

  async fetchMessages(credentials, options = {}, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Microsoft credentials available for Mail sync");
    }

    let token = credentials.accessToken;
    const top = options.limit || 50;

    const executeList = async (accessToken) => {
      const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${top}&$select=id,conversationId,internetMessageId,from,toRecipients,ccRecipients,subject,bodyPreview,body,receivedDateTime,isRead,flag,hasAttachments,isDraft,parentFolderId`;
      return this._httpGet(url, accessToken);
    };

    let res;
    try {
      res = await executeList(token);
    } catch (err) {
      if (err.message.includes("401") || err.message.includes("CompactToken parsing failed")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        res = await executeList(token);
      } else {
        throw err;
      }
    }

    const items = res.value || [];
    const messages = items.map(m => this.toCanonicalMessage(m));
    return {
      messages,
      nextCursor: res["@odata.nextLink"] || null
    };
  }

  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Microsoft credentials available for sending mail");
    }

    let token = credentials.accessToken;
    const payload = JSON.stringify(this.toProviderMessage(draft));

    const executeSend = async (accessToken) => {
      return this._httpPost("https://graph.microsoft.com/v1.0/me/sendMail", payload, "application/json");
    };

    try {
      return await executeSend(token);
    } catch (err) {
      if (err.message.includes("401")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return await executeSend(token);
      }
      throw err;
    }
  }

  async setFlags(credentials, providerMessageId, flags = {}, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) throw new Error("No Microsoft credentials available for Mail");
    let token = credentials.accessToken;

    const patchBody = {};
    if (flags.unread !== undefined) patchBody.isRead = !flags.unread;
    if (flags.starred !== undefined) {
      patchBody.flag = { flagStatus: flags.starred ? "flagged" : "notFlagged" };
    }

    const payload = JSON.stringify(patchBody);
    const url = `https://graph.microsoft.com/v1.0/me/messages/${providerMessageId}`;

    const executePatch = async (accessToken) => {
      const https = await import("https");
      return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const req = https.default.request(parsed, {
          method: "PATCH",
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload)
          },
          timeout: 8000
        }, (res) => {
          let data = "";
          res.on("data", chunk => data += chunk);
          // A refused change is an error, not a success (Mail usage.md M2, M7).
          res.on("end", () => (res.statusCode >= 200 && res.statusCode < 300) ? resolve(true) : reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`)));
        });
        req.on("error", reject);
        req.write(payload);
        req.end();
      });
    };

    try {
      return await executePatch(token);
    } catch (err) {
      if (err.message.includes("401")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return await executePatch(renewed.accessToken);
      }
      throw err;
    }
  }

  async fetchContacts(credentials, cursor = null, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Microsoft credentials available for Contacts sync");
    }

    let token = credentials.accessToken;
    const executeList = async (accessToken) => {
      return this._httpGet("https://graph.microsoft.com/v1.0/me/contacts?$top=100", accessToken);
    };

    let res;
    try {
      res = await executeList(token);
    } catch (err) {
      if (err.message.includes("401")) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        res = await executeList(token);
      } else {
        throw err;
      }
    }

    const contacts = (res.value || []).map(c => ({
      providerContactId: c.id,
      displayName: c.displayName || `${c.givenName || ''} ${c.surname || ''}`.trim() || "Unnamed Contact",
      phones: (c.mobilePhone ? [{ value: c.mobilePhone, label: "mobile" }] : []).concat(
        (c.businessPhones || []).map(p => ({ value: p, label: "work" }))
      ),
      emails: (c.emailAddresses || []).map(e => ({ value: e.address, label: e.name || "work" })),
      organizations: c.companyName ? [{ name: c.companyName, title: c.jobTitle || "" }] : [],
      notes: c.personalNotes ? [{ text: c.personalNotes }] : []
    }));

    return { contacts, nextSyncCursor: res["@odata.nextLink"] || null };
  }
}
