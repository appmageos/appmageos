/** Browser chrome works with scoped account metadata. The session backend owns Wallet access. */
export class OsBrowserPasswordManager {
  static NEVER_SAVE_KEY = "appmage.browser.passwordsNeverSave";

  constructor(rpc, storage) {
    this.storage = storage;
    this.rpc = rpc;
  }

  exclusions() {
    try {
      const values = JSON.parse(this.storage.getItem(OsBrowserPasswordManager.NEVER_SAVE_KEY) || "[]");
      return Array.isArray(values) ? values.filter(value => typeof value === "string") : [];
    } catch { return []; }
  }

  allowSaving(origin) {
    this.storage.setItem(OsBrowserPasswordManager.NEVER_SAVE_KEY, JSON.stringify(this.exclusions().filter(site => site !== origin)));
  }

  isNeverSave(origin) {
    return this.exclusions().includes(origin);
  }

  addNeverSave(origin) {
    const list = this.exclusions();
    if (!list.includes(origin)) {
      list.push(origin);
      this.storage.setItem(OsBrowserPasswordManager.NEVER_SAVE_KEY, JSON.stringify(list));
    }
  }

  #usage() {
    try {
      const records = JSON.parse(this.storage.getItem("appmage.browser.loginUsage") || "[]");
      return new Map(records.filter(([id, timestamp]) => typeof id === "string" &&
        Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= Date.now()));
    } catch { return new Map(); }
  }

  recordUse(id, timestamp = Date.now()) {
    const usage = this.#usage();
    if (timestamp) usage.set(id, timestamp);
    else usage.delete(id);
    this.storage.setItem("appmage.browser.loginUsage", JSON.stringify([...usage]));
  }

  bySiteAndRecency(items) {
    const usage = this.#usage();
    return items.map(({ id, origin, username, assistantUses, createdByAssistant }) => ({ id, origin, username, ...(createdByAssistant ? { createdByAssistant } : {}), ...(assistantUses ? { assistantUses } : {}), lastUsed: usage.get(id) || 0 }))
      .sort((a, b) => a.origin.localeCompare(b.origin) || b.lastUsed - a.lastUsed || a.username.localeCompare(b.username));
  }

  async list(origin) {
    const params = { profileId: this.storage.profileId };
    if (origin !== undefined) params.origin = origin;
    try { return await this.rpc("OsBrowserRpc.listLogins", params); }
    catch { return { success: false, error: "keyring-unavailable" }; }
  }

  async allCredentials(origin) {
    const result = await this.list(origin);
    return result?.success ? result.items : [];
  }

  async loginOffer(origin, username, password) {
    try { return await this.rpc("OsBrowserRpc.loginOffer", { profileId: this.storage.profileId, origin, username, password }); }
    catch { return { success: false }; }
  }

  async saveCredential(origin, username, password) {
    return this.rpc("OsBrowserRpc.saveLogin", { profileId: this.storage.profileId, origin, username, password });
  }

  async deleteCredential(id, origin) {
    if (!id || !origin) return { success: false };
    return this.rpc("OsBrowserRpc.deleteLogin", { profileId: this.storage.profileId, id, origin });
  }
}
