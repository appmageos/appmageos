// An app's own dialogs keep the keyboard, and cards, rows and menus that had only a click handler can be used with it.
import test from "node:test";
import assert from "node:assert/strict";
import { holdModal, pressKeys } from "../src/client/core/KeyboardAccess.js";

/** Just enough of a page: a tree, focus, listeners, and clicks that go up to the document. Selectors are tag or .class lists. */
function page() {
  const listeners = [];
  const doc = { activeElement: null, addEventListener: (type, run) => listeners.push([type, run]), removeEventListener: (type, run) => { const at = listeners.findIndex(l => l[0] === type && l[1] === run); if (at >= 0) listeners.splice(at, 1); } };
  const fire = (event) => { for (const [type, run] of [...listeners]) if (type === event.type) run(event); };
  const fits = (el, selector) => selector.split(",").some(part => { const one = part.trim().replace(/:not\(.*$/u, "").replace(/\[.*$/u, ""); return part.trim().startsWith("[tabindex]") ? el.attrs.tabindex !== undefined : one && (one[0] === "." ? el.classList.includes(one.slice(1)) : el.tagName === one.toUpperCase()); });
  const make = (tag, classes = "", text = "") => {
    const el = { nodeType: 1, tagName: tag.toUpperCase(), classList: classes.split(" "), attrs: {}, dataset: {}, children: [], parent: null, text, shown: true, clicks: 0, ownerDocument: doc,
      get textContent() { return this.text + this.children.map(c => c.textContent).join(""); },
      get isConnected() { return this === doc.body || Boolean(this.parent?.isConnected); },
      getClientRects() { return this.shown && (!this.parent || this.parent.shown) ? [1] : []; },
      add(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } return this; },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; if (doc.activeElement && !doc.activeElement.isConnected) doc.activeElement = doc.body; },
      contains(other) { for (let at = other; at; at = at.parent) if (at === this) return true; return false; },
      matches(selector) { return fits(this, selector); },
      closest(selector) { for (let at = this; at; at = at.parent) if (fits(at, selector)) return at; return null; },
      querySelectorAll(selector) { return this.children.flatMap(c => [...(fits(c, selector) ? [c] : []), ...c.querySelectorAll(selector)]); },
      querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
      hasAttribute(name) { return name in this.attrs; }, setAttribute(name, value) { this.attrs[name] = value; },
      focus() { doc.activeElement = this; }, dispatchEvent(event) { fire(event); },
      click() { this.clicks += 1; const event = { type: "click", target: this, detail: 0 }; fire(event); this.onclick?.(event); } };
    return el;
  };
  doc.body = doc.activeElement = make("body");
  doc.querySelectorAll = s => doc.body.querySelectorAll(s);
  doc.querySelector = s => (s === "dialog[open]" ? null : doc.body.querySelector(s));
  const key = (name, extra = {}) => { const event = { type: "keydown", key: name, target: doc.activeElement, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...extra }; fire(event); return event; };
  return { doc, make, key, listeners };
}
const later = () => new Promise(resolve => setTimeout(resolve, 2));

test("a dialog keeps Tab inside, closes on Escape and gives the focus back", async () => {
  const { doc, make, key, listeners } = page();
  const opener = make("button", "opener"), dialog = make("div", "dialog"), close = make("button", "close"), field = make("input"), send = make("button", "send");
  doc.body.add(opener, dialog.add(close, field, send));
  opener.focus();
  holdModal(dialog);
  await later();
  assert.equal(doc.activeElement, field, "it starts at the first field");
  send.focus(); key("Tab"); assert.equal(doc.activeElement, close);
  key("Tab", { shiftKey: true }); assert.equal(doc.activeElement, send);
  opener.focus(); key("Tab"); assert.equal(doc.activeElement, close, "from outside it goes in");
  key("Escape");
  assert.equal(dialog.isConnected, false);
  assert.equal(doc.activeElement, opener);
  assert.equal(listeners.length, 0, "nothing is left behind");
});

test("only the topmost dialog closes, and not while it is busy", async () => {
  const { doc, make, key } = page();
  const below = make("div").add(make("button")), above = make("div").add(make("button"));
  doc.body.add(below, above);
  let busy = true;
  holdModal(below); holdModal(above, { busy: () => busy });
  await later();
  key("Escape"); assert.ok(above.isConnected);
  busy = false;
  key("Escape"); assert.deepEqual([above.isConnected, below.isConnected], [false, true]);
  key("Escape"); assert.equal(below.isConnected, false);
});

test("a row with only a click handler is a button for the keyboard, and keeps the focus through a redraw", async () => {
  const { doc, make, key } = page();
  const list = make("div"), row = make("div", "row", "Paint");
  doc.body.add(list.add(row));
  let again;
  row.onclick = () => { row.remove(); again = make("div", "row", "Paint"); list.add(again); };
  const stop = pressKeys(doc.body, { press: ".row" });
  assert.deepEqual(row.attrs, { tabindex: "0", role: "button" });
  row.focus(); key("Enter");
  assert.equal(row.clicks, 1);
  await later();
  assert.equal(doc.activeElement, again);
  stop();
});

test("a menu opened by keyboard is entered, walked with the arrows and closed with Escape", async () => {
  const { doc, make, key } = page();
  const button = make("button", "new"), menu = make("div", "menu"), items = [make("div", "item", "a"), make("div", "item", "b")];
  menu.shown = false;
  doc.body.add(button, menu.add(...items));
  button.onclick = () => { menu.shown = true; };
  doc.body.onclick = () => { menu.shown = false; };
  pressKeys(doc.body, { press: ".item", menus: ".menu" });
  assert.equal(items[0].attrs.role, "menuitem");
  button.focus(); button.click();
  await later();
  assert.equal(doc.activeElement, items[0]);
  key("ArrowDown"); assert.equal(doc.activeElement, items[1]);
  key("ArrowDown"); assert.equal(doc.activeElement, items[0]);
  key("Escape");
  assert.equal(menu.shown, false);
  assert.equal(doc.activeElement, button);
});
