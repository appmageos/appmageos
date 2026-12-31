import { BaseClass } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SyncLossGuard } from "../helpers/sync-loss-guard.js";

/** What a person is asked or told about an account as a whole (translation keys). */
export const SOURCE_QUESTIONS = Object.freeze({
  "gone-there": { text: "{account} no longer has {count} of the contacts you have here. Nothing was deleted here.", choices: ["keep-here", "delete-here"] },
  "deleted-here": { text: "You deleted {count} contacts here. {account} still has them.", choices: ["restore", "keep-there", "delete-there"] },
  "other-account": { text: "The sign-in of {account} belongs to another account now. Its contacts are not synchronized, and nothing was changed here. Sign in with the earlier account, or remove this one in Settings.", choices: [] }
});

/**
 * Keeps a sync from emptying an address book by mistake, on either side (Contacts usage.md, "Many contacts at once").
 * A contact missing from a list is only gone when the account, asked for that contact, says so; and when many are gone at once,
 * a person is asked before anything is deleted. What is asked is kept with the source, so it survives a restart and is asked once.
 */
export class ContactLossGuard extends BaseClass {
  /**
   * @param {object} deps
   * @param {import("./ContactsStorage.js").ContactsStorage} deps.storage
   * @param {(sourceId: string, kind: string) => void} [deps.ask] a question came up
   */
  constructor({ storage, ask = () => {}, now = Date.now }, appServer = null) {
    super(appServer);
    Object.assign(this, { storage, ask, now });
    this.rule = new SyncLossGuard({ state: (sourceId) => this.state(sourceId), ask, now, log: { warn: (...args) => this.log?.warn?.(...args) } });
  }

  state(sourceId) {
    if (!this.storage.sourceState.has(sourceId)) this.storage.sourceState.set(sourceId, {});
    return this.storage.sourceState.get(sourceId);
  }

  live(sourceId) {
    return [...this.storage.rawContacts.values()].filter((raw) => raw.sourceId === sourceId && !raw.deletedAt && this.storage.changes.get(raw.id)?.op !== "create");
  }

  /** Before reading and before sending. */
  async checkOwner(sourceId, { provider, account, creds, renew }) {
    if (typeof provider.contactsOwner !== "function") return;
    await this.rule.checkOwner(sourceId, creds.refreshToken || creds.accessToken || JSON.stringify([creds.serverUrl, creds.username]), () => provider.contactsOwner(creds, renew, account));
  }

  /**
   * The records to delete here after a list. `byProviderId`: the source's records; `comparable`: those the list should have, or null
   * when it only has what changed. `confirm` asks the account for exactly these; a contact it can't be asked for is not deleted.
   */
  async gone(sourceId, { byProviderId, comparable, present, deletedIds, confirm }) {
    const shown = new Map(), hidden = new Map();   // providerId -> rawId; hidden: deleted here already, so nothing is lost
    for (const [providerId, rawId] of byProviderId) {
      if (this.storage.changes.get(rawId)?.op !== "create") (this.storage.rawContacts.get(rawId)?.deletedAt ? hidden : shown).set(providerId, rawId);
    }
    const compared = comparable && new Set(comparable);
    const ask = typeof confirm === "function" ? confirm : async () => { throw new Error("The account can't be asked for a contact"); };
    const inList = compared && [...shown.keys(), ...hidden.keys()].filter((id) => present.has(id) || !compared.has(id));
    let answers = null;   // one question for both
    const missing = compared ? [...compared].filter((id) => !present.has(id)) : [];
    const confirmed = async (ids) => { answers ||= Promise.resolve(ask(missing)); const gone = new Set(await answers); return ids.filter((id) => gone.has(id)); };
    const rawId = (id) => shown.get(id);
    const result = await this.rule.decide(sourceId, {
      known: [...shown.values()], listed: inList && inList.filter((id) => shown.has(id)).map(rawId), complete: Boolean(compared),
      seen: [...present].map(rawId).filter(Boolean),
      deleted: deletedIds.filter((id) => shown.has(id)).map(rawId),
      confirm: async (rawIds) => (await confirmed(rawIds.map((id) => this.storage.rawContacts.get(id).providerContactId))).map(rawId)
    });
    const forgotten = deletedIds.filter((id) => hidden.has(id));
    let sure = result.sure;
    const quiet = missing.filter((id) => hidden.has(id));
    if (quiet.length) try { forgotten.push(...await confirmed(quiet)); } catch { sure = false; }
    return { remove: [...result.remove, ...new Set(forgotten.map((id) => hidden.get(id)))], sure };
  }

  /** Deletions made here that would take many contacts out of the account wait for an answer. True when some wait now. */
  holdDeletes(sourceId) {
    const deletes = [...this.storage.changes.values()].filter((change) => change.op === "delete" && this.storage.rawContacts.get(change.rawId)?.sourceId === sourceId);
    const waiting = deletes.filter((change) => change.status === "waiting" && !change.confirmed);
    if (!this.rule.holdDeletes(sourceId, waiting.length, this.live(sourceId).length, { asked: deletes.some((change) => change.code === "MANY_DELETED") })) return false;
    for (const change of waiting) Object.assign(change, { status: "ask", code: "MANY_DELETED", nextAt: null });
    return true;
  }

  deleted(sourceId, change) { if (!change.confirmed) this.rule.deleteSent(sourceId); }

  heldDeletes(sourceId) {
    return [...this.storage.changes.values()].filter((change) => change.code === "MANY_DELETED" && this.storage.rawContacts.get(change.rawId)?.sourceId === sourceId);
  }

  heldGone(sourceId) {
    return (this.storage.sourceState.get(sourceId)?.gone || []).filter((id) => { const raw = this.storage.rawContacts.get(id); return raw?.sourceId === sourceId && !raw.deletedAt; });
  }

  /** What is open for a source: [{ kind, count, text, choices }]. */
  questions(sourceId) {
    const counts = { "other-account": this.storage.sourceState.get(sourceId)?.otherAccount ? 1 : 0, "gone-there": this.heldGone(sourceId).length, "deleted-here": this.heldDeletes(sourceId).length };
    return Object.entries(counts).filter(([, count]) => count).map(([kind, count]) => ({ kind, count, text: SOURCE_QUESTIONS[kind].text, choices: [...SOURCE_QUESTIONS[kind].choices] }));
  }

  /** Carries out a person's answer; the number of contacts it was about. */
  decide(sourceId, choice, outbox) {
    if (choice === "delete-here" || choice === "keep-here") {
      const held = this.heldGone(sourceId);
      this.rule.answered(sourceId);
      for (const id of held) {
        if (choice === "delete-here") outbox.goneThere(id);
        else { this.storage.changes.delete(id); Object.assign(this.storage.rawContacts.get(id), { sourceId: "source_local", providerContactId: id }); }
      }
      return held.length;
    }
    const held = this.heldDeletes(sourceId), ids = new Set(held.map((change) => change.rawId));
    if (choice === "delete-there") {
      this.rule.deletesAllowed(sourceId);
      for (const change of held) Object.assign(change, { status: "waiting", code: "WAITING", confirmed: true, tries: 0, nextAt: null });
      return held.length;
    }
    for (const change of held) {
      this.storage.changes.delete(change.rawId);
      if (choice === "restore") outbox.revive(change);
    }
    // Hidden here from now on, as in an account that takes no changes.
    if (choice === "keep-there") for (const [id, item] of this.storage.contactData) if (ids.has(item.rawContactId)) this.storage.contactData.delete(id);
    return held.length;
  }
}
