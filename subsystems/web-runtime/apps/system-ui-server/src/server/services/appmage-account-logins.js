// The AppMage logins kept for one person on this computer (account model 2026-12-07). Online
// Accounts allows several accounts per provider, so a person may add more than one AppMage login
// (for example their work account and a personal one). Each login is one keyring item of type
// `appmage-account` holding that login's refresh token, told apart by `attributes.loginId`.
//
// keyringLogins() adapts KeyringService; memoryLogins() is for tests and tools. asLogins() also
// accepts a one-item store ({load, save, remove}, the older shape) so callers and tests that give
// one keep working.
import { createHash } from "node:crypto";

const problem = (code, message) => Object.assign(new Error(message), { code });

/** A stable id for one AppMage login (its account and email); never secret, safe in RPC results. */
export function loginIdOf(attributes = {}) {
  if (attributes.loginId) return String(attributes.loginId);
  return createHash("sha256").update(`${attributes.subscriptionId || ""}:${String(attributes.email || "").toLowerCase()}`).digest("hex").slice(0, 16);
}

export function keyringLogins(keyring, type) {
  const database = async () => {
    const databases = await keyring.getDatabases();
    const db = databases.find((d) => d.isDefault);
    if (!db) throw problem("KEYRING_UNAVAILABLE", "There is no default keyring to keep your AppMage sign-in in.");
    if (db.locked) throw problem("KEYRING_LOCKED", "Your keyring is locked; unlock it (Wallet) and try again.");
    return db.path;
  };
  const all = async () => {
    const { success, items = [] } = await keyring.getSecrets({ path: await database() });
    if (!success) throw problem("KEYRING_LOCKED", "Your keyring is locked; unlock it (Wallet) and try again.");
    return items.filter((item) => item.attributes?.type === type);
  };
  return {
    async list() { return all(); },
    async save(item) {
      const id = loginIdOf(item.attributes);
      const existing = (await all()).find((x) => loginIdOf(x.attributes) === id);
      const saved = await keyring.saveSecret({ path: await database(), item: { ...item, attributes: { ...item.attributes, loginId: id }, ...(existing?.id ? { id: existing.id } : {}) } });
      if (!saved?.success) throw problem("KEYRING_FAILED", `It could not be saved in your keyring: ${saved?.error || "unknown error"}`);
    },
    async remove(loginId) {
      const existing = (await all()).find((x) => loginIdOf(x.attributes) === loginId);
      if (!existing?.id) return false;
      const gone = await keyring.deleteSecret({ path: await database(), itemId: existing.id });
      if (!gone?.success) throw problem("KEYRING_FAILED", `It could not be deleted from your keyring: ${gone?.error || "unknown error"}`);
      return true;
    },
  };
}

export function memoryLogins(initial = []) {
  const items = [...initial];
  return {
    items,
    async list() { return items.map((x) => ({ ...x, attributes: { ...x.attributes } })); },
    async save(item) {
      const id = loginIdOf(item.attributes);
      const i = items.findIndex((x) => loginIdOf(x.attributes) === id);
      const value = { ...item, attributes: { ...item.attributes, loginId: id } };
      if (i >= 0) items[i] = value; else items.push(value);
    },
    async remove(loginId) {
      const i = items.findIndex((x) => loginIdOf(x.attributes) === loginId);
      if (i >= 0) items.splice(i, 1);
      return i >= 0;
    },
  };
}

/** A logins store from either shape (a one-item store becomes a store of at most one login). */
export function asLogins(store) {
  if (typeof store?.list === "function") return store;
  return {
    async list() { const one = await store.load(); return one ? [one] : []; },
    async save(item) { await store.save({ ...item, attributes: { ...item.attributes, loginId: loginIdOf(item.attributes) } }); },
    async remove() { return store.remove(); },
  };
}
