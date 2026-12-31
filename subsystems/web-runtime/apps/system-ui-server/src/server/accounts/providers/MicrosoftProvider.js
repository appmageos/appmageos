import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";
import { accountHttp } from "../accountHttp.js";
import { MicrosoftGraph } from "../MicrosoftGraph.js";
import { GraphCalendars } from "../calendars/GraphCalendars.js";
import { provideCalendars } from "../calendars/provideCalendars.js";
import { requireList } from "../../helpers/sync-loss-guard.js";
import { buildMimeMessage, mailbox } from "../../mail/mimeMessage.js";
import { GraphMailbox, graphConversation, graphLocalId } from "../../mail/boxes/GraphMailbox.js";

/** A mail with files takes a while to upload; giving up early leaves open whether it was sent. */
const SEND_TIMEOUT_MS = 120_000;
/** Microsoft takes a file below 3 MB in one request, a larger one in pieces, and none above 150 MB. */
const SMALL_FILE = 3_000_000, LARGEST_FILE = 150_000_000, PIECE = 3_276_800;

/**
 * The id of the app registration at Microsoft. It is public (a desktop app has no secret) and the same on every computer; while
 * there is none, Microsoft signs nobody in, and Settings says so. How to register it: project/docs/developer/getting-started/developer-secrets.md.
 */
const REGISTERED_CLIENT_ID = "212f2459-8359-4af1-ad0a-35d88aca4a36";
// Only what a function here uses; which one is listed in developer-secrets.md, "Microsoft accounts".
const SCOPES = Object.freeze({
  // Without offline_access there is no refresh token, and the account would stop working after an hour.
  account: ["openid", "offline_access", "User.Read"],
  mail: ["Mail.ReadWrite", "Mail.Send"],
  calendar: ["Calendars.ReadWrite"],
  // Contacts are only read: a change made here stays on this computer.
  contacts: ["Contacts.Read"]
});

export default class MicrosoftProvider extends BaseAccountProvider {
  static id = "microsoft";
  static name = "Microsoft (Outlook, Office 365)";
  static icon = "bi bi-microsoft";
  static category = "email_productivity";
  static supportedServices = ["mail", "calendar", "contacts"];
  static authMode = "oauth2";
  static authType = "oauth2";
  static capabilities = ["mail", "calendar", "contacts"];

  clientId = process.env.APPMAGE_MICROSOFT_CLIENT_ID || REGISTERED_CLIENT_ID;
  loginUrl = "https://login.microsoftonline.com/common/oauth2/v2.0";
  graphUrl = "https://graph.microsoft.com/v1.0";

  unavailableReason() {
    return this.clientId ? null : { code: "app_not_registered", text: "Microsoft accounts can't be connected yet." };
  }

  /**
   * Most organizations let only an administrator allow a program that reads mail, calendars and contacts. Microsoft then shows a page of
   * its own and may send no answer back, so this is said before the sign-in too, not only after a refusal.
   */
  signInNote() {
    return "A work or school account usually needs approval first: ask your organization's administrator to allow AppMageOS, then sign in again. A personal account doesn't need this.";
  }

  getAuthSpec() {
    return {
      type: "oauth2",
      authUrl: `${this.loginUrl}/authorize`,
      tokenUrl: `${this.loginUrl}/token`,
      userInfoUrl: `${this.graphUrl}/me`,
      // Microsoft takes any port of "localhost", but not of 127.0.0.1 in a normal registration.
      redirectHost: "localhost",
      prompt: "select_account",
      pkce: true,
      scopes: SCOPES
    };
  }

  /** Requests to Microsoft Graph with this sign-in. */
  graph(credentials, onTokenRefreshed = null) {
    if (!credentials?.accessToken && !credentials?.refreshToken) throw Object.assign(new Error("No Microsoft refresh token available"), { status: 401 });
    return new MicrosoftGraph({ provider: this, credentials, onTokenRefreshed });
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
    let me;
    try {
      me = await this.graph(creds).request("GET", "me");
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
    const verified = Boolean(me?.mail || me?.userPrincipalName || me?.id);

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
      user: me?.mail || me?.userPrincipalName || account.username,
      services: serviceHealth,
      latencyMs
    };
  }

  /** A new access token. Microsoft sends a new refresh token with it, which takes the place of the old one. */
  async refreshToken(_account, credentials) {
    if (!credentials?.refreshToken) throw new Error("No Microsoft refresh token available");
    const clientId = credentials.clientId || this.clientId;
    if (!clientId) throw Object.assign(new Error(this.unavailableReason().text), { code: "app_not_registered" });
    let answer;
    try {
      answer = await accountHttp(this.getAuthSpec().tokenUrl, {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        // protected-place: a field of the sign-in form, no file
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: credentials.refreshToken, client_id: clientId, scope: Object.values(SCOPES).flat().join(" ") }).toString()
      });
    } catch (error) {
      // Microsoft being busy is not a refused sign-in.
      if (/^(?:temporarily_unavailable|server_error)$/u.test(error.oauthError || "")) throw Object.assign(new Error(error.message), { status: 503, retryAfterMs: error.retryAfterMs });
      throw error;
    }
    let tokens = null;
    try { tokens = JSON.parse(answer.text); } catch { /* a Wi-Fi sign-in page, for one */ }
    if (!tokens?.access_token) throw new Error("Invalid response: no Microsoft token");
    return {
      ...credentials,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || credentials.refreshToken,
      expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000,
      ...(tokens.scope ? { scope: tokens.scope } : {})
    };
  }

  _buildServiceStatus(account, healthy, status) {
    const s = {};
    for (const service of this.supportedServices) {
      s[service] = { healthy, status };
    }
    return s;
  }

  /** Drafts on their way out, by id: MailSync does not show them as drafts. */
  sending = new Set();

  /** The mailbox MailSync reads and changes. */
  async openMailbox(credentials, renewed = null) { return new GraphMailbox(this.graph(credentials, renewed), { sending: this.sending }); }

  /**
   * Sends a mail in steps: a draft at Microsoft, its files one by one, then "send". One request would only take 3 MB, and this way
   * the mail has its lasting id from the start. Nobody gets anything before the last step; what fails earlier did not go out.
   */
  async sendMessage(credentials, draft, onTokenRefreshed = null) {
    const graph = this.graph(credentials, onTokenRefreshed), { attachments = [], ...text } = draft;
    for (const file of attachments) if (typeof file.dataBase64 !== "string") throw Object.assign(new Error(`The attached file has no content: ${file.filename}`), { code: "ATTACHMENT_MISSING", filename: file.filename });
    const ask = (method, place, options = {}) => graph.request(method, place, { timeoutMs: SEND_TIMEOUT_MS, ...options, headers: { Prefer: 'IdType="ImmutableId"', ...options.headers } });
    let id = null;
    try {
      let made;
      try {
        const { raw } = buildMimeMessage({ ...text, from: draft.from || credentials?.email || credentials?.user }, { includeBcc: true });
        made = await ask("POST", "me/messages", { body: Buffer.from(raw).toString("base64"), headers: { "Content-Type": "text/plain" } });
        id = made.id;
        if (!id) throw Object.assign(new Error("Microsoft did not name the draft"), { status: 503 });
        this.sending.add(id);
        // Hidden recipients must neither get lost nor show: Microsoft's own list decides.
        const hidden = (draft.bcc || []).map(mailbox).filter((m) => m.address);
        if (hidden.length !== (made.bccRecipients || []).length) await ask("PATCH", `me/messages/${encodeURIComponent(id)}`, { body: { bccRecipients: hidden.map(({ name, address }) => ({ emailAddress: { address, ...(name ? { name } : {}) } })) } });
        for (const file of attachments) await this._attach(ask, id, file);
      } catch (error) { throw notSent(error); }
      try { await ask("POST", `me/messages/${encodeURIComponent(id)}/send`); } catch (error) {
        const status = Number(error?.status);
        if (status && status < 500) throw refusedSending(error);
        if (!await this._wentOut(ask, id)) throw Object.assign(error, { deliveryUnknown: true });
      }
      return { id, conversationId: made.conversationId || null };
    } catch (error) {
      // What did not go out must not stay behind as a second draft.
      if (id && error.deliveryUnknown !== true) await ask("DELETE", `me/messages/${encodeURIComponent(id)}`, { timeoutMs: 10_000 }).catch(() => {});
      throw error;
    } finally { this.sending.delete(id); }
  }

  async _attach(ask, id, { filename, contentType, dataBase64 }) {
    const bytes = Buffer.from(dataBase64, "base64"), name = filename || "attachment", place = `me/messages/${encodeURIComponent(id)}/attachments`;
    if (bytes.length > LARGEST_FILE) throw Object.assign(new Error("The file is too large for Microsoft"), { status: 413 });
    if (bytes.length < SMALL_FILE) {
      await ask("POST", place, { body: { "@odata.type": "#microsoft.graph.fileAttachment", name, contentType: contentType || "application/octet-stream", contentBytes: bytes.toString("base64") } });
      return;
    }
    const { uploadUrl } = await ask("POST", `${place}/createUploadSession`, { body: { AttachmentItem: { attachmentType: "file", name, size: bytes.length, contentType: contentType || "application/octet-stream" } } });
    const url = new URL(uploadUrl);
    // The person's file goes to Microsoft only. The address itself is the permission: the sign-in is not sent along.
    if (url.origin !== new URL(this.graphUrl).origin && !(url.protocol === "https:" && /\.(?:office|office365|microsoft|outlook)\.com$/iu.test(url.hostname))) throw Object.assign(new Error("Microsoft's answer names another server"), { code: "FOREIGN_LINK", status: 400 });
    for (let start = 0; start < bytes.length; start += PIECE) {
      const piece = bytes.subarray(start, start + PIECE);
      await accountHttp(url.href, { method: "PUT", timeoutMs: SEND_TIMEOUT_MS, body: piece, headers: { "Content-Type": "application/octet-stream", "Content-Range": `bytes ${start}-${start + piece.length - 1}/${bytes.length}` } });
    }
  }

  /** After "send" had no answer: a mail that is no draft any more was sent. */
  async _wentOut(ask, id) {
    for (let i = 0; i < 3; i += 1) {
      if (i) await new Promise((resolve) => { setTimeout(resolve, this.askAgainMs); });
      try { if ((await ask("GET", `me/messages/${encodeURIComponent(id)}?$select=isDraft`, { timeoutMs: 10_000 })).isDraft === false) return true; } catch { /* no answer to this either */ }
    }
    return false;
  }
  askAgainMs = 1500;

  /** The names a sent mail has here: the ones it gets when it is read from Sent. */
  localIdsForSent(sent) { return sent?.id ? { id: graphLocalId(sent.id), providerMessageId: sent.id, threadId: graphConversation(sent.conversationId) } : null; }

  /** Whose contacts these are. */
  async contactsOwner(credentials, onTokenRefreshed = null) {
    try { return (await this.graph(credentials, onTokenRefreshed).request("GET", "me?$select=id"))?.id || null; }
    catch (error) { if (error?.status === 403) return null; throw error; }   // signed in without the right to know
  }

  /** Which of these contacts the account doesn't have. Throws when Microsoft doesn't answer. */
  async contactsGone(credentials, providerContactIds, onTokenRefreshed = null) {
    const graph = this.graph(credentials, onTokenRefreshed), gone = [];
    for (let at = 0; at < providerContactIds.length; at += 20) {
      const ids = providerContactIds.slice(at, at + 20);
      const requests = ids.map((id, index) => ({ id: String(index), method: "GET", url: `/me/contacts/${encodeURIComponent(id)}?$select=id` }));
      const { responses } = await graph.request("POST", "$batch", { body: { requests } });
      for (const { id, status } of requireList(responses, "Microsoft's answer")) if (status === 404 && ids[Number(id)] !== undefined) gone.push(ids[Number(id)]);
    }
    return gone;
  }

  async fetchContacts(credentials, cursor = null, onTokenRefreshed = null) {
    const graph = this.graph(credentials, onTokenRefreshed), res = { value: [] };
    for (let url = "me/contacts?$top=100"; url;) {
      const page = await graph.request("GET", url);
      res.value.push(...requireList(page.value, "Microsoft's answer"));
      url = page["@odata.nextLink"];
    }

    const contacts = (res.value || []).map(c => ({
      providerContactId: c.id,
      name: c.displayName || `${c.givenName || ''} ${c.surname || ''}`.trim() || "Unnamed Contact",
      phones: (c.mobilePhone ? [{ value: c.mobilePhone, label: "mobile" }] : []).concat(
        (c.businessPhones || []).map(p => ({ value: p, label: "work" }))
      ),
      emails: (c.emailAddresses || []).map(e => ({ value: e.address, label: e.name || "work" })),
      organizations: c.companyName ? [{ name: c.companyName, title: c.jobTitle || "" }] : [],
      notes: c.personalNotes ? [{ text: c.personalNotes }] : []
    }));

    return { contacts, completeFor: [""], nextSyncCursor: null };
  }

  /** Its calendars, with every call the calendar service makes. */
  calendars = provideCalendars(this, new GraphCalendars(this));
}

/** A failure before the last step: the mail is still here and nobody got it. */
function notSent(error) {
  const status = Number(error?.status);
  if (status >= 500) return Object.assign(error, { status: 503 });
  return Object.assign(status ? refusedSending(error) : error, { deliveryUnknown: false });
}

/** Microsoft answers 403 also when it knows the person well but not this mail (too many mails today, an address that is not theirs). */
function refusedSending(error) {
  if (Number(error.status) === 403 && /^Error(?!AccessDenied)/u.test(error.code || "")) error.status = 400;
  return error;
}
