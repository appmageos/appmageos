import { decodeTransfer, decodeCharset, readHeaders, readMessageIds, readParameter, receivedMail } from "../mailText.js";
import { MOVED, ownPlace } from "../ReceivedMails.js";
import { readFolderPath, writeFolderPath } from "./folderNames.js";
import { ImapSession, imapBytes, imapSets, imapText, parseImap } from "./ImapSession.js";
import { stopsAll } from "../receiveReasons.js";

const WHOLE = "UID FLAGS INTERNALDATE RFC822.SIZE BODYSTRUCTURE BODY.PEEK[HEADER]";
/** What tells a copy of a mail from the other mails that came to a folder. */
const MARKS = "UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]";
/** The folders that are read, by what they are for, and the names servers without that information use for them. */
const PLACES = Object.freeze({
  inbox: null,
  sent: { use: "\\Sent", names: /^(?:sent|sent[ -_]?(?:items|mail|messages)|gesendet(?:e (?:elemente|objekte))?|enviados?|elementos enviados)$/iu, make: "Sent" },
  archive: { use: "\\Archive", names: /^(?:archives?|archiv|archivo|archivados)$/iu, make: "Archive" },
  trash: { use: "\\Trash", names: /^(?:trash|bin|deleted(?:[ -_](?:items|messages))?|papierkorb|papelera|elementos eliminados)$/iu, make: "Trash" },
  spam: { use: "\\Junk", names: /^(?:spam|junk(?:[ -]?(?:e-?mail|mail))?|bulk(?:[ -]mail)?|correo no deseado)$/iu, make: "Junk" },
  drafts: { use: "\\Drafts", names: /^(?:drafts?|entwürfe|borradores)$/iu, make: "Drafts" }
});
/** Where a server can't tell all folders' state at once, the person's own are looked at this often; and when anything came to or left the others. */
const OWN_MS = 5 * 60_000;
const FIRST = 50;
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const ref = (validity, uid, path) => `${validity}.${uid}/${path}`;
/** Where a mail is on the server; null for anything else, such as the bare numbers version 0.3.0 wrote. */
export function readRef(value) {
  const m = /^(\d+)\.(\d+)\/(.+)$/su.exec(String(value ?? ""));
  return m ? { validity: Number(m[1]), uid: Number(m[2]), path: m[3] } : null;
}
const gone = () => Object.assign(new Error("The mail is no longer where it was on the server"), { code: "MAIL_GONE" });

/**
 * A mailbox on an IMAP server, in the form MailSync works with (see GmailMailbox for the same on Gmail). A mail is named by its
 * folder, its number there and the folder's UIDVALIDITY: a number alone means nothing, and it changes when the mail is moved.
 * State: { folders: { [path]: { validity, newest, low, exists, next, modseq } }, ownAt }; everything from `low` to `newest` is stored.
 * A place is one of PLACES or "own:" and the path of a folder of the person's own.
 */
export class ImapMailbox {
  static parallel = 1;
  /** The places read by themselves, one after the other. */
  get readsBack() { return [...Object.keys(PLACES), ...this.own.map((f) => ownPlace(f.path))]; }

  static async open(options) {
    const box = new ImapMailbox(await ImapSession.open(options));
    try { await box._folders(); } catch (error) { box.close(); throw error; }
    return box;
  }

  constructor(session) { this.session = session; this.paths = {}; this.own = []; }
  close() { this.session.close(); }

  /** The person's own folders: { path, name, role }. */
  folders() { return this.own.map(({ path, name }) => ({ path, name, role: "server" })); }
  get _all() { return [...Object.values(this.paths), ...this.own.map((f) => f.path)]; }

  async _folders() {
    const { can } = this.session, status = can.has("LIST-STATUS");
    const extras = [can.has("SPECIAL-USE") && (status || can.has("LIST-EXTENDED")) ? "SPECIAL-USE" : "", status ? `STATUS (MESSAGES UIDNEXT UIDVALIDITY${can.has("CONDSTORE") ? " HIGHESTMODSEQ" : ""})` : ""].filter(Boolean);
    // What other people share is theirs; the prefix of the person's own folders is needed to make one.
    const [mine, others, shared] = can.has("NAMESPACE") ? parseImap((await this.session.command("NAMESPACE")).lines.map((l) => /^\* NAMESPACE (.*)$/iu.exec(l.text)?.[1]).find(Boolean) || "") : [];
    const theirs = [others, shared].flatMap((list) => (Array.isArray(list) ? list : [])).map((n) => String(n?.[0] || "")).filter(Boolean);
    const { lines } = await this.session.command(`LIST "" "*"${extras.length ? ` RETURN (${extras.join(" ")})` : ""}`);
    const folders = [];
    this.now = status ? new Map() : null;
    for (const line of lines) {
      const state = /^\* STATUS /iu.test(line.text) ? parseImap(line.text.slice(9), line.literals) : null;
      if (state && Array.isArray(state[1])) {
        const numbers = {};
        for (let i = 0; i + 1 < state[1].length; i += 2) numbers[String(state[1][i]).toUpperCase()] = String(state[1][i + 1]);
        this.now?.set(String(state[0]), { validity: Number(numbers.UIDVALIDITY) || 0, next: Number(numbers.UIDNEXT) || null, exists: Number(numbers.MESSAGES) || 0, modseq: numbers.HIGHESTMODSEQ || null });
        continue;
      }
      const m = /^\* LIST \(([^)]*)\) (?:NIL|"((?:[^"\\]|\\.)*)") (.+)$/iu.exec(line.text);
      if (!m) continue;
      const path = m[3] === "\u0000" ? line.literals[0].toString() : Buffer.from(m[3].startsWith('"') ? m[3].slice(1, -1).replace(/\\(.)/gu, "$1") : m[3], "latin1").toString();
      const separator = (m[2] || "").replace(/\\(.)/gu, "$1");
      const flags = m[1].toLowerCase().split(/\s+/u);
      if (separator) this.separator = separator;
      if (!flags.includes("\\noselect") && !flags.includes("\\nonexistent")) folders.push({ path, name: readFolderPath(separator ? path.split(separator).pop() : path), separator, flags });
    }
    this.paths = { inbox: "INBOX" };
    for (const [place, known] of Object.entries(PLACES)) {
      if (!known) continue;
      const found = folders.find((f) => f.flags.includes(known.use.toLowerCase())) || folders.find((f) => known.names.test(f.name) && !theirs.some((t) => f.path.startsWith(t)));
      if (found) this.paths[place] = found.path;
    }
    // "All mail" holds the inbox too: a mail can be archived by moving it there, but reading it would show every mail twice.
    this.all = folders.find((f) => f.flags.includes("\\all"))?.path || null;
    this.prefix = typeof mine?.[0]?.[0] === "string" ? mine[0][0] : folders.some((f) => this.separator && f.path.startsWith(`INBOX${this.separator}`)) && !folders.some((f) => f.path !== "INBOX" && !f.path.startsWith("INBOX")) ? `INBOX${this.separator}` : "";
    const taken = new Set(Object.values(this.paths));
    // Starred and important mails are in other folders too.
    this.own = folders.filter((f) => f.path.toUpperCase() !== "INBOX" && !taken.has(f.path) && !["\\all", "\\flagged", "\\important"].some((flag) => f.flags.includes(flag)) && !theirs.some((t) => f.path.startsWith(t)))
      .map((f) => ({ path: f.path, name: this._nameOf(f.path, f.separator) }));
  }

  /** "INBOX.Work.Clients" as "Work / Clients". */
  _nameOf(path, separator) {
    const short = this.prefix && path.startsWith(this.prefix) ? path.slice(this.prefix.length) : path;
    return (separator ? short.split(separator) : [short]).map(readFolderPath).join(" / ");
  }

  _placeOf(path) { return Object.keys(this.paths).find((place) => this.paths[place] === path) || (this.own.some((f) => f.path === path) ? ownPlace(path) : "archive"); }
  _pathOf(place) { return this.paths[place] || this.own.find((f) => ownPlace(f.path) === place)?.path || null; }

  /** Opens a folder; null for one the server doesn't let us read (it keeps nobody away). */
  async _open(path) {
    try { return await this.session.select(path); } catch (error) {
      if (path === "INBOX" || stopsAll(error)) throw error;
      return null;
    }
  }

  /**
   * What happened on the server since `state`. `known()` lists the refs stored for this account. The caller stores what is
   * in `added` before it keeps the returned state, so nothing is passed over when that fails. `all`: every folder is looked at.
   */
  async changes(state, known, { all = false, at = Date.now() } = {}) {
    const folders = {}, added = [], flags = [], lost = [], reset = [];
    const own = new Set(this.own.map((f) => f.path));
    let refs = null, due = all || !state?.ownAt || at - state.ownAt >= OWN_MS || at < state.ownAt;
    for (const path of this._all) {
      const before = state?.folders?.[path], told = this.now?.get(path);
      // Nothing happened there: what the server said of all folders in one answer is the same as last time.
      const still = Boolean(told && before && before.validity === told.validity && before.exists === told.exists && before.next === told.next && before.modseq === told.modseq);
      if (still && told.modseq && told.modseq !== "0") { folders[path] = before; continue; }
      // A mail moved from one folder to another must be seen in both at once, or it would be here twice.
      if (own.has(path) && before && !due && !added.length && !lost.length && (still || !told)) { folders[path] = before; continue; }
      const now = await this._open(path);
      if (!now) { if (before) folders[path] = before; continue; }
      const same = before && before.validity === now.validity;
      if (same && now.modseq && now.modseq !== "0" && before.modseq === now.modseq && before.exists === now.exists && before.next === now.next) { folders[path] = before; continue; }
      refs ||= (await known()).map((value) => ({ value, at: readRef(value) })).filter((r) => r.at);
      const here = refs.filter((r) => r.at.path === path);
      if (!same) {
        // New to us, or the server numbered the folder afresh: read from the newest down (older()).
        const next = now.next || Math.max(0, ...await this.session.search("ALL")) + 1;
        reset.push(this._placeOf(path));
        lost.push(...here.filter((r) => r.at.validity !== now.validity).map((r) => r.value));
        folders[path] = { validity: now.validity, newest: next - 1, low: next, exists: now.exists, next: now.next, modseq: now.modseq };
        if (!here.some((r) => r.at.validity === now.validity)) continue;
      } else {
        const fresh = !now.next || now.next - 1 > before.newest ? [...await this.session.fetch(`${before.newest + 1}:*`, "UID FLAGS")].filter(([uid, m]) => uid > before.newest && !deleted(m)).map(([uid]) => uid) : [];
        added.push(...fresh.map((uid) => ({ ref: ref(now.validity, uid, path), fresh: this._placeOf(path) === "inbox" })));
        folders[path] = { ...before, newest: Math.max(before.newest, (now.next || 1) - 1, ...fresh), exists: now.exists, next: now.next, modseq: now.modseq };
      }
      let uids = here.filter((r) => r.at.validity === now.validity).map((r) => r.at.uid).sort((a, b) => a - b);
      // A server that can't tell whether anything changed is asked about the newest mails only, unless some came or went.
      if (same && !now.modseq && before.exists === now.exists && before.next === now.next) uids = uids.slice(-500);
      const there = new Map();
      for (const set of imapSets(uids)) for (const [uid, m] of await this.session.fetch(set, "UID FLAGS")) if (!deleted(m)) there.set(uid, m);
      for (const uid of uids) {
        const m = there.get(uid);
        if (m) flags.push({ ref: ref(now.validity, uid, path), ...seen(m) }); else lost.push(ref(now.validity, uid, path));
      }
    }
    // A folder that is no longer there took its mails with it.
    if (state?.folders) for (const path of Object.keys(state.folders)) if (!this._all.includes(path)) lost.push(...(refs ||= (await known()).map((value) => ({ value, at: readRef(value) })).filter((r) => r.at)).filter((r) => r.at.path === path).map((r) => r.value));
    return { added, flags, gone: [...new Set(lost)], reset, state: { folders, ownAt: due ? at : state.ownAt } };
  }

  /** The next older mails of a place (or of the first folder that has some). `done` when there are none left. */
  async older(state, count = FIRST, place = null) {
    const wanted = this._pathOf(place) ? [this._pathOf(place)] : place in PLACES || place?.startsWith("own:") ? [] : Object.values(this.paths);
    const refs = [], folders = { ...state.folders };
    for (const path of wanted) {
      const folder = folders[path];
      if (!folder || folder.low <= 1 || refs.length >= count) continue;
      const now = await this._open(path);
      if (!now) return { refs, state: { ...state, folders }, done: true };
      if (now.validity !== folder.validity) continue; // numbered afresh: the next check starts it again
      const uids = (await this.session.search(`UID 1:${folder.low - 1} NOT DELETED`)).filter((uid) => uid < folder.low).sort((a, b) => b - a);
      const page = uids.slice(0, count - refs.length);
      refs.push(...page.map((uid) => ref(now.validity, uid, path)));
      folders[path] = { ...folder, low: page.length < uids.length ? page.at(-1) : 1 };
    }
    return { refs, state: { ...state, folders }, done: wanted.every((path) => !folders[path] || folders[path].low <= 1) };
  }

  /** The newest mails that match, in one place or wherever they are (spam apart). `query` comes from parseMailSearch(). */
  async search(query, count = FIRST, place = null) {
    const plain = [query.from, query.to, query.cc, query.subject, ...query.words, ...query.without, ...query.not.flatMap((n) => [n.from, n.to, n.cc, n.subject])].every((t) => /^[\x20-\x7e]*$/u.test(t || ""));
    const keys = [`${plain ? "" : "CHARSET UTF-8 "}NOT DELETED`];
    const add = (name, text) => { if (text) keys.push(` ${name} `, imapText(text)); };
    for (const [not, q] of [["", query], ...query.not.map((n) => ["NOT ", n])]) for (const name of ["from", "to", "cc", "subject"]) add(`${not}${name.toUpperCase()}`, q[name]);
    for (const word of query.words) add("TEXT", word);
    for (const word of query.without) add("NOT TEXT", word);
    if (query.unread !== undefined) keys.push(query.unread ? " UNSEEN" : " SEEN");
    for (const [name, bytes] of [["LARGER", query.larger], ["SMALLER", query.smaller]]) if (bytes !== undefined) keys.push(` ${name} ${Math.min(bytes, 4294967295)}`);
    // IMAP can't ask for files or their names: the mails made of several parts are read, and what has no such file is left out here.
    const files = Boolean(query.files || query.filename);
    if (files) { add("HEADER Content-Type", "multipart/"); add("NOT HEADER Content-Type", "multipart/alternative"); }
    if (query.starred) keys.push(" FLAGGED");
    for (const [name, date] of [["SINCE", query.after], ["BEFORE", query.before]]) if (date) keys.push(` ${name} ${imapDate(date)}`);
    const found = [];
    let more = false;
    for (const path of place ? [this._pathOf(place)].filter(Boolean) : this._all.filter((p) => p !== this.paths.spam)) {
      const validity = (await this._open(path))?.validity;
      if (validity === undefined) continue;
      const uids = (await this.session.search(...keys)).sort((a, b) => b - a);
      more ||= uids.length > count;
      found.push(...uids.slice(0, count).map((uid) => ref(validity, uid, path)));
    }
    return { refs: found, more: more || files };
  }

  /** Reads mails: [{ ref, mail }] or { ref, missing: true } for one that is no longer there. */
  async read(refs) {
    const out = [], byPath = new Map();
    for (const value of refs) {
      const at = readRef(value);
      if (!at) { out.push({ ref: value, missing: true }); continue; }
      if (!byPath.has(at.path)) byPath.set(at.path, []);
      byPath.get(at.path).push(at);
    }
    for (const [path, list] of byPath) {
      const validity = (await this._open(path))?.validity ?? null;
      const items = new Map();
      for (const set of imapSets(list.filter((at) => at.validity === validity).map((at) => at.uid))) for (const [uid, item] of await this.session.fetch(set, WHOLE).catch((error) => { if (stopsAll(error)) throw error; return []; })) items.set(uid, item);
      for (const at of list) {
        const value = ref(at.validity, at.uid, path);
        try {
          // Not in the answer: asked for alone, so that one broken mail is not taken for a deleted one, nor its neighbours.
          const item = at.validity === validity ? items.get(at.uid) || (await this.session.fetch(String(at.uid), WHOLE)).get(at.uid) : null;
          out.push(item && !deleted(item) ? { ref: value, mail: await this._mail(value, at.uid, path, item) } : { ref: value, missing: true });
        } catch (error) {
          if (stopsAll(error)) throw error;
          out.push({ ref: value, error });
        }
      }
    }
    return out;
  }

  async _mail(value, uid, path, item) {
    const parts = readStructure(item.BODYSTRUCTURE);
    const texts = parts.filter((p) => p.text && p.size <= MAX_TEXT_BYTES).slice(0, 20);
    let plain = "", html = "";
    if (texts.length) {
      const bodies = (await this.session.fetch(String(uid), `UID ${texts.map((p) => `BODY.PEEK[${p.part}]`).join(" ")}`)).get(uid);
      if (!bodies) throw new Error("The mail server did not send the text of a mail");
      for (const p of texts) {
        const bytes = bodies?.[`BODY[${p.part}]`];
        const text = bytes ? decodeCharset(decodeTransfer(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "latin1"), p.encoding), p.charset) : "";
        if (p.type === "text/html") html += text; else plain += `${plain && text ? "\n" : ""}${text}`;
      }
    }
    const header = item["BODY[HEADER]"], headers = readHeaders(Buffer.isBuffer(header) ? header : Buffer.from(header || ""));
    return receivedMail({
      ref: value, get: headers.get, plain, html, date: imapTime(item.INTERNALDATE) || headers.get("Date"), place: this._placeOf(path), sizeBytes: Number(item["RFC822.SIZE"]) || 0, ...seen(item),
      attachments: parts.filter((p) => !p.text || p.size > MAX_TEXT_BYTES).map(({ part, encoding, type, filename, size, cid, inline }) => ({ filename, contentType: type, sizeBytes: encoding === "base64" ? Math.floor(size * 57 / 78) : size, part, encoding, ...(cid ? { cid } : {}), ...(inline ? { inline } : {}) }))
    });
  }

  /** The content of one file of a mail. */
  async file(value, { part, encoding }) {
    const at = readRef(value);
    if (!at || !/^\d+(?:\.\d+)*$/u.test(String(part))) throw gone();
    const { validity } = await this.session.select(at.path);
    const item = validity === at.validity ? (await this.session.fetch(String(at.uid), `UID BODY.PEEK[${part}]`)).get(at.uid) : null;
    const bytes = item?.[`BODY[${part}]`];
    if (bytes === undefined || bytes === null) throw gone();
    return decodeTransfer(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "latin1"), encoding);
  }

  /** The whole mail as the server has it. */
  async source(value) {
    const at = readRef(value);
    if (!at) throw gone();
    const { validity } = await this.session.select(at.path);
    const bytes = validity === at.validity ? (await this.session.fetch(String(at.uid), "UID BODY.PEEK[]")).get(at.uid)?.["BODY[]"] : null;
    if (bytes === undefined || bytes === null) throw gone();
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, "latin1");
  }

  /** Rows of version 0.3.0 have only a number in the inbox: see ReceivedMails.nameBare. */
  async nameOld(accountId, received) {
    if (!(await received.bare(accountId)).length) return;
    const { validity } = await this.session.select("INBOX");
    await received.nameBare(accountId, (uid) => ref(validity, uid, "INBOX"), async (refs) => {
      const ids = new Map();
      for (const set of imapSets(refs.map((r) => readRef(r).uid))) for (const [uid, item] of await this.session.fetch(set, "UID FLAGS BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]")) {
        const header = Object.entries(item).find(([name]) => name.startsWith("BODY[HEADER.FIELDS"))?.[1];
        if (!deleted(item)) ids.set(ref(validity, uid, "INBOX"), readMessageIds(readHeaders(Buffer.from(header || "")).get("Message-ID"))[0] || "");
      }
      return ids;
    });
  }

  /**
   * Changes a mail on the server. Returns { ref }, the mail's name now: MOVED when the server didn't say, null when it is where Mail
   * doesn't read. A server without MOVE is asked to copy and then to delete. What tells the copy is given to `note` before, to be kept
   * until the change is done; with it as `copying`, a change that was cut off anywhere in between goes on without a second copy. When
   * the copy is the mail by then, `moved` gets its name before anything else is done with it.
   */
  async change(value, { unread, starred, place, copying = null }, { note = async () => {}, moved = async () => {} } = {}) {
    let at = readRef(value), copied = null;
    if (!at) throw gone();
    const own = copying?.from === value, mail = await this._look(at, own ? MARKS : "UID FLAGS");
    if (own) {
      copied = await this._copyOf(copying);
      // Marked as deleted by the try before: from then on the copy is the mail.
      if (copied && (!mail || deleted(mail))) { at = copied; copied = null; await moved(ref(at.validity, at.uid, at.path)); } else if (!mail || deleted(mail)) throw gone();
    } else if (!mail) throw gone();
    const target = place ? await this._target(place) : at.path;
    // The person wants it elsewhere by now: the copy goes, the mail is still where it was.
    if (copied && copied.path !== target) { await this._remove(copied); copied = null; }
    const now = copied || at, store = (sign, flag) => this.session.command(`UID STORE ${now.uid} ${sign}FLAGS.SILENT (${flag})`);
    await this._in(now);
    if (unread !== undefined) await store(unread ? "-" : "+", "\\Seen");
    if (starred !== undefined) await store(starred ? "+" : "-", "\\Flagged");
    if (target === at.path) return { ref: ref(at.validity, at.uid, at.path) };
    const named = (to) => ({ ref: to ? ref(to.validity, to.uid, target) : this._all.includes(target) ? MOVED : null });
    if (!copied && this.session.can.has("MOVE")) return named(copyUid(await this.session.command(`UID MOVE ${at.uid} `, imapText(target)), target));
    copied ||= await this._copy(at, target, note);
    try { await this._remove(at); } catch (error) {
      // It may not be deleted there, so it was not moved: the copy goes again.
      if (copied && !stopsAll(error)) await this._remove(copied).catch((e) => { if (stopsAll(e)) throw e; });
      throw error;
    }
    return named(copied);
  }

  /** Opens the folder of a mail unless it is open; false when the server has numbered it afresh. */
  async _in(at) {
    if (this.session.selected !== at.path) await this.session.select(at.path);
    return this.session.validity === at.validity;
  }

  async _look(at, items) { return (await this._in(at)) ? (await this.session.fetch(String(at.uid), items)).get(at.uid) || null : null; }

  async _copy(at, target, note) {
    const mail = await this._look(at, MARKS), there = await this._open(target);
    if (!mail) throw gone();
    const next = there && (there.next || Math.max(0, ...await this.session.search("ALL")) + 1);
    const marks = there && { from: ref(at.validity, at.uid, at.path), path: target, validity: there.validity, next, ...marksOf(mail) };
    if (marks) await note(marks);
    if (!(await this._in(at))) throw gone();
    return copyUid(await this.session.command(`UID COPY ${at.uid} `, imapText(target)), target) || (marks ? this._copyOf(marks) : null);
  }

  /** Where the copy is that a COPY left in a folder: among what came there since, not by its Message-ID alone. null when there is none. */
  async _copyOf({ path, validity, next, ...marks }) {
    if ((await this._open(path))?.validity !== validity) return null;
    for (const [uid, item] of [...await this.session.fetch(`${next}:*`, MARKS)].sort(([a], [b]) => a - b)) {
      const found = marksOf(item);
      if (uid < next || deleted(item) || found.id !== marks.id) continue;
      if (marks.id ? found.size === marks.size || found.date === marks.date : found.size === marks.size && found.date === marks.date) return { validity, uid, path };
    }
    return null;
  }

  /** Deletes one mail where it is. */
  async _remove(at) {
    if (!(await this._in(at))) return;
    await this.session.command(`UID STORE ${at.uid} +FLAGS.SILENT (\\Deleted)`);
    // Without UIDPLUS an EXPUNGE would also remove what other programs marked; the marked mail is simply not shown any more.
    // A server that marks but does not expunge has deleted it all the same.
    if (this.session.can.has("UIDPLUS")) await this.session.command(`UID EXPUNGE ${at.uid}`).catch((error) => { if (stopsAll(error)) throw error; });
  }

  /**
   * Puts a sent mail into the server's Sent folder, unless it is there already (some servers do that themselves).
   * Returns { ref }, or null for a server that keeps every sent mail by itself. `build` gives the mail's bytes, `date` when it went.
   */
  async keepSent(messageIdHeader, build, date) {
    if (this.session.can.has("X-GM-EXT-1")) return null;
    const path = await this._target("sent"), now = await this.session.select(path);
    const [there] = (await this.session.search("NOT DELETED HEADER MESSAGE-ID ", imapText(messageIdHeader))).sort((a, b) => b - a);
    if (there) return { ref: ref(now.validity, there, path) };
    const { text } = await this.session.command("APPEND ", imapText(path), ` (\\Seen) "${imapStamp(date)}" `, imapBytes(await build()));
    const put = /\[APPENDUID (\d+) (\d+)\]/iu.exec(text);
    return { ref: put ? ref(Number(put[1]), Number(put[2]), path) : MOVED };
  }

  /** Makes a folder of the person's own ("Work/Clients": one inside another) and returns it as folders() does. */
  async createFolder(name) {
    const separator = this.separator || "", parts = name.split("/").map((p) => p.trim()).filter(Boolean);
    const refused = () => Object.assign(new Error("Not a name for a folder on this server"), { code: "FOLDER_NAME" });
    if (!parts.length || (parts.length > 1 && !separator) || parts.some((p) => /[%*\p{Cc}]/u.test(p) || (separator && p.includes(separator)))) throw refused();
    const path = `${this.prefix}${parts.map(writeFolderPath).join(separator)}`;
    const here = this.own.find((f) => f.path === path || readFolderPath(f.path).toLowerCase() === readFolderPath(path).toLowerCase());
    if (here) return { ...here, role: "server" };
    if (this._all.some((p) => p.toLowerCase() === path.toLowerCase())) throw Object.assign(new Error("There is such a folder"), { code: "FOLDER_EXISTS" });
    await this.session.command("CREATE ", imapText(path));
    await this.session.command("SUBSCRIBE ", imapText(path)).catch(() => {}); // other programs may list only these
    this.own.push({ path, name: this._nameOf(path, separator) });
    return { ...this.own.at(-1), role: "server" };
  }

  /** Removes a folder of the person's own when nothing is in it. */
  async deleteFolder(path) {
    if (!this.own.some((f) => f.path === path)) return; // gone already
    await this.session.select(path);
    if ((await this.session.search("NOT DELETED")).length || (this.separator && this._all.some((p) => p.startsWith(`${path}${this.separator}`)))) throw Object.assign(new Error("The folder is not empty"), { code: "FOLDER_NOT_EMPTY" });
    await this.session.select("INBOX"); // some servers don't remove a folder that is open
    await this.session.command("DELETE ", imapText(path));
    await this.session.command("UNSUBSCRIBE ", imapText(path)).catch(() => {});
    this.own = this.own.filter((f) => f.path !== path);
  }

  /** Deletes for good what is in Trash or Spam now; what comes meanwhile stays. With `only`, of these mails just the ones in it. Returns their refs. */
  async empty(place, only = null) {
    const path = this.paths[place];
    if (!path || !["trash", "spam"].includes(place)) return [];
    const { validity } = await this.session.select(path);
    const uids = (await this.session.search("ALL")).filter((uid) => !only || only.has(ref(validity, uid, path)));
    for (const set of imapSets(uids)) {
      await this.session.command(`UID STORE ${set} +FLAGS.SILENT (\\Deleted)`);
      if (this.session.can.has("UIDPLUS")) await this.session.command(`UID EXPUNGE ${set}`);
    }
    // In Trash and Spam nothing is lost by it: what another program marked there is to be deleted too.
    if (uids.length && !this.session.can.has("UIDPLUS")) await this.session.command("EXPUNGE");
    return uids.map((uid) => ref(validity, uid, path));
  }

  async _target(place) {
    if (place.startsWith("own:")) {
      const own = this._pathOf(place);
      if (!own) throw gone();
      return own;
    }
    if (place === "archive" && !this.paths.archive && this.all) return this.all;
    if (!this.paths[place]) {
      if (!PLACES[place]) throw Object.assign(new Error(`There is no folder for "${place}" on the server`), { code: "MAIL_MOVE_UNSUPPORTED" });
      const path = `${this.prefix}${PLACES[place].make}`;
      await this.session.command("CREATE ", imapText(path));
      this.paths[place] = path;
    }
    return this.paths[place];
  }
}

/** Where the server says a mail was copied or moved to; null when it doesn't. */
function copyUid(answer, path) {
  const m = /\[COPYUID (\d+) \S+ (\d+)\]/iu.exec([...answer.lines.map((l) => l.text), answer.text].join("\n"));
  return m ? { validity: Number(m[1]), uid: Number(m[2]), path } : null;
}
function marksOf(item) {
  const header = Object.entries(item).find(([name]) => name.startsWith("BODY[HEADER.FIELDS"))?.[1];
  return { size: Number(item["RFC822.SIZE"]) || 0, date: String(item.INTERNALDATE ?? "").trim(), id: readMessageIds(readHeaders(Buffer.from(header || "")).get("Message-ID"))[0] || "" };
}
const flagsOf = (item) => (Array.isArray(item?.FLAGS) ? item.FLAGS : []).map((f) => String(f).toLowerCase());
const deleted = (item) => flagsOf(item).includes("\\deleted");
const seen = (item) => { const f = flagsOf(item); return { unread: !f.includes("\\seen"), starred: f.includes("\\flagged") }; };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const imapDate = (iso) => { const [y, m, d] = iso.split("-").map(Number); return `${d}-${MONTHS[m - 1]}-${y}`; };
/** An ISO date as "17-Jul-2026 09:44:25 +0000". */
function imapStamp(iso) { const at = new Date(iso), two = (n) => String(n).padStart(2, "0"); return `${two(at.getUTCDate())}-${MONTHS[at.getUTCMonth()]}-${at.getUTCFullYear()} ${at.toISOString().slice(11, 19)} +0000`; }
/** "17-Jul-2026 02:44:25 -0700" as an ISO date. */
function imapTime(text) {
  const m = /^\s*(\d{1,2})-(\w{3})-(\d{4}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/u.exec(String(text ?? ""));
  const at = m ? Date.parse(`${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}T${m[4]}${m[5]}:${m[6]}`) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

const pairs = (list) => { const out = {}; if (Array.isArray(list)) for (let i = 0; i + 1 < list.length; i += 2) out[String(list[i]).toLowerCase()] = Buffer.isBuffer(list[i + 1]) ? list[i + 1].toString("utf8") : String(list[i + 1] ?? ""); return out; };

/** The leaves of a BODYSTRUCTURE as [{ part, type, encoding, charset, size, filename, cid, inline, text }]. `text`: part of what the mail says. */
export function readStructure(structure) {
  const leaves = [];
  const walk = (node, part, alternative) => {
    if (!Array.isArray(node) || leaves.length > 500) return;
    if (Array.isArray(node[0])) {
      const count = node.findIndex((n) => !Array.isArray(n)), kind = String(node[count] ?? "").toLowerCase();
      node.slice(0, count < 0 ? node.length : count).forEach((child, i) => walk(child, part ? `${part}.${i + 1}` : `${i + 1}`, kind === "alternative"));
      return;
    }
    const type = `${String(node[0] ?? "application")}/${String(node[1] ?? "octet-stream")}`.toLowerCase(), parameters = pairs(node[2]);
    // After the common fields come the type's own (a line count, or a whole mail), an MD5, then the disposition.
    const disposition = node.slice(7).find((n) => Array.isArray(n) && typeof n[0] === "string" && /^(?:attachment|inline)$/iu.test(n[0]) && (n[1] === null || Array.isArray(n[1])));
    const filename = readParameter(pairs(disposition?.[1]), "filename") || readParameter(parameters, "name");
    const attached = /^attachment$/iu.test(disposition?.[0] || "");
    const text = /^text\/(?:plain|html)$/u.test(type) && !attached && (!filename || alternative);
    const cid = String(node[3] ?? "").replace(/^<|>$/gu, "");
    leaves.push({
      part: part || "1", type, encoding: String(node[5] ?? "").toLowerCase(), charset: parameters.charset || "", size: Number(node[6]) || 0, text,
      filename: filename || (type === "message/rfc822" ? "message.eml" : `attachment${{ "text/calendar": ".ics", "image/png": ".png", "image/jpeg": ".jpg", "application/pdf": ".pdf", "text/plain": ".txt", "text/html": ".html" }[type] || ""}`), cid, inline: Boolean(cid) && !attached
    });
  };
  walk(structure, "", false);
  return leaves.length ? leaves : [{ part: "1", type: "text/plain", encoding: "", charset: "", size: 0, text: true, filename: "", cid: "", inline: false }];
}
