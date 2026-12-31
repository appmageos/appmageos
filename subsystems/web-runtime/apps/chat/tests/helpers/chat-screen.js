// Enough of a page for Chat's own components to run: elements are found by id or class in the markup they wrote.
export class ScreenElement {
  constructor(name = "div") {
    Object.assign(this, { name, style: {}, value: "", hidden: false, disabled: false, dataset: {}, textContent: "", attributes: {}, scrollHeight: 0, isConnected: true });
    this.classes = new Set(); this.listeners = new Map(); this.found = new Map(); this.html = "";
    this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c), contains: (c) => this.classes.has(c), toggle: (c, on = !this.classes.has(c)) => { this.classes[on ? "add" : "delete"](c); return on; } };
  }
  get innerHTML() { return this.html; }
  set innerHTML(value) { this.html = String(value); this.found.clear(); }
  querySelector(selector) {
    if (this.found.has(selector)) return this.found.get(selector);
    const key = /^[#.]([\w-]+)$/u.exec(selector)?.[1];
    const tag = key && new RegExp(`<(\\w+)[^>]*\\b(?:id|class)="(?:[^"]* )?${key}(?: [^"]*)?"[^>]*>`, "u").exec(this.html);
    if (!tag) return null;
    const element = new ScreenElement(tag[1]);
    element.hidden = /\shidden(?=[\s>])/u.test(tag[0]);
    this.found.set(selector, element);
    return element;
  }
  /** The rows or buttons with this class, each with its attributes. */
  querySelectorAll(selector) {
    const key = /^\.([\w-]+)$/u.exec(selector)?.[1];
    if (!key) return [];
    if (!this.found.has(`all ${key}`)) this.found.set(`all ${key}`, [...this.html.matchAll(new RegExp(`<(\\w+)[^>]*\\bclass="(?:[^"]* )?${key}(?: [^"]*)?"[^>]*>`, "gu"))].map((tag) => {
      const element = new ScreenElement(tag[1]);
      for (const [, k, v] of tag[0].matchAll(/([\w-]+)="([^"]*)"/gu)) element.attributes[k] = v;
      return element;
    }));
    return this.found.get(`all ${key}`);
  }
  setAttribute(k, v) { this.attributes[k] = v; } getAttribute(k) { return this.attributes[k] ?? null; }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); } removeEventListener() {}
  async fire(type, event = {}) { for (const fn of this.listeners.get(type) || []) await fn({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event }); }
  click() { return this.onclick ? this.onclick() : this.fire("click"); }
  appendChild(child) { (this.children ||= []).push(child); return child; }
  focus() {} remove() { this.removed = true; } closest() { return null; } setSelectionRange() {}
}

/** Runs with a page, and leaves the globals as they were. */
export async function withPage(run) {
  const before = { document: globalThis.document, window: globalThis.window, IntersectionObserver: globalThis.IntersectionObserver };
  const body = new ScreenElement("body");
  globalThis.document = { body, createElement: (name) => new ScreenElement(name), querySelector: () => null, addEventListener() {}, removeEventListener() {} };
  globalThis.window = { innerWidth: 1280, addEventListener() {}, removeEventListener() {} };
  globalThis.IntersectionObserver = class { observe() {} disconnect() {} };
  try { return await run(body); } finally { Object.assign(globalThis, before); }
}
