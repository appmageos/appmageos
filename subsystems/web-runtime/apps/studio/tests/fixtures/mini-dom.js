// Just enough of a page for a test to use Studio's window the way a person does: markup is parsed, fields are found by
// their label and buttons by the words on them, and a press runs what the button runs. No layout and no styles.
const VOID = new Set(["img", "input", "br", "hr", "link", "meta", "source"]);
const REFLECT = ["id", "type", "title", "name", "src", "href", "rel", "role", "min", "max", "step", "alt", "loading", "decoding"];
const camel = s => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const kebab = s => s.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);
const decode = s => s.replace(/&(lt|gt|quot|#39|#x27|amp);/g, (_, e) => ({ lt: "<", gt: ">", quot: "\"", "#39": "'", "#x27": "'", amp: "&" }[e]));

class Element extends EventTarget {
  constructor(doc, tag) {
    super();
    this.ownerDocument = doc;
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
    this.attrs = new Map();
    this.childNodes = [];
    this.parentElement = null;
    this.style = { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } };
    this.scrollLeft = 0;
    this.dataset = new Proxy({}, {
      get: (_, k) => (typeof k === "string" ? this.attrs.get(`data-${kebab(k)}`) : undefined),
      set: (_, k, v) => (this.attrs.set(`data-${kebab(k)}`, String(v)), true),
      deleteProperty: (_, k) => (this.attrs.delete(`data-${kebab(k)}`), true),
      has: (_, k) => this.attrs.has(`data-${kebab(k)}`),
      ownKeys: () => [...this.attrs.keys()].filter(k => k.startsWith("data-")).map(k => camel(k.slice(5))),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    });
    const names = () => (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    const put = list => this.attrs.set("class", list.join(" "));
    this.classList = {
      contains: c => names().includes(c), add: (...c) => put([...new Set([...names(), ...c])]), remove: (...c) => put(names().filter(n => !c.includes(n))),
      toggle: (c, on = !names().includes(c)) => { put(on ? [...new Set([...names(), c])] : names().filter(n => n !== c)); return on; },
    };
  }

  // ── attributes ──
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.get(k) ?? null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  toggleAttribute(k, on = !this.attrs.has(k)) { if (on) this.attrs.set(k, ""); else this.attrs.delete(k); return on; }
  get className() { return this.attrs.get("class") ?? ""; }
  set className(v) { this.attrs.set("class", String(v)); }

  // ── the tree ──
  get children() { return this.childNodes.filter(n => n instanceof Element); }
  get firstElementChild() { return this.children[0] ?? null; }
  get isConnected() { for (let e = this; e; e = e.parentElement) if (e.top) return true; return false; }
  get textContent() { return this.childNodes.map(n => (n instanceof Element ? n.textContent : n.text)).join(""); }
  set textContent(v) { this.replaceChildren(...(String(v) ? [String(v)] : [])); }
  adopt(nodes) { return nodes.map(n => { if (!(n instanceof Element)) return { text: String(n?.text ?? n) }; n.remove(); n.parentElement = this; return n; }); }
  append(...nodes) { this.childNodes.push(...this.adopt(nodes)); }
  appendChild(node) { this.append(node); return node; }
  prepend(...nodes) { const adopted = this.adopt(nodes); this.childNodes.unshift(...adopted); }
  replaceChildren(...nodes) { for (const c of this.children) c.parentElement = null; this.childNodes = []; this.append(...nodes); }
  remove() { const p = this.parentElement; if (p) p.childNodes = p.childNodes.filter(n => n !== this); this.parentElement = null; }
  contains(other) { for (let e = other; e; e = e.parentElement) if (e === this) return true; return false; }
  set innerHTML(html) { this.replaceChildren(); parse(this, String(html)); }

  // ── finding ──
  matches(selector) { return selector.split(",").some(s => matchPath(this, s.trim().split(/\s+(?![^[]*\])/))); }
  closest(selector) { for (let e = this; e; e = e.parentElement) if (e.matches(selector)) return e; return null; }
  querySelectorAll(selector) { const out = []; const walk = e => { for (const c of e.children) { if (c.matches(selector)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  // ── fields and actions ──
  get value() {
    if (this.localName !== "select") return this.typed ?? this.getAttribute("value") ?? "";
    const options = this.querySelectorAll("option");
    return this.typed ?? (options.find(o => o.selected ?? o.hasAttribute("selected")) ?? options[0])?.value ?? "";
  }
  set value(v) { this.typed = String(v); if (this.localName === "option") this.setAttribute("value", v); }
  get checked() { return this.ticked ?? this.hasAttribute("checked"); }
  set checked(v) { this.ticked = Boolean(v); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() {}
  click() { if (this.disabled) return; this.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); this.onclick?.(); }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatchEvent(new Event("close")); }
  getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get clientWidth() { return 800; }
}
for (const k of REFLECT) Object.defineProperty(Element.prototype, k, { get() { return this.getAttribute(k) ?? ""; }, set(v) { this.setAttribute(k, v); } });
for (const k of ["hidden", "disabled"]) Object.defineProperty(Element.prototype, k, { get() { return this.hasAttribute(k); }, set(v) { this.toggleAttribute(k, Boolean(v)); } });

function matchPath(el, path) {
  if (!matchOne(el, path[path.length - 1])) return false;
  if (path.length === 1) return true;
  for (let e = el.parentElement; e; e = e.parentElement) if (matchPath(e, path.slice(0, -1))) return true;
  return false;
}

function matchOne(el, simple) {
  const parts = simple.match(/^[a-z][a-z0-9]*|[.#][\w-]+|\[[^\]]+\]/gi) ?? [];
  if (parts.join("") !== simple) throw new Error(`mini-dom does not know the selector "${simple}"`);
  return parts.every(p => {
    if (p[0] === ".") return el.classList.contains(p.slice(1));
    if (p[0] === "#") return el.id === p.slice(1);
    if (p[0] !== "[") return el.localName === p.toLowerCase();
    const [, name, , value] = /^\[([\w-]+)(=["']?([^"']*)["']?)?\]$/.exec(p);
    return value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value;
  });
}

function parse(root, html) {
  let at = root;
  for (const [, close, open, attrs, , text] of html.matchAll(/<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[\w-]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi)) {
    if (text !== undefined) { if (text.trim()) at.append(decode(text.replace(/\s+/g, " "))); }
    else if (close) { while (at !== root && at.localName !== close.toLowerCase()) at = at.parentElement; if (at !== root) at = at.parentElement; }
    else {
      const el = new Element(root.ownerDocument, open);
      for (const [, name, , a, b, c] of attrs.matchAll(/([\w-]+)(=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) el.setAttribute(name, decode(a ?? b ?? c ?? ""));
      at.append(el);
      if (!VOID.has(el.localName)) at = el;
    }
  }
}

export function miniDocument() {
  const doc = new EventTarget();
  doc.defaultView = { setTimeout: () => 0, clearTimeout() {}, devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  doc.createElement = tag => new Element(doc, tag);
  doc.createTextNode = text => ({ text: String(text) });
  for (const part of ["documentElement", "head", "body"]) { doc[part] = new Element(doc, part === "documentElement" ? "html" : part); doc[part].top = true; }
  doc.activeElement = doc.body;
  doc.querySelector = s => doc.body.querySelector(s) ?? doc.head.querySelector(s);
  doc.querySelectorAll = s => [...doc.head.querySelectorAll(s), ...doc.body.querySelectorAll(s)];
  return doc;
}

// ── what a person sees ──
const words = el => el.textContent.replace(/\s+/g, " ").trim();
export const visible = el => { for (let e = el; e; e = e.parentElement) if (e.hidden) return false; return true; };

/** The button with these words, seen in `where`; without one the test says so, as a person would. */
export function button(where, label) {
  const found = where.querySelectorAll("button").find(b => visible(b) && (words(b) === label || b.getAttribute("aria-label") === label));
  if (!found) throw new Error(`there is no "${label}" button to press`);
  return found;
}
export function press(where, label) {
  const b = button(where, label);
  if (b.disabled) throw new Error(`the "${label}" button is grey`);
  b.click();
}
/** The field with this label. */
export function field(where, label) {
  const found = where.querySelectorAll("label").find(l => visible(l) && l.querySelector("span") && words(l.querySelector("span")) === label);
  if (!found) throw new Error(`there is no field "${label}"`);
  return found.querySelector("input") ?? found.querySelector("select");
}
export function set(where, label, value) {
  const el = field(where, label);
  if (typeof value === "boolean") el.checked = value; else el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
/** The text a person can read in `where`. */
export const seen = el => (el.hidden ? "" : el.childNodes.map(n => (n.text !== undefined ? n.text : seen(n))).join(" ")).replace(/\s+/g, " ").trim();
