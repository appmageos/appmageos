import { headerParameters, readParameter, receivedMail, textOfHtml } from "../mailText.js";
import { stopsAll } from "../receiveReasons.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
/** Which mails a folder of ours lists on Gmail; every other folder is read from all mail. */
const LABELS = Object.freeze({ inbox: "INBOX", sent: "SENT", trash: "TRASH", starred: "STARRED", unread: "UNREAD", drafts: "DRAFT", spam: "SPAM" });
/** Gmail's label for a place; "label:" and an id is one of the person's own. */
const labelOf = (place) => LABELS[place] || /^label:(.+)$/su.exec(place ?? "")?.[1] || null;
const HIDDEN = new Set(["TRASH", "SPAM"]); // left out of Gmail's lists unless asked for
/** The list of labels is read again this often; at once when a mail has one we don't know. */
const LABELS_MS = 10 * 60_000;
const PAGE = 100;
/** How many ids of a label are compared when Gmail can no longer say what changed. */
const LISTED = 10_000;
const missing = (error) => Number(error?.status) === 404;

/**
 * A mailbox on Gmail, in the form MailSync works with (see ImapMailbox). A mail is named by its Gmail id. Gmail says what
 * changed since a point in its history; when that is too long ago it answers 404 and the labels are compared instead.
 * State: { history, walks: { [label or "all"]: { before, page, oldest, done } }, gap, labels: { at, list: [{ id, name }], known: [id] } };
 * `known` are the labels whose mails were compared with ours once.
 */
export class GmailMailbox {
  static parallel = 5;
  /** Gmail lists all mail at once; only trash (on request) and spam are apart. A label can have mails older than those. */
  get readsBack() { return [null, "spam", ...(this.labels || []).map((l) => `label:${l.id}`)]; }
  /** What Gmail no longer has was deleted for good; IMAP can only say that a mail is not in its folder any more. */
  static goneIsDeleted = true;

  /** @param {object} provider the Google provider: its requests, token renewal and changes. */
  constructor(provider, credentials, renewed) { Object.assign(this, { provider, credentials, renewed: async (fresh) => { this.credentials = { ...this.credentials, ...fresh }; await renewed?.(fresh); } }); }
  close() {}
  /** The person's labels, as folders: { path, name, role }; null before changes(). */
  folders() { return this.labels?.map(({ id, name }) => ({ path: id, name: name.split("/").join(" / "), role: "label" })) || null; }
  localId(ref) { return `gmsg_${ref}`; }

  _get(path) { return this.provider._withGoogleToken(this.credentials, this.renewed, (token) => this.provider._httpGet(`${API}/${path}`, token)); }

  async changes(state, known, { all = false, at = Date.now() } = {}) {
    let found = null;
    if (state?.history) {
      try { found = await this._history(state); } catch (error) { if (!missing(error)) throw error; }
    }
    const compared = !found;
    found ||= await this._compare(state, known);
    let { labels } = state || {};
    const unknown = (id) => /^Label_/u.test(id) && !labels.list.some((l) => l.id === id);
    if (!labels || all || at - labels.at >= LABELS_MS || at < labels.at || found.flags.some((f) => Object.keys(f.labels || {}).some(unknown))) labels = { at, list: await this._labels(), known: labels?.known || [] };
    this.labels = labels.list;
    if (compared) labels = { ...labels, known: [] };
    // A label we meet for the first time: which of the mails here have it.
    const fresh = labels.list.filter((l) => !labels.known.includes(l.id)), refs = fresh.length ? await known() : [];
    if (refs.length) {
      const flags = new Map(found.flags.map((f) => [f.ref, f]));
      for (const { id } of fresh) {
        const { ids, complete } = await this._labelled(id);
        for (const ref of refs) if (ids.has(ref) || complete) { const f = flags.get(ref) || { ref }; flags.set(ref, { ...f, labels: { ...f.labels, [id]: ids.has(ref) } }); }
      }
      found.flags = [...flags.values()];
    }
    found.state.labels = { ...labels, known: labels.list.map((l) => l.id) };
    return found;
  }

  async _labels() {
    const { labels = [] } = await this._get("labels") || {};
    return labels.filter((l) => l.type === "user" && l.labelListVisibility !== "labelHide").map(({ id, name }) => ({ id, name: String(name) })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async _history(state) {
    const added = new Map(), flags = new Map(), gone = new Set();
    let page = null, history = state.history;
    do {
      const res = await this._get(`history?startHistoryId=${encodeURIComponent(state.history)}&maxResults=500${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      for (const record of res?.history || []) {
        for (const { message } of record.messagesAdded || []) {
          gone.delete(message.id);
          if (!message.labelIds?.includes("TRASH")) added.set(message.id, { ref: message.id, fresh: !message.labelIds?.includes("SPAM") });
        }
        for (const [changes, on] of [[record.labelsAdded, true], [record.labelsRemoved, false]]) {
          for (const { message, labelIds = [] } of changes || []) {
            const before = flags.get(message.id), change = labelChange(labelIds, on);
            flags.set(message.id, { ...before, ref: message.id, ...change, ...(change.labels ? { labels: { ...before?.labels, ...change.labels } } : {}) });
          }
        }
        for (const { message } of record.messagesDeleted || []) { gone.add(message.id); added.delete(message.id); flags.delete(message.id); }
      }
      history = res?.historyId || history;
      page = res?.nextPageToken || null;
    } while (page);
    // Also a mail not known here that now has a place of ours (taken out of spam, say) is fetched.
    for (const [id, f] of flags) if (!added.has(id) && (f.inbox || f.trashed === false)) added.set(id, { ref: id, fresh: false });
    return { added: [...added.values()], flags: [...flags.values()], gone: [...gone], state: { ...state, history } };
  }

  /** The first check of an account, or the first after a long time. */
  async _compare(state, known) {
    // The point in time first: what changes while the lists are read is then told by the next check.
    const { historyId } = await this._get("profile");
    const refs = await known(), flags = new Map(refs.map((ref) => [ref, { ref }]));
    if (refs.length) {
      for (const [label, key, value] of [["UNREAD", "unread", true], ["STARRED", "starred", true], ["INBOX", "inbox", true], ["SPAM", "spam", true], ["TRASH", "trashed", true]]) {
        const { ids, complete } = await this._labelled(label);
        for (const [ref, f] of flags) {
          if (ids.has(ref)) f[key] = value;
          else if (complete && key !== "trashed" && key !== "spam") f[key] = false;
        }
      }
    }
    const walks = state?.walks?.all ? { all: { before: null, page: null, done: false } } : {};
    // What came since the last check lies between now and then; below that, reading goes on where it was.
    const gap = state?.walks?.all && state.at ? { until: Date.parse(state.at) - 86_400_000, then: state.gap?.then || state.walks.all, since: state.at } : null;
    return { added: [], flags: [...flags.values()], gone: [], state: { history: String(historyId || ""), walks, ...(gap ? { gap } : {}) } };
  }

  async _labelled(label) {
    const ids = new Set();
    let page = null;
    do {
      const res = await this._get(`messages?labelIds=${encodeURIComponent(label)}&maxResults=500${HIDDEN.has(label) ? "&includeSpamTrash=true" : ""}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      for (const m of res?.messages || []) ids.add(m.id);
      page = res?.nextPageToken || null;
    } while (page && ids.size < LISTED);
    return { ids, complete: !page };
  }

  /** The next older mails of a place. The caller tells walked() how far back they reach. */
  async older(state, count = PAGE, place = null) {
    const label = labelOf(place), key = label || "all";
    const walk = state.walks?.[key] || { before: null, page: null, done: false };
    if (walk.done) return { refs: [], state, done: true };
    const list = (page, before) => this._get(`messages?maxResults=${Math.min(count, PAGE)}${label ? `&labelIds=${encodeURIComponent(label)}` : ""}${HIDDEN.has(label) ? "&includeSpamTrash=true" : ""}${before ? `&q=${encodeURIComponent(`before:${before}`)}` : ""}${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    let before = walk.before, res;
    try { res = await list(walk.page, before); } catch (error) {
      // A page mark does not live for ever; the date of the oldest mail read does.
      if (!walk.page || ![400, 404].includes(Number(error?.status))) throw error;
      before = walk.oldest ? Math.ceil(walk.oldest / 1000) + 1 : null;
      res = await list(null, before);
    }
    const next = { ...walk, before, page: res?.nextPageToken || null, done: !res?.nextPageToken };
    return { refs: (res?.messages || []).map((m) => m.id), state: { ...state, walks: { ...state.walks, [key]: next } }, done: next.done };
  }

  /** `oldest`: the date (ms) of the oldest mail of the page just stored. */
  walked(state, oldest, place = null) {
    const key = labelOf(place) || "all", walk = state.walks[key];
    if (!Number.isFinite(oldest)) return state;
    if (key === "all" && state.gap && oldest < state.gap.until) { const { gap, ...rest } = state; return { ...rest, walks: { ...state.walks, all: gap.then } }; }
    return { ...state, walks: { ...state.walks, [key]: { ...walk, oldest: Math.min(oldest, walk.oldest ?? Infinity) } } };
  }

  /** Gmail reads the same words as our search field; only its dates are written with slashes. */
  async search(query, count = 50, place = null) {
    const label = labelOf(place);
    const res = await this._get(`messages?maxResults=${count}${label ? `&labelIds=${encodeURIComponent(label)}` : ""}${HIDDEN.has(label) ? "&includeSpamTrash=true" : ""}&q=${encodeURIComponent(query.rest)}`);
    return { refs: (res?.messages || []).map((m) => m.id), more: Boolean(res?.nextPageToken) };
  }

  /** Reads mails: [{ ref, mail }], { ref, missing: true } for one that is no longer there, or { ref, error }. */
  async read(refs) {
    const out = [];
    for (let i = 0; i < refs.length; i += 10) {
      out.push(...await Promise.all(refs.slice(i, i + 10).map(async (ref) => {
        try { return { ref, mail: gmailMail(await this._get(`messages/${encodeURIComponent(ref)}?format=full`)) }; } catch (error) { return missing(error) ? { ref, missing: true } : { ref, error }; }
      })));
      // One mail that can't be read keeps nobody away; what would stop the next ones too ends it.
      if (out.some((r) => r.error && stopsAll(r.error))) break;
    }
    return out;
  }

  /** The content of one file. Gmail's id for it changes from request to request, so it is looked up by its place in the mail. */
  async file(ref, { part }) {
    const message = await this._get(`messages/${encodeURIComponent(ref)}?format=full`).catch((error) => { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; });
    const found = leaves(message?.payload).find((p) => (p.partId ?? "") === part);
    const body = found?.body?.attachmentId ? await this._get(`messages/${encodeURIComponent(ref)}/attachments/${encodeURIComponent(found.body.attachmentId)}`) : found?.body;
    if (typeof body?.data !== "string") throw Object.assign(new Error("The file is not in the mail any more"), { code: "MAIL_GONE" });
    return Buffer.from(body.data, "base64url");
  }

  /** The whole mail as Gmail has it. */
  async source(ref) {
    const message = await this._get(`messages/${encodeURIComponent(ref)}?format=raw`).catch((error) => { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; });
    if (typeof message?.raw !== "string") throw Object.assign(new Error("Gmail did not send the mail"), { code: "MAIL_GONE" });
    return Buffer.from(message.raw, "base64url");
  }

  async change(ref, { unread, starred, place }) {
    try {
      const flags = { ...(unread === undefined ? {} : { unread }), ...(starred === undefined ? {} : { starred }) };
      if (Object.keys(flags).length) await this.provider.setFlags(this.credentials, ref, flags, this.renewed);
      // A sent mail taken out of the trash is in Sent by itself.
      const own = /^label:(.+)$/su.exec(place ?? "")?.[1];
      if (place === "sent") await this.provider.setFlags(this.credentials, ref, { trashed: false }, this.renewed);
      else if (own) await this._modify(ref, [own], ["INBOX", "SPAM", "TRASH"]);
      else if (place === "spam") await this._modify(ref, ["SPAM"], ["INBOX"]);
      else if (place === "inbox") {
        await this.provider.setFlags(this.credentials, ref, { trashed: false }, this.renewed);
        await this._modify(ref, ["INBOX"], ["SPAM"]);
      }
      else if (place) await this.provider.moveMessage(this.credentials, ref, place, this.renewed);
    } catch (error) { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; }
    return { ref };
  }

  _post(path, body) { return this.provider._withGoogleToken(this.credentials, this.renewed, (token) => this.provider._httpPost(`${API}/${path}`, JSON.stringify(body), "application/json", token)); }
  _modify(ref, addLabelIds, removeLabelIds) { return this._post(`messages/${encodeURIComponent(ref)}/modify`, { addLabelIds, removeLabelIds }); }

  /** Makes a label ("Work/Clients": one below another) and returns it as folders() does. */
  async createFolder(name) {
    const wanted = name.split("/").map((p) => p.trim()).filter(Boolean).join("/");
    const list = await this._labels(), here = list.find((l) => l.name.toLowerCase() === wanted.toLowerCase());
    this.labels = list;
    if (!wanted) throw Object.assign(new Error("Not a name for a label"), { code: "FOLDER_NAME" });
    if (!here) {
      try { const { id } = await this._post("labels", { name: wanted, labelListVisibility: "labelShow", messageListVisibility: "show" }); this.labels = [...list, { id, name: wanted }]; } catch (error) {
        // Gmail keeps some names for itself ("Inbox"), and there can be a hidden label of this name.
        throw [400, 409].includes(Number(error?.status)) ? Object.assign(error, { code: "FOLDER_NAME" }) : error;
      }
    }
    return this.folders().find((f) => f.path === (here?.id || this.labels.at(-1).id));
  }

  /** Removes a label; its mails stay. */
  async deleteFolder(id) {
    try { await this.provider._withGoogleToken(this.credentials, this.renewed, (token) => this.provider._httpDelete(`${API}/labels/${encodeURIComponent(id)}`, token)); } catch (error) { if (!missing(error)) throw error; }
  }

  /** Deletes for good what is in Trash or Spam now, or of that only the mails in `only`. Returns the refs of these mails. */
  async empty(place, only = null) {
    const gone = [];
    if (!["trash", "spam"].includes(place)) return gone;
    for (;;) {
      const { ids, complete } = await this._labelled(LABELS[place]), all = [...ids].filter((id) => !only || only.has(id));
      for (let i = 0; i < all.length; i += 1000) await this._post("messages/batchDelete", { ids: all.slice(i, i + 1000) });
      gone.push(...all);
      if (complete || !all.length) return gone;
    }
  }
}

function labelChange(labels, on) {
  const change = {};
  for (const label of labels) {
    if (label === "UNREAD") change.unread = on;
    else if (label === "STARRED") change.starred = on;
    else if (label === "INBOX") change.inbox = on;
    else if (label === "TRASH") change.trashed = on;
    else if (label === "SPAM") change.spam = on;
    else if (label !== label.toUpperCase()) (change.labels ||= {})[label] = on; // Gmail's own are in capitals
  }
  return change;
}

const partHeader = (part, name) => (part.headers || []).find((h) => String(h.name).toLowerCase() === name)?.value || "";

/** Every part that is not a container. A forwarded mail that Gmail hands over as one file is not looked into. */
function leaves(payload, out = []) {
  if (!payload || out.length > 500) return out;
  if (payload.parts?.length && !(payload.mimeType === "message/rfc822" && payload.body?.attachmentId)) for (const part of payload.parts) leaves(part, out);
  else out.push(payload);
  return out;
}

/** A message as Gmail's API gives it (format=full) as a received mail. */
export function gmailMail(message) {
  const headers = message.payload?.headers || [], labels = message.labelIds || [];
  const get = (name) => headers.find((h) => String(h.name).toLowerCase() === name.toLowerCase())?.value || "";
  const has = (label) => labels.includes(label);
  let plain = "", html = "";
  const attachments = [];
  for (const part of leaves(message.payload)) {
    const disposition = partHeader(part, "content-disposition"), attached = /^\s*attachment/iu.test(disposition);
    const type = String(part.mimeType || "application/octet-stream").toLowerCase();
    if (/^text\/(?:plain|html)$/u.test(type) && !part.filename && !attached && part.body?.data) {
      const text = Buffer.from(part.body.data, "base64url").toString("utf8");
      if (type === "text/html") html += text; else plain += `${plain ? "\n" : ""}${text}`;
    } else if (part.filename || attached || part.body?.attachmentId) {
      const cid = partHeader(part, "content-id").trim().replace(/^<|>$/gu, "");
      attachments.push({
        filename: part.filename || readParameter(headerParameters(disposition), "filename") || (type === "message/rfc822" ? "message.eml" : "attachment"),
        contentType: type, sizeBytes: Number(part.body?.size) || 0, part: part.partId ?? "", ...(cid ? { cid } : {}), ...(cid && !attached ? { inline: true } : {})
      });
    }
  }
  if (!plain && !html) plain = textOfHtml(message.snippet || "");
  const place = has("TRASH") ? "trash" : has("SPAM") ? "spam" : has("DRAFT") ? "drafts" : has("INBOX") ? "inbox" : has("SENT") ? "sent" : "archive";
  return receivedMail({
    ref: message.id, conversation: message.threadId ? `gth_${message.threadId}` : null, get, plain, html, preview: message.snippet || "",
    date: Number(message.internalDate) ? new Date(Number(message.internalDate)).toISOString() : get("Date"), place,
    labels: labels.filter((l) => l !== l.toUpperCase()), unread: has("UNREAD"), starred: has("STARRED"), draft: has("DRAFT"), sizeBytes: message.sizeEstimate || 0, attachments
  });
}
