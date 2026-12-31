// Publisher keys, ed25519 key pairs kept in the person's default keyring (Wallet).
// Packages carry the public half; installs pin it (AppPackages.js). The private half never leaves
// the keyring service except to sign, and never reaches the model or a log.
//
// One key per store publisher (the computer had ONE key; it was registered to
// one publisher name, then publishing as another failed with KEY_TAKEN). The store rightly refuses one
// upload key for two publishers (installs pin by key, so one publisher's packages would pass as
// the other's). So each key is bound to { portal, publisherId } once it is registered there, and
// publishing as an account signs with that account's key, made on its first publish.
//
// A key made before this (no portal/publisherId) is "unbound": it stays the computer's default
// signer for local packages and deploys, and binds to whichever publisher it turns out to be
// registered with (AppStoreService.registerKey, via StoreRpc.listUploadKeys). It is never deleted,
// so local installs pinned to it keep updating.
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { keyIdOf } from "./AppImage.js";

const TYPE = "appmage-publisher-key";
/** Local status of a key: registered to its account, not yet, revoked there, or another publisher's. */
export const KEY_STATUSES = Object.freeze(["active", "new", "revoked", "elsewhere"]);
const problem = (code, error) => Object.assign(new Error(error), { code });

const publicRawOf = (publicKey) => publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
const portalOf = (url) => String(url || "").replace(/\/+$/u, "");

/** The public view of one key item: never the secret. */
export function keyView(item) {
  const a = item?.attributes || {};
  const bound = Boolean(a.portal && a.publisherId);
  return {
    keyId: a.keyId || keyIdOf(a.publicKey),
    publicKey: a.publicKey,
    account: bound ? { portal: a.portal, publisherId: a.publisherId, displayName: a.account || "" } : null,
    createdAt: a.createdAt || (item.created ? new Date(item.created).toISOString() : null),
    status: KEY_STATUSES.includes(a.status) ? a.status : bound ? "active" : "new",
    legacy: !a.createdAt && !bound,
  };
}

const sameAccount = (view, { portal, publisherId }) => Boolean(view.account && view.account.portal === portalOf(portal) && view.account.publisherId === String(publisherId));
const createdOrder = (a, b) => String(a.view.createdAt || "").localeCompare(String(b.view.createdAt || "")) || (a.view.legacy === b.view.legacy ? 0 : a.view.legacy ? -1 : 1);

/**
 * `items` is { list(): Promise<item[]>, save(item): Promise<item>, remove(id) } over keyring items
 * of the publisher-key type: keyringItems() adapts KeyringService; tests pass memoryItems().
 */
export class PublisherKeys {
  constructor({ items, name = "" }) {
    this.items = items;
    this.name = name;
  }

  async all() {
    return (await this.items.list()).filter((item) => item?.secret && item.attributes?.publicKey).map((item) => ({ item, view: keyView(item) })).sort(createdOrder);
  }

  /** Every key on this computer (public views only). */
  async list() {
    return (await this.all()).map(({ view }) => view);
  }

  signerOf({ item, view }, created = false) {
    return { privateKey: createPrivateKey(item.secret), publicRaw: view.publicKey, keyId: view.keyId, name: item.attributes?.name || this.name,
      account: view.account, status: view.status, created };
  }

  async make(attributes = {}) {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const publicRaw = publicRawOf(publicKey);
    const label = attributes.account ? `AppMageOS publisher key (${attributes.account})` : "AppMageOS publisher key";
    const item = await this.items.save({ label, secret: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      attributes: { type: TYPE, publicKey: publicRaw, keyId: keyIdOf(publicRaw), name: this.name, createdAt: new Date().toISOString(), status: "new", ...attributes } });
    return this.signerOf({ item, view: keyView(item) }, true);
  }

  /**
   * The computer's default signer for local packages and deploys: the oldest key that is not
   * revoked (a key made before per-publisher keys, when there is one), made on first use.
   */
  async signer() {
    const found = (await this.all()).find(({ view }) => view.status !== "revoked");
    return found ? this.signerOf(found) : this.make();
  }

  /** The signer bound to this store account, or null. */
  async signerFor(account) {
    const found = (await this.all()).find(({ view }) => sameAccount(view, account) && view.status !== "revoked" && view.status !== "elsewhere");
    return found ? this.signerOf(found) : null;
  }

  /** A signer by key id (any status), or null: for signing a rotation away from a pinned key. */
  async byKeyId(keyId) {
    const found = (await this.all()).find(({ view }) => view.keyId === keyId);
    return found ? this.signerOf(found) : null;
  }

  /** A new key for this store account (its name in packages is the publisher's display name). */
  async createFor({ portal, publisherId, displayName = "" }) {
    return this.make({ portal: portalOf(portal), publisherId: String(publisherId), account: String(displayName || "").slice(0, 120),
      ...(displayName ? { name: String(displayName).slice(0, 120) } : {}) });
  }

  /** Change a key's binding or status (bind to an account, mark active/revoked/elsewhere). */
  async update(keyId, { account, status } = {}) {
    const found = (await this.all()).find(({ view }) => view.keyId === keyId);
    if (!found) throw problem("NOT_FOUND", "There is no such publisher key on this computer.");
    const attributes = { ...found.item.attributes };
    if (account) Object.assign(attributes, { portal: portalOf(account.portal), publisherId: String(account.publisherId), account: String(account.displayName || "").slice(0, 120) });
    if (account === null) for (const k of ["portal", "publisherId", "account"]) delete attributes[k];
    if (status) {
      if (!KEY_STATUSES.includes(status)) throw problem("INVALID_COMMAND_INPUT", `status: one of ${KEY_STATUSES.join(", ")}.`);
      attributes.status = status;
    }
    const item = await this.items.save({ ...found.item, attributes });
    return keyView(item);
  }
}

/** The default keyring database's path (throws KEYRING_UNAVAILABLE / KEYRING_LOCKED). */
async function defaultDatabase(keyring) {
  const databases = await keyring.getDatabases();
  const db = databases.find((d) => d.isDefault);
  if (!db) throw problem("KEYRING_UNAVAILABLE", "There is no default keyring to keep your publisher key in.");
  if (db.locked) throw problem("KEYRING_LOCKED", "Your keyring is locked; unlock it (Wallet) and package again.");
  return db.path;
}

async function itemsOf(keyring, dbPath) {
  const { success, items = [] } = await keyring.getSecrets({ path: dbPath });
  if (!success) throw problem("KEYRING_LOCKED", "Your keyring is locked; unlock it (Wallet) and package again.");
  return items;
}

/** The KeyringService's default database as a list of items of `type` (the publisher keys). */
export function keyringItems(keyring, type = TYPE) {
  return {
    async list() {
      return (await itemsOf(keyring, await defaultDatabase(keyring))).filter((item) => item.attributes?.type === type);
    },
    async save(item) {
      const dbPath = await defaultDatabase(keyring);
      const id = item.id || `${type}-${keyIdOf(item.attributes.publicKey)}`;
      const saved = await keyring.saveSecret({ path: dbPath, item: { ...item, id } });
      if (!saved?.success) throw problem("KEYRING_FAILED", `It could not be saved in your keyring: ${saved?.error || "unknown error"}`);
      return (await itemsOf(keyring, dbPath)).find((i) => i.id === id) || { ...item, id };
    },
    async remove(id) {
      const gone = await keyring.deleteSecret({ path: await defaultDatabase(keyring), itemId: id });
      if (!gone?.success) throw problem("KEYRING_FAILED", `It could not be deleted from your keyring: ${gone?.error || "unknown error"}`);
    },
  };
}

/** For tests and tools: publisher key items in memory (optionally seeded). */
export function memoryItems(seed = []) {
  const items = seed.map((item, i) => ({ id: item.id || `item-${i}`, ...item }));
  let next = items.length;
  return {
    items,
    async list() { return items.map((item) => ({ ...item, attributes: { ...item.attributes } })); },
    async save(item) {
      const id = item.id || `item-${next++}`;
      const value = { ...item, id, attributes: { ...item.attributes } };
      const at = items.findIndex((i) => i.id === id);
      if (at >= 0) items[at] = value; else items.push(value);
      return { ...value };
    },
    async remove(id) { const at = items.findIndex((i) => i.id === id); if (at >= 0) items.splice(at, 1); },
  };
}

/** A key item as the single-key version kept it (no account, no createdAt): for migration tests. */
export function legacyItem({ privateKey, publicRaw, name = "" }) {
  return { label: "AppMageOS publisher key", secret: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    attributes: { type: TYPE, publicKey: publicRaw, keyId: keyIdOf(publicRaw), name } };
}

/** The KeyringService's default database as a store of one item of `type` (the store session and
 * the sync key use their own types). Saving replaces that item. */
export function keyringStore(keyring, type) {
  return {
    async load() {
      return (await itemsOf(keyring, await defaultDatabase(keyring))).find((item) => item.attributes?.type === type) || null;
    },
    async save(item) {
      const existing = await this.load();
      const saved = await keyring.saveSecret({ path: await defaultDatabase(keyring), item: { ...item, ...(existing?.id ? { id: existing.id } : {}) } });
      if (!saved?.success) throw problem("KEYRING_FAILED", `It could not be saved in your keyring: ${saved?.error || "unknown error"}`);
    },
    async remove() {
      const existing = await this.load();
      if (!existing?.id) return false;
      const gone = await keyring.deleteSecret({ path: await defaultDatabase(keyring), itemId: existing.id });
      if (!gone?.success) throw problem("KEYRING_FAILED", `It could not be deleted from your keyring: ${gone?.error || "unknown error"}`);
      return true;
    },
  };
}

/** For tests and tools: a single-item store in memory. */
export function memoryStore() {
  let item = null;
  return { async load() { return item; }, async save(value) { item = value; }, async remove() { const had = Boolean(item); item = null; return had; } };
}
