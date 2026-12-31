import { createHash } from "node:crypto";
import { receivedMail } from "../mailText.js";
import { stopsAll } from "../receiveReasons.js";
import { ownPlace } from "../ReceivedMails.js";

const PLACES = Object.freeze({ inbox: "inbox", sent: "sentitems", archive: "archive", drafts: "drafts", trash: "deleteditems", spam: "junkemail" });
const PLACE_NAMES = Object.keys(PLACES);
/** Folders of Exchange itself that are no mail of the person's. */
const NOT_SHOWN = ["outbox", "conversationhistory", "syncissues"];
/** The list of folders is read again this often; at once when a mail is in one we don't know. */
const FOLDERS_MS = 10 * 60_000;
/** So many of the person's own folders are looked at in one check, those longest ago first; all of them when asked to. */
const OWN_PER_CHECK = 10;
/** Marking where a large folder stands takes many pages. A check reads so many of them; until it is done, new mail is asked for by date. */
const MARK_PAGES = 5, MARK_PAGES_ALL = 20;
/** Clocks differ, and a mail can take a moment to appear. */
const OVERLAP_MS = 10 * 60_000;
const SMALL = "id,isRead,flag,receivedDateTime,parentFolderId";
const FULL = "id,conversationId,internetMessageId,internetMessageHeaders,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,subject,bodyPreview,body,receivedDateTime,isRead,isDraft,flag,hasAttachments,parentFolderId";

const missing = (error) => Number(error?.status) === 404;
const hash = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 24);
const at = (id) => encodeURIComponent(id);
/** A mailbox that is full can't note where we stand; its mail is still read, by date. */
const cantMark = (error) => /QuotaExceeded/iu.test(error?.code || "");
const markLost = (error) => Number(error?.status) === 410 || /^(?:syncState|resync)/iu.test(error?.code || "");

/** A mail of Microsoft's as it is named here, also right after it was sent. */
export const graphLocalId = (ref) => `graph_${hash(ref)}`;
export const graphConversation = (id) => id ? `mth_${hash(id)}` : null;

/** Runs `work` for every item, a few at a time: Microsoft takes four requests at once for a mailbox. */
async function few(items, work, parallel = 4) {
  const out = [], queue = items.map((item, i) => [item, i]);
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => { while (queue.length) { const [item, i] = queue.shift(); out[i] = await work(item); } }));
  return out;
}

/**
 * A mailbox on Microsoft Graph, in the form MailSync works with (see ImapMailbox). A mail is named by its immutable id, which it
 * keeps when it moves. Every folder tells what changed since a mark ("delta link").
 * State: { ids: { [well-known name]: id }, folders: { at, list }, marks: { [folder id]: { link, done, since, at } }, walks: { [place]: { oldest, ties, done } } }.
 * A place is one of PLACES or "own:" and a folder's id.
 */
export class GraphMailbox {
  static parallel = 4;
  static goneIsDeleted = true;
  get readsBack() { return [...PLACE_NAMES, ...(this.own || []).map((f) => ownPlace(f.id))]; }

  /** `sending`: ids of drafts that are on their way out; they are not shown as drafts. */
  constructor(graph, { sending = new Set() } = {}) { Object.assign(this, { graph, sending }); }
  close() {}
  localId(ref) { return graphLocalId(ref); }
  /** The person's own folders: { path, name, role }; null before changes(). */
  folders() { return this.own?.map(({ id, name }) => ({ path: id, name, role: "server" })) || null; }

  _ask(method, place, { headers = {}, page = null, ...options } = {}) {
    return this.graph.request(method, place, { ...options, headers: { Prefer: `IdType="ImmutableId"${page ? `, odata.maxpagesize=${page}` : ""}`, ...headers } });
  }

  async _all(place, options = {}) {
    const out = [];
    for (let next = place; next;) { const res = await this._ask("GET", next, options); out.push(...res.value || []); next = res["@odata.nextLink"]; }
    return out;
  }

  // ---- folders ----

  /** Where every folder belongs: { [id]: place }, and the person's own ones with their full names. */
  _arrange({ ids, folders }) {
    this.ids = ids;
    const list = folders.list, byId = new Map(list.map((f) => [f.id, f])), named = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
    this.places = new Map();
    this.own = [];
    for (const f of list) {
      const path = [];
      let owner = named.get(f.id) || null;
      for (let here = f; here && path.length < 50; here = byId.get(here.parent)) {
        const name = named.get(here.id);
        // What lies in Deleted Items or in a folder of Exchange's own belongs to that.
        if (["deleteditems", ...NOT_SHOWN].includes(name)) { owner = name; break; }
        path.unshift(here.name);
      }
      const place = PLACE_NAMES.find((p) => PLACES[p] === owner);
      if (place) this.places.set(f.id, place);
      else if (!owner) { this.places.set(f.id, ownPlace(f.id)); this.own.push({ id: f.id, name: path.join(" / "), parent: f.parent, title: f.name }); }
    }
    this.own.sort((a, b) => a.name.localeCompare(b.name));
  }

  async _readFolders(before, now) {
    const ids = { ...before?.ids }, names = [...Object.values(PLACES), ...NOT_SHOWN].filter((name) => !ids[name] && (!before || name === "archive"));
    await few(names, async (name) => { try { ids[name] = (await this._ask("GET", `me/mailFolders/${name}?$select=id`)).id; } catch (error) { if (!missing(error)) throw error; } });
    const list = (await this._all("me/mailFolders/delta?$select=displayName,parentFolderId")).filter((f) => !f["@removed"]).map((f) => ({ id: f.id, name: String(f.displayName ?? ""), parent: f.parentFolderId || null }));
    // An account that never archived anything has no archive yet; a folder of that name does for it (_archive()).
    if (!ids.archive) { const own = list.find((f) => /^archive$/iu.test(f.name) && !list.some((p) => p.id === f.parent)); if (own) ids.archive = own.id; }
    return { ids, folders: { at: now, list } };
  }

  async _folderList() { if (!this.places) this._arrange(await this._readFolders(null, Date.now())); }
  /** The folder of a place, as Graph takes it. */
  _folderOf(place) { return place?.startsWith("own:") ? (this.places ? this.own.find((f) => ownPlace(f.id) === place)?.id : place.slice(4)) || null : place === "archive" ? this.ids?.archive || null : PLACES[place] || null; }

  async _archive() {
    await this._folderList();
    if (!this.ids.archive) this.ids.archive = (await this._ask("POST", "me/mailFolders", { body: { displayName: "Archive" } })).id;
    return this.ids.archive;
  }

  // ---- what changed ----

  async changes(state, known, { all = false, at: now = Date.now() } = {}) {
    let place = state?.folders && !all && now >= state.folders.at && now - state.folders.at < FOLDERS_MS ? { ids: state.ids, folders: state.folders } : await this._readFolders(state, now);
    this._arrange(place);
    const marks = { ...state?.marks }, since = Date.parse(state?.at || "") || null;
    const found = { added: new Map(), flags: new Map(), gone: new Map(), changed: new Set(), strange: false };
    const ids = new Set(await known());
    const main = [...this.places].filter(([, p]) => !p.startsWith("own:")).map(([id]) => id), age = (id) => marks[id]?.at || 0;
    const own = this.own.map((f) => f.id).sort((a, b) => age(a) - age(b)).slice(0, all ? Infinity : OWN_PER_CHECK);
    for (const id of Object.keys(marks)) if (!this.places.has(id)) delete marks[id];
    let pages = MARK_PAGES_ALL;
    for (const id of [...main, ...own]) {
      try {
        const next = await this._folderChanges(id, marks[id], { since, now, ids, found, pages: Math.min(pages, MARK_PAGES) });
        pages -= next.read;
        marks[id] = next.mark;
      } catch (error) {
        if (!missing(error)) throw error;
        delete marks[id]; found.strange = true; // the folder is gone
      }
    }
    await this._leftFolder(found, ids);
    if (found.strange) { place = await this._readFolders({ ids: place.ids }, now); this._arrange(place); }
    return { added: [...found.added.values()], flags: [...found.flags.values()], changed: [...found.changed], gone: [...found.gone.keys()].filter((ref) => ids.has(ref)), state: { ...place, marks, ...(state?.walks ? { walks: state.walks } : {}) } };
  }

  /** One folder since its mark. The first mark is made over several checks, and it is made anew when Microsoft no longer knows it. */
  async _folderChanges(folder, mark, context) {
    const { since, now, found, ids } = context, place = this.places.get(folder);
    const first = `me/mailFolders/${at(folder)}/messages/delta?$select=${SMALL}&$orderby=${encodeURIComponent("receivedDateTime desc")}`;
    let read = 0;
    if (!mark) mark = { link: first, done: false, since: new Date((since || now) - OVERLAP_MS).toISOString(), first: !since };
    if (mark.done) {
      try {
        let link = mark.link, res;
        do {
          res = await this._ask("GET", link, { page: 200 });
          for (const m of res.value || []) this._changed(m, place, { fresh: !since || Date.parse(m.receivedDateTime) >= since - OVERLAP_MS, found, ids });
          link = res["@odata.nextLink"];
        } while (link);
        return { read, mark: { ...mark, link: res["@odata.deltaLink"] || mark.link, at: now } };
      } catch (error) {
        if (cantMark(error)) mark = { ...mark, done: false, since: new Date((since || now) - OVERLAP_MS).toISOString() };
        else if (markLost(error)) mark = { link: first, done: false, since: new Date(Math.min(since || now, mark.at || now) - OVERLAP_MS).toISOString() };
        else throw error;
      }
    }
    // The very first check reads the newest mails anyway (older()), and tells nobody of them.
    let newest = mark.since;
    if (!mark.first) {
      for (const m of await this._all(`me/mailFolders/${at(folder)}/messages?$select=${SMALL}&$top=100&$orderby=${encodeURIComponent("receivedDateTime desc")}&$filter=${encodeURIComponent(`receivedDateTime ge ${mark.since}`)}`)) {
        this._changed(m, place, { fresh: true, found, ids, reread: false });
        if (m.receivedDateTime > newest) newest = m.receivedDateTime;
      }
      // Kept a little behind, for a mail that shows late.
      newest = new Date(Math.max(Date.parse(mark.since), Date.parse(newest) - OVERLAP_MS)).toISOString();
    }
    mark = { ...mark, since: newest, first: false, at: now };
    try {
      while (!mark.done && read < context.pages) {
        const res = await this._ask("GET", mark.link, { page: 200 });
        read += 1;
        // Mails that are not here come with older(); here it is only said how those that are here stand.
        for (const m of res.value || []) if (ids.has(m.id) && !m["@removed"]) this._changed(m, place, { fresh: false, found, ids, reread: false });
        mark = { ...mark, link: res["@odata.nextLink"] || res["@odata.deltaLink"] || mark.link, done: Boolean(res["@odata.deltaLink"]) };
        if (!res["@odata.nextLink"] && !res["@odata.deltaLink"]) break;
      }
    } catch (error) {
      if (markLost(error)) mark = { ...mark, link: first }; else if (!cantMark(error)) throw error;
    }
    return { read, mark };
  }

  _changed(m, place, { fresh, found, ids, reread = true }) {
    if (this.sending.has(m.id)) return;
    if (m["@removed"]) { if (!found.added.has(m.id) && !found.flags.has(m.id)) found.gone.set(m.id, place); return; }
    found.gone.delete(m.id);
    if (!ids.has(m.id)) { if (!found.added.has(m.id) || fresh) found.added.set(m.id, { ref: m.id, fresh: fresh && place === "inbox" }); return; }
    // A draft is the same mail when its text changes, and when it is sent.
    if (reread && (place === "drafts" || place === "sent")) found.changed.add(m.id);
    found.flags.set(m.id, { ref: m.id, place, ...standing(m) });
  }

  /** A mail that left its folder and was not met in another one: moved to one that was not looked at, or deleted for good. */
  async _leftFolder(found, ids) {
    const left = [...found.gone].filter(([ref, place]) => ids.has(ref) && place !== "trash" && place !== "spam").map(([ref]) => ref);
    await few(left, async (ref) => {
      try {
        const m = await this._ask("GET", `me/messages/${at(ref)}?$select=${SMALL}`), place = this.places.get(m.parentFolderId);
        found.gone.delete(ref);
        if (!place) found.strange = true;
        found.flags.set(ref, { ref, place: place || "archive", ...standing(m) });
      } catch (error) { if (!missing(error)) throw error; }
    });
  }

  // ---- reading ----

  /** The next older mails of a place, by date (Microsoft tells whole seconds): a mail that is deleted meanwhile makes none be passed over. */
  async older(state, count = 50, place = null) {
    this._arrangeFrom(state);
    const places = place && (place in PLACES || place.startsWith("own:")) ? [place] : PLACE_NAMES;
    for (const p of places) {
      const folder = this._folderOf(p), walk = state.walks?.[p] || { oldest: null, ties: [], done: false };
      if (!folder || walk.done) continue;
      const top = Math.min(1000, count + walk.ties.length);
      let res;
      try { res = await this._ask("GET", `me/mailFolders/${at(folder)}/messages?$select=${SMALL}&$top=${top}&$orderby=${encodeURIComponent("receivedDateTime desc")}${walk.oldest ? `&$filter=${encodeURIComponent(`receivedDateTime lt ${new Date(Date.parse(walk.oldest) + 1000).toISOString()}`)}` : ""}`); } catch (error) { if (missing(error)) continue; throw error; }
      const mails = res.value || [], fresh = mails.filter((m) => !walk.ties.includes(m.id)), oldest = mails.at(-1)?.receivedDateTime || walk.oldest;
      const ties = [...(oldest === walk.oldest ? walk.ties : []), ...fresh.filter((m) => m.receivedDateTime === oldest).map((m) => m.id)];
      const done = !res["@odata.nextLink"] || !fresh.length;
      return { refs: fresh.map((m) => m.id).filter((id) => !this.sending.has(id)), state: { ...state, walks: { ...state.walks, [p]: { oldest, ties, done } } }, done };
    }
    return { refs: [], state, done: true };
  }

  _arrangeFrom(state) { if (!this.places && state?.folders) this._arrange({ ids: { ...state.ids }, folders: state.folders }); }

  /** Microsoft searches words, people and dates at once, but not together with "unread" or "starred": those are looked at here. */
  async search(query, count = 50, place = null) {
    await this._folderList();
    const clean = (text) => String(text).replace(/["\\]/gu, " ").replace(/\s+/gu, " ").trim();
    const terms = [...["from", "to", "cc", "subject"].filter((k) => clean(query[k] || "")).map((k) => `${k}:"${clean(query[k])}"`), ...(clean(query.filename || "") ? [`attachment:"${clean(query.filename)}"`] : []), ...query.words.map(clean).filter(Boolean).map((w) => `"${w}"`),
      ...(query.files ? ["hasAttachments:true"] : []), ...(query.after ? [`received>=${query.after}`] : []), ...(query.before ? [`received<${query.before}`] : []), ...(query.larger !== undefined ? [`size>${query.larger}`] : []), ...(query.smaller !== undefined ? [`size<${query.smaller}`] : [])];
    const without = query.without.map(clean).filter(Boolean).map((w) => `NOT "${w}"`);
    const folder = place ? this._folderOf(place) : null;
    if (place && !folder) return { refs: [], more: false };
    const base = `${folder ? `me/mailFolders/${at(folder)}` : "me"}/messages?$select=${SMALL}&$top=100`;
    const flags = [query.unread !== undefined ? `isRead eq ${!query.unread}` : "", query.starred ? "flag/flagStatus eq 'flagged'" : ""].filter(Boolean);
    let next = terms.length || without.length
      ? `${base}&$search=${encodeURIComponent(`"${[...terms, ...without].join(" AND ").replace(/AND NOT/gu, "NOT").replace(/"/gu, "\\\"")}"`)}`
      : `${base}&$orderby=${encodeURIComponent("receivedDateTime desc")}&$filter=${encodeURIComponent(["receivedDateTime ge 1900-01-01T00:00:00Z", ...flags].join(" and "))}`;
    const refs = [];
    for (let pages = 0; next && pages < 5 && refs.length < count; pages += 1) {
      const res = await this._ask("GET", next);
      for (const m of res.value || []) {
        const where = this.places.get(m.parentFolderId);
        if ((query.unread !== undefined && m.isRead === query.unread) || (query.starred && m.flag?.flagStatus !== "flagged") || (!place && (!where || where === "spam"))) continue;
        refs.push(m.id);
      }
      next = res["@odata.nextLink"];
    }
    return { refs: refs.slice(0, count), more: Boolean(next) || refs.length > count };
  }

  /** Reads mails: [{ ref, mail }], { ref, missing: true } for one that is no longer there, or { ref, error }. */
  async read(refs) {
    await this._folderList();
    let stop = false;
    return (await few(refs, async (ref) => {
      if (stop) return null;
      try { return { ref, mail: await this._mail(ref) }; } catch (error) {
        if (missing(error)) return { ref, missing: true };
        stop ||= stopsAll(error);
        return { ref, error };
      }
    })).filter(Boolean);
  }

  async _mail(ref) {
    const m = await this._ask("GET", `me/messages/${at(ref)}?$select=${FULL}`);
    const html = /^html$/iu.test(m.body?.contentType || "") ? m.body.content || "" : "", inline = /\bcid:/iu.test(html);
    const files = m.hasAttachments || inline ? await this._files(ref, inline) : [];
    const headers = new Map((m.internetMessageHeaders || []).map((h) => [String(h.name).toLowerCase(), h.value]));
    const get = (name) => ({ subject: m.subject, "message-id": m.internetMessageId })[name.toLowerCase()] ?? headers.get(name.toLowerCase()) ?? "";
    const [from] = people([m.from || m.sender]);
    return receivedMail({
      ref, conversation: graphConversation(m.conversationId), get, html, plain: html ? "" : m.body?.content || "", preview: m.bodyPreview || "", date: m.receivedDateTime,
      place: this.places.get(m.parentFolderId) || (m.isDraft ? "drafts" : "archive"), ...(from ? { from: { name: from.name || from.address, address: from.address } } : {}),
      to: people(m.toRecipients), cc: people(m.ccRecipients), bcc: people(m.bccRecipients), replyTo: people(m.replyTo),
      unread: m.isRead === false, starred: m.flag?.flagStatus === "flagged", draft: Boolean(m.isDraft), attachments: files
    });
  }

  async _files(ref, inline) {
    const list = (more) => this._all(`me/messages/${at(ref)}/attachments?$select=id,name,contentType,size,isInline${more}`);
    let files;
    // Which picture belongs where in the text is only told for files proper.
    try { files = await list(inline ? ",microsoft.graph.fileAttachment/contentId" : ""); } catch (error) { if (!inline || Number(error?.status) !== 400) throw error; files = await list(""); }
    return files.map((f) => {
      const mail = /itemAttachment$/u.test(f["@odata.type"] || ""), cid = String(f.contentId || "").replace(/^<|>$/gu, "");
      return { filename: `${f.name || "attachment"}${mail && !/\.\w{2,4}$/u.test(f.name || "") ? ".eml" : ""}`, contentType: mail ? "message/rfc822" : String(f.contentType || "application/octet-stream").toLowerCase(), sizeBytes: Number(f.size) || 0, part: f.id, ...(cid ? { cid } : {}), ...(f.isInline && cid ? { inline: true } : {}) };
    });
  }

  async file(ref, { part }) {
    try { return await this._ask("GET", `me/messages/${at(ref)}/attachments/${at(part)}/$value`, { bytes: true, timeoutMs: 120_000 }); } catch (error) { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; }
  }

  /** The whole mail as Microsoft writes it out. */
  async source(ref) {
    try { return await this._ask("GET", `me/messages/${at(ref)}/$value`, { bytes: true, timeoutMs: 120_000 }); } catch (error) { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; }
  }

  // ---- changing ----

  async change(ref, { unread, starred, place }) {
    try {
      const flags = { ...(unread === undefined ? {} : { isRead: !unread }), ...(starred === undefined ? {} : { flag: { flagStatus: starred ? "flagged" : "notFlagged" } }) };
      if (Object.keys(flags).length) await this._ask("PATCH", `me/messages/${at(ref)}`, { body: flags });
      if (place) {
        const target = place === "archive" ? await this._archive() : this._folderOf(place);
        if (!target) throw Object.assign(new Error(`There is no folder for "${place}" on the server`), { code: "MAIL_MOVE_UNSUPPORTED" });
        ref = (await this._ask("POST", `me/messages/${at(ref)}/move`, { body: { destinationId: target } })).id || ref;
      }
    } catch (error) { throw missing(error) ? Object.assign(error, { code: "MAIL_GONE" }) : error; }
    return { ref };
  }

  /** Makes a folder ("Work/Clients": one inside another) and returns it as folders() does. */
  async createFolder(name) {
    const parts = name.split("/").map((p) => p.trim()).filter(Boolean);
    if (!parts.length) throw Object.assign(new Error("Not a name for a folder"), { code: "FOLDER_NAME" });
    this._arrange(await this._readFolders(null, Date.now()));
    let parent = null;
    for (const part of parts) {
      const here = this.own.find((f) => f.title.toLowerCase() === part.toLowerCase() && (parent ? f.parent === parent.id : !this.places.has(f.parent)));
      if (here) { parent = here; continue; }
      try {
        const { id } = await this._ask("POST", parent ? `me/mailFolders/${at(parent.id)}/childFolders` : "me/mailFolders", { body: { displayName: part } });
        const made = { id, title: part, name: parent ? `${parent.name} / ${part}` : part, parent: parent?.id || null };
        this.own.push(made); this.places.set(id, ownPlace(id));
        parent = made;
      } catch (error) { throw [400, 409].includes(Number(error?.status)) ? Object.assign(error, { code: "FOLDER_NAME" }) : error; } // a name of Exchange's own, say
    }
    return this.folders().find((f) => f.path === parent.id);
  }

  async deleteFolder(id) {
    try {
      const f = await this._ask("GET", `me/mailFolders/${at(id)}?$select=id,totalItemCount,childFolderCount`);
      if (f.totalItemCount || f.childFolderCount) throw Object.assign(new Error("The folder is not empty"), { code: "FOLDER_NOT_EMPTY" });
      await this._ask("DELETE", `me/mailFolders/${at(id)}`);
    } catch (error) { if (!missing(error)) throw error; }
    this.own = this.own?.filter((f) => f.id !== id);
  }

  /** Deletes for good what is in Trash or Spam now, with the folders that were thrown away; or of that only the mails in `only`. Returns the refs of the mails that were directly there. */
  async empty(place, only = null) {
    if (!["trash", "spam"].includes(place)) return [];
    const away = (what) => async ({ id }) => { try { await this._ask("POST", `me/${what}/${at(id)}/permanentDelete`); } catch (error) { if (!missing(error)) throw error; } };
    const mails = await this._all(`me/mailFolders/${PLACES[place]}/messages?$select=id&$top=500`).then((all) => all.filter((m) => !only || only.has(m.id)));
    await few(mails, away("messages"));
    if (place === "trash" && !only) await few(await this._all(`me/mailFolders/${PLACES.trash}/childFolders?$select=id&$top=100`), away("mailFolders"));
    return mails.map((m) => m.id);
  }
}

/** Read and starred, where the answer says so. */
const standing = (m) => ({ ...(typeof m.isRead === "boolean" ? { unread: !m.isRead } : {}), ...(m.flag ? { starred: m.flag.flagStatus === "flagged" } : {}) });

function people(list) {
  return (list || []).map((r) => r?.emailAddress).filter((e) => e?.address).map(({ name, address }) => ({ name: name && name !== address ? String(name).replace(/\s+/gu, " ").trim() : "", address }));
}
