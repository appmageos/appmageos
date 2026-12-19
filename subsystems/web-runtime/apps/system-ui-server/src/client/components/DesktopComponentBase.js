import { ComponentBase } from "../core/ComponentBase.js";
import { runWithProgress } from "../core/ProgressAction.js";
import { ConnectivityStore, isOffline } from "../core/Connectivity.js";

// One authorization attempt per application surface. All Settings panels and
// App Center actions already converge here, so repeated clicks join the same
// promise instead of opening parallel password prompts.
const elevationFlights = new Map();

export class DesktopComponentBase extends ComponentBase {
  constructor(config = {}) {
    const appClient = (config && (config.events || config.rpcClient || config.tx))
      ? config
      : (config?.appClient || (typeof window !== "undefined" ? (window.appClient || window.__AB_SESSION__?.appClient) : null));
    const resolvedConfig = (config && (config.events || config.rpcClient || config.tx))
      ? { appClient }
      : { ...config, appClient };
    super(resolvedConfig);
    this.appClient = appClient;
    this.setupLanguageListener();
  }

  get socket() {
    return this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null) || null;
  }

  el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  t(key, replacements = null) {
    if (this.appClient?.tx?.t) {
      return this.appClient.tx.t(key, replacements);
    }
    if (window.desktopApp?.translationManager?.t) {
      return window.desktopApp.translationManager.t(key, replacements);
    }
    if (window.translationManager?.t) {
      return window.translationManager.t(key, replacements);
    }
    if (window.__i18nDict && window.__i18nDict[key]) {
      let res = window.__i18nDict[key];
      if (replacements && typeof replacements === "object") {
        for (const [k, v] of Object.entries(replacements)) {
          res = res.replaceAll(`{${k}}`, v);
        }
      }
      return res;
    }
    return key;
  }

  escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;"
    })[char]);
  }

  button(className, label, onClick, agentDescriptor = null) {
    if (className && typeof className === "object") return super.button(className);
    if (onClick?.control && agentDescriptor) throw new Error("Supply a command control descriptor only once");
    const node = this.el("button", className);
    node.innerHTML = label;
    node.type = "button";
    if (typeof onClick === "function") node.addEventListener("click", onClick);
    else if (onClick?.commandId) this.bindCommand(node, onClick);
    if (agentDescriptor) this.registerAgentControl(node, agentDescriptor);
    return node;
  }

  applyStyles(id = null, css = null) {
    const styleId = id || `${this.constructor.name}-style`;
    const styleContent = css || this.constructor.styles;
    if (!styleContent || typeof document === "undefined" || !document.createElement) return;
    let style = typeof document.getElementById === "function" ? document.getElementById(styleId) : null;
    if (!style) {
      style = document.createElement("style");
      style.id = styleId;
      document.head?.append?.(style);
    }
    // Rewriting an unchanged stylesheet makes the engine restyle the whole page: components call this
    // on every open, so only write when the text really changed.
    if (style.textContent !== styleContent) style.textContent = styleContent;
  }

  /**
   * Renews the OS session token through the gateway (POST /api/session/refresh
   * with the current, possibly expired, token). The gateway renews it only
   * while that login is still the active one, so a page can never mint a token
   * for a session it does not already hold (audit U2). The new token
   * goes everywhere the old one was read from.
   */
  async _refreshSessionToken() {
    const current = (typeof window !== "undefined" && window.AIOS_OS_TOKEN) ||
      (typeof localStorage !== "undefined" && localStorage.getItem("appmage.osSessionToken")) || null;
    if (!current) throw new Error("No session to refresh");
    const response = await fetch("/api/session/refresh", {
      method: "POST",
      credentials: "same-origin",
      headers: { authorization: `Bearer ${current}` },
    });
    if (!response.ok) throw new Error(`Session refresh failed with HTTP ${response.status}`);
    const result = await response.json();
    if (!result?.sessionToken) throw new Error("Session refresh failed: no token returned");
    window.AIOS_OS_TOKEN = result.sessionToken;
    if (typeof localStorage !== "undefined") localStorage.setItem("appmage.osSessionToken", result.sessionToken);
    this.appClient.setSharedData?.("osSessionToken", result.sessionToken);
    this.log.info("Session refreshed");
    return result.sessionToken;
  }

  async rpc(method, params = {}, { retry = true, elevationToken = null } = {}) {
    const token = (typeof window !== "undefined" && window.AIOS_OS_TOKEN) || (typeof localStorage !== "undefined" && localStorage.getItem("appmage.osSessionToken")) || null;
    const scopedElevationToken = elevationToken || this.elevationToken || null;
    const context = {
      ...(token ? { osSessionToken: token } : {}),
      ...(scopedElevationToken ? { elevationToken: scopedElevationToken } : {}),
    };

    try {
      return await this.appClient.rpcClient.call(method, params, context);
    } catch (err) {
      // Detect session invalidation: RoleCheck middleware error with public role
      const isAuthError = err?.name === "RoleCheck" || err?.type === "middleware" && err?.name === "RoleCheck";
      if (isAuthError && retry) {
        if (token) {
          this.log.warn("Session rejected, refreshing…");
          try {
            await this._refreshSessionToken();
            // Retry once with the new token — retry=false prevents infinite loops
            return await this.rpc(method, params, { retry: false, elevationToken: scopedElevationToken });
          } catch (refreshErr) {
            this.log.error("Session refresh failed:", refreshErr);
          }
        }
      }
      throw err;
    }
  }

  /** options.reason replaces the default purpose line, e.g. the exact command. */
  async requestElevationForApp(app, scopes = ["app.launch.elevated"], options = {}) {
    const appId = app?.id || "unknown";
    const scopeKey = [...new Set(scopes.map(String))].sort().join("\0");
    const active = elevationFlights.get(appId);
    if (active?.scopeKey === scopeKey) return active.promise;
    // A different privilege request must not inherit the first request's
    // narrower token. Serialize it after the current prompt instead.
    if (active) {
      try { await active.promise; } catch {}
      return this.requestElevationForApp(app, scopes, options);
    }
    const flight = this._requestElevationForApp(app, scopes, options);
    elevationFlights.set(appId, { scopeKey, promise:flight });
    try { return await flight; }
    finally { if (elevationFlights.get(appId)?.promise === flight) elevationFlights.delete(appId); }
  }

  async _requestElevationForApp(app, scopes = ["app.launch.elevated"], options = {}) {
    const appId = app?.id || "unknown";
    const reason = typeof options.reason === "string" && options.reason.trim()
      ? options.reason.trim().slice(0, 600)
      : `Run ${app?.name || appId} with administrator privileges`;
    window.__appmageAcquireModalBlocker?.("Preparing administrator authorization…");
    try {
      let response = await this.rpc("OSElevationRpc.requestElevation", { appId, scopes, reason });

      if (response?.requiresPassword) {
        const who = response.user?.username || this.t("this account");
        // While trying AppMageOS the server sends the live account's password to state here.
        const elevationToken = await this.promptDialog(
            response.livePassword
              ? this.t("Enter the administrator password for {user}. While you try AppMageOS, the password is {password}.", { user: who, password: response.livePassword })
              : this.t("Enter the administrator password for {user}.", { user: who }),
            {
              title: this.t("Administrator Privileges"),
              placeholder: this.t("Password"),
              password: true,
              sensitive: true,
              purpose: reason,
              appName: app?.name || appId,
              scopes,
              // Whose password this is (the dialog's metadata; dev `just instance auth-prompt` checks it).
              user: response.user?.username || "",
              validate: password => this.rpc("OSElevationRpc.requestElevation", { appId, scopes, reason, password })
            }
          );
        if (!elevationToken) return null;
        return elevationToken;
      }

      if (!response?.granted || !response.elevationToken) {
        // The server's reason is for the log; the person reads a translated sentence with the next step.
        const message = response?.reason || "Administrator authorization was not granted.";
        this.log.warn("elevation.refused", { appId, reason: message });
        const words = /not an administrator/i.test(message)
          ? this.t("Your account can't make this change. Ask an administrator of this computer to sign in and do it.")
          : this.t("Administrator approval couldn't be asked for. Try again.");
        await this.alertDialog(words, { title: this.t("Administrator approval needed"), severity:"error", icon:"error", labels: { primary: this.t("Close") } });
        throw new Error(message);
      }
      return response.elevationToken;
    } finally {
      window.__appmageReleaseModalBlocker?.();
    }
  }

  /** One caller contract for all non-resource dialogs. Passwords are
   * automatically kept on the native, non-automatable trusted surface. */
  async showDialog(type, message, options = {}) {
    const dialog = window.AppMageDialog;
    if (!dialog?.request) throw new Error("The AppMageOS dialog service is unavailable.");
    const fallbackTitle = this.config?.title || this.config?.name || this.constructor?.displayName || "AppMageOS";
    // `confirmLabel`/`cancelLabel` name the buttons by their action; the dialog reads `labels`
    // (without them a confirmation would say Yes, never what it does).
    const { confirmLabel, cancelLabel, ...rest } = options;
    const labels = rest.labels || (confirmLabel || cancelLabel ? { primary: confirmLabel || undefined, secondary: cancelLabel || this.t("Cancel") } : undefined);
    return dialog.request({ type, title:options.title || fallbackTitle, message:this.t(message), ...rest, ...(labels ? { labels } : {}) });
  }

  /** A download that may fill the memory a live session runs in. CALL(spaceConfirmed)
   * starts it; when the server answers LIVE_SPACE_TIGHT (availability.js assertLiveSpace) the person
   * is asked, in the server's words, and CALL runs again with true only if they said Download anyway.
   * Returns null when they chose not to. LIVE_SPACE_TOO_LARGE and other errors are rethrown. */
  async withLiveSpaceConfirm(call) {
    try { return await call(false); }
    catch (error) {
      if (error?.code !== "LIVE_SPACE_TIGHT") throw error;
      const go = await this.confirmDialog(error.message, { title: this.t("Little memory left"), confirmLabel: this.t("Download anyway") });
      return go ? call(true) : null;
    }
  }

  alertDialog(message, options = {}) { return this.showDialog("alert", message, options); }
  confirmDialog(message, options = {}) { return this.showDialog("confirm", message, options).then(Boolean); }
  promptDialog(message, options = {}) { return this.showDialog(options.password ? "prompt-password" : "prompt", message, options); }
  choiceDialog(message, options = {}) { return this.showDialog("choice", message, options); }
  /** A question with two real answers: "primary", "secondary" (its own answer, not Cancel), or
   *  "dismissed" (Escape, close, timeout), which callers treat as not answered. confirmDialog
   *  folds the secondary button and a dismissal together; this keeps them apart. */
  askDialog(message, options = {}) {
    return this.showDialog("confirm", message, { ...options, secondaryAnswers: true })
      .then(value => (value === true ? "primary" : value === false ? "secondary" : "dismissed"));
  }
  destructiveDialog(message, options = {}) {
    return this.showDialog(options.confirmText ? "type-to-confirm" : "destructive", message, { isDestructive:true, ...options }).then(Boolean);
  }

  /** A destructive confirmation with one checkbox, off at first (`option: {label, primary}`;
   *  `primary` is the confirm button's text while it is on). Answers null when not confirmed, or
   *  {option: boolean}. Only a click on the checkbox gives true: a dialog that could not show it
   *  (the native fallback) answers false. */
  destructiveOptionDialog(message, options = {}) {
    return this.showDialog("destructive", message, { isDestructive: true, ...options })
      .then(value => (value ? { option: value.option === true } : null));
  }

  /** A confirmed long action with visible progress (core/ProgressAction.js): the control is
   * disabled at once, shows a spinner and the translated step after ~150 ms, steps are announced to
   * screen readers, and a failure comes back as { ok:false, error } for the caller to show. */
  runWithProgress(button, label, fn, options = {}) {
    return runWithProgress(button, this.t(label), (step) => fn((text) => step(this.t(text))), { log: this.log, failedText: this.t("That did not work."), ...options });
  }

  /** Whether this machine can reach the internet: the one connectivity signal.
   * Resolves to { state, reason, captivePortalUrl, clockSuspect, since, generation }; never throws. */
  connectivity() {
    return this._connectivityStore().current();
  }

  /** Calls listener(state) with the current state and on every change; returns the unsubscribe
   * (also run on destroy). "unknown" is not offline: test with this.isOffline(state). */
  onConnectivity(listener) {
    const unsubscribe = this._connectivityStore().subscribe(listener);
    (this._connectivityUnsubscribes ||= new Set()).add(unsubscribe);
    return () => { unsubscribe(); this._connectivityUnsubscribes?.delete(unsubscribe); };
  }

  /** True only for "unavailable" (no internet) and "blocked" (a network sign-in page). */
  isOffline(connectivity) { return isOffline(connectivity); }

  _connectivityStore() {
    return ConnectivityStore.for(this.socket, (method, params) => this.rpc(method, params));
  }

  update(type, data) {
    // Default no-op, overridden by subclasses
  }

  setupLanguageListener() {
    if (this._languageBound) return;
    this._languageBound = true;
    this._languageChangedHandler = (e) => {
      try {
        const root = this.element || this.container || this.root || document;
        const tx = this.appClient?.tx || window.translationManager || window.desktopApp?.translationManager;
        if (tx?.applyTranslations && root) {
          tx.applyTranslations(root);
        }
        if (typeof this.onLanguageChanged === "function") {
          this.onLanguageChanged(e.detail?.language, e.detail?.dir);
        }
      } catch (err) {
        this.log.warn(`[${this.constructor?.name || 'Component'}] Error in onLanguageChanged:`, err);
      }
    };
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("languageChanged", this._languageChangedHandler);
      window.addEventListener("desktop-language-changed", this._languageChangedHandler);
    }
  }

  destroy() {
    for (const unsubscribe of this._connectivityUnsubscribes || []) unsubscribe();
    this._connectivityUnsubscribes?.clear();
    if (typeof window !== "undefined" && window.removeEventListener && this._languageChangedHandler) {
      window.removeEventListener("languageChanged", this._languageChangedHandler);
      window.removeEventListener("desktop-language-changed", this._languageChangedHandler);
    }
    super.destroy?.();
  }
}
