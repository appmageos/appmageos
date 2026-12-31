// Phase 4 (§11.2 security 9): each installed app's own secrets (tokens, API keys) in a
// per-app scope of the person's default keyring. An app reaches only items tagged with its own
// id, through its backend's socket; it never sees the wallet's other items or another app's.
// Uninstall clears the scope.
const APP_ATTR = "appmage-app";
const KEY_ATTR = "appmage-app-key";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MAX_SECRET = 64 * 1024;
const MAX_ITEMS = 100;

const problem = (code, message) => Object.assign(new Error(message), { code });

export class AppSecrets {
  /** @param {{ keyring: () => Promise<object>|object }} deps the KeyringService (or a test double) */
  constructor({ keyring }) {
    this.keyring = keyring;
  }

  async #open() {
    const service = await this.keyring();
    const ring = service?.getKeyringByAlias?.("default");
    if (!ring) throw problem("KEYRING_UNAVAILABLE", "The keyring is not available.");
    const got = await service.getSecrets({ path: ring.path });
    if (!got?.success) throw problem("KEYRING_LOCKED", "The keyring is locked; it unlocks when the person logs in.");
    return { service, path: ring.path, items: got.items || [] };
  }

  static #own(items, appId) {
    return items.filter((item) => item?.attributes?.[APP_ATTR] === appId);
  }

  static #name(name) {
    if (typeof name !== "string" || !NAME.test(name)) throw problem("INVALID_COMMAND_INPUT", "A secret name: letters, digits, dot, dash or underscore (at most 64).");
    return name;
  }

  async get(appId, name) {
    const { items } = await this.#open();
    return AppSecrets.#own(items, appId).find((i) => i.attributes[KEY_ATTR] === AppSecrets.#name(name))?.secret ?? null;
  }

  async list(appId) {
    const { items } = await this.#open();
    return AppSecrets.#own(items, appId).map((i) => i.attributes[KEY_ATTR]).sort();
  }

  async set(appId, name, value) {
    AppSecrets.#name(name);
    if (typeof value !== "string" || value.length > MAX_SECRET) throw problem("INVALID_COMMAND_INPUT", "A secret value: text of at most 64 KB.");
    const { service, path, items } = await this.#open();
    const own = AppSecrets.#own(items, appId);
    const existing = own.find((i) => i.attributes[KEY_ATTR] === name);
    if (!existing && own.length >= MAX_ITEMS) throw problem("LIMIT_REACHED", `An app keeps at most ${MAX_ITEMS} secrets.`);
    const saved = await service.saveSecret({ path, item: { ...(existing ? { id: existing.id, created: existing.created } : {}),
      label: `${appId}: ${name}`, secret: value, attributes: { [APP_ATTR]: appId, [KEY_ATTR]: name } } });
    if (!saved?.success) throw problem("KEYRING_FAILED", saved?.error || "The keyring did not save it.");
    return { saved: name };
  }

  static async #gone(service, path, itemId) {
    const gone = await service.deleteSecret({ path, itemId });
    if (!gone?.success) throw problem("KEYRING_FAILED", gone?.error || "The keyring did not delete it.");
  }

  async delete(appId, name) {
    AppSecrets.#name(name);
    const { service, path, items } = await this.#open();
    const existing = AppSecrets.#own(items, appId).find((i) => i.attributes[KEY_ATTR] === name);
    if (!existing) return { deleted: false };
    await AppSecrets.#gone(service, path, existing.id);
    return { deleted: true };
  }

  /** Uninstall: removes every secret of the app. A locked keyring is reported, not ignored. */
  async clear(appId) {
    const { service, path, items } = await this.#open();
    const own = AppSecrets.#own(items, appId);
    for (const item of own) await AppSecrets.#gone(service, path, item.id);
    return { removed: own.length };
  }
}
