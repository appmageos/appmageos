import { guestsAfter } from "../guestList.js";
import { incompleteAnswer, requireList } from "../../helpers/sync-loss-guard.js";
import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { CLIENT_KEY, PERSON_FIELDS, contactOfPerson, personWithChange } from "../../contacts/googlePerson.js";
import { isExplicitRejection, providerAnswerError } from "../accountFailure.js";
import { serverSecret } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { buildMimeMessage } from "../../mail/mimeMessage.js";
import { GmailMailbox } from "../../mail/boxes/GmailMailbox.js";
import { RecurrenceEngine } from "../../calendar/RecurrenceEngine.js";
import { systemTimeZone } from "../../helpers/system-time-zone.js";

/** A mail with files takes a while to upload; giving up early leaves open whether it was sent. */
const SEND_TIMEOUT_MS = 120_000;
const PEOPLE = "https://people.googleapis.com/v1";

/** A date some days later or earlier. An all-day event's end is its last day here, and the day after it at Google. */
const otherDay = (date, days) => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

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
        res.setEncoding("utf8"); // a character can lie across two pieces
        res.on("error", reject);
        res.on("close", () => reject(Object.assign(new Error("The answer was cut off"), { code: "ECONNRESET" })));   // no effect after a whole one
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

  async _httpPost(urlStr, body, contentType = "application/json", accessToken = null, timeoutMs = 10000) {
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
        timeout: timeoutMs
      }, (res) => {
        let data = "";
        res.setEncoding("utf8"); // a character can lie across two pieces
        res.on("error", reject);
        res.on("close", () => reject(Object.assign(new Error("The answer was cut off"), { code: "ECONNRESET" })));   // no effect after a whole one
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
        res.setEncoding("utf8"); // a character can lie across two pieces
        res.on("error", reject);
        res.on("close", () => reject(Object.assign(new Error("The answer was cut off"), { code: "ECONNRESET" })));   // no effect after a whole one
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
        res.setEncoding("utf8"); // a character can lie across two pieces
        res.on("error", reject);
        res.on("close", () => reject(Object.assign(new Error("The answer was cut off"), { code: "ECONNRESET" })));   // no effect after a whole one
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

  /** The mailbox MailSync reads and changes. */
  async openMailbox(credentials, renewed = null) { return new GmailMailbox(this, credentials, renewed); }

  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google credentials available for sending mail");
    }

    let token = credentials.accessToken;

    // Gmail reads the hidden recipients from the message and takes the Bcc line out of what it delivers.
    const { raw } = buildMimeMessage({ ...draft, from: draft.from || credentials.email || credentials.user || "me" }, { includeBcc: true });

    let cleanThreadId = draft.providerThreadId || draft.threadId || "";
    if (cleanThreadId.startsWith("gth_")) cleanThreadId = cleanThreadId.slice(4);
    if (cleanThreadId.startsWith("th_")) cleanThreadId = ""; // local synthetic thread id

    const payload = JSON.stringify({
      raw: Buffer.from(raw).toString("base64url"),
      ...(cleanThreadId ? { threadId: cleanThreadId } : {})
    });

    const executeSend = async (accessToken) => {
      return this._httpPost("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", payload, "application/json", accessToken, SEND_TIMEOUT_MS);
    };

    try {
      return await executeSend(token);
    } catch (err) {
      // Only a refused sign-in: another error whose words contain "401" may come after the mail went out.
      if (Number(err?.status) === 401) {
        const renewed = await this.refreshToken({ id: "temp" }, credentials);
        token = renewed.accessToken;
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return await executeSend(token);
      }
      throw err;
    }
  }

  /** The local ids for a message Gmail accepted from messages/send ({ id, threadId }), as GmailMailbox names them. */
  localIdsForSent(sendResult) {
    if (!sendResult?.id) return null;
    return { id: `gmsg_${sendResult.id}`, providerMessageId: sendResult.id, threadId: sendResult.threadId ? `gth_${sendResult.threadId}` : null };
  }

  /**
   * Runs one call to Google with the stored sign-in. Only the status 401 is a refused sign-in: the digits can be in any other
   * error's words, and a call that did arrive must not be made again. It is renewed once, and first when there is no token yet;
   * without the means to renew it the caller gets the refusal itself.
   */
  async _withGoogleToken(credentials, onTokenRefreshed, call) {
    if (!credentials?.accessToken && !credentials?.refreshToken) throw new Error("No Google credentials available");
    const renew = async () => {
      const renewed = await this.refreshToken({ id: "temp" }, credentials);
      await onTokenRefreshed?.(renewed);
      return renewed.accessToken;
    };
    if (!credentials.accessToken) return call(await renew());
    try { return await call(credentials.accessToken); } catch (error) {
      if (Number(error?.status) !== 401 || !credentials.refreshToken) throw error;
      return call(await renew());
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
      result = await this._withGoogleToken(credentials, onTokenRefreshed, (token) => this._httpPost(this._gmailMessageUrl(providerMessageId, action), "", "application/json", token));
    }
    if (addLabelIds.length || removeLabelIds.length) {
      const payload = JSON.stringify({ addLabelIds, removeLabelIds });
      result = await this._withGoogleToken(credentials, onTokenRefreshed, (token) => this._httpPost(this._gmailMessageUrl(providerMessageId, "modify"), payload, "application/json", token));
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

  /** Every page of a People API list. Its sync token comes with the last page; every page must ask the same question. */
  async _peopleList(path, query, field, call) {
    const people = [];
    let total = null;
    for (let pageToken = null, page = 0; ; page += 1) {
      const answer = await call((token) => this._httpGet(`${PEOPLE}/${path}?${query}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`, token));
      people.push(...(answer[field] || []));
      total ??= answer.totalSize ?? null;
      pageToken = answer.nextPageToken || null;
      if (!pageToken) return { people, syncToken: answer.nextSyncToken || null, total };
      if (page >= 200) throw new Error("Google's contact list does not end");
    }
  }

  /** One token for a whole job; a refused one is renewed once. */
  _peopleCaller(credentials, onTokenRefreshed) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google access token or refresh token available for Contacts sync");
    }
    let current = credentials;
    const renew = async (renewed) => { current = renewed; await onTokenRefreshed?.(renewed); };
    return async (request) => {
      if (!current.accessToken) await renew(await this.refreshToken({}, current));
      return this._withGoogleToken(current, renew, request);
    };
  }

  /**
   * The contacts changed since `cursor`, or all of them. `deletedIds` were deleted in the account; `completeFor`
   * names the kinds of id (their prefix) of which every contact should be in the answer; whether one that is missing is
   * gone, contactsGone says.
   */
  async fetchContacts(credentials, cursor = null, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    const all = `personFields=${PERSON_FIELDS}&pageSize=1000&requestSyncToken=true`;
    const completeFor = [];
    let list = null;
    if (cursor) {
      try { list = await this._peopleList("people/me/connections", `${all}&syncToken=${encodeURIComponent(cursor)}`, "connections", call); }
      // The token expired (after 7 days) or belongs to another question: ask for everything.
      catch (error) { if (error?.status !== 400 && error?.status !== 410) throw error; }
    }
    if (!list) {
      list = await this._peopleList("people/me/connections", all, "connections", call);
      // The end mark comes with the last page: without it the list is not whole.
      if (list.syncToken) completeFor.push("people/");
    }

    let others = [];
    try {
      const answer = await this._peopleList("otherContacts", "readMask=names,emailAddresses,phoneNumbers,photos,metadata&pageSize=1000", "otherContacts", call);
      others = answer.people;
      // Google can't be asked for a single one of these, so the number it gives has to be right.
      if (answer.total !== null && others.length >= answer.total) completeFor.push("otherContacts/");
      this.log.info(`Fetched ${others.length} otherContacts from Google People API`);
    } catch (err) {
      this.log.warn(`otherContacts fetch note: ${err.message}`);
    }

    return {
      contacts: [...list.people.filter((person) => !person.metadata?.deleted), ...others].map(contactOfPerson),
      deletedIds: list.people.filter((person) => person.metadata?.deleted).map((person) => person.resourceName),
      completeFor,
      nextSyncCursor: list.syncToken
    };
  }

  /** Whose contacts these are. */
  async contactsOwner(credentials, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    try { return (await call((token) => this._httpGet("https://www.googleapis.com/oauth2/v3/userinfo", token)))?.sub || null; }
    catch (error) { if (error?.status === 403) return null; throw error; }   // signed in without the right to know
  }

  /** Which of these contacts the account doesn't have. Throws when Google doesn't answer. */
  async contactsGone(credentials, providerContactIds, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    const gone = providerContactIds.filter((id) => id.startsWith("otherContacts/"));   // see completeFor
    const ids = providerContactIds.filter((id) => id.startsWith("people/"));
    for (let at = 0; at < ids.length; at += 200) {
      const names = ids.slice(at, at + 200).map((id) => `resourceNames=${encodeURIComponent(id)}`).join("&");
      const { responses } = await call((token) => this._httpGet(`${PEOPLE}/people:batchGet?personFields=metadata&${names}`, token));
      for (const { requestedResourceName, status, httpStatusCode, person } of requireList(responses, "Google's answer")) {
        // 5 is NOT_FOUND. A contact joined with another one at Google comes back under the other's name.
        if (status?.code === 5 || httpStatusCode === 404 || person?.metadata?.deleted || (person?.resourceName && person.resourceName !== requestedResourceName)) gone.push(requestedResourceName);
      }
    }
    return gone;
  }

  /** Google's "other contacts" (people written to once) can only be read. */
  canWriteContact(providerContactId) { return String(providerContactId || "").startsWith("people/"); }

  /**
   * Makes a contact. `clientId` marks it. With `maybeMade` an earlier try may have arrived, so the marked one is looked for first;
   * with `onlyFind` nothing is made (null when there is none).
   */
  async createContact(credentials, change, { clientId, maybeMade = false, onlyFind = false } = {}, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    if (maybeMade || onlyFind) {
      const { people } = await this._peopleList("people/me/connections", `personFields=${PERSON_FIELDS}&pageSize=1000`, "connections", call);
      const made = people.map(contactOfPerson).find((contact) => contact.clientId === clientId);
      if (made || onlyFind) return made || null;
    }
    const { body } = personWithChange({}, change);
    const person = await call((token) => this._httpPost(`${PEOPLE}/people:createContact?personFields=${PERSON_FIELDS}`,
      JSON.stringify({ ...body, clientData: [{ key: CLIENT_KEY, value: clientId }] }), "application/json", token));
    return contactOfPerson(person);
  }

  /** Changes a contact: read, put the change in, write; done again when the contact changed in between. CONTACT_GONE: it was deleted there. */
  async updateContact(credentials, providerContactId, change, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    const gone = (error) => (error?.status === 404 ? Object.assign(new Error("The contact is no longer in the account"), { code: "CONTACT_GONE" }) : error);
    for (let attempt = 1; ; attempt += 1) {
      const person = await call((token) => this._httpGet(`${PEOPLE}/${providerContactId}?personFields=${PERSON_FIELDS}`, token)).catch((error) => { throw gone(error); });
      if (!person?.resourceName || !person.etag) throw new Error("Google's answer names no contact version");
      const { body, fields } = personWithChange(person, change);
      if (!fields.length) return contactOfPerson(person);
      const source = person.metadata?.sources?.filter((item) => item.type === "CONTACT") || [];
      const query = `updatePersonFields=${fields.join(",")}&personFields=${PERSON_FIELDS}`;
      try {
        return contactOfPerson(await call((token) => this._httpPatch(`${PEOPLE}/${providerContactId}:updateContact?${query}`,
          JSON.stringify({ resourceName: person.resourceName, etag: person.etag, metadata: { sources: source }, ...body }), "application/json", token)));
      } catch (error) {
        if (error?.reason !== "FAILED_PRECONDITION" || attempt === 3) throw gone(error);
      }
    }
  }

  /** The contact as the account has it now; null when it is not there. */
  async readContact(credentials, providerContactId, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    try { return contactOfPerson(await call((token) => this._httpGet(`${PEOPLE}/${providerContactId}?personFields=${PERSON_FIELDS}`, token))); }
    catch (error) { if (error?.status === 404) return null; throw error; }
  }

  async deleteContact(credentials, providerContactId, onTokenRefreshed = null) {
    const call = this._peopleCaller(credentials, onTokenRefreshed);
    return call((token) => this._httpDelete(`${PEOPLE}/${providerContactId}:deleteContact`, token));   // one that is gone already counts as deleted
  }

  // ==========================================
  // GOOGLE CALENDAR API INTEGRATION
  // ==========================================

  async fetchCalendars(credentials, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google access token or refresh token available for Calendar sync");
    }

    const execute = async (accessToken) => {
      return this._httpGet("https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=100", accessToken);
    };

    const res = await this._withGoogleToken(credentials, onTokenRefreshed, execute);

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

  /**
   * One page of a calendar's events: everything, or with `cursor` (the nextSyncToken of an earlier run) what
   * changed since. `pageToken` asks for the next page of the same question. isFullResync: the account no longer
   * knows the cursor, so this is everything; ask for the next pages without it.
   */
  async fetchCalendarEvents(credentials, providerCalendarId, cursor = null, onTokenRefreshed = null, { pageToken = null } = {}) {
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      throw new Error("No Google credentials available for Calendar sync");
    }

    const execute = async (accessToken) => {
      let url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events?maxResults=250`;
      if (cursor) {
        url += `&syncToken=${encodeURIComponent(cursor)}`;
      } else {
        url += `&singleEvents=false&showDeleted=true`;
      }
      if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
      try {
        return await this._httpGet(url, accessToken);
      } catch (err) {
        if (cursor && err.status === 410) {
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

    const res = await this._withGoogleToken(credentials, onTokenRefreshed, execute);

    // Only a whole answer counts: with its list, and with where the next one goes on.
    const items = requireList(res?.items, "Google's answer");
    if (!res.nextPageToken && !res.nextSyncToken) throw incompleteAnswer("Google's answer doesn't say how the list goes on");
    const events = items.map(item => this._googleEventToCanonical(item));

    return {
      events,
      nextSyncToken: res.nextSyncToken || null,
      nextPageToken: res.nextPageToken || null,
      isFullResync: Boolean(res.isFullResync)
    };
  }

  /** One event, or one day of a series ({ seriesId, key, allDay }), as it is in the account now; null when it isn't there any more. */
  async fetchCalendarEvent(credentials, providerCalendarId, where, onTokenRefreshed = null) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(where)}`;
    const read = async () => {
      if (where.seriesId) return this._withDay(credentials, providerCalendarId, where, onTokenRefreshed, async (_current, _id, day) => day);
      try { return await this._httpGet(url, credentials.accessToken); }
      catch (err) {
        if (err.status !== 401 && !err.message.includes("401") && !err.message.includes("invalid authentication")) throw err;
        const renewed = await this.refreshToken({}, credentials);
        if (onTokenRefreshed) await onTokenRefreshed(renewed);
        return this._httpGet(url, renewed.accessToken);
      }
    };
    try {
      const event = await read();
      if (!event?.id) throw incompleteAnswer("Google's answer has no event");
      return event.status === "cancelled" ? null : this._googleEventToCanonical(event);
    } catch (err) { if ([404, 410].includes(err.status)) return null; throw err; }
  }

  async createCalendarEvent(credentials, providerCalendarId, canonicalEvent, onTokenRefreshed = null, { notifyAttendees } = {}) {
    // The event's id is chosen here (letters a-v and digits), so a create whose answer was lost and that is
    // sent again finds its event instead of making a second one.
    const id = String(canonicalEvent.id || "").replaceAll("-", "").toLowerCase();
    const ownId = /^[a-v0-9]{5,1024}$/u.test(id) ? id : null;
    const body = JSON.stringify({ ...this._canonicalToGoogleEvent(canonicalEvent), ...(ownId ? { id: ownId } : {}) });
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => {
      try { return await this._httpPost(url, body, "application/json", accessToken); }
      catch (err) {
        if (err.status !== 409 || !ownId) throw err;
        return this._httpGet(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${ownId}`, accessToken);
      }
    };

    return this._googleEventToCanonical(await this._withGoogleToken(credentials, onTokenRefreshed, execute));
  }

  async updateCalendarEvent(credentials, providerCalendarId, providerEventId, patch, scope = "event", onTokenRefreshed = null, { notifyAttendees, guestsBefore = null } = {}) {
    const change = this._canonicalToGoogleEvent(patch);
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => (change.attendees
      ? this._patchGuests(url, accessToken, (event) => ({ ...change, attendees: this._keepAnswers(change.attendees, event, guestsBefore) }))
      : this._httpPatch(url, JSON.stringify(change), "application/json", accessToken));

    return this._googleEventToCanonical(await this._withGoogleToken(credentials, onTokenRefreshed, execute));
  }

  async deleteCalendarEvent(credentials, providerCalendarId, providerEventId, onTokenRefreshed = null, { notifyAttendees } = {}) {
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}?${this._sendUpdates(notifyAttendees)}`;

    const execute = async (accessToken) => this._httpDelete(url, accessToken);

    return this._withGoogleToken(credentials, onTokenRefreshed, execute);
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
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events/${encodeURIComponent(providerEventId)}`;

    const execute = async (accessToken) => this._patchGuests(url, accessToken, ({ attendees = [], attendeesOmitted, guestsCanSeeOtherGuests }) => {
      const own = attendees.find((guest) => guest.self);
      if (!own) throw Object.assign(new Error("This account is not a guest of the event"), { status: 400 });
      const answered = { ...own, responseStatus: response };
      // A list this person can't see in full is never sent back as if it were all of it.
      return attendeesOmitted || guestsCanSeeOtherGuests === false ? { attendeesOmitted: true, attendees: [answered] } : { attendees: attendees.map((guest) => (guest === own ? answered : guest)) };
    });

    return this._googleEventToCanonical(await this._withGoogleToken(credentials, onTokenRefreshed, execute));
  }

  /** One day of a series, named by its original start: the account's own event for it. A day that isn't there answers 404. */
  async _withDay(credentials, providerCalendarId, { seriesId, key, allDay }, onTokenRefreshed, run) {
    const events = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(providerCalendarId)}/events`;
    let current = credentials;
    const find = () => this._httpGet(`${events}/${encodeURIComponent(seriesId)}/instances?originalStart=${encodeURIComponent(allDay ? key : new Date(key).toISOString())}`, current.accessToken);
    let found;
    try { found = await find(); } catch (err) {
      if (err.status !== 401 && !err.message.includes("401") && !err.message.includes("invalid authentication")) throw err;
      current = await this.refreshToken({}, credentials);
      if (onTokenRefreshed) await onTokenRefreshed(current);
      found = await find();
    }
    const day = requireList(found?.items, "Google's answer").find((item) => item.status !== "cancelled");
    if (!day) throw Object.assign(new Error("The account no longer has this day of the event"), { status: 404 });
    return run(current, day.id, day);
  }

  updateCalendarOccurrence(credentials, providerCalendarId, day, patch, onTokenRefreshed = null, told = {}) {
    return this._withDay(credentials, providerCalendarId, day, onTokenRefreshed, (current, id) => this.updateCalendarEvent(current, providerCalendarId, id, patch, "event", onTokenRefreshed, told));
  }

  deleteCalendarOccurrence(credentials, providerCalendarId, day, onTokenRefreshed = null, told = {}) {
    return this._withDay(credentials, providerCalendarId, day, onTokenRefreshed, (current, id) => this.deleteCalendarEvent(current, providerCalendarId, id, onTokenRefreshed, told));
  }

  respondCalendarOccurrence(credentials, providerCalendarId, day, response, onTokenRefreshed = null) {
    return this._withDay(credentials, providerCalendarId, day, onTokenRefreshed, (current, id) => this.respondCalendarEvent(current, providerCalendarId, id, response, onTokenRefreshed));
  }

  _googleEventToCanonical(g) {
    const isAllDay = Boolean(g.start?.date);
    const startDate = isAllDay ? g.start.date : null;
    const endDate = isAllDay ? [startDate, otherDay(g.end?.date || otherDay(startDate, 1), -1)].sort()[1] : null;
    const startAtUtc = !isAllDay && g.start?.dateTime ? new Date(g.start.dateTime).toISOString() : null;
    const endAtUtc = !isAllDay && g.end?.dateTime ? new Date(g.end.dateTime).toISOString() : null;

    let recurrence = null;
    if (Array.isArray(g.recurrence) && g.recurrence.length > 0) {
      // RRULE, EXDATE and RDATE lines, sorted into rules and original starts.
      const { rrule, exdate, rdate } = RecurrenceEngine.recurrenceOf({ allDay: isAllDay, startDate, startAtUtc, startTimezone: g.start?.timeZone, recurrence: { rrule: g.recurrence } });
      recurrence = { rrule: rrule.map(rule => `RRULE:${rule}`), ...(exdate.length ? { exdate } : {}), ...(rdate.length ? { rdate } : {}) };
    }

    const pasted = g.extendedProperties?.private?.appmageMeetingUrl;
    let conference = pasted ? { type: "link", joinUrl: pasted } : null;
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
          minutesBefore: Number.isFinite(Number(ov.minutes)) ? Number(ov.minutes) : 10,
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
      appmageEventId: g.extendedProperties?.private?.appmageEventId || null,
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
      startTimezone: g.start?.timeZone || null,
      endTimezone: g.end?.timeZone || null,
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
      g.end = { date: otherDay(canonical.endDate || canonical.startDate, 1) };
    } else if (canonical.startAtUtc) {
      g.start = { dateTime: canonical.startAtUtc, timeZone: canonical.startTimezone || systemTimeZone() };
      g.end = { dateTime: canonical.endAtUtc || canonical.startAtUtc, timeZone: canonical.endTimezone || canonical.startTimezone || systemTimeZone() };
    }

    if (canonical.recurrence !== undefined) {
      const lines = RecurrenceEngine.recurrenceLines(canonical);
      // A change (no id of its own) that ends the repeating says so with an empty list.
      if (lines.length || !canonical.id) g.recurrence = lines;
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
          minutes: r.minutesBefore ?? 10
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
    // Google takes no link of another meeting: it is kept with the event for this person's own devices.
    if (canonical.conference !== undefined) {
      g.extendedProperties = { private: { ...g.extendedProperties?.private, appmageMeetingUrl: canonical.conference?.joinUrl || "" } };
    }

    return g;
  }
}
