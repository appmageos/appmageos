// The session side of installed apps' sandboxed backends.
//
// Owns the AppBackendHost (app-runtime/AppBackendHost.js) and answers what a backend asks over
// its socket, each under the app's own permissions (PermissionGate):
//   os.call          any OS RPC, through the normal router as the app's identity (trust and app
//                    id set), so the same gate and schemas apply as for its front end;
//   notify           a notification as the app (permission "notifications");
//   net.fetch        a request to a site the app names and the person allowed;
//   secrets.*        the app's own keyring scope (AppSecrets), nothing else of the keyring;
//   session.busy/release  a session-end activity owned by the backend; released
//                    when the backend stops.
// It forwards settings events (appearance, locale, accessibility) to running backends that
// subscribed and may read that settings group (settings.read:<group>),
// and cleans up on uninstall: units, socket, keyring scope, grants, activities, catalogue entries.
// A state-changing command moves the app's data version on (AppDataChanges.js), so its open
// windows reload whoever ran it (the Assistant, another window), and "app-data-changed" is emitted.
import os from "node:os";
import path from "node:path";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { AppBackendHost } from "../app-runtime/AppBackendHost.js";
import { AppDataChanges } from "../app-runtime/AppDataChanges.js";
import { AppSecrets } from "../app-runtime/AppSecrets.js";
import { brokerFetch, declaredHosts, normalizeHost } from "../app-runtime/NetworkScope.js";
import { defaultDataHome, invalidate, onChange, resolveInstalledApp } from "../app-runtime/InstalledApps.js";
import { BACKEND_CALL, permissionGate } from "../permissions/PermissionGate.js";

const EVENT_GROUPS = Object.freeze({ appearance: "appearance", locale: "locale", accessibility: "accessibility" });
const problem = (code, message) => Object.assign(new Error(message), { code });

export default class AppBackendService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.dataHome = config.dataHome || defaultDataHome();
    this.secrets = new AppSecrets({ keyring: () => this.appServer.getService("KeyringService") });
    this.host = new AppBackendHost({
      resolveApp: (id) => this.resolveApp(id),
      onRequest: (app, op, args, ctx) => this.answer(app, op, args, ctx),
      runtimeDir: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`,
      stateDir: path.join(this.dataHome, "appmage", "app-runtime"),
      onBackendClosed: (app) => this.backendClosed(app),
      onBackendStopped: (id) => this.gate.backendStopped(id),
      log: this.log,
      ...(config.host || {}),
    });
    this.changes = config.changes || new AppDataChanges();
    this.gate = config.gate || permissionGate;
    this.netOptions = config.net || null; // tests: { fetchImpl, lookup }
    // While the person is asked about an app, its running commands don't time out.
    this._stopQuestions = this.gate.watchQuestions((appId, open) => this.host.question(appId, open));
  }

  async initialize() {
    this._stopWatching = onChange((change) => {
      if (change.action === "removed" && change.id && !change.cleaned) this.appRemoved(change.id, { keepData: change.keepData !== false, notified: true }).catch(() => {});
    });
    const io = this.appServer.io;
    io?.on?.("SETTINGS_CHANGED", ({ name, settings } = {}) => {
      const topic = EVENT_GROUPS[name];
      if (!topic) return;
      this.host.broadcast(topic, settings, (app) => this.holdsSetting(app, name));
    });
  }

  /** Whether the person allowed this app to read a settings group (asked by its own calls, never by an event). */
  holdsSetting(app, group) {
    return this.gate.decide(this.identityOf(app), { metadata: { permission: "settings.read" } }, { name: group }).ok;
  }

  /** The app as the caller of what its backend asks for. */
  identityOf(app) {
    return { userId: `unix:${process.getuid?.()}`, appId: app.id, trust: app.trust, permissions: [], osUser: this.osUser(), user: this.osUser(), [BACKEND_CALL]: true };
  }

  async resolveApp(id) {
    const creation = await this.appServer.getService("CreationService").catch(() => null);
    const mounts = creation?.packages?.().mounts?.() || null;
    return resolveInstalledApp(this.dataHome, id, { mounts, granted: (appId) => this.gate.grantedOf(appId) });
  }

  /** Runs a windowless command; the caller's identity decides who may (AppBackendRpc). */
  async runCommand({ appId, command, input, caller, signal }) {
    const { result, timing, risk } = await this.host.call(appId, command, input, { caller, signal });
    if (risk && risk !== "read") this.dataChanged(appId, { command });
    return { result, timing, dataVersion: this.changes.version(appId) };
  }

  /** The app's data changed: wake its open windows (waitForChanges) and tell system surfaces. */
  dataChanged(appId, { command = null } = {}) {
    const version = this.changes.changed(appId);
    try { this.appServer.io?.emit?.("app-data-changed", { appId, version, command }); } catch { /* no socket layer */ }
    return version;
  }

  /** Waits (bounded) until the app's data version is newer than `since`; see AppDataChanges. */
  waitForChanges({ appId, since, timeoutMs, signal }) {
    return this.changes.wait(appId, since, { timeoutMs, signal });
  }

  status() {
    return this.host.status();
  }

  stop(appId) {
    return this.host.stop(appId);
  }

  async answer(app, op, args, ctx) {
    const identity = this.identityOf(app);
    if (op === "os.call") {
      const method = String(args.method || "");
      if (!/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/u.test(method)) throw problem("INVALID_METHOD", "os.call: a method such as NotificationRpc.notify.");
      if (!this.appServer.invokeRpcAs) throw problem("OS_CALL_UNAVAILABLE", "OS calls from app backends are not available in this session.");
      return this.appServer.invokeRpcAs(identity, method, args.params && typeof args.params === "object" ? args.params : {});
    }
    if (op === "notify") {
      await this.gate.load();
      if (!this.gate.grantedOf(app.id).includes("notifications")) throw problem("PERMISSION_DENIED", "Notifications need the \"notifications\" permission.");
      const title = String(args.title || "").slice(0, 120);
      if (!title) throw problem("INVALID_COMMAND_INPUT", "notify: a title.");
      const notifications = await this.appServer.getService("OSNotificationService");
      await notifications.addAppNotification({ id: app.id, name: app.manifest.name, icon: app.manifest.icon }, { title, text: args.body || "" });
      return { shown: true };
    }
    if (op === "net.fetch") return this.fetchFor(app, args);
    if (op === "secrets.get") return this.secrets.get(app.id, args.name);
    if (op === "secrets.set") return this.secrets.set(app.id, args.name, args.value);
    if (op === "secrets.delete") return this.secrets.delete(app.id, args.name);
    if (op === "secrets.list") return this.secrets.list(app.id);
    if (op === "session.busy" || op === "session.release") {
      const sessionEnd = await this.appServer.getService("SessionEndService");
      const owner = `app-backend:${app.id}`;
      if (op === "session.release") {
        const id = String(args.id || "");
        if (!id.startsWith(`app:${app.id}:`)) throw problem("FORBIDDEN", "Not this app's activity.");
        sessionEnd.release(id, { owner });
        ctx.trackBusy(id, false);
        return { released: id };
      }
      const label = String(args.label || "").slice(0, 160);
      if (!label) throw problem("INVALID_COMMAND_INPUT", "session.busy: a label saying what is busy.");
      const kind = ["resumes", "interrupts", "unsaved"].includes(args.kind) ? args.kind : "interrupts";
      const id = `app:${app.id}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const registered = sessionEnd.register({ id, app: app.id, label: `${app.manifest.name || app.id}: ${label}`, kind,
        ...(["resume", "save", "lost"].includes(args.policy) ? { policy: args.policy } : {}),
        ...(Number.isInteger(args.ttlMs) ? { ttlMs: Math.min(Math.max(args.ttlMs, 1000), 24 * 3600 * 1000) } : {}) }, { owner });
      ctx.trackBusy(registered.id || id, true);
      return { id: registered.id || id };
    }
    throw problem("UNKNOWN_OP", `Unknown request "${op}".`);
  }

  /**
   * Fetches for a backend, which has no network of its own (NetworkScope.js): only a site its
   * manifest names and the person allowed, looked up now, never from when the backend started.
   */
  async fetchFor(app, args) {
    const name = app.manifest?.name || app.id;
    if (!declaredHosts(app).length) throw problem("PERMISSION_DENIED", `"${name}" names no site in its permissions (network:<site>).`);
    let host = null;
    try { host = normalizeHost(new URL(String(args.url || "")).hostname); } catch { /* not an address */ }
    if (!host || !declaredHosts(app).includes(host)) throw problem("NETWORK_NOT_ALLOWED", `"${name}" may reach only the sites its permissions name: ${declaredHosts(app).join(", ")}.`);
    const { ok, sites } = await this.gate.authorizeSite(app.id, host);
    if (!ok) throw problem("PERMISSION_DENIED", `${host} is not allowed for "${name}". The person can allow it in Settings, Apps.`);
    return brokerFetch({ ...app, grants: sites.map((site) => `network:${site}`) }, args, { log: this.log, ...(this.netOptions || {}) });
  }

  osUser() {
    const info = os.userInfo();
    return { userId: `unix:${info.uid}`, username: info.username, uid: info.uid, gid: info.gid, home: info.homedir, roles: ["os:user"] };
  }

  async backendClosed(app) {
    const sessionEnd = await this.appServer.getService("SessionEndService").catch(() => null);
    try { sessionEnd?.releaseOwner?.(`app-backend:${app.id}`); } catch { /* none registered */ }
    const creation = await this.appServer.getService("CreationService").catch(() => null);
    try { creation?.releaseAppRoot?.({ id: app.id, version: Number.parseInt(app.version, 10) }); } catch { /* not mounted */ }
  }

  /**
   * Uninstall (§11.2 security 12): stop and remove the backend's units and socket, end its
   * session activities, drop its grants and catalogue entries, and clear its keyring scope unless
   * the person kept the app's data. Every step runs; failures are reported, not hidden.
   */
  async appRemoved(appId, { keepData = true, notified = false } = {}) {
    const steps = {};
    const step = async (name, fn) => { try { steps[name] = (await fn()) ?? true; } catch (error) { steps[name] = { failed: error.code || "FAILED", error: error.message }; } };
    await step("backend", () => this.host.remove(appId));
    this.changes.forget(appId);
    await step("sessionActivities", async () => (await this.appServer.getService("SessionEndService")).releaseOwner(`app-backend:${appId}`));
    await step("grants", () => this.gate.remove(appId));
    if (!keepData) await step("secrets", () => this.secrets.clear(appId));
    if (!notified) invalidate({ action: "removed", id: appId, keepData, cleaned: true });
    return steps;
  }

  async destroy() {
    this._stopWatching?.();
    this._stopQuestions?.();
  }
}
