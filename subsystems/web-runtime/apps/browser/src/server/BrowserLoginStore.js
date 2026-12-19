import { validateBrowserProfileId } from "../client/BrowserProfileStorage.js";

export function isLoginOrigin(value) {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  } catch { return false; }
}

const unavailable = () => ({ success: false, error: "keyring-unavailable" });
const refused = () => ({ success: false, error: "invalid-login" });

/** Operate on Browser records in the existing Wallet. No caller-selected database paths. */
export class BrowserLoginStore {
  constructor(keyring) { this.keyring = keyring; }

  async #withRecords({ profileId, origin }, run) {
    try { validateBrowserProfileId(profileId); } catch { return refused(); }
    if (origin !== undefined && !isLoginOrigin(origin)) return refused();
    try {
      const databases = (await this.keyring.getDatabases()).filter(db => db.isDefault);
      if (databases.length !== 1 || !databases[0].path) return unavailable();
      if (databases[0].locked) return { success: false, error: "keyring-locked" };
      const { path } = databases[0];
      const result = await this.keyring.getSecrets({ path });
      if (!result?.success || !Array.isArray(result.items)) return unavailable();
      const records = result.items.filter(({ attributes, id }) =>
        typeof id === "string" && id && (attributes?.kind === "browser-password" ||
          (attributes?.type === "website login" && attributes.createdBy === "org.appmage.Agent" &&
            typeof attributes.username === "string" && attributes.username.trim())) &&
        (attributes.browserProfileId ?? "default") === profileId &&
        typeof attributes.username === "string" && isLoginOrigin(attributes.origin) &&
        (origin === undefined || origin === attributes.origin));
      // Keyring writes address the whole database by ID. Refuse collisions across scopes.
      const ids = new Set(records.map(item => item.id));
      if (ids.size !== records.length || result.items.filter(item => ids.has(item.id)).length !== ids.size) return refused();
      return await run(records, path);
    } catch { return unavailable(); }
  }

  async unlock() {
    try {
      const defaults = (await this.keyring.getDatabases()).filter(db => db.isDefault);
      if (defaults.length !== 1) return unavailable();
      const [db] = defaults;
      if (db.locked && !await this.keyring.promptUnlock(db)) return unavailable();
      return { success: true };
    } catch { return unavailable(); }
  }

  list(scope) {
    return this.#withRecords(scope, records => ({
      success: true,
      items: records.map(({ id, attributes: { username, origin, createdBy }, assistantUses }) => {
        const history = (Array.isArray(assistantUses) ? assistantUses : []).filter(use =>
          use?.origin === origin && typeof use.threadId === "string" && use.threadId && use.threadId.length <= 256 &&
          ["filled", "generated", "failed", "denied", "cancelled"].includes(use.outcome) &&
          Number.isSafeInteger(use.time) && use.time > 0 && use.time <= 8640000000000000
        ).slice(0, 20).map(({ time, threadId, outcome }) => ({ time, origin, threadId, outcome }));
        return { id, username, origin, ...(createdBy === "org.appmage.Agent" ? { createdByAssistant: true } : {}), ...(history.length ? { assistantUses: history } : {}) };
      })
    }));
  }

  loginOffer({ profileId, origin, username, password }) {
    if (!isLoginOrigin(origin) || typeof username !== "string" || typeof password !== "string" || !password) return refused();
    return this.#withRecords({ profileId, origin }, records => {
      const matches = records.filter(item => item.attributes.username === username);
      if (!matches.length) return { success: true, action: "save" };
      if (matches.length !== 1 || typeof matches[0].secret !== "string") return refused();
      return { success: true, action: matches[0].secret === password ? "none" : "update" };
    });
  }

  save({ profileId, origin, username, password }) {
    if (!isLoginOrigin(origin) || typeof username !== "string" || typeof password !== "string" || !password) return refused();
    return this.#withRecords({ profileId, origin }, async (records, path) => {
      const matches = records.filter(item => item.attributes.username === username);
      if (matches.length > 1) return refused();
      const [prior] = matches;
      const result = await this.keyring.saveSecret({ path, item: {
        id: prior?.id, created: prior?.created, label: prior?.label || (username + " (" + origin + ")"),
        secret: password, attributes: {
          ...(prior?.attributes || { kind: "browser-password" }), origin, username,
          ...(profileId === "default" ? {} : { browserProfileId: profileId })
        }
      } });
      return result?.success ? { success: true } : unavailable();
    });
  }

  // Delivery is confined to the requesting chrome connection. The receipt carries no value.
  fill({ profileId, origin, id, username, tabId, windowInstanceId, nonce }, { actor, socket, clients, signal, ownsWindow }) {
    if (actor || !socket?.id || !nonce || !isLoginOrigin(origin)) return refused();
    const current = () => {
      const client = clients.get(socket.id);
      if (signal?.aborted || !client || client.windowInstanceId !== windowInstanceId ||
          client.profileId !== profileId || client.activeTabId !== tabId) return false;
      const tab = client.tabs.find(item => item.id === tabId);
      if (!tab || tab.discarded || tab.sourceUrl) return false;
      try { return new URL(tab.url).origin === origin; } catch { return false; }
    };
    if (!current() || !ownsWindow) return refused();
    return this.#withRecords({ profileId, origin }, async records => {
      const matches = records.filter(item => item.attributes.username === username);
      if (matches.length !== 1 || matches[0].id !== id || !await ownsWindow() || !current()) return refused();
      socket.emit("browser:chosen-login", { nonce, windowInstanceId, tabId, profileId, origin, id, username, password: matches[0].secret });
      return { success: true };
    });
  }

  remove({ profileId, origin, id }) {
    if (!isLoginOrigin(origin) || !id) return refused();
    return this.#withRecords({ profileId, origin }, async (records, path) => {
      if (!records.some(item => item.id === id)) return refused();
      const result = await this.keyring.deleteSecret({ path, itemId: id });
      return result?.success ? { success: true } : unavailable();
    });
  }
}
