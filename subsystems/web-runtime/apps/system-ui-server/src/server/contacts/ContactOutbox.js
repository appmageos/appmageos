import crypto from "node:crypto";
import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { isExplicitRejection } from "../accounts/accountFailure.js";
import { UNKNOWN_FAULT_TRIES, backoffMs, isForeignAnswer, isNetworkError, isOwnFault } from "../helpers/online-gate.js";
import { ContactsAggregationEngine as Engine } from "./ContactsAggregationEngine.js";

/** Why a change is not in the account, as a person reads it (translation keys; {account} is filled in by the page). */
export const CHANGE_REASONS = Object.freeze({
  WAITING: "Not in {account} yet. It is saved there by itself.",
  DELETING: "Not deleted in {account} yet. That happens by itself.",
  OFFLINE: "{account} can't be reached. The change is saved there as soon as there is a connection.",
  TEMPORARY: "{account} asked to wait. The change is saved there by itself.",
  SIGN_IN: "{account} needs you to sign in again. Do that in Settings; then the change is saved there.",
  NOT_ALLOWED: "{account} doesn't let AppMageOS change contacts. Connect the account again in Settings and allow contacts.",
  REFUSED: "{account} did not accept this change.",
  NOT_SENT: "This change could not be sent to {account}, so it may be missing there.",
  DELETE_REFUSED: "{account} did not delete this contact.",
  OTHER_ACCOUNT: "The sign-in of {account} belongs to another account now. The change is saved once you sign in with the earlier one.",
  DELETED_THERE: "This contact was deleted in {account}, and you changed it here.",
  CHANGED_THERE: "This contact was changed in {account} before it was deleted here. It is not deleted."
});

const NEVER_REACHED = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ConnectionRefused|FailedToOpenSocket)$/u;
/** Google shows a write to its lists some minutes later: until then a list says less than the answer to the write did. */
const LISTS_LAG_MS = 15 * 60_000;
const DELETE_TRIES = 4;

/** waiting: tried again by itself; refused: a person decides; ask: deleted there and changed here. `maybe`: it may have arrived; `alone`: says nothing about the other changes. */
export function changeFailure(error) {
  if (error?.code === "CONTACT_GONE") return { status: "ask", code: "DELETED_THERE" };
  if (error?.code === "CONTACT_CHANGED") return { status: "ask", code: "CHANGED_THERE" };
  if (error?.code === "SIGN_IN") return { status: "waiting", code: "SIGN_IN" };
  if (error?.code === "SYNC_OTHER_ACCOUNT") return { status: "waiting", code: "OTHER_ACCOUNT" };
  const status = Number(error?.status);
  if (status === 408 || status === 429) return { status: "waiting", code: "TEMPORARY" };
  if (status === 403) return { status: "refused", code: "NOT_ALLOWED" };
  if (isExplicitRejection(error)) return { status: "waiting", code: "SIGN_IN" };
  if (status >= 400 && status < 500) return { status: "refused", code: "REFUSED" };
  if (NEVER_REACHED.test(String(error?.code || error?.cause?.code || ""))) return { status: "waiting", code: "OFFLINE" };
  if (isOwnFault(error)) return { status: "refused", code: "NOT_SENT", maybe: true };
  if (isNetworkError(error)) return { status: "waiting", code: "OFFLINE", maybe: true };
  return { status: "waiting", code: "TEMPORARY", maybe: true, alone: !status && !isForeignAnswer(error) };
}

/**
 * Contact changes on their way to the account (Contacts usage.md, "Changes reach the account"). What a person changed is kept in
 * the contact's local record (UnifiedContactsService.updateContact); an entry here says that it has to reach the account too, and
 * both are written to the disk together. Once the account took it, the local record gives those values up. One job at a time runs
 * for an account, also between sending and synchronizing, so no list from before a change can undo it.
 */
export class ContactOutbox extends BaseClass {
  /**
   * @param {object} deps
   * @param {import("./ContactsStorage.js").ContactsStorage} deps.storage
   * @param {(accountId: string) => Promise<{ provider: object, account: object, creds: object, renew: Function }>} deps.sender
   * @param {(raw: object) => string} deps.accountOf
   * @param {import("./ContactLossGuard.js").ContactLossGuard} deps.guard
   * @param {(raw: object, contact: object) => void} deps.replaceData the account's version of a record
   * @param {(raw: object) => boolean} [deps.takesChanges] contacts can be saved in the record's account
   * @param {() => boolean} [deps.offline]
   * @param {(change: object) => void} [deps.needsPerson] a change was refused, or a question came up
   */
  constructor({ storage, guard, sender, accountOf, replaceData, takesChanges = () => true, offline = () => false, changed = () => {}, needsPerson = () => {}, now = Date.now }, appServer = null) {
    super(appServer);
    Object.assign(this, { storage, guard, sender, accountOf, replaceData, takesChanges, offline, changed, needsPerson, now });
    this.lanes = new Map();
    this.running = new Set();
    this.written = new Map(); // providerContactId -> { at, updatedAt } of what we wrote
  }

  get changes() { return this.storage.changes; }
  stop() { clearTimeout(this.timer); this.timer = null; this.stopped = true; }

  /** Runs `work` when nothing else runs for the account. */
  lane(accountId, work) {
    const next = (this.lanes.get(accountId) || Promise.resolve()).then(work, work);
    const settled = next.catch(() => {});
    this.lanes.set(accountId, settled);
    void settled.then(() => { if (this.lanes.get(accountId) === settled) this.lanes.delete(accountId); });
    return next;
  }

  /** It is being sent, or an earlier try may have arrived: the account may have another version than the one known here. */
  onItsWay(rawId) { return this.running.has(rawId) || Boolean(this.changes.get(rawId)?.maybe); }

  /** Notes that a record's change (kinds of value) has to reach its account. */
  queue(rawId, op, kinds = []) {
    const old = this.changes.get(rawId);
    const onItsWay = this.onItsWay(rawId);
    const creating = old?.op === "create" && op === "update";
    this.changes.set(rawId, {
      rawId, id: creating ? old.id : crypto.randomUUID(), op: creating ? "create" : op,
      kinds: [...new Set([...(old && old.op !== "delete" && op !== "delete" ? old.kinds : []), ...kinds])],
      during: onItsWay && op === "update" ? [...new Set([...(old?.during || []), ...kinds])] : [],
      maybe: creating && old.maybe, status: "waiting", code: "WAITING", tries: 0, nextAt: null, createdAt: old?.createdAt || new Date(this.now()).toISOString()
    });
  }

  clusterOf(rawId) {
    for (const members of this.storage.members.values()) if (members.has(rawId)) return [...members].map((id) => this.storage.rawContacts.get(id)).filter((raw) => raw && !raw.deletedAt);
    return [this.storage.rawContacts.get(rawId)].filter(Boolean);
  }

  _rows(rawIds) {
    const ids = new Set(rawIds), rows = [];
    for (const item of this.storage.contactData.values()) if (ids.has(item.rawContactId)) rows.push(item);
    return rows.sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));
  }

  /** What has to be written to the account for this record. */
  payload(change) {
    const cluster = this.clusterOf(change.rawId);
    const own = this._rows([change.rawId]);
    const edits = this._rows(cluster.filter((raw) => raw.sourceId === "source_local" && raw.id !== change.rawId).map((raw) => raw.id));
    const set = {}, removed = {};
    for (const item of edits) if (item.kind === "suppressed") (removed[item.label] ||= []).push(item.valueText);
    const add = (item, primary) => (set[item.kind] ||= []).push({ value: item.valueText, label: item.label || "", ...(primary ? { primary } : {}) });
    if (change.op === "create") {
      const seen = new Set();
      for (const item of [...edits, ...own]) {
        const key = `${item.kind}\n${item.kind === "name" ? "" : Engine.itemKey(item)}`;
        if (item.kind === "suppressed" || seen.has(key) || (item.rawContactId === change.rawId && removed[item.kind]?.includes(Engine.itemKey(item)))) continue;
        seen.add(key); add(item, false);
      }
      return { set, removed: {} };
    }
    // A contact joined from several records of accounts: a new value goes to one of them, a correction to each that has the value.
    // The one is an entry with the name shown here, so that a number doesn't land at someone the contact was joined with.
    const shown = [...this.storage.members].find(([, members]) => members.has(change.rawId))?.[0];
    const name = this.storage.contacts.get(shown)?.displayName;
    const rank = (rawId) => `${this.changes.get(rawId)?.kinds.includes("name") || this._rows([rawId]).some((item) => item.kind === "name" && item.valueText === name) ? 0 : 1}${rawId}`;
    const others = cluster.filter((raw) => raw.id !== change.rawId && this.changes.get(raw.id)?.op === "update" && rank(raw.id) < rank(change.rawId));
    const has = new Set(own.map((item) => `${item.kind}\n${Engine.itemKey(item)}`));
    for (const item of edits) {
      if (!change.kinds.includes(item.kind)) continue;
      if (others.length && item.kind !== "name" && !has.has(`${item.kind}\n${Engine.itemKey(item)}`)) continue;
      add(item, Boolean(item.isPrimary) && ["phone", "email", "organization"].includes(item.kind));
    }
    return { set, removed: Object.fromEntries(Object.entries(removed).filter(([kind]) => change.kinds.includes(kind))) };
  }

  /** Sends what is due, for one account or all. `now`: also what still waits for its next try. */
  async flush({ accountId = null, now = false } = {}) {
    const accounts = new Set([...this.changes.keys()].map((id) => this.storage.rawContacts.get(id)).filter(Boolean).map((raw) => this.accountOf(raw)));
    await Promise.all([...accounts].filter((id) => !accountId || id === accountId).map((id) => this.lane(id, () => this.sendDue(id, now))));
  }

  /** Inside the account's lane. One change after another; when the account can't be reached the rest waits too, and what is about one contact alone holds up no other. */
  async sendDue(accountId, now = false) {
    const tried = new Set(), needPerson = [];
    let any = false;
    for (;;) {
      if (this.guard.holdDeletes(`source_${accountId}`)) any = true;
      const change = [...this.changes.values()].find((item) => {
        const raw = this.storage.rawContacts.get(item.rawId);
        return raw && item.status === "waiting" && !tried.has(item) && this.accountOf(raw) === accountId && (now || !item.nextAt || item.nextAt <= this.now());
      });
      if (!change || this.stopped) break;
      any = true;
      if (this.offline()) {
        for (const item of this.changes.values()) if (item.status === "waiting") item.code = "OFFLINE";
        break;   // the connection coming back runs this again
      }
      tried.add(change);
      const failure = await this._attempt(change, accountId);
      if (failure === "waiting") break;
      if (failure && failure !== "later") needPerson.push(change);
    }
    if (any) {
      // Lost with the session, this is only done again: a contact made is found by its mark, the rest changes nothing twice.
      Engine.reaggregate(this.storage);
      this.changed();
      needPerson.forEach((change) => this.needsPerson(change));
    }
    this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    const next = Math.min(...[...this.changes.values()].filter((item) => item.status === "waiting" && item.nextAt).map((item) => item.nextAt));
    if (this.stopped || !Number.isFinite(next)) return;
    this.timer = setTimeout(() => { void this.flush().catch((error) => this.log?.warn?.("Contact changes were not sent", { error: error?.message })); }, Math.min(2 ** 31 - 1, Math.max(1000, next - this.now())));
    this.timer.unref?.();
  }

  /** The account's version is newer than the one known here, and says something else than the person saw when deleting it. */
  changedThere(raw, there) {
    // Without a time (CardDAV) the version says it.
    if (there.updatedAt ? !raw.providerUpdatedAt || there.updatedAt <= raw.providerUpdatedAt : there.etag && there.etag === raw.providerEtag) return false;
    const said = (rows) => [...new Set(rows.filter((item) => item.kind !== "photo").map((item) => `${item.kind}\n${Engine.itemKey(item)}`))].sort().join("\n\n");
    return said(this._rows([raw.id])) !== said(Engine.rowsOf(there));
  }

  /** Deletes a contact in the account as it was read there; when it is changed in between, it is looked at again. */
  async _deleteThere(raw, provider, creds, renew, account) {
    for (let attempt = 1; ; attempt += 1) {
      const there = await provider.readContact(creds, raw.providerContactId, renew, account);
      if (!there) return;
      if (this.changedThere(raw, there)) {
        this.replaceData(raw, there);   // what the person is asked about is what the account has
        throw Object.assign(new Error("The contact was changed in the account"), { code: "CONTACT_CHANGED" });
      }
      try { await provider.deleteContact(creds, raw.providerContactId, renew, account, there); return; } catch (error) {
        if (error?.code !== "CONTACT_CHANGED") throw error;
        if (attempt === DELETE_TRIES) throw Object.assign(new Error("The contact keeps being changed in the account"), { status: 503 });
      }
    }
  }

  /** null once the account has it, else what the failure means for it. */
  async _attempt(change, accountId) {
    const { rawId } = change;
    const raw = this.storage.rawContacts.get(rawId);
    const maybeBefore = Boolean(change.maybe);
    this.running.add(rawId);
    let contact = null;
    try {
      const { provider, account, creds, renew } = await this.sender(accountId);
      if (change.op === "delete" && provider.readContact) await this._deleteThere(raw, provider, creds, renew, account);
      else if (change.op === "delete") await provider.deleteContact(creds, raw.providerContactId, renew, account);
      else if (change.op === "create") {
        const payload = this.payload(change);
        // Written down before the first try: if this session ends in the middle, the next one looks for the contact first.
        if (!maybeBefore) { Object.assign(change, { maybe: true, triedAt: this.now() }); await this.storage.flushNow(); }
        // An earlier try may have arrived, and the account's list doesn't show it yet: until it must, only look for it.
        const early = maybeBefore && this.now() - (change.triedAt || 0) < LISTS_LAG_MS;
        contact = await provider.createContact(creds, payload, { clientId: change.id, maybeMade: maybeBefore, onlyFind: maybeBefore && (early || Boolean(raw.deletedAt)) }, renew, account);
        if (!contact && early) throw Object.assign(new Error("It is not known yet whether the contact was made"), { code: "CONTACT_NOT_LISTED_YET" });
      } else contact = await provider.updateContact(creds, raw.providerContactId, this.payload(change), renew, account);
    } catch (error) {
      this.running.delete(rawId);
      return this._failed(change, maybeBefore, error);
    }
    this.running.delete(rawId);
    if (change.op === "delete") {
      this.guard.deleted(raw.sourceId, change);
      this.changes.delete(rawId);
      for (const item of this._rows([rawId])) this.storage.contactData.delete(item.id);   // the record stays as deleted until the account's list no longer has it
    } else if (contact) this.accept(rawId, contact);
    else this.forget(rawId);   // deleted here, and it never reached the account
    return null;
  }

  _failed(change, maybeBefore, error) {
    let failure = changeFailure(error);
    const unknown = (change.tries ? change.unknown || 0 : 0) + (failure.alone ? 1 : 0);
    if (failure.alone && unknown >= UNKNOWN_FAULT_TRIES) failure = { status: "refused", code: "NOT_SENT", maybe: true };
    this.log?.warn?.("A contact change is not in the account", { op: change.op, status: failure.status, reason: failure.code, code: error?.code || error?.status, error: error?.message });
    const raw = this.storage.rawContacts.get(change.rawId);
    const current = this.changes.get(change.rawId);   // another one when it was changed again meanwhile
    const answer = failure.alone ? "later" : failure.status;
    if (!current || !raw) return answer;
    const maybe = change.op !== "delete" && (Boolean(failure.maybe) || (maybeBefore && failure.status === "waiting"));
    if (change.op === "create" && raw.deletedAt && !maybe) { this.forget(raw.id); return failure.status === "waiting" ? answer : null; }
    if (current.op === change.op) current.maybe = maybe;
    if (!maybe) current.during = [];
    if (current !== change) return failure.status === "waiting" ? answer : null;
    change.tries += 1; change.unknown = unknown;
    const wait = backoffMs(change.tries - 1, { baseMs: maybe && change.op === "create" ? LISTS_LAG_MS : 30_000, maxMs: 30 * 60_000 });
    Object.assign(change, { status: failure.status, code: failure.code, nextAt: failure.status === "waiting" ? this.now() + wait : null });
    if (failure.status !== "waiting" && change.op === "delete") {
      if (!["NOT_ALLOWED", "CHANGED_THERE"].includes(failure.code)) change.code = "DELETE_REFUSED";
      this.revive(change);   // it is still in the account, so it is shown again
    }
    return answer;
  }

  /** Shows a contact deleted here again, with its favorite mark and lists (`was`: UnifiedContactsService.#deleteContacts). */
  revive(change) {
    const { was } = change;
    this.storage.rawContacts.get(change.rawId).deletedAt = null;
    if (!was) return;
    if (!this.storage.contacts.has(was.id)) this.storage.contacts.set(was.id, { id: was.id, starred: was.starred });
    if (!this.storage.members.has(was.id)) this.storage.members.set(was.id, new Set());
    this.storage.members.get(was.id).add(change.rawId);
    for (const listId of was.listIds) this.storage.listMembers.get(listId)?.add(was.id);
  }

  /** Deleting a contact whose creation is on its way: find it first, then delete it. */
  remove(raw) {
    const change = this.changes.get(raw.id);
    raw.deletedAt = new Date(this.now()).toISOString();
    if (change?.op !== "create") { this.queue(raw.id, "delete"); return; }
    if (this.onItsWay(raw.id)) { Object.assign(change, { during: [], status: "waiting" }); return; }
    this.forget(raw.id);
  }

  /** A record that is in no account (any more). */
  forget(rawId) {
    for (const item of this._rows([rawId])) this.storage.contactData.delete(item.id);
    this.storage.rawContacts.delete(rawId);
    this.changes.delete(rawId);
    for (const key of [...this.storage.aggregationRules.keys()]) if (key.split("::").includes(rawId)) this.storage.aggregationRules.delete(key);
    for (const members of this.storage.members.values()) members.delete(rawId);
  }

  /** The account has the change: its version becomes the record, and the local record gives up what is in it. */
  accept(rawId, contact) {
    const raw = this.storage.rawContacts.get(rawId), change = this.changes.get(rawId);
    if (!raw || !change) return;
    this.written.set(contact.providerContactId, { at: this.now(), updatedAt: contact.updatedAt || null });
    const cluster = this.clusterOf(rawId);
    raw.providerContactId = contact.providerContactId;
    const during = change.during || [];
    if (raw.deletedAt) {
      this.replaceData(raw, contact);
      if (change.op !== "delete") { this.changes.delete(rawId); this.queue(rawId, "delete"); }
      return;
    }
    if (change.op === "create" && (during.length || this._rows([rawId]).some((item) => item.kind === "suppressed"))) {
      // What was typed since then lies over the account's version, as with any synced contact.
      const local = this.localRecord();
      for (const item of this._rows([rawId])) item.rawContactId = local.id;
      for (const other of cluster) if (other.sourceId !== "source_local") this.storage.aggregationRules.set(Engine.getRuleKey(local.id, other.id), "force_link");
      const members = [...this.storage.members.values()].find((set) => set.has(rawId));
      members?.add(local.id);
      cluster.push(local);
      for (const kind of Engine.leads(this.storage, rawId)) Engine.passLead(this.storage, cluster.map((item) => item.id), kind, local.id);
    }
    this.replaceData(raw, contact);

    const locals = cluster.filter((item) => item.sourceId === "source_local");
    const synced = this._rows(cluster.filter((item) => item.sourceId !== "source_local").map((item) => item.id));
    const theirs = (kind) => synced.filter((item) => item.kind === kind);
    if (during.length && locals.length) {
      const typed = this._rows(locals.map((item) => item.id));
      for (const kind of during) {
        if (!Engine.LISTED.includes(kind)) continue;
        const wanted = new Set(typed.filter((item) => item.kind === kind).map((item) => Engine.itemKey(item)));
        const known = new Set(typed.filter((item) => item.kind === "suppressed" && item.label === kind).map((item) => item.valueText));
        for (const key of new Set(theirs(kind).map((item) => Engine.itemKey(item)))) if (!wanted.has(key) && !known.has(key)) this.addRow(locals[0].id, { kind: "suppressed", label: kind, valueText: key });
      }
    }
    for (const local of locals) {
      const rows = this._rows([local.id]);
      let left = 0;
      const firsts = new Map();   // kind -> the value that comes first of what is kept here
      for (const item of rows) if (item.kind !== "suppressed" && !firsts.has(item.kind)) firsts.set(item.kind, item);
      for (const item of rows) {
        const kind = item.kind === "suppressed" ? item.label : item.kind;
        const same = theirs(kind).find((other) => Engine.itemKey(other) === (item.kind === "suppressed" ? item.valueText : Engine.itemKey(item)));
        const inAccount = item.kind === "suppressed" ? !same
          : item.kind === "name" ? theirs("name").length > 0 && theirs("name").every((other) => Engine.itemKey(other) === Engine.itemKey(item))
          : item.kind === "note" ? theirs("note").some((other) => other.valueText.includes(item.valueText))
          : Boolean(same) && (!item.isPrimary || Boolean(same.isPrimary));
        const mine = change.op === "create" || change.kinds.includes(kind);
        if (!mine || !inAccount) { left += 1; continue; }
        // The first place goes along to the entry that has the value now.
        if (firsts.get(item.kind) === item) this.passFirst(cluster, local.id, item, theirs(kind));
        this.storage.contactData.delete(item.id);
      }
      if (!left) this.forget(local.id);
    }
    if (during.length) Object.assign(change, { op: "update", id: crypto.randomUUID(), kinds: [...new Set([...change.kinds, ...during])], during: [], maybe: false, status: "waiting", code: "WAITING", tries: 0, nextAt: null });
    else this.changes.delete(rawId);
  }

  /** The value `item` of the record `from` is in an account now (`there`: the accounts' values of its kind): if it came first, it still does. */
  passFirst(cluster, from, item, there) {
    const leading = cluster.filter((raw) => Engine.leads(this.storage, raw.id).has(item.kind)).map((raw) => raw.id);
    if (leading.length && !leading.includes(from)) return;
    const having = there.filter((other) => (item.kind === "note" ? other.valueText.includes(item.valueText) : Engine.itemKey(other) === Engine.itemKey(item)));
    const holder = having.find((other) => leading.includes(other.rawContactId)) || having.find((other) => other.isPrimary) || having[0];
    if (holder) Engine.passLead(this.storage, cluster.map((raw) => raw.id), item.kind, holder.rawContactId);
  }

  localRecord() {
    const now = new Date(this.now()).toISOString();
    const id = `raw_local_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
    const raw = { id, sourceId: "source_local", providerContactId: id, providerEtag: null, providerUpdatedAt: now, syncGeneration: 1, deletedAt: null, createdAt: now, updatedAt: now };
    this.storage.rawContacts.set(id, raw);
    return raw;
  }

  addRow(rawContactId, { kind, label = "", valueText, valueNormalized = null, isPrimary = 0, ordinal = 0 }) {
    const id = `data_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`, now = new Date(this.now()).toISOString();
    this.storage.contactData.set(id, { id, rawContactId, kind, label, valueText, valueNormalized, isPrimary, ordinal, createdAt: now, updatedAt: now });
  }

  /** A list from the account must not undo what was written there a moment ago. */
  listIsOlder(contact) {
    const write = this.written.get(contact.providerContactId);
    return Boolean(write?.updatedAt && contact.updatedAt && contact.updatedAt < write.updatedAt);
  }

  justWritten(providerContactId) { return this.now() - (this.written.get(providerContactId)?.at ?? -Infinity) < LISTS_LAG_MS; }

  /** The contact was deleted in the account. It goes here too, unless it was changed here: then the person is asked. */
  goneThere(rawId) {
    const raw = this.storage.rawContacts.get(rawId);
    if (!raw) return;
    const cluster = this.clusterOf(rawId).filter((item) => item.id !== rawId);
    const locals = cluster.filter((item) => item.sourceId === "source_local");
    const changedHere = this._rows(locals.map((item) => item.id)).some((item) => item.kind !== "suppressed");
    const pending = this.changes.get(rawId);
    if (!raw.deletedAt && cluster.length === locals.length && (changedHere || (pending && pending.op === "update"))) {
      if (pending?.status === "ask") return;
      this.queue(rawId, "update");
      const change = Object.assign(this.changes.get(rawId), { status: "ask", code: "DELETED_THERE", during: [], maybe: false });
      this.needsPerson(change);
      return;
    }
    this.forget(rawId);
    if (cluster.length === locals.length) for (const local of locals) this.forget(local.id);   // only marks of values taken out are left there
  }

  /** The change a person sees at a contact: the one that needs them first. */
  forContact(contactId) {
    if (!this.changes.size) return null;
    const own = [...(this.storage.members.get(contactId) || [])].map((id) => this.changes.get(id)).filter(Boolean);
    return own.find((change) => change.status !== "waiting") || own[0] || null;
  }

  /** What a person can decide about a change; the first is the usual one. */
  choices(change) {
    if (change.code === "CHANGED_THERE") return ["keep", "delete"];
    if (change.status === "ask") return [this.takesChanges(this.storage.rawContacts.get(change.rawId)) ? "restore" : "keep", "delete"];
    if (change.status === "refused") return ["retry", "keep"];
    return ["retry"];
  }

  /** retry: send it again; keep: leave the contact as it is on this computer; restore: put a contact deleted there back into the account. */
  decide(change, choice) {
    const raw = this.storage.rawContacts.get(change.rawId);
    if (choice === "retry") {
      if (change.op === "delete") raw.deletedAt = new Date(this.now()).toISOString();
      Object.assign(change, { status: "waiting", code: "WAITING", nextAt: null, tries: 0 });
    } else if (choice === "restore") {
      raw.providerContactId = `new_${change.id}`;
      Object.assign(change, { op: "create", id: crypto.randomUUID(), status: "waiting", code: "WAITING", nextAt: null, tries: 0, maybe: false, during: [] });
    } else if (choice === "keep") {
      this.changes.delete(change.rawId);
      if (change.op === "create" || change.code === "DELETED_THERE") Object.assign(raw, { sourceId: "source_local", providerContactId: raw.id });
    }
    Engine.reaggregate(this.storage);
  }
}
