// A composer on a small stand-in for the page: enough of the DOM for the composer's own code to run (elements found by
// id or class in the markup it wrote, listeners, values), so a test presses what a person presses and reads what they see.
import { MailStateStore } from "../../src/client/MailStateStore.js";
import { MailComposerModal } from "../../src/client/components/MailComposerModal.js";

/** The markup between a tag that ends at `from` and its own closing tag. */
function inside(html, from, name) {
  let depth = 1;
  const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gu"); tags.lastIndex = from;
  for (let tag; (tag = tags.exec(html));) if (!(depth += tag[1] ? -1 : 1)) return html.slice(from, tag.index);
  return "";
}

class ScreenElement {
  constructor(name = "div") {
    this.name = name; this.style = {}; this.value = ""; this.disabled = false; this.inert = false; this.dataset = {}; this.files = [];
    this.classes = new Set(); this.listeners = new Map(); this.found = new Map(); this.html = ""; this.textContent = ""; this.attributes = {};
    this.classList = { add: c => this.classes.add(c), remove: c => this.classes.delete(c), contains: c => this.classes.has(c),
      toggle: (c, on = !this.classes.has(c)) => { if (on) this.classes.add(c); else this.classes.delete(c); return on; } };
  }
  get innerHTML() { return this.html; }
  set innerHTML(value) { this.html = String(value); this.found.clear(); }
  get innerText() { return this.html.replace(/<\/p>\s*<p>/gu, "\n\n").replace(/<br>/gu, "\n").replace(/<[^>]+>/gu, ""); }
  querySelector(selector) {
    if (this.found.has(selector)) return this.found.get(selector);
    const key = selector.replace(/^[#.]/u, "");
    const tag = new RegExp(`<(\\w+)[^>]*\\b(?:id|class)="(?:[^"]* )?${key}(?: [^"]*)?"[^>]*>`, "u").exec(this.html);
    if (!tag) return null;
    const element = new ScreenElement(tag[1]);
    element.value = /\bvalue="([^"]*)"/u.exec(tag[0])?.[1] ?? "";
    for (const c of (/\bclass="([^"]*)"/u.exec(tag[0])?.[1] || "").split(/\s+/u)) if (c) element.classes.add(c);
    if (tag[1] === "select") element.value = /<option value="([^"]*)" selected/u.exec(this.html)?.[1] ?? /<option value="([^"]*)"/u.exec(this.html)?.[1] ?? "";
    element.html = inside(this.html, tag.index + tag[0].length, tag[1]);
    this.found.set(selector, element);
    return element;
  }
  querySelectorAll() { return []; }
  setAttribute(k, v) { this.attributes[k] = v; } getAttribute(k) { return this.attributes[k] ?? null; } removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(f => f !== fn)); }
  async fire(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) || [])]) await fn({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  appendChild(child) { child.onerror?.(new Error("no script on this page")); return child; }
  focus() { this.focused = true; } remove() {} closest() { return null; } click() { return this.fire("click"); }
}

/** @param {(method: string, args: object) => any} answer what the session server answers */
export async function openScreen(answer = () => ({}), draft = null, { accounts = [{ accountId: "acc_1", accountLabel: "Me", email: "me@example.com" }] } = {}) {
  const before = { document: globalThis.document, window: globalThis.window, FileReader: globalThis.FileReader };
  const page = new ScreenElement("body");
  globalThis.document = { createElement: name => new ScreenElement(name), head: page, body: page, addEventListener() {}, removeEventListener() {} };
  globalThis.window = { DOMPurify: { addHook() {}, removeHook() {}, sanitize: html => html }, addEventListener() {}, removeEventListener() {} };
  globalThis.FileReader = class { readAsDataURL(file) { queueMicrotask(() => { if (file.unreadable) return this.onerror(new Error("gone")); this.result = `data:x;base64,${Buffer.from(file.bytes || "").toString("base64")}`; this.onload(); }); } };
  const calls = [];
  const store = new MailStateStore({ rpc: async (method, args) => { calls.push([method, structuredClone(args)]); return answer(method, args); } });
  store.setState({ accounts });
  const composer = new MailComposerModal(store, null);
  const screen = {
    store, composer, calls, called: method => calls.filter(([m]) => m === method).map(([, args]) => args),
    get: id => composer.container.querySelector(id.startsWith(".") ? id : `#${id}`),
    /** What the person sees in a field: the names on its pills. */
    pills: type => [...(composer.container.querySelector(`#${type}-pill-list`)?.innerHTML || "").matchAll(/pill-text">([^<]*)</gu)].map(m => m[1]),
    files: () => [...(composer.container.querySelector("#composer-attachments-row")?.innerHTML || "").matchAll(/att-chip-name">([^<]*)</gu)].map(m => m[1]),
    /** Presses the ✕ of the nth pill or file as it is drawn now. */
    async pressRemove(field, index) {
      const isFile = field === "attachments";
      const html = composer.container.querySelector(isFile ? "#composer-attachments-row" : `#${field}-pill-list`).innerHTML;
      const buttons = [...html.matchAll(isFile ? /class="att-chip-remove"[^>]*data-index="(\d+)"/gu : /class="pill-remove"[^>]*data-type="\w+" data-index="(\d+)"/gu)];
      const button = { getAttribute: name => name === "data-type" ? field : buttons[index][1] };
      await screen.get(".mail-composer-window").fire("click", { target: { closest: selector => selector === (isFile ? ".att-chip-remove" : ".pill-remove") ? button : null } });
    },
    async addPerson(type, address) { const input = screen.get(`${type}-input`); input.value = address; await input.fire("keydown", { key: "Enter" }); },
    async type(text) { const editor = screen.get("composer-editor"); editor.innerHTML = text; await editor.fire("input"); },
    settle: (ms = 0) => new Promise(resolve => setTimeout(resolve, ms)),
    leave() { composer.destroy(); store.destroy(); Object.assign(globalThis, before); }
  };
  store.openComposer(draft);
  await screen.settle(5);
  return screen;
}
