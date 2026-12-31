import { watchPageTimings } from "./OpenTiming.js";
import { installAccessibleNames } from "./AccessibleNames.js";
import { installCaretFollow } from "./CaretFollow.js";
import { pageActor, watchPerson } from "./PageActor.js";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// xterm and other legacy key consumers still require keyCode/which alongside
// modern key/code. Derive only known physical keys; text insertion remains the
// separate type operation and must not invent codes for Unicode input.
function legacyKeyCode(key, code) {
  const named = { Enter: 13, Escape: 27, Backspace: 8, Tab: 9, " ": 32, Delete: 46,
    Insert: 45, Home: 36, End: 35, PageUp: 33, PageDown: 34,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  if (Object.hasOwn(named, key)) return named[key];
  if (/^F([1-9]|1[0-2])$/u.test(key)) return 111 + Number(key.slice(1));
  if (/^Key[A-Z]$/u.test(code || "")) return code.charCodeAt(3);
  if (/^Digit[0-9]$/u.test(code || "")) return code.charCodeAt(5);
  if (/^[a-z0-9]$/iu.test(key || "")) return key.toUpperCase().charCodeAt(0);
  return 0;
}

// What a person alone may read (a recovery code on a page) carries data-secret: it leaves the page through no reading step.
const SECRET = "[data-secret]";
const holdsSecret = (element) => Boolean(element.closest?.(SECRET) || element.querySelector?.(SECRET));
// What says only which element it is; any other attribute (title, aria-label, data-…) may repeat the secret.
const OPEN_ATTRIBUTES = new Set(["id", "class", "type", "role", "data-secret"]);
function withoutSecrets(element) {
  if (element.closest?.(SECRET)) return null;
  const copy = element.cloneNode(true);
  for (const one of copy.querySelectorAll(SECRET)) { one.textContent = "***"; for (const { name } of [...one.attributes]) if (!OPEN_ATTRIBUTES.has(name)) one.removeAttribute(name); }
  return copy;
}
/** The attributes of an element. Inside what only a person may read they are named, not read out. */
export const attributesOf = (element) => Object.fromEntries([...element.attributes].map(({ name, value }) => [name, !OPEN_ATTRIBUTES.has(name) && element.closest?.(SECRET) ? "***" : value]));
export const textOf = (element) => (holdsSecret(element) ? withoutSecrets(element)?.textContent ?? "***" : element.textContent);

function elementState(element) {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return {
    tag: element.tagName.toLowerCase(),
    id: element.id || null,
    classes: [...element.classList],
    text: textOf(element)?.trim() || "",
    // never echo a secret back in batch results
    value: !("value" in element) ? null : element.type === "password" || element.closest?.(SECRET) ? (element.value ? "***" : "") : element.value,
    checked: "checked" in element ? Boolean(element.checked) : null,
    disabled: "disabled" in element ? Boolean(element.disabled) : false,
    visible: rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none",
    display: style.display,
    position: style.position,
    focused: document.activeElement === element,
    attributes: attributesOf(element),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}

function focusByOffset(current, offset) {
  const focusable = [...document.querySelectorAll('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])')]
    .filter(element => !element.disabled && elementState(element).visible);
  if (!focusable.length) return document.body;
  const index = Math.max(0, focusable.indexOf(current));
  const target = focusable[(index + offset + focusable.length) % focusable.length];
  target.focus();
  return target;
}

// A human-only control (an approval: Allow, Always, Join) is the person's to press. Marked by
// data-human-only on it or an ancestor, or humanOnly: true on its command/control descriptor.
// The Assistant's and stored automations' requests carry an actor and are refused here;
// a developer's own os-cfg carries none (helpers/agent-actor.js on the server).
const HUMAN_ONLY = "This needs the person to click it themselves; the Assistant can't press approval controls. Tell them where it is.";
const isHumanOnlyElement = (element) => Boolean(element?.closest?.("[data-human-only]"));
// Sending a form (submit, Enter) presses its default button: a form holding a human-only control
// counts as one.
const sendsHumanOnlyForm = (element) => Boolean((element?.form || element?.closest?.("form"))?.querySelector?.("[data-human-only]"));

// What a window shows only because the person approved it as administrator (data-person-approved) is for the person. An agent reads
// nothing in it by selector; the app's own commands answer it with what belongs to the person's account.
const PERSON_APPROVED = "[data-person-approved]";
function refusePersonApproved(actor, elements) {
  if (actor && elements.some(element => element?.closest?.(PERSON_APPROVED) || element?.querySelector?.(PERSON_APPROVED))) {
    throw semanticError("PERSON_APPROVED", "This view shows what the person approved for themselves. Use the app's commands and states instead.");
  }
}

function semanticError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function valueMatchesSchema(value, schema) {
  if (!schema) return true;
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => Object.is(candidate, value))) return false;
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "string") return typeof value === "string";
  if (schema.type === "number") return typeof value === "number" && Number.isFinite(value);
  if (schema.type === "integer") return Number.isInteger(value);
  return true;
}

export class UiController {
  constructor(appClient) {
    this.appClient = appClient;
    this.surface = this.detectSurface();
    this.instanceId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.generation = 0;
    this.readinessPhase = "loading";
    this.appId = null;
    this.currentView = null;
    this.commands = new Map();
    this.controls = new Map();
    this.tabsProvider = null;
    this.menusProvider = null;
  }

  runtimeContext() {
    const search = new URLSearchParams(window.location?.search || "");
    return {
      appId: this.appId,
      surfaceKind: this.surface.startsWith("app:") ? "application" : this.surface.startsWith("shell:") ? "shell" : "system",
      windowInstanceId: search.get("windowInstanceId"),
      controllerInstanceId: this.instanceId,
      generation: this.generation,
      topLevelRoute: window.location?.pathname || "",
      currentView: this.currentView,
      readinessPhase: this.readinessPhase,
    };
  }

  setApplicationContext({ appId, currentView } = {}) {
    if (appId !== undefined) this.appId = appId || null;
    if (currentView !== undefined) this.currentView = currentView || null;
    this.register?.();
  }

  setCurrentView(view) { this.setApplicationContext({ currentView: view }); }
  setTabsProvider(provider) { this.tabsProvider = typeof provider === "function" ? provider : null; this.register?.(); }
  setMenusProvider(provider) { this.menusProvider = typeof provider === "function" ? provider : null; this.register?.(); }
  setReadinessPhase(phase) { this.readinessPhase = String(phase || "loading"); this.register?.(); }

  registerCommand(descriptor) {
    const id = String(descriptor?.id || "").trim();
    if (!id) throw new Error("Agent command requires a stable id");
    const key = descriptor.componentInstanceId ? JSON.stringify([descriptor.componentInstanceId, id]) : id;
    if (this.commands.has(key)) throw new Error(`Duplicate agent command id: ${id}`);
    this.commands.set(key, descriptor);
    this.register?.();
    return () => { if (this.commands.get(key) !== descriptor) return false; this.commands.delete(key); this.register?.(); return true; };
  }

  registerControl(element, descriptor) {
    const id = String(descriptor?.id || "").trim();
    if (!id) throw new Error("Agent control requires a stable id");
    const key = descriptor.componentInstanceId ? JSON.stringify([descriptor.componentInstanceId, id]) : id;
    if (this.controls.has(key)) throw new Error(`Duplicate agent control id: ${id}`);
    element?.setAttribute?.("data-agent-control", id);
    const registration = { element, descriptor };
    this.controls.set(key, registration);
    this.register?.();
    return () => {
      if (this.controls.get(key) !== registration) return false;
      this.controls.delete(key);
      if (element?.getAttribute?.("data-agent-control") === id) element.removeAttribute?.("data-agent-control");
      this.register?.();
      return true;
    };
  }

  commandState([id, descriptor]) {
    id = String(descriptor.id || id).trim();
    return { id, name: descriptor.name || descriptor.label || descriptor.labelKey || id,
      ...(descriptor.componentInstanceId ? { componentInstanceId: descriptor.componentInstanceId, componentType: descriptor.componentType || null } : {}),
      ...(descriptor.id === "app.state.read" && Array.isArray(descriptor.stateIds) ? { stateIds: [...descriptor.stateIds] } : {}),
      ...(descriptor.tabId ? { tabId: descriptor.tabId } : {}),
      ...(descriptor.view ? { view: descriptor.view } : {}),
      ...(descriptor.readinessPhase ? { readinessPhase: typeof descriptor.readinessPhase === "function" ? descriptor.readinessPhase() : descriptor.readinessPhase } : {}),
      ...(descriptor.inputSchema ? { inputSchema: descriptor.inputSchema, description: descriptor.description || "", featureId: descriptor.featureId || null } : {}),
      visible: typeof descriptor.visible === "function" ? descriptor.visible() !== false : descriptor.visible !== false,
      enabled: typeof descriptor.disabled === "function" ? !descriptor.disabled() : !descriptor.disabled,
      checked: typeof descriptor.checked === "function" ? Boolean(descriptor.checked()) : descriptor.checked === undefined ? null : Boolean(descriptor.checked),
      ...(descriptor.asksPerson === true ? { asksPerson: true } : {}), ...(descriptor.humanOnly === true ? { humanOnly: true } : {}) };
  }

  controlState([id, entry]) {
    const { element, descriptor } = entry;
    id = String(descriptor.id || id).trim();
    const stateReader = descriptor.stateReader || descriptor.readState;
    // A semantic descriptor may intentionally expose its domain state. The
    // default must not leak arbitrary input values, text or DOM attributes
    // from installed apps merely because a control was registered.
    const raw = typeof stateReader === "function" ? null : elementState(element);
    const state = typeof stateReader === "function" ? stateReader() : {
      visible: raw.visible, disabled: raw.disabled, checked: raw.checked
    };
    return { id,
      ...(descriptor.componentInstanceId ? { componentInstanceId: descriptor.componentInstanceId } : {}),
      ...(descriptor.tabId ? { tabId: descriptor.tabId } : {}),
      role: descriptor.role || element?.getAttribute?.("role") || element?.tagName?.toLowerCase() || null,
      accessibleName: descriptor.accessibleName || descriptor.name || id,
      operation: descriptor.operation, valueSchema: descriptor.valueSchema || null, view: descriptor.view || descriptor.panel || null,
      ...(descriptor.commandId ? { commandId: descriptor.commandId } : {}),
      ...(descriptor.humanOnly === true || isHumanOnlyElement(element) ? { humanOnly: true } : {}), state };
  }

  isLiveControl(entry) {
    const view = entry.descriptor.view || entry.descriptor.panel;
    return entry.element?.isConnected !== false
      && (!view || !this.currentView || view === this.currentView);
  }

  semanticState() {
    const tabs = this.tabsProvider?.() || [];
    const selectedTab = tabs.find(tab => tab.selected) || null;
    return { ...this.runtimeContext(), commands: [...this.commands.entries()].map(entry => this.commandState(entry)),
      controls: [...this.controls.entries()].filter(([, entry]) => this.isLiveControl(entry)).map(entry => this.controlState(entry)), tabs,
      menus: this.menusProvider?.() || { revision: 0, entries: [], coverage: "not-detected" },
      currentTabId: selectedTab?.id || null, selectedRecordId: selectedTab?.recordId || null };
  }

  semanticExecutionState(state = this.semanticState()) {
    return {
      appId: state.appId || null,
      surfaceKind: state.surfaceKind || null,
      windowInstanceId: state.windowInstanceId || null,
      controllerInstanceId: state.controllerInstanceId || null,
      generation: state.generation,
      topLevelRoute: state.topLevelRoute || "",
      currentView: state.currentView || null,
      readinessPhase: state.readinessPhase || "unknown",
      currentTabId: state.currentTabId || null,
      selectedRecordId: state.selectedRecordId || null
    };
  }

  async executeSemantic(step, actor = null) {
    const before = this.semanticState();
    let descriptor;
    let result;
    let retainedKey;
    let retainedRegistration;
    const registrations = step.kind === "command" ? this.commands : this.controls;
    const matches = [...registrations.entries()].filter(([key, registration]) => {
      const metadata = step.kind === "command" ? registration : registration.descriptor;
      return String(metadata.id || key).trim() === step.id
        && (!step.componentInstanceId || metadata.componentInstanceId === step.componentInstanceId)
        && (step.id !== "app.state.read" || step.componentInstanceId || typeof step.value?.id !== "string"
          || !Array.isArray(metadata.stateIds) || metadata.stateIds.includes(step.value.id))
        && (!step.tabId || metadata.tabId === step.tabId);
    });
    if (matches.length > 1) throw semanticError("AMBIGUOUS_TARGET", "Semantic capability matches multiple component instances");
    [retainedKey, retainedRegistration] = matches[0] || [];
    if (step.kind === "command") {
      descriptor = retainedRegistration;
      if (!descriptor) throw semanticError("COMMAND_NOT_FOUND", `Unknown app command: ${step.id}`);
      const state = this.commandState([step.id, descriptor]);
      if (state.readinessPhase && state.readinessPhase !== "ready") throw semanticError("TARGET_NOT_READY", "Component initialization is incomplete");
      if (!state.visible || !state.enabled) throw semanticError("CONTROL_NOT_ACTIONABLE", `App command is not actionable: ${step.id}`);
      if (step.operation && step.operation !== "activate") throw semanticError("OPERATION_NOT_SUPPORTED", `App commands support only activate: ${step.id}`);
      if (actor && state.humanOnly) throw semanticError("HUMAN_ONLY", `${step.id}: ${HUMAN_ONLY}`);
      try { result = await descriptor.run?.(step.value, { actor }); }
      catch (error) {
        if (registrations.get(retainedKey) !== retainedRegistration) throw semanticError("STALE_TARGET", "Component was replaced during command execution");
        throw error;
      }
    } else {
      const entry = retainedRegistration;
      if (!entry || !this.isLiveControl(entry)) throw semanticError("CONTROL_NOT_FOUND", `Semantic control is not live in this view: ${step.id}`);
      descriptor = entry.descriptor;
      const element = entry.element;
      const operation = step.operation || descriptor.operation;
      if (descriptor.operation && operation !== descriptor.operation) throw semanticError("OPERATION_NOT_SUPPORTED", `Control ${step.id} supports ${descriptor.operation}, not ${operation}`);
      if (["set", "select"].includes(operation) && !valueMatchesSchema(step.value, descriptor.valueSchema)) throw semanticError("INVALID_CONTROL_VALUE", `Value does not match ${step.id}'s schema`);
      const live = this.controlState([step.id, entry]);
      if (actor && (live.humanOnly || ((step.operation || descriptor.operation) === "submit" && sendsHumanOnlyForm(entry.element)))) throw semanticError("HUMAN_ONLY", `${step.id}: ${HUMAN_ONLY}`);
      const liveState = live.state;
      if (liveState?.enabled === false || liveState?.disabled === true || liveState?.visible === false) throw semanticError("CONTROL_NOT_ACTIONABLE", `Semantic control is not actionable: ${step.id}`);
      if (descriptor.run) {
        try { result = await descriptor.run(step.value, operation, { actor }); }
        catch (error) {
          if (registrations.get(retainedKey) !== retainedRegistration) throw semanticError("STALE_TARGET", "Component was replaced during control execution");
          throw error;
        }
      }
      else if (operation === "activate") element.click();
      else if (operation === "toggle") { element.click(); }
      else if (["set", "select"].includes(operation)) {
        element.value = step.value;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
      } else if (operation === "submit") element.requestSubmit?.();
      else throw semanticError("OPERATION_NOT_SUPPORTED", `Unsupported semantic operation: ${operation}`);
    }
    const verifier = descriptor.verifier || descriptor.verify;
    let verification = null;
    try { verification = typeof verifier === "function" ? await verifier(step.value, result, { actor }) : null; }
    catch (error) {
      if (registrations.get(retainedKey) !== retainedRegistration) throw semanticError("STALE_TARGET", "Component changed during verification");
      throw error;
    }
    if (registrations.get(retainedKey) !== retainedRegistration) throw semanticError("STALE_TARGET", "Component changed during execution/verification");
    if (before.controllerInstanceId !== this.instanceId || before.generation !== this.generation) throw semanticError("STALE_TARGET", "UI incarnation changed during execution/verification");
    return { result: result ?? null, before: this.semanticExecutionState(before), after: this.semanticExecutionState(), verification: verification === null ? { supported: false } : { supported: true, passed: verification === true || verification?.passed === true, ...(verification?.pending === true ? { pending: true } : {}), evidence: verification } };
  }

  detectSurface() {
    const pathname = (typeof window !== "undefined" && window.location?.pathname) || (typeof location !== "undefined" && location?.pathname) || "desktop";
    const search = (typeof window !== "undefined" && window.location?.search) || (typeof location !== "undefined" && location?.search) || "";
    const path = pathname.replace(/^\//, "") || "desktop";
    if (path === "desktop") {
      const overlay = new URLSearchParams(search).get("overlay");
      return overlay ? `shell:${overlay}` : "desktop";
    }
    if (["install", "login", "lock"].includes(path)) return path;
    return `app:${path}`;
  }

  matches(element, step) {
    if (step.state === "hidden") return !elementState(element).visible;
    if (step.state === "visible") return elementState(element).visible;
    if (step.state === "enabled") return !elementState(element).disabled;
    if (step.state === "disabled") return elementState(element).disabled;
    if (step.state === "focused") return document.activeElement === element;
    if (step.text !== undefined && !textOf(element)?.includes(String(step.text))) return false;
    if (step.attribute !== undefined && element.getAttribute(step.attribute) !== String(step.value ?? "")) return false;
    return true;
  }

  async waitFor(step) {
    const timeout = Number(step.timeout || 10_000);
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const element = document.querySelector(step.selector);
      if (step.state === "absent" ? !element : element && this.matches(element, step)) return element;
      await delay(Number(step.interval || 50));
    }
    throw new Error(`Timed out waiting for ${step.selector} (${step.state || "present"})`);
  }

  async runStep(step, actor = null) {
    const action = String(step.action || "");
    // No arbitrary script or blind coordinates for the Assistant: either could press a
    // human-only control. Element actions below check the element itself.
    if (actor && ["eval", "clickAt", "contextmenu"].includes(action)) throw semanticError("HUMAN_ONLY", `${action} is for a developer's own os-cfg, not the Assistant.`);
    if (action === "sleep") { await delay(Number(step.ms || 0)); return true; }
    if (action === "navigate") { this.appClient.layoutEngine?.navigate(step.path); return step.path; }
    if (action === "url") return window.location.href;
    if (action === "title") return document.title;
    if (actor && step.selector) refusePersonApproved(actor, [...document.querySelectorAll(step.selector)]);
    if (action === "active") refusePersonApproved(actor, [document.activeElement]);
    if (action === "active") return document.activeElement ? elementState(document.activeElement) : null;
    if (action === "wait") { await this.waitFor(step); return true; }
    if (action === "count") return document.querySelectorAll(step.selector).length;
    if (action === "eval") {
      // Arbitrary JS for troubleshooting/state inspection -- step.code is
      // the body of an async function, given `document`/`window` plus
      // this page's own live component instance (the same appClient
      // every other action here already runs through) as locals.
      // Returned through the same JSON-serialized result channel every
      // other action already uses, so anything non-serializable (DOM
      // nodes, functions) must be reduced to plain data by the code
      // itself -- returning an element directly here would silently
      // arrive as {} on the CLI side.
      const fn = new Function("document", "window", "app", `return (async () => { ${step.code || ""} })();`);
      return await fn(document, window, this.appClient);
    }

    if (action === "clickAt") {
      const target = document.elementFromPoint(Number(step.x), Number(step.y));
      if (!target) throw new Error(`No element at (${step.x}, ${step.y})`);
      target.click();
      return elementState(target);
    }
    if (action === "contextmenu") {
      const target = step.selector ? await this.waitFor(step) : (document.elementFromPoint(Number(step.x || 100), Number(step.y || 100)) || document.body);
      const rect = target.getBoundingClientRect();
      const clientX = step.x !== undefined ? Number(step.x) : (rect.left + rect.width / 2);
      const clientY = step.y !== undefined ? Number(step.y) : (rect.top + rect.height / 2);
      target.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        button: 2,
        buttons: 2
      }));
      return elementState(target);
    }
    const element = step.selector ? await this.waitFor(step) : document.activeElement || document.body;
    refusePersonApproved(actor, [element]);
    if (actor && !["inspect", "focus", "hover", "scroll", "text", "html", "attribute", "snapshot"].includes(action)
      && (isHumanOnlyElement(element) || (["submit", "key"].includes(action) && sendsHumanOnlyForm(element)))) {
      throw semanticError("HUMAN_ONLY", HUMAN_ONLY);
    }
    if (action === "inspect") return elementState(element);
    if (action === "click") { element.scrollIntoView({ block: "center", inline: "center" }); element.click(); return elementState(element); }
    if (action === "focus") { element.focus(); return elementState(element); }
    if (action === "hover") {
      element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      element.dispatchEvent(new MouseEvent("mouseenter"));
      return elementState(element);
    }
    if (action === "scroll") {
      element.scrollBy?.({ left: Number(step.x || 0), top: Number(step.y || 0), behavior: "instant" });
      element.scrollIntoView?.({ block: step.block || "nearest", inline: step.inline || "nearest" });
      return elementState(element);
    }
    if (action === "clear") {
      element.focus();
      element.value = "";
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return elementState(element);
    }
    if (action === "type") {
      element.focus();
      // charDelayMs > 0 types one character at a time, as a person would (recordings, demos, live tours).
      const perChar = Math.min(1000, Math.max(0, Number(step.charDelayMs) || 0));
      if (perChar > 0) {
        if (!step.append) {
          element.value = "";
          element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        }
        for (const ch of String(step.value ?? "")) {
          element.value = `${element.value || ""}${ch}`;
          element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
          await delay(perChar);
        }
        element.dispatchEvent(new Event("change", { bubbles: true }));
        return elementState(element);
      }
      element.value = step.append ? `${element.value || ""}${String(step.value ?? "")}` : String(step.value ?? "");
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(step.value ?? "") }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return elementState(element);
    }
    if (action === "select") {
      element.value = String(step.value ?? "");
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return elementState(element);
    }
    if (action === "check") {
      element.checked = step.value !== false;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return elementState(element);
    }
    if (action === "submit") { element.requestSubmit?.(); return true; }
    if (action === "snapshot") {
      const rect = element.getBoundingClientRect();
      const width = Math.ceil(rect.width) || 100;
      const height = Math.ceil(rect.height) || 100;
      if (!window.html2canvas) {
        await import("../vendor/html2canvas.min.js");
      }
      try {
        const canvas = await window.html2canvas(element, {
          backgroundColor: null,
          scale: window.devicePixelRatio || 2,
          useCORS: true,
          logging: false,
          onclone: (clonedDoc) => {
            try {
              const styleTags = clonedDoc.querySelectorAll("style");
              styleTags.forEach(style => {
                if (style.innerHTML) {
                  style.innerHTML = style.innerHTML
                    .replace(/color-mix\([^)]+\)/g, "rgba(25, 30, 42, 0.88)")
                    .replace(/color\(srgb[^)]+\)/g, "rgba(255, 255, 255, 0.9)");
                }
              });
              const elements = clonedDoc.querySelectorAll("*");
              elements.forEach(el => {
                const style = window.getComputedStyle(el);
                if (style.backgroundColor && (style.backgroundColor.includes("color-mix") || style.backgroundColor.includes("color("))) {
                  el.style.backgroundColor = "rgba(25, 30, 42, 0.88)";
                }
                if (style.color && (style.color.includes("color-mix") || style.color.includes("color("))) {
                  el.style.color = "rgba(255, 255, 255, 0.95)";
                }
              });
            } catch (_) {}
          }
        });
        return {
          dataUrl: canvas.toDataURL("image/png"),
          width,
          height
        };
      } catch (err) {
        return { error: String(err?.message || err) };
      }
    }
    if (action === "text") return textOf(element);
    if (action === "html") return holdsSecret(element) ? withoutSecrets(element)?.outerHTML ?? "***" : element.outerHTML;
    if (action === "attribute") return element.getAttribute(step.name);
    if (action === "key") {
      element.focus();
      if (step.key === "Tab") return elementState(focusByOffset(element, step.shift ? -1 : 1));
      const buttonLike = element.matches?.("button, a[href], [role='button'], input[type='button'], input[type='submit']");
      if ((step.key === " " || (step.key === "Enter" && buttonLike)) && element.click) {
        element.click();
        return elementState(element);
      }
      const keyCode = legacyKeyCode(step.key, step.code);
      const init = { key: step.key, code: step.code || "", keyCode, which: keyCode, altKey: Boolean(step.alt), ctrlKey: Boolean(step.ctrl), metaKey: Boolean(step.meta), shiftKey: Boolean(step.shift), bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", init));
      element.dispatchEvent(new KeyboardEvent("keyup", init));
      return elementState(element);
    }
    throw new Error(`Unsupported UI action: ${action}`);
  }

  initialize() {
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket;
    if (!socket) return;
    const register = () => socket.emit?.("ui-controller:register", {
      ...this.runtimeContext(),
      surface: this.surface = this.detectSurface(),
      instanceId: this.instanceId,
      path: (typeof window !== "undefined" && window.location?.pathname) || "",
      search: (typeof window !== "undefined" && window.location?.search) || "",
      title: (typeof document !== "undefined" && document.title) || "",
      readyState: (typeof document !== "undefined" && document.readyState) || "complete",
      capabilities: ["inspect", "wait", "click", "clickAt", "hover", "scroll", "focus", "active", "type", "clear", "select", "check", "submit", "key", "count", "text", "html", "attribute", "snapshot", "navigate", "eval"],
      semantic: this.semanticState(),
    });
    // Feature composition can add dozens of capabilities synchronously. Publish
    // one complete snapshot rather than N progressively larger registrations.
    this.register = () => {
      if (this.registrationPending) return;
      this.registrationPending = true;
      queueMicrotask(() => { this.registrationPending = false; register(); });
    };
    socket.on?.("ui-controller:registered", payload => {
      if (payload?.controllerInstanceId !== this.instanceId) return;
      this.generation = Number(payload.generation) || 0;
    });
    let hasConnected = false;
    const registerConnection = () => {
      if (hasConnected) {
        this.instanceId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        this.generation = 0;
      }
      hasConnected = true;
      register();
    };
    socket.on?.("connect", registerConnection);
    socket.on?.("ui-controller:command", async payload => {
      if (payload.instanceId && payload.instanceId !== this.instanceId) return;
      if (payload.generation !== undefined && Number(payload.generation) !== this.generation) {
        socket.emit("ui-controller:result", { requestId: payload.requestId, ok: false, code: "STALE_TARGET", results: [] });
        return;
      }
      // Regression, confirmed live 2026-08-24: any single step throwing
      // aborted the WHOLE batch immediately, and the failing step itself
      // was never recorded in `results` at all -- only whatever
      // succeeded strictly before it, with a single top-level error
      // string as the only clue what actually broke or where. That
      // makes multi-step automation scripts fragile by construction:
      // one flaky/optional step (a toast that may or may not still be
      // visible, a network request that may or may not have finished)
      // kills everything after it, and debugging which step failed
      // means re-running with fewer steps to bisect it by hand.
      //
      // Every step's own outcome is now always recorded -- {ok, value}
      // on success, {ok: false, error} on failure -- so a batch's
      // `results` array is a complete, ordered record of what actually
      // happened regardless of where or whether something failed.
      //
      // Per-step `optional: true` continues the batch past that step's
      // own failure (default: stop, matching the original behavior).
      // Per-step `retries`/`retryDelayMs` retries a flaky step before
      // treating it as failed -- useful for a step racing a still-
      // in-flight render/network response rather than needing a
      // separate `wait` step before every such action.
      const results = [];
      let ok = true;
      for (const [index, step] of (payload.steps || []).entries()) {
        const startedAt = Date.now();
        const maxAttempts = 1 + Math.max(0, Number(step.retries) || 0);
        let lastError = null;
        let succeeded = false;
        let value;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            value = await pageActor.during({ turn: payload.requestId, task: payload.task }, () => step.action === "semantic"
              ? this.executeSemantic(step, payload.actor || null) : this.runStep(step, payload.actor || null));
            succeeded = true;
            lastError = null;
            break;
          } catch (error) {
            lastError = error;
            if (attempt < maxAttempts) await delay(Number(step.retryDelayMs) || 250);
          }
        }
        if (succeeded) {
          results.push({ index, action: step.action, ok: true, durationMs: Date.now() - startedAt, value, attempts: maxAttempts > 1 ? maxAttempts : undefined });
        } else {
          results.push({ index, action: step.action, ok: false, code: lastError?.code || "STEP_FAILED", durationMs: Date.now() - startedAt, error: lastError?.message || String(lastError), attempts: maxAttempts > 1 ? maxAttempts : undefined });
          if (!step.optional) { ok = false; break; }
        }
      }
      socket.emit("ui-controller:result", { requestId: payload.requestId, ok, generation: this.generation, durationMs: Date.now() - payload.startedAt, results });
    });
    if (socket.connected) registerConnection();
    // Registration is a renewable lease for development tooling. Reconnects
    // register immediately; a low-frequency refresh handles stale metadata.
    this.registrationTimer = setInterval(register, 30_000);
  }
}

export function installUiController(appClient) {
  const win = typeof window !== "undefined" ? window : globalThis;
  if (!appClient || win.__appmageUiController) return win.__appmageUiController;
  const controller = new UiController(appClient);
  controller.initialize();
  watchPerson(win);
  win.__appmageUiController = controller;
  // Desktop, panel and login surfaces do not extend OsAppShellBase. Their
  // operational readiness still follows ApplicationClient initialization,
  // never document.readyState alone.
  appClient.onReady?.(() => controller.setReadinessPhase("ready"));
  // This page's load and show timings, for the speed budget.
  watchPageTimings(appClient, win);
  // The magnifier follows the text caret (listens only while that is on).
  installCaretFollow(appClient, win);
  // Controls a screen reader could not name get one from what is on screen.
  installAccessibleNames(win);
  return controller;
}
