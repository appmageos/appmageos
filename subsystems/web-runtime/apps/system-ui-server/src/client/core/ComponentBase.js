// framework/client/core/ComponentBase.js
import { z } from "zod";
import { SimpleEventEmitter } from "./SimpleEventEmitter.js"; // Import the new class
import { ApplicationContract, contractError } from "./ApplicationContract.js";
import { hasComponentCapabilities, mountComponentCapabilities } from "./ComponentCapabilities.js";
import { html, sanitize, trust, escapeHtml, escapeAttr, sanitizeUrl, sanitizeStyle } from "./Security.js";

/**
 * A short name for a command: its label, else the first clause of its description
 * ("Undo the last adjustment, transform…" -> "Undo the last adjustment").
 */
export function commandLabel(definition = {}) {
  const label = String(definition.label || definition.title || "").trim();
  if (label) return label;
  const first = String(definition.description || "").split(/(?<=[.!?])\s/u)[0].replace(/[.!?]$/u, "").trim();
  const clause = first.length > 48 ? first.split(/,|;| \(| — | - /u)[0].trim() : first;
  return clause.length > 80 ? `${clause.slice(0, 79).replace(/\s+\S*$/u, "")}…` : clause;
}
class FallbackLogger {
  constructor() {}
  info() {}
  warn() {}
  error() {}
  debug() {}
}

const componentParents = new WeakMap();

/** One initialization boundary for layouts and imperative child composition. */
export async function initializeManagedComponent(component) {
  if (component._componentDisposed) throw contractError("CONTRACT_CLOSED", "Component is closed");
  component.initializeCapabilities?.();
  component._managedInitializing = true;
  try { await component.initialize(); }
  catch (error) { await component.destroy?.(); throw error; }
  finally { component._managedInitializing = false; }
  if (component._componentDisposed) throw contractError("CONTRACT_CLOSED", "Component closed during initialization");
  component.markCapabilitiesReady?.();
  return component;
}

export class ComponentBase {
  constructor(config) {
    this.config = {
      ...this.constructor.getDefaultConfig(),
      ...config,
    };
    this.eventGroup = this.config.eventGroup || this.config.instanceId || this.constructor.name;
    this.appClient = this.config.appClient || (typeof window !== "undefined" ? (window.appClient || window.__AB_SESSION__?.appClient) : null);
    const LoggerClass = this.appClient?.Logger || (typeof window !== "undefined" && window.Logger) || FallbackLogger;
    this._log = new LoggerClass(this.constructor.name);
    this.eventManager = new SimpleEventEmitter();
    this.z = z;
    this.isAuthInitialized = false;
    this.contextId = this.config.contextId || null;
    this._rdsHandlers = new Map();
    this._componentHotkeys = new Set();
    this._agentControlCleanups = new Map();
    this._agentControlElements = new Map();
    this._commandBindings = new Map();
  }

  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : (this.appClient?.Logger ? new this.appClient.Logger(this.constructor.name) : new FallbackLogger()));
  }

  set log(val) {
    this._log = val;
  }


  static getDefaultConfig() {
    return {}; // Default empty config, subclasses should override this
  }

  applyStyles(styleId = null, customStyles = null) { // Add styleId parameter
    const styles = customStyles || this.constructor.styles || this.styles;
    styleId = styleId || `${this.constructor.name}-style`; // Use provided ID or default

    this.styleId = styleId;

    if (styles && !document.getElementById(styleId)) {
      const styleElement = document.createElement('style');
      styleElement.id = styleId;
      styleElement.textContent = styles;
      document.head.appendChild(styleElement);
    }
  }


  emit(eventName, data) {
    this.eventManager.emit(eventName, data);
  }

  t(key, replacements = null) {
    return this.appClient.tx.t(key, replacements);
  }

  on(eventName, handler) {
    this.eventManager.on(eventName, handler);
  }

  off(eventName, handler) {
    this.eventManager.off(eventName, handler);
  }

  async initialize() {
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Component is closed");
    this.initializeCapabilities();
    this.log.info("Initializing component: " + this.constructor.name);

    const subscriptions = new Set([
      ...(this.constructor.rdsSubscriptions || []),
      ...(this.config.rdsSubscriptions || [])
    ]);

    if (subscriptions.size > 0) {
      subscriptions.forEach(dataSetName => {
        // CHANGED: Updated event names with 'rds-client:' prefix
        const specificEvents = [
          `rds-client:loaded:${dataSetName}`,
          `rds-client:created:${dataSetName}`,
          `rds-client:updated:${dataSetName}`,
          `rds-client:deleted:${dataSetName}`
        ];

        specificEvents.forEach(eventName => {
          const handler = (data) => this.onRdsUpdate(eventName, data);
          this._rdsHandlers.set(eventName, handler);
          this.appClient.events.local.on(eventName, handler);
        });
      });

      // NEW: Add a single listener for the generic 'reloaded' event
      const reloadedEventName = 'rds-client:reloaded';
      const reloadHandler = (data) => {
        // Check if the reloaded dataset is one this component subscribes to
        if (data && data.setName && subscriptions.has(data.setName)) {
          this.log.debug(`Component received relevant reload event for dataset: '${data.setName}'`);
          this.onRdsUpdate(reloadedEventName, data);
        }
      };
      this._rdsHandlers.set(reloadedEventName, reloadHandler);
      this.appClient.events.local.on(reloadedEventName, reloadHandler);

      this.log.debug(`Auto-subscribed to RDS events for datasets: [${Array.from(subscriptions).join(', ')}].`);
    }

    // This internal function contains the logic that should only run once a user is authenticated.
    const performPostLoginActions = async () => {
      const hasPermission = this.appClient.sessionTokenHandler
        ? await this.appClient.sessionTokenHandler.hasPermission('components', this.constructor.name)
        : true;

      if (this._componentDisposed) return;

      if (hasPermission) {

        if (this.config.contextIdVar) {
          const contextValue = this.appClient.getSharedData(this.config.contextIdVar);
          if (contextValue) {
            this.contextId = contextValue;
            this.log.debug(`Context ID for '${this.constructor.name}' automatically set from contextIdVar '${this.config.contextIdVar}' to '${this.contextId}'.`);
          } else {
            this.log.warn(`'${this.constructor.name}' has contextIdVar '${this.config.contextIdVar}' configured, but no value was found in the shared data store after login.`);
          }
        }

        // 2. If permission is granted, call initAfterLogin.
        this.log.debug(`User has permission for ${this.constructor.name}. Calling initAfterLogin().`);
        await this.initAfterLogin();
      } else {
        // 3. If permission is denied, log it. The component will not function fully.
        this.log.warn(`User does not have permission for component: ${this.constructor.name}. initAfterLogin() will not be called.`);
      }
      // Mark as initialized regardless of permission to prevent the listener from re-firing.
      if (this._componentDisposed) return;
      this.isAuthInitialized = true;
    };

    // Check if the user is already logged in when the component initializes.
    if (this.appClient?.isLoggedIn?.()) {
      await performPostLoginActions();
    } else {
      // If not logged in, wait for the login event to perform checks and initialization.
      this._postLoginHandler ||= async () => {
        // Use a flag to ensure this only runs once per component instance.
        if (!this.isAuthInitialized && !this._componentDisposed) {
          await performPostLoginActions();
        }
      };
      this._sessionEvents = this.appClient?.events?.local;
      this._sessionEvents?.on?.("USER_LOGGED_IN", this._postLoginHandler);
    }

    // Authorization/initAfterLogin can await while the parent removes this
    // component. Never recreate session subscriptions after destroy retired it.
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Component closed during initialization");

    // ApplicationClient fires local "SERVER_CONNECTED" on every socket
    // connect/reconnect. Confirmed live 2026-08-19: any component that
    // fetches its own state once (at mount/initialize) via RPC, with no way
    // to re-fetch after the backend process restarts, silently goes stale
    // -- found first in the dock (window list stopped updating after a
    // user-session-server restart), then in Quick Settings (toggles fired
    // but had no real effect, since SystemRpc.getSystemControls was never
    // re-fetched and several setSystemControl calls swallow their own
    // errors via .catch(() => false)). Rather than have every affected
    // component wire this individually (easy to miss -- that's exactly how
    // the dock and Quick Settings bugs happened), every ComponentBase
    // subclass gets this automatically. Override onReconnect() to re-fetch
    // whatever state your component owns; default is a no-op, so this is
    // safe even for components with nothing to refresh. EventManager.local.on
    // dedupes by callback reference, so this is also safe if initialize()
    // somehow runs more than once for the same instance.
    this._reconnectHandler ||= () => {
      if (this._componentDisposed) return;
      Promise.resolve(this.onReconnect()).catch(error =>
        this.log.warn(`onReconnect() failed for ${this.constructor.name}:`, error));
    };
    this._sessionEvents = this.appClient?.events?.local;
    this._sessionEvents?.on?.("SERVER_CONNECTED", this._reconnectHandler);
    if (!this._managedInitializing) this.markCapabilitiesReady();
  }

  async initAfterLogin() {
    // To be implemented by subclasses
  }

  /** Managed initialization runs after construction, when helper fields exist. */
  initializeCapabilities() {
    if (this._componentCapabilityCleanup) return this.applicationContract;
    if (!hasComponentCapabilities(this)) return null;
    const contract = new ApplicationContract();
    const cleanup = mountComponentCapabilities(this, contract);
    this.applicationContract = contract;
    this._componentCapabilityCleanup = cleanup;
    this._componentCapabilityEngine = contract;
    this._componentCapabilityReady = false;
    this._componentCapabilityInstanceId = globalThis.crypto?.randomUUID?.() || `component-${Date.now()}-${Math.random()}`;
    const controller = this.uiController || (typeof window !== "undefined" ? window.__appmageUiController : null);
    try {
      if (controller) contract.connectUi(controller, {
        componentInstanceId: this._componentCapabilityInstanceId,
        componentType: this.constructor.name,
        readinessPhase: () => this._componentCapabilityReady ? "ready" : "loading",
        ...(this.config?.tabId ? { tabId: this.config.tabId } : {}),
        ...(this.config?.view ? { view: this.config.view } : {})
      });
    } catch (error) {
      cleanup(); contract.destroy();
      this._componentCapabilityCleanup = null;
      this._componentCapabilityEngine = null;
      this.applicationContract = null;
      throw error;
    }
    return contract;
  }

  markCapabilitiesReady() {
    if (!this._componentCapabilityCleanup) return;
    this._componentCapabilityReady = true;
    (this.uiController || (typeof window !== "undefined" ? window.__appmageUiController : null))?.register?.();
  }

  /** Own a child lifecycle without a second component/command registry. */
  initializeChild(child) {
    if (this._componentDisposed || child?._componentDisposed) throw contractError("CONTRACT_CLOSED", "Component is closed");
    if (!(child instanceof ComponentBase)) throw contractError("INVALID_COMPONENT_CONTEXT", "Child must extend ComponentBase");
    for (let parent = this; parent; parent = componentParents.get(parent)) {
      if (parent === child) throw contractError("INVALID_COMPONENT_CONTEXT", "Component ownership cycle");
    }
    const owner = componentParents.get(child);
    if (owner && owner !== this) throw contractError("INVALID_COMPONENT_CONTEXT", "Child already has an owner");
    if (child.appClient && this.appClient && child.appClient !== this.appClient) throw contractError("INVALID_COMPONENT_CONTEXT", "Child belongs to another app client");
    if (child.uiController && this.uiController && child.uiController !== this.uiController) throw contractError("INVALID_COMPONENT_CONTEXT", "Child belongs to another controller");
    if (this._ownedChildren?.has(child)) return this._ownedChildren.get(child);
    child.appClient ||= this.appClient;
    child.uiController ||= this.uiController;
    child.config = { ...child.config,
      ...(this.config.tabId && !child.config.tabId ? {tabId: this.config.tabId} : {}) };
    componentParents.set(child, this);
    this._ownedChildren ||= new Map();
    const ready = Promise.resolve().then(() => initializeManagedComponent(child)).catch(async error => {
      try { await this.releaseChild(child); }
      catch (cleanupError) { this.log.warn("Child initialization cleanup failed", {code: cleanupError?.code || "CLEANUP_FAILED"}); }
      throw error;
    });
    this._ownedChildren.set(child, ready);
    return ready;
  }

  async releaseChild(child) {
    if (!this._ownedChildren?.delete(child)) return false;
    componentParents.delete(child);
    // Revoke targeting immediately, including while custom cleanup awaits I/O.
    child._componentCapabilityCleanup?.();
    child._componentCapabilityEngine?.destroy();
    if (!child._componentDisposed) await child.destroy();
    child.container?.remove?.();
    return true;
  }

  el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    // { name } is what a person wrote: shown as it is, and marked so that a language change leaves it alone.
    if (text && typeof text === "object" && "name" in text) node.setAttribute("data-i18n-skip", "");
    node.textContent = String(text && typeof text === "object" && "name" in text ? text.name ?? "" : text);
    return node;
  }

  stack(children, { className = "" } = {}) {
    const node = this.el("div", className);
    node.append(...children);
    return node;
  }

  button({ labelKey, commandId, input = {}, className = "", control, onError } = {}) {
    if (typeof labelKey !== "string" || !labelKey || !commandId) throw new Error("Button requires labelKey and commandId");
    const node = this.el("button", className, this.t(labelKey));
    node.type = "button";
    node.setAttribute("data-i18n", labelKey);
    this.bindCommand(node, { commandId, input, control, onError });
    return node;
  }

  async onReconnect() {
    // Called after the socket (re)connects to the backend, most notably
    // after a user-session-server restart. Default implementation does
    // nothing -- override in subclasses that fetch state once and need to
    // re-fetch it after the backend process (and its own in-memory state)
    // has been replaced. See this method's call site in initialize() for
    // the full rationale.
  }

  onRdsUpdate(eventName, data) {
    // Default implementation does nothing. Subclasses should override this.
    this.log.debug(`Received RDS update '${eventName}', but no onRdsUpdate handler is implemented on ${this.constructor.name}.`);
  }

  adjustViewportHeight(height = 0) {
    // Stubbed: dynamic viewport height registration is now handled CSS-natively.
  }

  removeStyles() {
    if (this.styleId) {
      document.head.removeChild(document.getElementById(this.styleId));
    }
  }

  async createManagedComponent(type, parent, config, useCache = true) {
    // Delegate to the component manager on the layout engine.
    return (await this.appClient?.layoutEngine?.componentManager?.createManagedComponent?.(type, parent, config, useCache)) || null;
  }

  /**
     * Secure HTML Template Tag.
     * Usage: this.container.innerHTML = this.html`<div>${variable}</div>`.toString();
     */
  get html() {
    return html;
  }

  /**
   * Sanitizes raw HTML (e.g. Markdown output) using DOMPurify.
   * @param {string} content - The raw HTML string.
   * @param {object} [config] - Optional DOMPurify config.
   * @returns {SafeHtml}
   */
  sanitize(content, config) {
    return sanitize(content, config);
  }


  trust(content) {
    return trust(content);
  }


  escapeHtml(str) {
    return escapeHtml(str);
  }


  escapeAttr(str) {
    return escapeAttr(str);
  }


  sanitizeUrl(url) {
    return sanitizeUrl(url);
  }


  sanitizeStyle(css) {
    return sanitizeStyle(css);
  }

  registerHotkey(name, defaultShortcut, description, callback) {
    if (!this.appClient?.hotkeys) throw new Error("ApplicationClient HotkeyManager is unavailable.");
    const scope = this.config.hotkeyScope || this.constructor.name;
    const id = `${scope}.${name}`;
    this.appClient.hotkeys.register(id, defaultShortcut, description, callback);
    this._componentHotkeys.add(id);
    return () => this.unregisterHotkey(id);
  }

  registerAgentControl(element, descriptor = {}) {
    if (this._componentCapabilityInstanceId) descriptor = { ...descriptor,
      componentInstanceId: this._componentCapabilityInstanceId,
      ...(this.config?.tabId ? { tabId: this.config.tabId } : {}) };
    const id = String(descriptor.id || "").trim();
    if (!id) throw new Error("registerAgentControl requires a stable descriptor.id");
    const previous = this._agentControlElements.get(id);
    if (previous && previous !== element && previous.isConnected !== false) {
      throw new Error(`Duplicate connected agent control id: ${id}`);
    }
    this.unregisterAgentControl(id);
    const controller = typeof window !== "undefined" ? window.__appmageUiController : null;
    if (!controller?.registerControl) {
      element?.setAttribute?.("data-agent-control", id);
      const cleanup = () => element?.removeAttribute?.("data-agent-control");
      this._agentControlCleanups.set(id, cleanup);
      this._agentControlElements.set(id, element);
      return () => this._agentControlCleanups.get(id) === cleanup && this.unregisterAgentControl(id);
    }
    const cleanup = controller.registerControl(element, descriptor);
    this._agentControlCleanups.set(id, cleanup);
    this._agentControlElements.set(id, element);
    return () => this._agentControlCleanups.get(id) === cleanup && this.unregisterAgentControl(id);
  }

  /** enabled: for a control that stands for one of several things (a tab's own Render), whether it can be used now; the command's own `enabled` counts too. */
  bindCommand(element, { commandId, input = {}, event = "click", control, onError, enabled } = {}) {
    if (onError !== undefined && typeof onError !== "function") throw Object.assign(new Error("Command error observer must be a function"), { code: "INVALID_DEFINITION" });
    const contract = this.applicationContract || this.config?.applicationContract;
    const definition = contract?.commands?.get(commandId);
    if (!definition) throw Object.assign(new Error(`Unknown component command: ${commandId}`), { code: "COMMAND_NOT_FOUND" });
    this._commandBindings ||= new Map();
    this._commandBindings.get(element)?.();
    let active = true;
    let unregisterControl;
    const run = async ({ event: nativeEvent, value, source }) => {
      if (!active || element.isConnected === false) throw Object.assign(new Error("Command control is no longer live"), { code: "TARGET_NOT_READY" });
      if (element.disabled || element.getAttribute?.("aria-disabled") === "true") throw Object.assign(new Error("Command control is disabled"), { code: "CONTROL_NOT_ACTIONABLE" });
      const mapped = typeof input === "function" ? input({ element, event: nativeEvent, value, source }) : source === "agent" && value !== undefined ? value : input;
      return contract.execute(commandId, mapped);
    };
    const dispatch = nativeEvent => {
      nativeEvent.preventDefault?.();
      run({ event: nativeEvent, source: "ui" }).catch(error => {
        // WebKit's console prints a context object as [object Object]: the code and command go in the text too.
        this.log.warn(`Component command failed: ${commandId} ${error?.code || "ERROR"}: ${error?.message || ""}`, { commandId, code: error?.code, message: error?.message });
        if (!active || !onError) return;
        const failedObserver = observerError => this.log.warn("Command error observer failed", { commandId, code: observerError?.code || "OBSERVER_FAILED" });
        try { Promise.resolve(onError(error)).catch(failedObserver); }
        catch (observerError) { failedObserver(observerError); }
      });
    };
    const refresh = () => {
      const disabled = contract.destroyed || definition.enabled?.() === false || enabled?.() === false;
      if ("disabled" in element) element.disabled = disabled;
      element.setAttribute?.("aria-disabled", String(disabled));
    };
    element.dataset.agentCommandBound = "true";
    element.dataset.command = commandId;
    // A human-only command's control is the person's to press, by any route (os-ui-controller). So is the control of a
    // command that asks a person: the Assistant runs the command itself, which brings the card.
    const persons = definition.humanOnly === true || definition.asksPerson === true;
    if (persons) element.setAttribute?.("data-human-only", "");
    // An icon-only control bound to a command is named from the command, so a screen
    // reader says what it does (Photos' redo button, not "button" or a guess from its icon).
    // Fields are named by their own labels (AccessibleNames): several fields often share one command.
    if (!/^(INPUT|SELECT|TEXTAREA)$/u.test(element.tagName || "") && !element.getAttribute?.("aria-label") && !String(element.textContent || "").trim() && !element.getAttribute?.("title")) {
      const name = commandLabel(definition);
      let translated = name;
      try { translated = this.t ? this.t(name) : name; } catch { /* no translations loaded (tests, early boot) */ }
      if (name) element.setAttribute?.("aria-label", translated || name);
    }
    element.addEventListener(event, dispatch);
    const unsubscribe = contract.subscribe(refresh);
    const cleanup = () => {
      if (!active) return;
      active = false;
      element.removeEventListener(event, dispatch);
      unsubscribe(); unregisterControl?.();
      if (this._commandBindings.get(element) === cleanup) {
        this._commandBindings.delete(element);
        delete element.dataset.agentCommandBound; delete element.dataset.command;
      }
    };
    this._commandBindings.set(element, cleanup);
    try {
      if (control) unregisterControl = this.registerAgentControl(element, { ...control, commandId, ...(persons ? { humanOnly: true } : {}),
        valueSchema: control.valueSchema || definition.inputSchema,
        run: value => run({ value, source: "agent" }),
        verifier: definition.verify ? (_value, outcome) => outcome.verification : undefined });
      refresh();
    } catch (error) { cleanup(); throw error; }
    return cleanup;
  }

  unregisterAgentControl(id) {
    const cleanup = this._agentControlCleanups.get(id);
    if (!cleanup) return false;
    this._agentControlCleanups.delete(id);
    this._agentControlElements.delete(id);
    cleanup();
    return true;
  }

  releaseCommandBindings(root) {
    let released = 0;
    for (const [element, cleanup] of this._commandBindings || []) {
      if (element === root || root?.contains?.(element)) { cleanup(); released++; }
    }
    return released;
  }

  unregisterHotkey(name) {
    const scope = this.config.hotkeyScope || this.constructor.name;
    const id = name.includes(".") ? name : `${scope}.${name}`;
    this.appClient?.hotkeys?.unregister(id);
    this._componentHotkeys.delete(id);
  }

  //for hotreloading
  getState() {
    return null;
  }

  restoreState(stateData) {

  }

  destroy() {
    this._componentDisposed = true;
    this._sessionEvents?.off?.("USER_LOGGED_IN", this._postLoginHandler);
    this._sessionEvents?.off?.("SERVER_CONNECTED", this._reconnectHandler);
    this._postLoginHandler = null;
    this._reconnectHandler = null;
    this._sessionEvents = null;
    for (const child of this._ownedChildren?.keys() || []) {
      this.releaseChild(child).catch(error => this.log.warn("Child disposal failed", {code: error?.code || "CLEANUP_FAILED"}));
    }
    for (const cleanup of this._commandBindings.values()) cleanup();
    this._commandBindings.clear();
    for (const cleanup of this._agentControlCleanups.values()) cleanup();
    this._agentControlCleanups.clear();
    this._agentControlElements.clear();
    this._componentCapabilityCleanup?.();
    this._componentCapabilityEngine?.destroy();
    this._componentCapabilityCleanup = null;
    this._componentCapabilityEngine = null;
    this._componentCapabilityReady = false;
    for (const id of this._componentHotkeys) this.appClient?.hotkeys?.unregister(id);
    this._componentHotkeys.clear();
    if (this._rdsHandlers.size > 0) {
      this.log.debug(`Cleaning up ${this._rdsHandlers.size} RDS event listeners.`);
      this._rdsHandlers.forEach((handler, eventName) => {
        // CHANGED: Unregister from the LOCAL bus
        this.appClient.events.local.off(eventName, handler);
      });
      this._rdsHandlers.clear();
    }

    if (this.eventManager) {
      this.eventManager.removeAllListeners();
    }
  }

}
