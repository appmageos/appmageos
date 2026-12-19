import { contractError } from "@appmage/app-sdk";

const text = (value, max) => (value == null ? "" : String(value).slice(0, max));
const ROW_LIMIT = 100;
export const REQUEST_TIMEOUT_MS = 120_000;

/**
 * Wallet approval/selection model: shared validation for human and agent operations; the sidebar, lock button, search box and delete/remove
 * buttons call it through the shared command executor, as does the agent contract. It wraps the live window and delegates to its
 * existing database and credential code.
 *
 * Secrets never cross this boundary: no passphrase or credential secret is accepted as input or returned in a result, state or error.
 * Creating or unlocking a keyring and adding or editing a credential involve those values: the agent may only ask the window to open the
 * matching prompt (non-secret fields prefilled); the human types the secret in the real window. Revealing or copying stay human-only and
 * need the person's own login password (the window's own-password prompt; KeyringRpc.revealSecret checks the grant).
 */
export class WalletModel {
  constructor({ app, isLive = () => true }) {
    this.app = app;
    this.isLive = isLive;
    this.listeners = new Set();
    this.request = null;   // the one pending human-approval request: { kind, status, ... } -- never holds a secret
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of [...this.listeners]) { try { listener(); } catch { /* observer failure cannot corrupt the model */ } } }
  dispose() { this.listeners.clear(); }
  destroy() { this.dispose(); }

  get alive() { return this.isLive() && !this.app.destroyed; }
  get ready() { return this.alive && Boolean(this.app.sidebarEl) && Boolean(this.app.mainEl); }
  live() {
    if (!this.alive) throw contractError("STALE_TARGET", "The Wallet window changed or was closed");
    if (!this.ready) throw contractError("TARGET_NOT_READY", "Wallet is still starting");
    return this.app;
  }

  database(path) {
    const found = (this.app.keyrings || []).find(item => item.path === path);
    if (!found) throw contractError("TARGET_NOT_FOUND", "No registered keyring database has that path");
    return found;
  }

  activeUnlocked() {
    const app = this.live();
    if (!app.activeKeyring) throw contractError("CONTROL_NOT_ACTIONABLE", "No keyring database is selected");
    if (app.activeKeyring.locked) throw contractError("CONTROL_NOT_ACTIONABLE", "The selected keyring is locked: the user must unlock it with the passphrase");
    return app.activeKeyring;
  }

  snapshot() {
    if (!this.alive || !this.ready) return { ready: false, databases: [], active: null, credentials: null, search: { length: 0 }, dialogOpen: false };
    const app = this.app;
    const active = app.activeKeyring;
    return {
      ready: true,
      databases: (app.keyrings || []).slice(0, 50).map(item => ({ name: text(item.name, 128), path: text(item.path, 512), locked: item.locked === true, isDefault: item.isDefault === true, active: Boolean(active) && item.path === active.path })),
      active: active ? { path: text(active.path, 512), locked: active.locked === true } : null,
      credentials: active && !active.locked ? { total: (app.secrets || []).length, matching: (app.filteredSecrets || []).length } : null,
      search: { length: String(app.searchQuery || "").length },
      dialogOpen: Boolean(app.showCreateDialog || app.showAddDialog || app.showSecretDialog || app.approvalPrompt || app.reauthPrompt)
    };
  }

  /** Labels are the user's own titles; usernames, URLs and secrets are never listed. */
  list({ query = "", limit = 25, offset = 0 } = {}) {
    this.activeUnlocked();
    const needle = String(query).toLowerCase();
    const rows = (this.app.secrets || []).filter(item => !needle || String(item.label || "").toLowerCase().includes(needle));
    const page = rows.slice(offset, offset + Math.min(limit, ROW_LIMIT));
    return { total: rows.length, offset, rows: page.map(item => ({ id: text(item.id, 128), label: text(item.label, 128), hasUsername: Boolean(item.attributes?.username || item.attributes?.user), hasUrl: Boolean(item.attributes?.url || item.attributes?.website) })), truncated: rows.length > offset + page.length };
  }

  async selectDatabase({ path }) {
    const app = this.live();
    const target = this.database(path);
    app.activeKeyring = target;
    app.renderSidebar();
    await app.loadActiveSecrets();
    this.notify();
    return { path: target.path, locked: target.locked === true };
  }

  async lockDatabase({ path }) {
    const app = this.live();
    const target = path ? this.database(path) : app.activeKeyring;
    if (!target) throw contractError("CONTROL_NOT_ACTIONABLE", "No keyring database is selected");
    if (target.locked) throw contractError("CONTROL_NOT_ACTIONABLE", "That keyring is already locked");
    await app.rpc("KeyringRpc.lockDatabase", { path: target.path });
    app.clearRevealGrant?.("keyring-lock", { tellServer: false });   // the service ended every grant with the lock
    await app.loadDatabases();
    this.notify();
    return { path: target.path };
  }

  async setSearch({ query }) {
    this.activeUnlocked();
    const app = this.app;
    app.searchQuery = query;
    app.filterSecrets();
    app.titlebar?.sync();   // The search box is in the title bar
    app.renderSecretsGrid();
    this.notify();
    return { matching: (app.filteredSecrets || []).length };
  }

  /** Only one prompt may wait for the human at a time; an expired one is closed first. */
  async admitRequest() {
    const app = this.live();
    this.requestSnapshot();
    if (this.request?.status === "awaiting-human" || this.request?.status === "confirming") throw contractError("CONTROL_NOT_ACTIONABLE", "Another request is already waiting for the user");
    if (app.showCreateDialog || app.showAddDialog || app.showSecretDialog || app.approvalPrompt || app.reauthPrompt) throw contractError("CONTROL_NOT_ACTIONABLE", "A Wallet dialog is already open");
    return app;
  }

  begin(kind, extra) {
    this.request = { kind, status: "awaiting-human", openedAt: Date.now(), attempts: 0, message: "", ...extra };
    this.notify();
    return { kind, status: "awaiting-human", ...extra };
  }

  /** Ask the window to show its unlock prompt for one registered, locked keyring. The user types the passphrase. */
  async requestUnlock({ path }) {
    const app = await this.admitRequest();
    const target = this.database(path);
    if (!target.locked) throw contractError("CONTROL_NOT_ACTIONABLE", "That keyring is already unlocked");
    await this.selectDatabase({ path });
    return this.begin("unlock", { path: target.path });
  }

  /** Ask the window to show the create-keyring dialog with name and path prefilled. The user types and confirms the passphrase. */
  async requestCreate({ name, path }) {
    const app = await this.admitRequest();
    if (!name.trim() || /[\x00-\x1f\x7f]/u.test(name) || !path.trim() || /[\x00-\x1f\x7f]/u.test(path)) throw contractError("INVALID_COMMAND_INPUT", "A printable name and path are required");
    if ((app.keyrings || []).some(item => item.path === path)) throw contractError("CONTROL_NOT_ACTIONABLE", "That keyring is already registered");
    app.createPrefill = { name, path };
    app.showCreateDialog = true;
    app.renderModals();
    return this.begin("create", { path });
  }

  /** Ask the window to show the add (no id) or edit (existing id) credential dialog with non-secret fields prefilled. The user types the secret. */
  async requestCompose({ id = "", label, username, url }) {
    const app = await this.admitRequest();
    this.activeUnlocked();
    let base = { id: "", label: "", secret: "", attributes: {} };
    if (id) {
      const existing = (app.secrets || []).find(item => item.id === id);
      if (!existing) throw contractError("TARGET_NOT_FOUND", "No credential with that id in the selected database");
      base = JSON.parse(JSON.stringify(existing));   // stays inside the window's own model, exactly like the Edit button
    }
    for (const value of [label, username, url]) if (value !== undefined && /[\x00-\x1f\x7f]/u.test(value)) throw contractError("INVALID_COMMAND_INPUT", "Printable text only");
    if (label !== undefined) base.label = label;
    base.attributes = { ...(base.attributes || {}) };
    if (username !== undefined) { if (username) base.attributes.username = username; else delete base.attributes.username; }
    if (url !== undefined) { if (url) base.attributes.url = url; else delete base.attributes.url; }
    app.editingSecret = base;
    app.showSecretDialog = true;
    app.renderModals();
    return this.begin("compose", { path: app.activeKeyring.path, itemId: id || null, label: text(base.label, 128) });
  }

  /**
   * Ask the window to show an approval prompt before it reveals a password on screen, copies one field to the clipboard, or opens a
   * credential's web page. The USER allows or denies; the secret is never read here, returned, or put in any state.
   */
  async requestApproval(kind, { id, field = "secret" }) {
    const app = await this.admitRequest();
    this.activeUnlocked();
    const item = (app.secrets || []).find(entry => entry.id === id);
    if (!item) throw contractError("TARGET_NOT_FOUND", "No credential with that id in the selected database");
    if (kind === "copy" && field === "username" && !(item.attributes?.username || item.attributes?.user)) throw contractError("CONTROL_NOT_ACTIONABLE", "That credential has no username");
    if (kind === "copy" && field === "secret" && !(item.hasSecret || item.secret)) throw contractError("CONTROL_NOT_ACTIONABLE", "That credential has no stored password");
    if (kind === "open-url") {
      const raw = String(item.attributes?.url || item.attributes?.website || "").trim();
      let parsed = null;
      try { parsed = raw ? new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`) : null; } catch { parsed = null; }
      if (!parsed || !["http:", "https:"].includes(parsed.protocol)) throw contractError("CONTROL_NOT_ACTIONABLE", "That credential has no http(s) web address");
    }
    app.approvalPrompt = { kind, id: item.id, field, label: text(item.label, 128), path: app.activeKeyring.path };
    app.renderModals();
    return this.begin(kind, { path: app.activeKeyring.path, itemId: item.id, field: kind === "copy" ? field : null });
  }

  markPerformed(kind) { if (this.request?.kind === kind) this.request.performed = true; }

  /** What the open prompt is, read from the rendered window (separate from whether the operation completed). */
  renderedPrompt() {
    const app = this.app;
    const modal = app.modalContainer?.querySelector?.bind(app.modalContainer);
    return {
      unlock: Boolean(app.mainEl?.querySelector?.(".unlock-passphrase")),
      create: Boolean(modal?.(".db-passphrase")),
      reveal: Boolean(modal?.(".osa-wallet-approval")),
      copy: Boolean(modal?.(".osa-wallet-approval")),
      "open-url": Boolean(modal?.(".osa-wallet-approval")),
      compose: Boolean(modal?.(".sec-secret"))
    };
  }

  /** Called by the window's own handlers. A failed attempt keeps waiting; completion is confirmed independently in requestState(). */
  noteAttempt(kind, message) {
    const request = this.request;
    if (!request || request.kind !== kind || request.status !== "awaiting-human") return;
    request.attempts += 1;
    request.message = text(message, 160);
    this.notify();
  }

  /**
   * Called by the window's own handlers. Success is only a claim: it moves the request to "confirming" and the owning keyring service is
   * asked independently (settled()); cancel/failure are final immediately.
   */
  finishRequest(kind, status, message = "") {
    const request = this.request;
    if (!request || request.kind !== kind || request.status !== "awaiting-human") return;
    request.message = text(message, 160);
    request.finishedAt = Date.now();
    if (status === "completed") {
      request.status = "confirming";
      this.confirming = this.confirmCompletion(request);
    } else request.status = status;
    this.notify();
  }

  async confirmCompletion(request) {
    let confirmed = false;
    try {
      if (request.kind === "unlock" || request.kind === "create") confirmed = ((await this.app.rpc("KeyringRpc.getDatabases")) || []).some(item => item.path === request.path && item.locked === false);
      else if (request.kind === "reveal") confirmed = request.performed === true && this.app.revealedSecrets?.has(request.itemId) === true;
      else if (request.kind === "copy" || request.kind === "open-url") confirmed = request.performed === true;
      else {
        const response = await this.app.rpc("KeyringRpc.getSecrets", { path: request.path });
        const item = (response?.items || []).find(entry => request.itemId ? entry.id === request.itemId : entry.label === request.label);
        confirmed = response?.success === true && Boolean(item) && Boolean(item.hasSecret || item.secret);
      }
    } catch { confirmed = false; }
    if (this.request !== request) return;
    request.confirmed = confirmed;
    request.status = confirmed ? "completed" : "failed";
    if (!confirmed) request.message = "The keyring service did not confirm the operation";
    this.notify();
  }

  /** Resolves when the pending service confirmation (if any) has finished. */
  async settled() { await this.confirming; }

  /** Synchronous request outcome: awaiting-human | confirming | completed | cancelled | failed | timed-out. "completed" only after the service confirms. */
  requestSnapshot() {
    const request = this.request;
    if (!request) return { request: null };
    if (request.status === "awaiting-human" && Date.now() - request.openedAt > REQUEST_TIMEOUT_MS) {
      request.status = "timed-out";
      request.message = "The user did not respond in time; the prompt was closed";
      if (this.alive) this.app.dismissHumanPrompt?.();
    }
    const { kind, status, path, itemId, message, attempts } = request;
    return { request: { kind, status, path: text(path, 512), itemId: itemId || null, attempts, message, confirmed: request.confirmed === true, promptOpen: status === "awaiting-human" && this.alive && this.renderedPrompt()[kind] === true } };
  }

  requireConfirm(confirm) {
    if (confirm !== true) throw contractError("CONTROL_NOT_ACTIONABLE", "This deletes user data: pass confirm:true after the user approves");
  }

  async deleteCredential({ id, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const active = this.activeUnlocked();
    if (!(app.secrets || []).some(item => item.id === id)) throw contractError("TARGET_NOT_FOUND", "No credential with that id in the selected database");
    await app.rpc("KeyringRpc.deleteSecret", { path: active.path, itemId: id });
    await app.loadActiveSecrets();
    this.notify();
    return { path: active.path, id };
  }

  /** Register an existing keyring file by path (no passphrase involved). The service decides whether the file is a keyring. */
  async addDatabase({ name, path, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    if (!name.trim() || /[\x00-\x1f\x7f]/u.test(name) || /[\x00-\x1f\x7f]/u.test(path)) throw contractError("INVALID_COMMAND_INPUT", "A printable name and path are required");
    if ((app.keyrings || []).some(item => item.path === path)) throw contractError("CONTROL_NOT_ACTIONABLE", "That keyring is already registered");
    const result = await app.rpc("KeyringRpc.addDatabase", { name, path });
    if (result?.success !== true) throw contractError("CONTROL_NOT_ACTIONABLE", text(result?.error || "The keyring could not be added", 200));
    await app.loadDatabases();
    this.notify();
    return { path };
  }

  async removeDatabase({ path, confirm }) {
    const app = this.live();
    this.requireConfirm(confirm);
    const target = this.database(path);
    if (target.isDefault) throw contractError("CONTROL_NOT_ACTIONABLE", "The default keyring cannot be removed");
    await app.rpc("KeyringRpc.removeDatabase", { path: target.path });
    await app.loadDatabases();
    this.notify();
    return { path: target.path };
  }
}
