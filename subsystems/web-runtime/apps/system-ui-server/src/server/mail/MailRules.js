import { randomUUID } from "node:crypto";
import { asksSomething, parseMailSearch } from "./mailSearch.js";

const KEEP_DONE = 500, MAX_RULES = 100, SHOWN = 10;
const refuse = (code, text) => { throw Object.assign(new Error(text), { code }); };
const one = (value) => { const text = String(value).replace(/"/gu, "").trim(); return /\s/u.test(text) ? `"${text}"` : text; };

/** What a rule looks for, in the words of the search field (mailSearch.js), so that a rule finds what the same search finds. */
export function ruleSearch({ from, to, subject, words, files } = {}) {
  return [...Object.entries({ from, to, subject }).filter(([, value]) => value && one(value)).map(([name, value]) => `${name}:${one(value)}`), String(words || "").trim(), files ? "has:attachment" : ""].filter(Boolean).join(" ");
}

/**
 * Rules of the person (docs/usage.md M15), used on this computer for new mails of the inbox, the oldest rule first. A rule can move a
 * mail to a folder or the archive, mark it read, or star it; it can never delete one or send it to Spam. What each did is written
 * down. `act` does the changes the way a person's are done: { move(ids, target), flags(ids, flags) }, each giving the ids it is done for.
 */
export class MailRules {
  constructor({ storage, act, now = Date.now }) { Object.assign(this, { storage, act, now }); }
  get db() { return this.storage.sqliteDb; }

  async list() {
    const rows = await this.db.all("SELECT name, value FROM mail_settings WHERE account_id = '' AND name LIKE 'rule:%'");
    return rows.map((r) => { try { return this._said({ ...JSON.parse(r.value), id: r.name.slice(5) }); } catch { return null; } }).filter(Boolean).sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
  }

  /** A rule as it is shown: with what it searches, the name of its folder, and why it stands still: `folderGone`, or `noMails` when it says no mails it is for. */
  _said(rule) {
    const folder = this.storage.folders.get(rule.move);
    return { ...rule, search: ruleSearch(rule.match), folderName: folder?.name || null, folderGone: Boolean(rule.move && rule.move !== "archive" && !folder), noMails: this._notFor(rule.match) !== null };
  }

  /** The newest things the rules did: [{ id, at, ruleId, rule, messageId, subject, from, did: ["move" | "read" | "star"], to, failed, undone }]. */
  async done(limit = 100) {
    return (await this.db.all("SELECT * FROM mail_rule_done ORDER BY id DESC LIMIT ?", [limit])).map((r) => ({ id: r.id, at: r.at, ruleId: r.rule_id, rule: r.rule_name, messageId: r.message_id, subject: r.subject, from: r.sender, ...JSON.parse(r.did_json) }));
  }

  /** What is wrong with the mails a rule names, or null. One that asks for nothing would fit all of them; one that looks elsewhere would reach mails in Trash or Spam. */
  _notFor(match) {
    const query = parseMailSearch(ruleSearch(match));
    if (!asksSomething(query)) return ["MAIL_RULE_EMPTY", "Say which mails the rule is for."];
    if (query.place || query.label) return ["MAIL_RULE_PLACE", "Rules are for mails in the inbox. Leave out the words that say where to look."];
    return null;
  }

  _searchOf(match) {
    const wrong = this._notFor(match);
    if (wrong) refuse(...wrong);
    return ruleSearch(match);
  }

  _checked({ match = {}, move = null, read = false, star = false }) {
    const kept = Object.fromEntries(["from", "to", "subject", "words"].map((k) => [k, String(match[k] || "").trim()]).filter(([, v]) => v));
    if (match.files) kept.files = true;
    this._searchOf(kept);
    if (!move && !read && !star) refuse("MAIL_RULE_NOTHING", "Say what happens to these mails.");
    const folder = move && move !== "archive" ? this.storage.folders.get(move) : null;
    if (move && move !== "archive" && !(folder && ["server", "label", "custom"].includes(folder.role))) refuse("MAIL_RULE_FOLDER", "A rule can move mails to the archive or to one of your own folders.");
    return { match: kept, move: move || null, read: Boolean(read), star: Boolean(star), ...(folder ? { accountId: folder.accountId } : {}) };
  }

  /** The mails of the inbox a rule is for: { count, more, messages }. `ids`: only among these. Nothing is changed. */
  async preview({ match, accountId = null, ids = null, limit = 201 }) {
    const search = this._searchOf(match);
    const found = await this.storage.listMessages({ search, virtualFolder: "inbox", accountId, onlyIds: ids, limit });
    return { count: Math.min(found.length, 200), more: found.length > 200, all: found, messages: found.slice(0, SHOWN).map((m) => ({ id: m.id, subject: m.subject, from: m.from, date: m.date })) };
  }

  async save({ id = null, name = "", on = true, ...rest }) {
    const rules = await this.list(), before = rules.find((r) => r.id === id);
    // One that stands still can be switched off as it is.
    const same = before && !on && ["match", "move", "read", "star"].every((k) => JSON.stringify(before[k] || null) === JSON.stringify(rest[k] || null));
    const rule = same ? { match: before.match, move: before.move, read: before.read, star: before.star, ...(before.accountId ? { accountId: before.accountId } : {}) } : this._checked(rest);
    if (id && !before) refuse("MAIL_RULE_GONE", "This rule is no longer here.");
    if (!id && rules.length >= MAX_RULES) refuse("MAIL_RULE_MANY", "There are 100 rules. Delete one you don't need first.");
    const own = id || randomUUID(), kept = { ...rule, name: String(name).replace(/\s+/gu, " ").trim() || ruleSearch(rule.match), on: Boolean(on), created: before?.created || new Date(this.now()).toISOString() };
    await this.storage.setSetting("", `rule:${own}`, JSON.stringify(kept));
    return this._said({ ...kept, id: own });
  }

  async remove(id) { if (!(await this.storage.removeSetting("", `rule:${id}`))) refuse("MAIL_RULE_GONE", "This rule is no longer here."); }

  /** Uses one rule now on what is in the inbox. Returns how many mails it was for. */
  async useNow(id) {
    const rule = (await this.list()).find((r) => r.id === id);
    if (!rule) refuse("MAIL_RULE_GONE", "This rule is no longer here.");
    const { all } = await this.preview({ match: rule.match, accountId: rule.accountId, limit: 1000 });
    await this._use(rule, all);
    return all.length;
  }

  /** New mails of an account's inbox. Returns the ids nobody has to be told of: moved away or marked read by a rule. */
  async arrived(accountId, ids) {
    const quiet = new Set(), rules = (await this.list()).filter((r) => r.on && !r.folderGone && !r.noMails && (!r.accountId || r.accountId === accountId));
    let left = [...ids];
    for (const rule of rules) {
      if (!left.length) break;
      const { all } = await this.preview({ match: rule.match, accountId, ids: left, limit: left.length });
      const { moved, read } = await this._use(rule, all);
      for (const id of [...moved, ...read]) quiet.add(id);
      left = left.filter((id) => !moved.has(id)); // moved once is enough
    }
    return quiet;
  }

  async _placeOf(id) { return (await this.db.get("SELECT CASE WHEN is_trashed = 1 THEN 'trash' ELSE folder_id END AS place FROM mail_messages WHERE id = ?", [id]))?.place ?? null; }

  /** Takes back one thing a rule did (an id of done()): the mail is in the inbox again, unread and without its star, as far as the rule changed that. */
  async undo(id) {
    const row = await this.db.get("SELECT * FROM mail_rule_done WHERE id = ?", [id]), what = row && JSON.parse(row.did_json);
    if (!what?.did?.length || what.undone) refuse("MAIL_RULE_UNDONE", "There is nothing to undo here any more.");
    const place = await this._placeOf(row.message_id), moved = what.did.includes("move");
    if (place === null) refuse("MAIL_RULE_MAIL_GONE", "This mail is no longer here.");
    if (moved && place !== what.left) refuse("MAIL_RULE_MAIL_MOVED", "This mail was moved again since, so it stays where it is.");
    const only = async (done) => { if (!(await done).includes(row.message_id)) throw new Error("The mail was not changed"); };
    const flags = { ...(what.did.includes("read") ? { unread: true } : {}), ...(what.did.includes("star") ? { starred: false } : {}) };
    if (Object.keys(flags).length) await only(this.act.flags([row.message_id], flags));
    if (moved) await only(this.act.move([row.message_id], "inbox"));
    await this.db.run("UPDATE mail_rule_done SET did_json = ? WHERE id = ?", [JSON.stringify({ ...what, undone: true }), id]);
  }

  async _use(rule, messages) {
    const ids = messages.map((m) => m.id), done = { moved: new Set(), read: new Set() };
    if (!ids.length) return done;
    const flags = { ...(rule.read ? { unread: false } : {}), ...(rule.star ? { starred: true } : {}) };
    const flagged = new Set(Object.keys(flags).length ? await this.act.flags(ids, flags) : []);
    if (rule.move && !rule.folderGone) for (const id of await this.act.move(ids, rule.move)) done.moved.add(id);
    if (rule.read) done.read = flagged;
    for (const m of messages) {
      // Only what it changed: a mail that was read or starred before stays so when this is undone.
      const did = [...(flagged.has(m.id) && rule.read && m.flags?.unread ? ["read"] : []), ...(flagged.has(m.id) && rule.star && !m.flags?.starred ? ["star"] : []), ...(done.moved.has(m.id) ? ["move"] : [])];
      const failed = Boolean((rule.move && !done.moved.has(m.id)) || (Object.keys(flags).length && !flagged.has(m.id)));
      await this.db.run("INSERT INTO mail_rule_done (at, rule_id, rule_name, message_id, subject, sender, did_json) VALUES (?, ?, ?, ?, ?, ?, ?)", [new Date(this.now()).toISOString(), rule.id, rule.name, m.id, m.subject || "", m.from?.name || m.from?.address || "",
        JSON.stringify({ did, ...(done.moved.has(m.id) ? { left: await this._placeOf(m.id) } : {}), ...(rule.move ? { to: rule.move === "archive" ? "archive" : rule.folderName } : {}), ...(failed ? { failed } : {}) })]);
    }
    await this.db.run("DELETE FROM mail_rule_done WHERE id <= (SELECT MAX(id) FROM mail_rule_done) - ?", [KEEP_DONE]);
    return done;
  }
}
