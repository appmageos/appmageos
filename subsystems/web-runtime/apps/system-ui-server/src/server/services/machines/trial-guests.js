// The trial guests this machine agent made itself (specs/cloud-try-compute-pool.md §9.4, "Without a signed-in owner").
//
// On a host for trials nobody signs in to the account the guests run in, so nobody can be asked about them. Two things
// stand in for that answer, and neither can be claimed by a request, a guest or a person's session:
//   - the host's mark: a file of root's that names the trial account;
//   - this record, in the agent's own state folder (0700): what the agent made, by the id Incus gave it.
// A guest is written down before it is made (with a random value it gets at its making) and completed with its Incus id
// afterwards. After a stop in between, that value proves which guest it is, for removing it only.
// What can't be read, or doesn't match, is no yes.
import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BaseClass, readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../../user-session-server/src/runtime-kit/index.js";

/** Root's file: this computer is a host for trials, whose guests run in the account `trialUser`; containers only with `"containers": true`. */
export const TRIAL_HOST_FILE = "/etc/appmage/trial-host.json";
export const TRIAL_GUESTS_FILE = "/var/lib/appmage/machine-agent/trial-guests.json";
/** In the guest's Incus config from its making on: the random value of its record. */
export const MADE_KEY = "user.appmage.trial-record";

const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u;
const absent = (error) => { if (error?.notFound || error?.statusCode === 404) return null; throw error; };
const fault = (code, message) => Object.assign(new Error(message), { code });

export class TrialGuests extends BaseClass {
  /**
   * @param {object} options
   * @param {object} options.incus  IncusProvider
   * @param {string} [options.hostFile]
   * @param {string} [options.file]
   * @param {number} [options.root]  the uid that has to own the mark
   */
  constructor({ incus, hostFile = TRIAL_HOST_FILE, file = TRIAL_GUESTS_FILE, root = 0 }) {
    super();
    Object.assign(this, { incus, hostFile, file, root, busy: new Set() });
  }

  // ── the host's mark ──

  /** The trial account of this host, or null when it isn't marked. */
  async trialUser() { return (await this._mark())?.trialUser ?? null; }

  /** Whether trials may be containers here. They share this computer's kernel, so the host says it and never a job; no by default. */
  async allowsContainers() { return (await this._mark())?.containers === true; }

  /** What the mark says, or null. A mark somebody else could have written is none. */
  async _mark() {
    const mine = (st) => st.uid === this.root && (st.mode & 0o022) === 0;
    let handle;
    try {
      const folder = await lstat(path.dirname(this.hostFile));
      handle = await open(this.hostFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const st = await handle.stat();
      if (!folder.isDirectory() || !mine(folder) || !st.isFile() || !mine(st)) throw new Error("only root may be able to write it");
      const { trialUser, containers } = JSON.parse(await handle.readFile("utf8")) || {};
      if (typeof trialUser !== "string" || !USER_RE.test(trialUser) || trialUser === "root") throw new Error("it names no trial account");
      return { trialUser, containers };
    } catch (error) {
      if (error.code !== "ENOENT") this.log.error("The file that marks this computer as a host for trials doesn't count", { error: error.message });
      return null;
    } finally { await handle?.close(); }
  }

  // ── the question of the gate ──

  /**
   * The trial account when this step on this guest needs no signed-in owner, else null; throws when it can't be told.
   * `creates`: the account a new one is made in. `named`: the owner the request names, which can only take a yes away.
   */
  async admits({ name, step, creates = null, named = null }) {
    const user = await this.trialUser();
    if (!user) return null;
    if (step === "create") return creates === user && (!named || named === user) ? user : null;
    const entry = await this._entry(name);
    if (!entry || (named && named !== entry.user)) return null;
    return await this._allows(entry, step) ? entry.user : null;
  }

  async _allows(entry, step) {
    const instance = await this.incus.getInstance(entry.name).catch(absent);
    if (!instance) return step === "destroy"; // only the record is left to remove
    const config = instance.config || {};
    if (entry.uuid) return config["volatile.uuid"] === entry.uuid;
    if (step === "destroy" && this._isOurs(entry, config)) return true;
    this.log.error("A trial guest whose making was interrupted is refused; if it can't be removed as a trial, an administrator has to look at it", { name: entry.name, step, ours: this._isOurs(entry, config) });
    return false;
  }

  _isOurs(entry, config) { return typeof entry.made === "string" && entry.made.length === 64 && config[MADE_KEY] === entry.made; }

  // ── the record ──

  /**
   * Makes a guest. `create(config)` creates the instance with that Incus config. The intent is on the disk before, the
   * Incus id after. When making it fails and there is no instance, the record goes.
   */
  async make({ name, user, jobId = null }, create) {
    if (this.busy.has(name)) throw fault("BUSY", `Instance '${name}' is being made or removed`);
    this.busy.add(name);
    try {
      const made = randomBytes(32).toString("hex");
      await this._change(async (entries) => {
        if (await this.incus.getInstance(name).catch(absent)) throw fault("ALREADY_EXISTS", `Instance '${name}' already exists`);
        return [...entries.filter((e) => e.name !== name), { name, user, jobId: jobId ? String(jobId).slice(0, 64) : null, made, uuid: null, at: new Date().toISOString() }];
      });
      try { await create({ [MADE_KEY]: made }); } catch (error) {
        const gone = await this.incus.getInstance(name).then((instance) => !instance, (problem) => problem?.notFound === true || problem?.statusCode === 404);
        if (gone) await this._change((entries) => entries.filter((e) => e.made !== made));
        throw error;
      }
      await this._change(async (entries) => {
        const config = (await this.incus.getInstance(name)).config || {};
        const entry = entries.find((e) => e.made === made);
        if (!entry || !this._isOurs(entry, config) || !config["volatile.uuid"]) throw fault("RECORD_INCOMPLETE", `Instance '${name}' could not be recorded`);
        return entries.map((e) => (e === entry ? { ...e, uuid: String(config["volatile.uuid"]) } : e));
      });
    } finally { this.busy.delete(name); }
  }

  /** Removes a guest and then its record, only when Incus says that it is gone. */
  async destroy(name) {
    if (this.busy.has(name)) throw fault("BUSY", `Instance '${name}' is being made or removed`);
    this.busy.add(name);
    try {
      const entry = await this._entry(name);
      if (!entry || !(await this._allows(entry, "destroy"))) throw fault("NOT_A_TRIAL_GUEST", `Instance '${name}' is not a trial guest that can be removed`);
      if (await this.incus.getInstance(name).catch(absent)) await this.incus.deleteInstance(name);
      if (await this.incus.getInstance(name).catch(absent)) throw fault("STILL_THERE", `Instance '${name}' is still there`);
      await this._change((entries) => entries.filter((e) => e.made !== entry.made));
    } finally { this.busy.delete(name); }
  }

  /** The guests of one account; those an administrator has to look at say so. */
  async list(user) {
    const out = [];
    for (const entry of (await this._entries()).filter((e) => e.user === user)) {
      const instance = await this.incus.getInstance(entry.name).catch(absent);
      const ours = !instance || (entry.uuid ? instance.config?.["volatile.uuid"] === entry.uuid : this._isOurs(entry, instance.config || {}));
      out.push({ name: entry.name, type: instance?.type === "container" ? "container" : "virtual-machine", status: instance ? String(instance.status || "unknown").toLowerCase() : "missing", complete: Boolean(entry.uuid), needsAdministrator: !ours });
    }
    return out;
  }

  /** The instance NAME when it is one this agent made, whatever the mark says now; null when it isn't. Throws notFound when it is gone. */
  async recorded(name) {
    const instance = await this.incus.getInstance(name);
    const entry = await this._entry(name);
    return entry?.uuid && instance.config?.["volatile.uuid"] === entry.uuid ? instance : null;
  }

  async _entry(name) { return (await this._entries()).find((e) => e.name === name) || null; }

  /** Throws when the record can't be read: an unreadable one is not an empty one. */
  async _entries() {
    const saved = await readJsonSafe(this.file, { guests: [] }, { throwOnCorrupt: true });
    if (!Array.isArray(saved?.guests)) throw fault("RECORD_UNREADABLE", "The record of trial guests could not be read");
    return saved.guests;
  }

  /** One change at a time, on the disk whole or not at all. */
  _change(next) {
    return withFileLock(this.file, async () => writeJsonAtomic(this.file, { guests: await next(await this._entries()) }, { mode: 0o600 }));
  }
}
