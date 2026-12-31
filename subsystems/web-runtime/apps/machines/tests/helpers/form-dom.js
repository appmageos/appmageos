// Just enough of a document to run a dialog's own render(), handlers and form fields without a browser: an innerHTML parser,
// the selectors the dialogs use (#id, .class, tag, [attr], [attr="v"], :checked, comma lists), values, events and focus.
const VOID = new Set(["input", "br", "img", "hr", "meta", "link"]);
const decode = (text) => text.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#10;/g, "\n").replace(/&amp;/g, "&");

class El {
  constructor(tag, doc) { Object.assign(this, { tag, doc, attrs: {}, children: [], parent: null, text: "", listeners: {}, style: {}, scrollTop: 0, disabled: false }); }
  get tagName() { return this.tag.toUpperCase(); }
  get id() { return this.attrs.id || ""; }
  get name() { return this.attrs.name || ""; }
  get type() { return this.tag === "input" ? this.attrs.type || "text" : this.tag; }
  set type(value) { this.attrs.type = value; }
  get offsetWidth() { return 0; }
  get className() { return this.attrs.class || ""; }
  set className(value) { this.attrs.class = value; }
  get dataset() { return Object.fromEntries(Object.entries(this.attrs).filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()), v])); }
  get checked() { return this._checked ?? "checked" in this.attrs; }
  set checked(on) {
    if (on && this.type === "radio") for (const other of this.root().all()) if (other !== this && other.type === "radio" && other.name === this.name) other._checked = false;
    this._checked = Boolean(on);
  }
  get options() { return this.all().filter(el => el.tag === "option"); }
  get value() {
    if (this.tag === "select") return (this.options.find(o => o.value === this._value) || this.options.findLast(o => "selected" in o.attrs) || this.options[0])?.value ?? "";
    return this._value ?? this.attrs.value ?? (this.tag === "textarea" || this.tag === "option" ? this.text.trim() : this.type === "radio" ? "on" : "");
  }
  set value(value) { this._value = String(value); }
  root() { let el = this; while (el.parent) el = el.parent; return el; }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  contains(el) { return el === this || this.all().includes(el); }
  matches(selector) {
    return selector.split(",").some(part => {
      const tokens = part.trim().match(/^[\w-]+|#[\w-]+|\.[\w-]+|\[[^\]]+\]|:checked/g) || [];
      return tokens.length > 0 && tokens.every(token => {
        if (token[0] === "#") return this.id === token.slice(1);
        if (token[0] === ".") return this.className.split(/\s+/).includes(token.slice(1));
        if (token === ":checked") return this.checked;
        if (token[0] === "[") { const [, name, , value] = /^\[([\w-]+)(=["']?(.*?)["']?)?\]$/.exec(token); return name in this.attrs && (value === undefined || this.attrs[name] === value); }
        return this.tag === token;
      });
    });
  }
  querySelectorAll(selector) { return this.all().filter(el => el.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  appendChild(el) { el.parent = this; this.children.push(el); return el; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(el => el !== this); this.parent = null; }
  replaceWith(el) { const at = this.parent.children.indexOf(this); el.remove(); el.parent = this.parent; this.parent.children[at] = el; this.parent = null; }
  before(el) { el.remove(); el.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, el); }
  get textContent() { return [this.text, ...this.children.map(child => child.textContent)].join(""); }
  set textContent(value) { this.children = []; this.text = String(value); }
  append(...els) { for (const el of els) this.appendChild(el); }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  getAttribute(name) { return this.attrs[name] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  async fire(type) { for (const fn of this.listeners[type] || []) await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} }); }
  focus() { this.doc.activeElement = this; }
  get innerHTML() { return ""; }
  set innerHTML(html) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    let at = this;
    for (const [, comment, close, open, attrs, text] of String(html).matchAll(/(<!--[\s\S]*?-->)|<\/([\w-]+)>|<([\w-]+)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)/g)) {
      if (comment) continue;
      if (text) { at.text += decode(text); continue; }
      if (close) { let el = at; while (el !== this && el.tag !== close) el = el.parent; if (el !== this) at = el.parent; continue; }
      const el = new El(open, this.doc);
      for (const [, name, , dq, sq] of attrs.matchAll(/([\w-]+)(\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g)) el.attrs[name] = decode(dq ?? sq ?? "");
      at.appendChild(el);
      if (!VOID.has(open)) at = el;
    }
  }
}

/** A document to install as globalThis.document, and a container to give the dialog. */
export function formDom() {
  const doc = { activeElement: null, createElement: (tag) => new El(tag, doc), addEventListener() {}, removeEventListener() {} };
  const container = doc.createElement("div");
  return { document: doc, container };
}
