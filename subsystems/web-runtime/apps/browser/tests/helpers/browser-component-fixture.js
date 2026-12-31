import { OsBrowserApp } from "../../src/client/components/OsBrowserApp.js";
import { UiController } from "../../../system-ui-server/src/client/core/UiController.js";

export class ElementFixture {
  constructor(tagName = "div") { this.tagName = tagName.toUpperCase(); this.dataset = {}; this.style = {}; Object.defineProperty(this.style, "setProperty", { value: (name, value) => { this.style[name] = value; } }); this.attributes = new Map(); this.listeners = new Map(); this.children = []; this.isConnected = true;
    const classes = new Set(); this.classList = { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)), contains: name => classes.has(name), toggle: (name, value) => { if (value ?? !classes.has(name)) classes.add(name); else classes.delete(name); } }; }
  setAttribute(key, value) { this.attributes.set(key, String(value)); }
  getAttribute(key) { return this.attributes.get(key) ?? null; }
  removeAttribute(key) { this.attributes.delete(key); }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  remove() { this.isConnected = false; }
  addEventListener(event, listener) { if (!this.listeners.has(event)) this.listeners.set(event, new Set()); this.listeners.get(event).add(listener); }
  removeEventListener(event, listener) { this.listeners.get(event)?.delete(listener); }
  click() { if (!this.disabled) for (const listener of this.listeners.get("click") || []) listener({ preventDefault() {} }); }
  focus() {}
}

export async function withBrowser(run, { incognito = false, profileId, storage = new Map(), windowId = "owned" } = {}) {
  const names = ["window", "document", "location", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"];
  const prior = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  const posted = [], nativeUrls = new Map(), owner = new ElementFixture();
  owner.Logger = class { info() {} warn() {} error() {} debug() {} };
  owner.location = { search: (incognito ? "?incognito=true&windowInstanceId=" : "?windowInstanceId=") + windowId, origin: "http://localhost:7070" };
  if (profileId) owner.location.search += "&browserProfileId=" + encodeURIComponent(profileId);
  owner.innerWidth = 1200; owner.AppMageWindow = { control() {} };
  owner.webkit = { messageHandlers: { browser: { postMessage(message) {
    const data = JSON.parse(message); posted.push(data);
    if (["new_tab", "navigate"].includes(data.action)) nativeUrls.set(data.tabId, data.url);
    if (data.action === "close_tab") nativeUrls.delete(data.tabId);
    // A page with nothing to lose lets its tab go; a test that decides otherwise sets owner.tryClose.
    if (data.action === "try_close_tab") queueMicrotask(() => {
      const [event, detail] = owner.tryClose?.(data) ?? ["tab:close-requested", {}];
      for (const listener of owner.listeners.get(event) || []) listener({ detail: { tabId: data.tabId, ...detail } });
    });
    // Back/Forward move the page, as a real history would (verified by the URL changing).
    if (["go_back", "go_forward"].includes(data.action) && nativeUrls.has(data.tabId)) nativeUrls.set(data.tabId, `${nativeUrls.get(data.tabId).split("#")[0]}#${data.action}-${posted.length}`);
    if (data.action === "evaluate_js") queueMicrotask(() => {
      for (const listener of owner.listeners.get("browser:ack") || []) listener({ detail: { ok: true, requestId: data.requestId, result: nativeUrls.get(data.tabId) || "about:blank" } });
    });
  } } } };
  Object.assign(globalThis, { window: owner, location: owner.location, document: { head: new ElementFixture(), documentElement: new ElementFixture(), getElementById: () => null, createElement: tag => new ElementFixture(tag), removeEventListener() {} },
    localStorage: { get length() { return storage.size; }, key: index => [...storage.keys()][index] ?? null, getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    requestAnimationFrame: callback => { queueMicrotask(callback); return 1; }, cancelAnimationFrame() {} });
  let component;
  try {
    component = new OsBrowserApp({ instanceId: "browser-owned" });
    component.setTabs = (tabs, id) => { component.tabs = tabs; component.activeTabId = id; };
    component.renderTabs = component.patchTab = component.setWindowTitle = component._updatePermissionBadge = component._updateMenu = () => {};
    component.omniboxComponent = { setValue() {}, showTexts() {}, setActiveTab() {}, focusAndSelect() {}, btnBookmark: new ElementFixture("button"), on() {}, off() {} };
    component.bookmarksBarComponent = { setActiveTab() {}, setBookmarks() {} };
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "browser-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
    component.uiController = controller;
    component._wireBusSubscriptions(); component.initializeCapabilities(); component.markCapabilitiesReady();
    await run({ component, contract: component.applicationContract, controller, owner, storage, posted, nativeUrls });
  } finally { component?.destroy(); Object.assign(globalThis, prior); }
}
