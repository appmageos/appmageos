import { contractError } from "@appmage/app-sdk";

const SELF = "org.appmage.OpenWith";
const APP_LIMIT = 200;
const text = (value, max) => String(value ?? "").slice(0, max);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Open With domain: the ONE place the chooser's operations are validated and executed. The window's buttons, checkbox and the agent
 * contract call these methods through the shared command executor.
 *
 * Submit is a real, verified operation: it persists the default association (when asked), launches the application, and confirms
 * both against independent reads (the association store and the window/process lists). It never reports success on dispatch alone.
 * The chooser closes itself only AFTER a successful submit, deferred so the command's verification can still run in this window.
 */
export class OpenWithModel {
  constructor(initial = {}) {
    this.filePath = text(initial.filePath, 4096);
    this.mimeType = String(initial.mimeType || "");
    this.recommendedApps = Array.isArray(initial.recommendedApps) ? [...initial.recommendedApps] : [];
    this.allApps = Array.isArray(initial.allApps) ? [...initial.allApps] : [];
    this.defaultAppId = initial.defaultAppId || null;
    this.suggestedApp = initial.suggestedApp || null;
    this.selectedAppId = initial.selectedAppId || this.defaultAppId || (this.recommendedApps[0]?.id) || (this.allApps[0]?.id) || null;
    this.alwaysUse = Boolean(initial.alwaysUse);
    this.showOtherApps = Boolean(initial.showOtherApps);
    this.delegate = initial.delegate || null;
    // backend: { rpc(method, params), closeSoon(ms), rendered() } -- injected by the window; absent in pure-domain tests.
    this.backend = initial.backend || null;
    this.waitMs = Number.isFinite(initial.waitMs) ? initial.waitMs : 6000;
    this.listeners = new Set();
    this.submitting = false;
    this.error = null;
    this.destroyed = false;
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(eventType) {
    const state = this.getState();
    for (const listener of [...this.listeners]) {
      try { listener({ type: eventType, state }); } catch { /* observer failure must not corrupt domain state */ }
    }
  }

  setAssociations({ mimeType = "", apps = [], defaultAppId = null, otherApps = null, suggestedApp = null } = {}) {
    this.mimeType = String(mimeType || "");
    this.recommendedApps = Array.isArray(apps) ? [...apps] : [];
    this.defaultAppId = defaultAppId || null;
    this.suggestedApp = suggestedApp || null;
    // The registry's own list of apps that take a file but don't declare this type (never App Center or Settings).
    if (Array.isArray(otherApps)) this.allApps = [...otherApps];
    if (!this.selectedAppId) this.selectedAppId = this.defaultAppId || (this.recommendedApps[0]?.id) || null;
    this.notify("associations");
    this.delegate?.onStateChange?.();
  }

  setAllApps(apps = []) {
    this.allApps = Array.isArray(apps) ? [...apps] : [];
    if (!this.selectedAppId && !this.recommendedApps.length) this.selectedAppId = this.allApps.find(app => app.id !== SELF)?.id || null;
    this.notify("apps");
    this.delegate?.onStateChange?.();
  }

  /** Every application the chooser may offer; the chooser itself is never a target. */
  selectableApps() {
    return [...this.recommendedApps, ...this.allApps].filter(app => app?.id && app.id !== SELF);
  }

  selectApp(appId) {
    if (!appId || typeof appId !== "string") throw contractError("INVALID_COMMAND_INPUT", "Application ID must be a non-empty string");
    const cleanId = appId.trim();
    if (cleanId === SELF) throw contractError("INVALID_COMMAND_INPUT", "The chooser cannot open a file with itself");
    if (!this.selectableApps().some(app => app.id === cleanId)) throw contractError("TARGET_NOT_FOUND", `Application not registered: ${text(cleanId, 128)}`);
    this.selectedAppId = cleanId;
    this.error = null;
    // "Always use" is offered only for an app that opens this type, so a remembered choice always works.
    if (this.alwaysUse && !this.canRemember(cleanId)) this.alwaysUse = false;
    this.notify("selection");
    this.delegate?.onSelectApp?.(cleanId);
    return { selectedAppId: this.selectedAppId };
  }

  toggleOtherApps(visible) {
    this.showOtherApps = typeof visible === "boolean" ? visible : !this.showOtherApps;
    this.notify("other-apps");
    this.delegate?.onToggleOtherApps?.(this.showOtherApps);
    return { showOtherApps: this.showOtherApps };
  }

  /** Whether "Always use" can be saved for an app: it opens this file type (directly or through a parent type). */
  canRemember(appId = this.selectedAppId) {
    return Boolean(appId && this.mimeType && this.recommendedApps.some(app => app.id === appId));
  }

  setAlwaysUse(enabled) {
    if (typeof enabled !== "boolean") throw contractError("INVALID_COMMAND_INPUT", "alwaysUse must be a boolean");
    if (enabled && this.selectedAppId && !this.canRemember()) throw contractError("CONTROL_NOT_ACTIONABLE", "Only an app that opens this file type can be remembered for it");
    this.alwaysUse = enabled;
    this.notify("always-use");
    this.delegate?.onAlwaysUseChange?.(this.alwaysUse);
    return { alwaysUse: this.alwaysUse };
  }

  rpc(method, params) {
    if (!this.backend?.rpc) throw contractError("TARGET_NOT_READY", "The chooser is not connected to the application registry");
    return this.backend.rpc(method, params);
  }

  async windowsFor(appId) {
    const windows = await this.rpc("DesktopWindowRpc.listWindows").catch(() => null);
    const running = await this.rpc("DesktopAppRegistryRpc.listRunningApps").catch(() => null);
    return {
      windowIds: Array.isArray(windows) ? windows.filter(item => item.appId === appId).map(item => String(item.id)) : [],
      nativeRunning: Array.isArray(running) && running.some(item => item.id === appId && item.running)
    };
  }

  async readDefault() {
    const associations = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: this.filePath });
    return { mimeType: String(associations?.mimeType || ""), defaultAppId: associations?.defaultAppId || null };
  }

  async submit() {
    if (this.destroyed) throw contractError("STALE_TARGET", "The chooser was closed");
    if (this.submitting) throw contractError("CONTROL_NOT_ACTIONABLE", "A previous submit is still running");
    if (!this.selectedAppId) throw contractError("CONTROL_NOT_ACTIONABLE", "No application selected");
    if (!this.filePath) throw contractError("CONTROL_NOT_ACTIONABLE", "No target file path specified");
    if (!this.selectableApps().some(app => app.id === this.selectedAppId)) throw contractError("TARGET_NOT_FOUND", "The selected application is no longer registered");
    const appId = this.selectedAppId;
    const alwaysUse = this.alwaysUse;
    if (alwaysUse && !this.mimeType) throw contractError("CONTROL_NOT_ACTIONABLE", "The file type is unknown, so no default can be set");
    // Refused before anything opens: the file must not open while the choice silently fails to be remembered
    // (2026-12-17: the app opened, the save was refused, and the chooser stayed on screen with no message).
    if (alwaysUse && !this.canRemember(appId)) {
      this.error = { code: "CONTROL_NOT_ACTIONABLE", launched: false };
      this.notify("submit-refused");
      this.delegate?.onStateChange?.();
      throw contractError("CONTROL_NOT_ACTIONABLE", "Only an app that opens this file type can be remembered for it");
    }
    this.submitting = true;
    this.error = null;
    this.notify("submitting");
    try {
      const before = await this.windowsFor(appId);
      const launched = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: appId, filePath: this.filePath });
      if (launched && launched.success === false) throw contractError("LAUNCH_FAILED", text(launched.error || "The application did not start", 200));
      const observed = await this.observeLaunch(appId, before);
      if (!observed.observed) throw contractError("LAUNCH_NOT_OBSERVED", "The application was started but no window or process for it appeared");
      // The default is changed only after the application is known to have opened, so a failed launch never alters a user default.
      let association = null;
      if (alwaysUse) {
        try {
          await this.rpc("DesktopAppRegistryRpc.setFileAssociation", { mimeType: this.mimeType, appId });
          association = { mimeType: this.mimeType, defaultAppId: (await this.readDefault()).defaultAppId };
          if (association.defaultAppId !== appId) throw contractError("ASSOCIATION_VERIFY_FAILED", "The default application was not persisted");
        } catch (error) {
          throw Object.assign(error, { launched: true });
        }
      }
      this.notify("submit");
      return { submitted: true, appId, filePath: this.filePath, alwaysUse, association, launch: observed };
    } catch (error) {
      // Shown in the chooser: a failure is never just a window that stays open.
      this.error = { code: String(error?.code || "SUBMIT_FAILED").slice(0, 64), launched: Boolean(error?.launched) };
      throw error;
    } finally {
      this.submitting = false;
      this.notify("submitted");
      this.delegate?.onStateChange?.();
    }
  }

  /** The app in App Center for this file; the registry names one only while no app here opens it. */
  offeredApp() { return this.suggestedApp; }

  /** Shows the offered app in App Center, where its size and Install are. When it is here by now, the chooser shows it instead. */
  async getSuggestedApp() {
    if (!this.offeredApp()) throw contractError("CONTROL_NOT_ACTIONABLE", "No app is offered for this file");
    this.error = null;
    try { return await this.showSuggestedApp(); }
    catch (error) {
      // Shown in the chooser, like a failed submit: the button never just does nothing.
      this.error = { code: "APP_CENTER_NOT_SHOWN", launched: false };
      this.notify("app-center-not-shown");
      this.delegate?.onStateChange?.();
      throw error;
    }
  }

  async showSuggestedApp() {
    const now = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: this.filePath });
    if (now?.apps?.length) { this.setAssociations(now); return { installed: true, appId: this.selectedAppId }; }
    const { id, name, tab } = this.offeredApp();
    const launched = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.AppCenter", tab });
    if (launched?.success === false) throw contractError("LAUNCH_FAILED", text(launched.error || "App Center did not open", 200));
    this.backend?.closeSoon?.(300);
    return { installed: false, shownInAppCenter: id, name };
  }

  async observeLaunch(appId, before) {
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      const now = await this.windowsFor(appId);
      const created = now.windowIds.filter(id => !before.windowIds.includes(id));
      if (created.length > 0) return { observed: true, windowIds: created.slice(0, 5), reusedExisting: false, native: false };
      if (now.nativeRunning && !before.nativeRunning) return { observed: true, windowIds: [], reusedExisting: false, native: true };
      if (Date.now() >= deadline) {
        // A shared application may legitimately reuse its single existing window; report it as weaker evidence, never as a new window.
        if (now.windowIds.length > 0 || now.nativeRunning) return { observed: true, windowIds: now.windowIds.slice(0, 5), reusedExisting: true, native: now.nativeRunning };
        return { observed: false, windowIds: [], reusedExisting: false, native: false };
      }
      await sleep(200);
    }
  }

  /** Independent re-read after submit: the association store and the launched application, not the values submit returned. */
  /** Called by the command's verifier once it has passed: the window must outlive verification, and a failed verification leaves it open. */
  closeAfterVerified(delayMs = 600) { if (!this.destroyed) this.backend?.closeSoon?.(delayMs); }
  async verifySubmit(result) {
    const association = result.alwaysUse ? (await this.readDefault()).defaultAppId === result.appId : true;
    const now = await this.windowsFor(result.appId);
    const launched = now.windowIds.length > 0 || now.nativeRunning;
    return { passed: association && launched, association, launched, reusedExisting: result.launch.reusedExisting };
  }

  cancel() {
    if (this.destroyed) throw contractError("STALE_TARGET", "The chooser was closed");
    this.backend?.closeSoon?.(300);
    this.notify("cancel");
    return { cancelled: true };
  }

  getOtherApps() {
    return this.allApps.filter(app => !this.recommendedApps.some(r => r.id === app.id) && app.id !== SELF);
  }

  /** What the window actually shows, read from the rendered DOM when the window provides it. */
  rendered() { return this.backend?.rendered?.() ?? null; }

  getState() {
    return {
      filePath: text(this.filePath, 4096),
      mimeType: text(this.mimeType, 255),
      selectedAppId: this.selectedAppId ? text(this.selectedAppId, 255) : null,
      defaultAppId: this.defaultAppId ? text(this.defaultAppId, 255) : null,
      alwaysUse: this.alwaysUse,
      showOtherApps: this.showOtherApps,
      recommendedAppCount: this.recommendedApps.length,
      otherAppCount: this.getOtherApps().length,
      submitting: this.submitting,
      canRemember: this.canRemember(),
      suggestedApp: this.offeredApp() ? { id: this.offeredApp().id, name: this.offeredApp().name, provider: this.offeredApp().provider } : null,
      error: this.error ? { ...this.error } : null,
      canSubmit: Boolean(this.selectedAppId && this.filePath) && !this.submitting
    };
  }

  getApps() {
    const brief = list => list.slice(0, APP_LIMIT).map(app => ({ id: text(app.id, 255), name: text(app.name, 128) }));
    return {
      recommended: brief(this.recommendedApps),
      other: brief(this.getOtherApps()),
      truncated: this.recommendedApps.length > APP_LIMIT || this.getOtherApps().length > APP_LIMIT,
      selectedAppId: this.selectedAppId ? text(this.selectedAppId, 255) : null,
      defaultAppId: this.defaultAppId ? text(this.defaultAppId, 255) : null
    };
  }

  destroy() {
    this.destroyed = true;
    this.listeners.clear();
  }
}
