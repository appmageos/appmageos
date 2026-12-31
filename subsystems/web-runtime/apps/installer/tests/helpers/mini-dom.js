// A small DOM for keyboard tests: parses the installer's real markup and supports what the
// keyboard walkthrough needs (selectors with tag, #id, .class, [attr], [attr="v"], :not(),
// descendant and child combinators, lists; focus, Tab order, click, submit, keydown).
// Not a browser: no layout, no styles, no default actions except the ones written here.

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const RAW = new Set(["style", "script"]);

class MiniEvent {
  constructor(type, init = {}) { Object.assign(this, { bubbles: true, ...init, type, defaultPrevented: false, propagationStopped: false }); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class MiniNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.children = []; this.listeners = new Map(); }
  addEventListener(type, fn) { this.listeners.set(type, [...(this.listeners.get(type) || []), fn]); }
  removeEventListener(type, fn) { this.listeners.set(type, (this.listeners.get(type) || []).filter(f => f !== fn)); }
  dispatchEvent(event) {
    event.target ||= this;
    for (let node = this; node; node = event.bubbles ? node.parentNode : null) {
      event.currentTarget = node;
      for (const fn of node.listeners.get(event.type) || []) fn.call(node, event);
      if (event.propagationStopped) break;
    }
    return !event.defaultPrevented;
  }
  contains(other) { for (let n = other; n; n = n.parentNode) if (n === this) return true; return false; }
  *descendants() { for (const child of this.children) { yield child; yield* child.descendants(); } }
  querySelectorAll(selector) { return [...this.descendants()].filter(el => el.matches(selector)); }
  querySelector(selector) { for (const el of this.descendants()) if (el.matches(selector)) return el; return null; }
  set innerHTML(html) { for (const c of this.children) c.parentNode = null; this.children = []; parseInto(this, String(html)); }
  get innerHTML() { return ""; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; }
}

export class MiniElement extends MiniNode {
  constructor(doc, tag, attrs = new Map()) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this._value = attrs.get("value") ?? "";
    this._checked = attrs.has("checked");
    this.text = "";
    this.style = { setProperty() {}, removeProperty() {} };
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  toggleAttribute(k, on) { if (on ?? !this.attrs.has(k)) this.attrs.set(k, ""); else this.attrs.delete(k); }
  get id() { return this.getAttribute("id") || ""; }
  set id(v) { this.setAttribute("id", v); }
  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", v); }
  get classList() {
    const el = this;
    const list = () => el.className.split(/\s+/u).filter(Boolean);
    return {
      contains: c => list().includes(c),
      add: (...c) => el.setAttribute("class", [...new Set([...list(), ...c])].join(" ")),
      remove: (...c) => el.setAttribute("class", list().filter(x => !c.includes(x)).join(" ")),
      toggle: (c, on) => { const has = list().includes(c); const want = on ?? !has; if (want && !has) el.classList.add(c); if (!want && has) el.classList.remove(c); return want; },
    };
  }
  get dataset() {
    const el = this;
    return new Proxy({}, {
      get: (_, key) => el.getAttribute(`data-${String(key).replace(/[A-Z]/gu, m => `-${m.toLowerCase()}`)}`) ?? undefined,
      set: (_, key, v) => { el.setAttribute(`data-${String(key).replace(/[A-Z]/gu, m => `-${m.toLowerCase()}`)}`, v); return true; },
    });
  }
  get type() { return (this.getAttribute("type") || (this.tagName === "BUTTON" ? "submit" : this.tagName === "INPUT" ? "text" : "")).toLowerCase(); }
  set type(v) { this.setAttribute("type", v); }
  get value() { return this._value; }
  set value(v) { this._value = String(v); }
  get checked() { return this._checked; }
  set checked(v) { this._checked = Boolean(v); }
  get disabled() { return this.hasAttribute("disabled"); }
  set disabled(v) { this.toggleAttribute("disabled", Boolean(v)); }
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(v) { this.toggleAttribute("hidden", Boolean(v)); }
  get open() { return this.hasAttribute("open"); }
  set open(v) { this.toggleAttribute("open", Boolean(v)); }
  get name() { return this.getAttribute("name") || ""; }
  get isContentEditable() { return this.getAttribute("contenteditable") === "true" || this.getAttribute("contenteditable") === ""; }
  get isConnected() { return Boolean(this.ownerDocument.body.contains(this)); }
  get textContent() { return [this.text, ...this.children.map(c => c.textContent)].join(" ").replace(/\s+/gu, " ").trim(); }
  set textContent(v) { this.children = []; this.text = String(v); }
  get form() {
    const id = this.getAttribute("form");
    if (id) return this.ownerDocument.getElementById(id);
    return this.closest("form");
  }
  get elements() { return this.querySelectorAll("input, select, textarea, button"); }
  closest(selector) { for (let n = this; n instanceof MiniElement; n = n.parentNode) if (n.matches(selector)) return n; return null; }
  matches(selector) { return splitList(selector).some(complex => matchComplex(this, parseComplex(complex))); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10, x: 0, y: 0 }; }
  scrollIntoView() {}
  focus() { if (this.disabled) return; const doc = this.ownerDocument; const was = doc.activeElement; if (was === this) return; doc.activeElement = this; was?.dispatchEvent?.(new MiniEvent("focusout", { relatedTarget: this })); this.dispatchEvent(new MiniEvent("focus", { bubbles: false })); this.dispatchEvent(new MiniEvent("focusin")); }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  click() {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.type === "checkbox") { this.checked = !this.checked; }
    if (this.tagName === "INPUT" && this.type === "radio") { this.check(); }
    const ok = this.dispatchEvent(new MiniEvent("click"));
    if (this.tagName === "INPUT" && (this.type === "checkbox" || this.type === "radio")) this.dispatchEvent(new MiniEvent("change"));
    if (ok && this.tagName === "BUTTON" && this.type === "submit") this.form?.requestSubmit(this);
    if (ok && this.tagName === "SUMMARY") { const d = this.closest("details"); if (d) d.open = !d.open; }
  }
  /** A radio taking the check: the others of its group lose it. */
  check() {
    const root = this.closest("form") || this.ownerDocument.body;
    for (const other of root.querySelectorAll(`input[type="radio"][name="${this.name}"]`)) other.checked = other === this;
  }
  requestSubmit(submitter = null) { this.dispatchEvent(new MiniEvent("submit", { submitter })); }
  /** A key press on this element, with the browser's own default actions that matter here. */
  key(key, init = {}) {
    const event = new MiniEvent("keydown", { key, ...init });
    this.dispatchEvent(event);
    if (event.defaultPrevented) return event;
    const tag = this.tagName, type = this.type;
    if (key === "Enter" && tag === "BUTTON") this.click();
    else if (key === "Enter" && tag === "INPUT" && ["text", "password", "email", "search", "url", "tel", "number"].includes(type) && this.form) {
      // Implicit submission: the form's (first) submit button.
      const form = this.form;
      const submit = [...this.ownerDocument.body.querySelectorAll('button[type="submit"], button:not([type])')].find(b => b.form === form && !b.disabled);
      if (submit) form.requestSubmit(submit);
    } else if (key === " " && (tag === "BUTTON" || (tag === "INPUT" && type === "checkbox"))) this.click();
    else if (tag === "INPUT" && type === "radio" && ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(key)) {
      const root = this.closest("form") || this.ownerDocument.body;
      const group = root.querySelectorAll(`input[type="radio"][name="${this.name}"]`).filter(r => !r.disabled);
      const step = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1;
      const next = group[(group.indexOf(this) + step + group.length) % group.length];
      next.focus(); next.check(); next.dispatchEvent(new MiniEvent("change"));
    }
    return event;
  }
}

export class MiniDocument extends MiniNode {
  constructor() {
    super(null);
    this.ownerDocument = this;
    this.documentElement = new MiniElement(this, "html");
    this.body = new MiniElement(this, "body");
    this.documentElement.children.push(this.body);
    this.body.parentNode = this.documentElement;
    this.documentElement.parentNode = this;
    this.children = [this.documentElement];
    this.activeElement = this.body;
  }
  createElement(tag) { return new MiniElement(this, tag); }
  getElementById(id) { return this.querySelector(`#${id}`); }
}

/** The elements a Tab press visits, in order (tabindex 0 or none on focusable elements). */
export function tabOrder(root) {
  const focusable = "button, a[href], input, select, textarea, summary, [tabindex]";
  return root.querySelectorAll(focusable).filter(el => {
    if (el.disabled || el.getAttribute("tabindex") === "-1") return false;
    if (el.tagName === "INPUT" && el.type === "hidden") return false;
    for (let n = el; n instanceof MiniElement; n = n.parentNode) if (n.hidden || n.getAttribute("aria-hidden") === "true") return false;
    return true;
  });
}

/** Press Tab (or Shift+Tab): focus moves to the next control in Tab order. */
export function pressTab(doc, root, { shift = false } = {}) {
  const order = tabOrder(root);
  const index = order.indexOf(doc.activeElement);
  const next = shift ? order[index <= 0 ? order.length - 1 : index - 1] : order[index < 0 ? 0 : (index + 1) % order.length];
  next?.focus();
  return next;
}

// ── parsing ──

function parseInto(parent, html) {
  const doc = parent.ownerDocument;
  const stack = [parent];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>/"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*(\/?)>|([^<]+)/gu;
  let m;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[1]) {
      const tag = m[1].toUpperCase();
      const at = stack.map(n => n.tagName).lastIndexOf(tag);
      if (at > 0) stack.length = at;
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = new Map();
      for (const a of (m[3] || "").matchAll(/([^\s=>/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/gu)) {
        attrs.set(a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ""));
      }
      const el = new MiniElement(doc, tag, attrs);
      el.parentNode = top; top.children.push(el);
      if (RAW.has(tag)) {
        const end = html.indexOf(`</${tag}`, re.lastIndex);
        re.lastIndex = end < 0 ? html.length : end;
        stack.push(el);
      } else if (!VOID.has(tag) && !m[4]) stack.push(el);
    } else if (m[5] && top instanceof MiniElement) {
      if (top.tagName === "TEXTAREA") top._value += decode(m[5]);
      top.text += decode(m[5]);
    }
  }
}

const decode = s => s.replace(/&quot;/gu, '"').replace(/&#39;/gu, "'").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&");

// ── selectors ──

function splitList(selector, sep = ",") {
  const parts = []; let depth = 0, quote = null, cur = "";
  for (const ch of String(selector)) {
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (ch === sep && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const cache = new Map();
function parseComplex(text) {
  if (cache.has(text)) return cache.get(text);
  // Tokens: compound selectors joined by " " or ">".
  const out = []; let depth = 0, quote = null, cur = "", combinator = " ";
  const push = () => { if (cur.trim()) { out.push({ combinator, compound: cur.trim() }); cur = ""; } };
  for (const ch of text) {
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (depth === 0 && (ch === " " || ch === ">")) {
      if (cur.trim()) { push(); combinator = " "; }
      if (ch === ">") combinator = ">";
      continue;
    }
    cur += ch;
  }
  push();
  cache.set(text, out);
  return out;
}

function matchComplex(el, parts, i = parts.length - 1) {
  if (!matchCompound(el, parts[i].compound)) return false;
  if (i === 0) return true;
  if (parts[i].combinator === ">") return el.parentNode instanceof MiniElement && matchComplex(el.parentNode, parts, i - 1);
  for (let p = el.parentNode; p instanceof MiniElement; p = p.parentNode) if (matchComplex(p, parts, i - 1)) return true;
  return false;
}

function matchCompound(el, compound) {
  const re = /^(\*|[a-zA-Z][a-zA-Z0-9-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]|:not\(((?:[^()]|\([^()]*\))*)\)|:([\w-]+)/gu;
  let m, consumed = 0;
  while ((m = re.exec(compound))) {
    if (m.index !== consumed) throw new Error(`mini-dom: unsupported selector "${compound}"`);
    consumed = re.lastIndex;
    if (m[1] && m[1] !== "*" && el.tagName !== m[1].toUpperCase()) return false;
    if (m[2] && el.id !== m[2]) return false;
    if (m[3] && !el.classList.contains(m[3])) return false;
    if (m[4]) {
      const has = el.hasAttribute(m[4]);
      if (!m[5]) { if (!has) return false; continue; }
      const want = m[6] ?? m[7] ?? m[8], v = el.getAttribute(m[4]);
      if (v == null) return false;
      if (m[5] === "=" && v !== want) return false;
      if (m[5] === "^=" && !v.startsWith(want)) return false;
      if (m[5] === "*=" && !v.includes(want)) return false;
      if (m[5] === "~=" && !v.split(/\s+/u).includes(want)) return false;
    }
    if (m[9] !== undefined && el.matches(m[9])) return false;
    if (m[10]) {
      if (m[10] === "checked" && !el.checked) return false;
      if (m[10] === "disabled" && !el.disabled) return false;
      if (!["checked", "disabled"].includes(m[10])) throw new Error(`mini-dom: unsupported pseudo-class :${m[10]}`);
    }
  }
  if (consumed !== compound.length) throw new Error(`mini-dom: unsupported selector "${compound}"`);
  return true;
}

export { MiniEvent };
