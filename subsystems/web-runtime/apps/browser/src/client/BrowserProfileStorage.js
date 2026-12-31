const root = "appmage.browser.";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function validateBrowserProfileId(id) {
  if (id !== "default" && (typeof id !== "string" || !uuid.test(id))) {
    throw new TypeError("Invalid browser profile ID");
  }
  return id;
}

/** Window-local facade. Only normal windows ever resolve persistent storage. */
export class BrowserProfileStorage {
  #profileId;
  #prefix;
  #memory;
  #storage;

  constructor({ profileId = "default", incognito = false, storage } = {}) {
    this.#profileId = validateBrowserProfileId(profileId);
    this.#prefix = profileId === "default" ? root : root + "profiles." + profileId + ".";
    if (incognito) this.#memory = new Map();
    else this.#storage = storage;
  }

  get profileId() { return this.#profileId; }

  #key(key) {
    if (typeof key !== "string" || !key.startsWith(root) || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key.slice(root.length))) {
      throw new TypeError("Invalid browser storage key");
    }
    return this.#prefix + key.slice(root.length);
  }

  /** Is `stored`, a key of the browser's own storage, this one? */
  isKey(key, stored) { return !this.#memory && Boolean(stored) && stored === this.#key(key); }

  getItem(key) {
    const scoped = this.#key(key);
    if (this.#memory) return this.#memory.get(scoped) ?? null;
    return (this.#storage ?? localStorage).getItem(scoped);
  }

  setItem(key, value) {
    const scoped = this.#key(key);
    if (this.#memory) this.#memory.set(scoped, String(value));
    else (this.#storage ?? localStorage).setItem(scoped, value);
  }

  removeItem(key) {
    const scoped = this.#key(key);
    if (this.#memory) this.#memory.delete(scoped);
    else (this.#storage ?? localStorage).removeItem(scoped);
  }

  /** This profile's keys that start with `prefix`, as `getItem` takes them. */
  keys(prefix) {
    const scoped = this.#key(prefix);
    const storage = this.#storage ?? localStorage;
    const all = this.#memory ? [...this.#memory.keys()] : Array.from({ length: storage.length }, (_, index) => storage.key(index));
    return all.filter(key => key?.startsWith(scoped)).map(key => root + key.slice(this.#prefix.length));
  }
}

const namePrefix = root + "profileName.";

/** Each name has a separate key, so concurrent creations never rewrite a shared list. */
export class BrowserProfiles {
  name(id) {
    validateBrowserProfileId(id);
    if (id === "default") return "Default";
    const name = localStorage.getItem(namePrefix + id);
    if (!name) throw new Error("Unknown browser profile");
    return name;
  }

  list() {
    const ids = ["default"];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(namePrefix) && uuid.test(key.slice(namePrefix.length))) {
        ids.push(key.slice(namePrefix.length));
      }
    }
    return ids.map(id => ({ id, name: this.name(id) }));
  }

  create(value) {
    const name = value?.trim();
    if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/u.test(name)) {
      throw new Error("Choose a profile name of 1 to 60 characters");
    }
    if (this.list().some(item => item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error("This profile name is already in use");
    }
    const id = crypto.randomUUID();
    localStorage.setItem(namePrefix + id, name);
    return id;
  }
}
