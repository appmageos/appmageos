// An installed app's window as an OS UI Controller surface (SHOWCASE-bugs, 2026-12-09): `os-cfg ui
// surfaces` lists it as `app:<appId>`, and `os-cfg ui batch|semantic` drive it like a first-party
// window. The built-in apps' controller (system-ui-server client/core/UiController.js) lives on the
// system origin with the session socket; an installed app runs on its own origin with neither, so
// this is the same protocol on the app's own transport: the gateway's /runtime WebSocket on this
// origin, under the app's own identity. The session binds the registration to that identity (an app
// can only ever be `app:<its own id>`), the Wallet-style sealing and the human-only rules stay as they
// are: a human-only command or control is refused to the Assistant here and on the server.
//
// What it offers: the window's command(...) fields as semantic commands (run through the app shell's
// one executor, which refuses a human-only command to anyone but the person), and the developer's selector steps (wait, click, type, key, select, check, submit,
// text, count, inspect, ...). Arbitrary script (eval) is not available: an app page's CSP forbids it.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RAW_ACTIONS = ["inspect", "wait", "click", "hover", "scroll", "focus", "active", "type", "clear", "select", "check", "submit", "key", "count", "text", "attribute", "title", "url", "sleep"];
const HUMAN_ONLY = "This needs the person to click it themselves; the Assistant can't press approval controls. Tell them where it is.";

function stepError(code, message) {
  return Object.assign(new Error(message), { code });
}

function elementState(element) {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return {
    tag: element.tagName.toLowerCase(), id: element.id || null, classes: [...element.classList],
    text: element.textContent?.trim() || "",
    value: !("value" in element) ? null : element.type === "password" ? (element.value ? "***" : "") : element.value,
    checked: "checked" in element ? Boolean(element.checked) : null,
    disabled: "disabled" in element ? Boolean(element.disabled) : false,
    visible: rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none",
    focused: deepActiveElement() === element,
    attributes: Object.fromEntries([...element.attributes].map((a) => [a.name, a.value])),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    // the page's size: a recorder places the rect in the window with it (eval, which it used, is refused here)
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
}

// The app shell renders a window into an open shadow root (app-shell.js), so a selector looks in
// the page and then in every open shadow root under it, light DOM first; closed roots stay closed.
export function queryAll(selector, root = document) {
  const found = [...root.querySelectorAll(selector)];
  for (const host of root.querySelectorAll("*")) if (host.shadowRoot) found.push(...queryAll(selector, host.shadowRoot));
  return found;
}

export function query(selector, root = document) {
  const direct = root.querySelector(selector);
  if (direct) return direct;
  for (const host of root.querySelectorAll("*")) {
    const inner = host.shadowRoot && query(selector, host.shadowRoot);
    if (inner) return inner;
  }
  return null;
}

// closest() that carries on past a shadow root to its host, so a control inside a component inside a
// [data-human-only] region is still human-only.
function closestAcross(element, selector) {
  for (let node = element; node; node = node.getRootNode?.()?.host || null) {
    const hit = node.closest?.(selector);
    if (hit) return hit;
  }
  return null;
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

const humanOnlyElement = (element) => Boolean(closestAcross(element, "[data-human-only]"))
  || Boolean((element?.form || closestAcross(element, "form"))?.querySelector?.("[data-human-only]"));

function matches(element, step) {
  const state = elementState(element);
  if (step.state === "hidden") return !state.visible;
  if (step.state === "visible") return state.visible;
  if (step.state === "enabled") return !state.disabled;
  if (step.state === "disabled") return state.disabled;
  if (step.state === "focused") return state.focused;
  if (step.text !== undefined && !element.textContent?.includes(String(step.text))) return false;
  return true;
}

async function waitFor(step) {
  const timeout = Number(step.timeout || 10_000);
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const element = query(step.selector);
    if (step.state === "absent" ? !element : element && matches(element, step)) return element;
    await delay(Number(step.interval || 50));
  }
  throw new Error(`Timed out waiting for ${step.selector} (${step.state || "present"})`);
}

function setValue(element, value, event = "input") {
  element.value = value;
  element.dispatchEvent(new Event(event, { bubbles: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

/** One developer step against this page. `actor` set: a request from the Assistant or an automation. */
export async function runStep(step, actor = null) {
  const action = String(step.action || "");
  if (action === "eval" || action === "clickAt" || action === "contextmenu") {
    throw stepError(actor ? "HUMAN_ONLY" : "OPERATION_NOT_SUPPORTED", `${action} is not available in an installed app's window (its page allows no script evaluation or blind coordinates); use selector steps.`);
  }
  if (action === "sleep") { await delay(Number(step.ms || 0)); return true; }
  if (action === "url") return location.href;
  if (action === "title") return document.title;
  if (action === "active") return deepActiveElement() ? elementState(deepActiveElement()) : null;
  if (action === "wait") { await waitFor(step); return true; }
  if (action === "count") return queryAll(step.selector).length;
  if (!RAW_ACTIONS.includes(action)) throw stepError("OPERATION_NOT_SUPPORTED", `Unsupported UI action: ${action}`);
  const element = query(step.selector);
  if (!element) throw new Error(`No element matches ${step.selector}`);
  const presses = ["click", "submit", "key", "check", "select"].includes(action);
  if (actor && presses && humanOnlyElement(element)) throw stepError("HUMAN_ONLY", HUMAN_ONLY);
  if (action === "inspect") return elementState(element);
  if (action === "text") return element.textContent;
  if (action === "attribute") return element.getAttribute(step.name);
  if (action === "focus") { element.focus(); return elementState(element); }
  if (action === "hover") { element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); return elementState(element); }
  if (action === "scroll") { element.scrollIntoView({ block: step.block || "center" }); return elementState(element); }
  if (action === "click") { element.scrollIntoView?.({ block: "nearest" }); element.focus?.(); element.click(); return elementState(element); }
  if (action === "clear") { setValue(element, ""); return elementState(element); }
  if (action === "type") {
    element.focus();
    const text = String(step.value ?? "");
    const perChar = Number(step.delayMs || 0);
    if (perChar > 0) {
      if (!step.append) setValue(element, "");
      // Kept here, not read back: a number input reads "" for a partial "15." and the rest typed after it was lost
      // ("15.49" became "49", 2026-12-09). The field shows each step as far as it is a valid value.
      let typed = step.append ? String(element.value || "") : "";
      for (const ch of text) {
        typed += ch;
        element.value = typed;
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
        await delay(perChar);
      }
      element.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      element.value = step.append ? `${element.value || ""}${text}` : text;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return elementState(element);
  }
  if (action === "select") { setValue(element, String(step.value ?? "")); return elementState(element); }
  if (action === "check") { element.checked = step.value !== false; element.dispatchEvent(new Event("input", { bubbles: true })); element.dispatchEvent(new Event("change", { bubbles: true })); return elementState(element); }
  if (action === "submit") { (element.form || element).requestSubmit?.(); return true; }
  // key: Enter on a button presses it; other keys are dispatched to the element.
  element.focus();
  const buttonLike = element.matches?.("button, a[href], [role='button'], input[type='button'], input[type='submit']");
  if ((step.key === " " || step.key === "Enter") && buttonLike) { element.click(); return elementState(element); }
  if (step.key === "Enter" && element.form && element.tagName === "INPUT") { element.form.requestSubmit?.(); return elementState(element); }
  const init = { key: step.key, code: step.code || "", altKey: Boolean(step.alt), ctrlKey: Boolean(step.ctrl), metaKey: Boolean(step.meta), shiftKey: Boolean(step.shift), bubbles: true, cancelable: true };
  element.dispatchEvent(new KeyboardEvent("keydown", init));
  element.dispatchEvent(new KeyboardEvent("keyup", init));
  return elementState(element);
}

/**
 * The controller of one installed app window. `appmage` is the SDK object (/app-sdk/app); `connect`
 * makes the transport (a WebSocket by default; tests pass their own).
 */
export class AppUiController {
  constructor(appmage, { connect = (url) => new WebSocket(url), url = null } = {}) {
    this.appmage = appmage;
    this.connect = connect;
    this.url = url || `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/runtime`;
    this.instanceId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.generation = 0;
    this.appId = null;
    this.readiness = document.readyState === "complete" ? "ready" : "loading";
    this.ws = null;
    this.retry = 0;
  }

  async start() {
    try { this.appId = await this.appmage.appId(); } catch { return false; }
    if (document.readyState !== "complete") addEventListener("load", () => { this.readiness = "ready"; this.register(); }, { once: true });
    this.open();
    // The shell registers its command fields as it mounts: describe them again once it has.
    for (const ms of [1000, 5000]) setTimeout(() => this.register(), ms);
    // Registration is a renewable lease, as for the built-in windows.
    this.timer = setInterval(() => this.register(), 30_000);
    return true;
  }

  open() {
    let ws;
    try { ws = this.connect(this.url); } catch { return; }
    this.ws = ws;
    ws.onopen = () => { this.retry = 0; this.register(); };
    ws.onmessage = (event) => this.receive(event.data);
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.retry += 1;
      setTimeout(() => this.open(), Math.min(30_000, 1000 * 2 ** Math.min(this.retry, 5)));
    };
  }

  send(topic, data) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ v: 1, type: "event", topic, data }));
  }

  /** The window's command(...) fields, as the built-in controller describes its commands. */
  semanticCommands() {
    return this.appmage.commands.list().map((id) => {
      const m = this.appmage.commands.describe?.(id) || {};
      return { id, name: m.title || id, description: m.description || "", ...(m.inputSchema ? { inputSchema: m.inputSchema } : {}),
        ...(m.risk ? { risk: m.risk } : {}), visible: true, enabled: true, checked: null, ...(m.humanOnly ? { humanOnly: true } : {}) };
    });
  }

  register() {
    this.send("ui-controller:register", {
      surface: `app:${this.appId}`, instanceId: this.instanceId, controllerInstanceId: this.instanceId, generation: this.generation,
      appId: this.appId, surfaceKind: "application", windowInstanceId: `app-${this.appId}`, topLevelRoute: location.pathname,
      currentView: null, readinessPhase: this.readiness, path: location.pathname, search: location.search, title: document.title,
      readyState: document.readyState, capabilities: [...RAW_ACTIONS, "semantic"],
      semantic: { commands: this.semanticCommands(), controls: [], tabs: [], menus: { revision: 0, entries: [], coverage: "not-detected" } },
    });
  }

  receive(raw) {
    let message;
    try { message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); } catch { return; }
    if (message?.type !== "event") return;
    if (message.topic === "ui-controller:registered" && message.data?.controllerInstanceId === this.instanceId) this.generation = Number(message.data.generation) || 0;
    if (message.topic === "ui-controller:command") this.execute(message.data || {});
  }

  state() {
    return { appId: this.appId, surfaceKind: "application", windowInstanceId: `app-${this.appId}`, controllerInstanceId: this.instanceId,
      generation: this.generation, topLevelRoute: location.pathname, currentView: null, readinessPhase: this.readiness, currentTabId: null, selectedRecordId: null };
  }

  async semantic(step, actor) {
    if (step.kind !== "command") throw stepError("CONTROL_NOT_FOUND", `This window has no semantic control ${step.id}; use its commands or selector steps.`);
    const m = this.appmage.commands.describe?.(step.id);
    if (!this.appmage.commands.list().includes(step.id)) throw stepError("COMMAND_NOT_FOUND", `Unknown app command: ${step.id}`);
    if (actor && m?.humanOnly) throw stepError("HUMAN_ONLY", `${step.id}: ${HUMAN_ONLY}`);
    const before = this.state();
    const ran = await this.appmage.commands.run(step.id, step.value ?? {});
    const verified = ran && typeof ran === "object" && "verified" in ran;
    return { result: verified ? ran.result ?? null : ran ?? null, before, after: this.state(),
      verification: verified && ran.verified ? { supported: true, passed: true, ...(ran.pending === true ? { pending: true } : {}), evidence: ran.result ?? null } : { supported: false } };
  }

  async execute(payload) {
    if (payload.instanceId && payload.instanceId !== this.instanceId) return;
    if (payload.generation !== undefined && Number(payload.generation) !== this.generation) {
      this.send("ui-controller:result", { requestId: payload.requestId, ok: false, code: "STALE_TARGET", results: [] });
      return;
    }
    const results = [];
    let ok = true;
    for (const [index, step] of (payload.steps || []).entries()) {
      const startedAt = Date.now();
      const attempts = 1 + Math.max(0, Number(step.retries) || 0);
      let value; let error = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          value = step.action === "semantic" ? await this.semantic(step, payload.actor || null) : await runStep(step, payload.actor || null);
          error = null;
          break;
        } catch (caught) {
          error = caught;
          if (attempt < attempts) await delay(Number(step.retryDelayMs) || 250);
        }
      }
      if (!error) results.push({ index, action: step.action, ok: true, durationMs: Date.now() - startedAt, value });
      else {
        results.push({ index, action: step.action, ok: false, code: error.code || "STEP_FAILED", durationMs: Date.now() - startedAt, error: error.message || String(error) });
        if (!step.optional) { ok = false; break; }
      }
    }
    this.send("ui-controller:result", { requestId: payload.requestId, ok, generation: this.generation, durationMs: Date.now() - (payload.startedAt || Date.now()), results });
  }
}

/** Makes this window a UI Controller surface once (the app SDK does this for every installed app). */
export function installAppUiController(appmage, options) {
  if (typeof window === "undefined" || window.__appmageAppUiController) return window?.__appmageAppUiController ?? null;
  const controller = new AppUiController(appmage, options);
  window.__appmageAppUiController = controller;
  controller.start();
  return controller;
}
