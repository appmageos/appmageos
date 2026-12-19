import { OsSettingsShell } from "../../src/client/components/OsSettingsShell.js";

/** A small element: classes, attributes, style, dataset, text and key listeners. */
export function fakeElement({ tab, text = "", cls = "" } = {}) {
  const classes = new Set(cls.split(" ").filter(Boolean));
  const attrs = new Map();
  const listeners = {};
  return {
    textContent: text, dataset: tab ? { tab } : {}, style: {}, id: "", hidden: false, value: "", scrolled: 0,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute(name, value) { attrs.set(name, String(value)); }, getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    removeAttribute(name) { attrs.delete(name); }, hasAttribute: (name) => attrs.has(name),
    scrollIntoView() { this.scrolled += 1; }, focus() {}, blur() {},
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    key(key) { const event = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; (listeners.keydown || []).forEach((fn) => fn(event)); return event; },
  };
}

export function searchShell(labels = ["Appearance", "Wi-Fi", "Security"], tabs = ["appearance", "wifi", "security"]) {
  const shell = Object.create(OsSettingsShell.prototype);
  const buttons = labels.map((textContent, index) => fakeElement({ tab: tabs[index], text: textContent, cls: "sidebar-btn" }));
  const sections = buttons.map(button => ({ style: {}, querySelector: () => button.style.display === "none" ? null : button }));
  const input = fakeElement();
  const empty = fakeElement({ cls: "settings-search-empty" });
  const nav = fakeElement({ cls: "sidebar-nav" });
  const rows = [fakeElement({ cls: "settings-row", text: "Reduce motion Turn off animations" }), fakeElement({ cls: "settings-row", text: "Wi-Fi power On" })];
  const content = { querySelectorAll: () => rows };
  const root = {
    querySelector: selector => ({ "#settings-search-input": input, ".settings-search-empty": empty, ".sidebar-nav": nav, ".settings-content": content })[selector] || null,
    querySelectorAll: selector => selector === ".settings-nav-section" ? sections
      : selector.endsWith(".search-highlight") ? buttons.filter((b) => b.classList.contains("search-highlight")) : buttons,
  };
  Object.assign(shell, { element: root, searchQuery: "", config: {}, activeTab: "appearance", t: (key, p) => key.replace("{query}", p?.query ?? "") });
  return { shell, buttons, sections, input, empty, rows };
}

