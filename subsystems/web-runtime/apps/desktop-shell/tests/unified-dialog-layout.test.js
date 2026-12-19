// The shared dialog (OsUnifiedDialog), reviewed 2026-12-16 on "Continue without your AppMage
// Account?", where the alignment looked wrong. The card was see-through (the page behind showed
// through the body text), lists were faked with "•" lines whose wrapped lines did not indent, and
// the focus ring was doubled. Fixed at the shared layer, so every dialog gets it:
//   - an opaque card over a dimming backdrop;
//   - optional `items` (a real list, hanging indent) and `detail` (a trailing note) after the message;
//   - one content edge, one focus ring, logical (RTL-safe) layout, motion only when allowed.
// A message-only dialog renders exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import { OsUnifiedDialog } from "../src/client/components/overlays/OsUnifiedDialog.js";
import { DesktopComponentBase } from "../../system-ui-server/src/client/components/DesktopComponentBase.js";

class FakeNode {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {}; this.className = ""; this.textContent = ""; this.htmlSet = false; this.classList = { add: c => { this.className += ` ${c}`; }, toggle() {} }; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(event, handler) { (this.listeners[event] ||= []).push(handler); }
  removeEventListener() {}
  set innerHTML(value) { this.htmlSet = true; this.children = [...String(value).matchAll(/<(\w+)/g)].map(m => new FakeNode(m[1])); }
  querySelector(selector) { return this.all().find(node => node.tag === selector || (selector.startsWith("[data-action") && node.dataset.action)) || null; }
  querySelectorAll() { return []; }
  all() { return this.children.flatMap(child => [child, ...child.all()]); }
  focus() {}
}

function open(t, props) {
  const old = globalThis.document;
  globalThis.document = { activeElement: null, createElement: tag => new FakeNode(tag) };
  t.after(() => { globalThis.document = old; });
  const view = Object.create(OsUnifiedDialog.prototype);
  view.t = s => s;
  view.rpc = async () => {};
  view.element = new FakeNode("section");
  view.activate({ requestId: "r1", generation: 1, props });
  const nodes = view.element.all();
  const card = nodes.find(n => n.className === "oud-card");
  const copy = nodes.find(n => n.className === "oud-copy");
  return { card, copy, nodes };
}

/** The declarations of one rule in the component's stylesheet. */
function rule(selector) {
  const css = OsUnifiedDialog.styles;
  const at = css.indexOf(`${selector} {`);
  assert.notEqual(at, -1, `${selector} rule`);
  return css.slice(at, css.indexOf("}", at));
}

test("the card is opaque in every theme, and the backdrop dims the page behind", () => {
  const card = rule("    .oud-card");
  const background = card.match(/\n\s*background:([\s\S]*?);/)?.[1] || "";
  // The theme's tint over its solid surface over the colour scheme's opaque canvas: whatever a
  // theme sets (--os-surface-overlay is rgba(…, 0.9) in Orion, 0.75 in Cupertino), the last
  // layer is opaque, so no text behind the dialog shows through its body.
  assert.match(background, /,\s*Canvas\s*$/, "the final background layer is the opaque canvas colour");
  assert.match(background, /var\(--os-surface-1/);
  assert.doesNotMatch(card, /backdrop-filter/, "no see-through glass card");
  assert.doesNotMatch(background, /transparent\s*$/);
  const scrim = rule("    .oud");
  assert.match(scrim, /background: color-mix\(in srgb, var\(--os-scrim-color[^)]*\) (\d+)%, transparent\)/);
  assert.ok(Number(scrim.match(/var\(--os-scrim-color[^)]*\) (\d+)%/)[1]) >= 50, "the page behind is clearly dimmed");
});

test("items render as a real list between the message and the trailing note, as text only", t => {
  const { card, copy } = open(t, {
    type: "confirm", title: "Continue without your AppMage Account?",
    message: "If you continue without it, you won't have:",
    items: ["The Assistant's <b>voice</b> and chat", "", "  ", null, { html: "<img>" }, "Your sign-in & settings"],
    detail: "You can sign in <any time> in Settings.",
    secondaryAnswers: true,
  });
  const [title, message, list, detail] = copy.children;
  assert.equal(title.tag, "h2");
  assert.equal(message.tag, "p");
  assert.equal(message.textContent, "If you continue without it, you won't have:");
  assert.equal(list.tag, "ul");
  assert.equal(list.className, "oud-list");
  assert.deepEqual(list.children.map(li => [li.tag, li.textContent]), [
    ["li", "The Assistant's <b>voice</b> and chat"],
    ["li", "Your sign-in & settings"],
  ], "only non-empty strings, kept as text");
  assert.ok(list.children.every(li => !li.htmlSet && li.children.length === 0), "never parsed as markup");
  assert.equal(detail.tag, "p");
  assert.equal(detail.className, "oud-detail");
  assert.equal(detail.textContent, "You can sign in <any time> in Settings.");
  assert.equal(card.getAttribute("aria-describedby"), "oud-description oud-items oud-detail");
  // Hanging indent: the marker sits outside, wrapped lines align with the item's text.
  const css = rule("    .oud-list");
  assert.match(css, /list-style: disc outside;/);
  assert.match(css, /padding-inline-start: 1\.25em;/);
});

test("a message-only dialog renders as before: one paragraph, no list, no note", t => {
  const { card, copy } = open(t, { type: "confirm", title: "Log out?", message: "Line one\nLine two" });
  assert.deepEqual(copy.children.map(n => n.tag), ["h2", "p"]);
  assert.equal(copy.children[1].textContent, "Line one\nLine two");
  assert.equal(copy.children[1].id, "oud-description");
  assert.equal(card.getAttribute("aria-describedby"), "oud-description");
  assert.match(rule("    .oud-copy p"), /white-space: pre-wrap;/, "a message's own line breaks are kept");
  const bare = open(t, { type: "alert", title: "Done" });
  assert.deepEqual(bare.copy.children.map(n => n.tag), ["h2"]);
  assert.equal(bare.card.getAttribute("aria-describedby"), null);
  const odd = open(t, { type: "alert", title: "x", message: "m", items: "not a list" });
  assert.deepEqual(odd.copy.children.map(n => n.tag), ["h2", "p"]);
});

test("askDialog and confirmDialog carry items and detail to the dialog service", async t => {
  const oldWindow = globalThis.window;
  const requests = [];
  globalThis.window = { AppMageDialog: { request: async payload => { requests.push(payload); return true; } } };
  t.after(() => { globalThis.window = oldWindow; });
  const base = Object.create(DesktopComponentBase.prototype);
  base.t = s => s;
  base.config = {};
  await base.askDialog("m", { title: "T", items: ["a", "b"], detail: "d" });
  await base.confirmDialog("m", { title: "T", items: ["c"], detail: "e" });
  assert.deepEqual(requests.map(r => [r.items, r.detail]), [[["a", "b"], "d"], [["c"], "e"]]);
});

test("one content edge, one quiet header, footer buttons equal and on the end edge", () => {
  const card = rule("    .oud-card");
  assert.match(card, /--oud-pad: 24px;/);
  for (const selector of ["    .oud-origin", "    .oud-main", "    .oud-actions"]) {
    assert.match(rule(selector), /var\(--oud-pad\)/, `${selector.trim()} uses the card's one content edge`);
  }
  assert.doesNotMatch(rule("    .oud-origin"), /border-block-end/, "the origin line is quiet, not a bar");
  // The title's first line is centred on the icon, so title and body share one left edge.
  assert.match(rule("    .oud-copy h2"), /min-block-size: var\(--oud-icon\);/);
  assert.match(rule("    .oud-copy"), /max-inline-size: 62ch;/, "a comfortable line length");
  const button = rule("    .oud-btn");
  assert.match(button, /height: var\(--os-button-height\);/);
  assert.match(button, /border: 1px solid transparent;/, "primary and secondary are the same height");
  assert.match(rule("    .oud-actions"), /justify-content: flex-end;/);
});

test("one focus ring, logical RTL layout, motion only when allowed, narrow widths", () => {
  const css = OsUnifiedDialog.styles;
  const focus = rule("    .oud-actions .oud-btn:focus-visible");
  assert.match(focus, /outline: var\(--os-focus-outline-width, 2px\) solid var\(--os-focus-border/);
  assert.match(focus, /box-shadow: none;/, "no glow around the ring");
  assert.doesNotMatch(focus, /!important/);
  assert.doesNotMatch(rule("    .oud-btn-primary"), /box-shadow/, "no glow on the primary that reads as a second ring");
  // RTL: grid and flex are logical, so no overrides that put the icon or the primary on the wrong side.
  assert.doesNotMatch(css, /\[dir=rtl\]/);
  // Motion only for people who have not asked for less.
  const animation = css.indexOf("animation: oud-in");
  assert.ok(animation > css.indexOf("@media (prefers-reduced-motion: no-preference)"));
  assert.match(css, /@media \(max-width: 420px\) \{\s*\.oud-card \{ --oud-pad: 18px;/);
});
