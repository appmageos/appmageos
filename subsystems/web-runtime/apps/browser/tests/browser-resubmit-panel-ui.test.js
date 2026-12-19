import test from "node:test";
import assert from "node:assert/strict";
import { ElementFixture } from "./helpers/browser-component-fixture.js";
import { FormResubmissionPanel } from "../src/client/components/panels/FormResubmissionPanel.js";

// Structure, default focus and keyboard of the form resubmission bubble. Synthetic data only.
const nodes = node => [node, ...(node.children || []).flatMap(nodes)];
const attr = (node, key) => node.getAttribute?.(key);
const byAction = (root, action) => nodes(root).find(el => attr(el, "data-resubmit-action") === action);

class Node extends ElementFixture {
  focus() { Node.focused = this; }
}

const render = origin => {
  const container = new Node();
  const answers = [];
  const host = {
    container,
    el: (tag, className = "", text = "") => {
      const node = new Node(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    },
    t: text => text,
    finish: action => { answers.push(action); }
  };
  Node.focused = null;
  const prior = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = callback => callback();
  try { new FormResubmissionPanel(host).render({ origin }); } finally { globalThis.requestAnimationFrame = prior; }
  return { card: container.children[0], answers };
};
const key = (node, init) => {
  for (const listener of node.listeners.get("keydown") || []) listener({ isTrusted: true, preventDefault() {}, stopPropagation() {}, target: node, ...init });
};

test("Cancel is focused on open and Enter on the bubble cancels", () => {
  const { card, answers } = render("https://shop.example");
  assert.equal(attr(card, "role"), "alertdialog");
  const title = nodes(card).find(el => attr(el, "id") === attr(card, "aria-labelledby"));
  assert.equal(title.textContent, "Confirm form resubmission");
  assert.equal(Node.focused, byAction(card, "cancel"), "the default is Cancel, not Resubmit");
  key(card, { key: "Enter" });
  assert.deepEqual(answers, ["cancel"]);
});

test("Escape cancels once, and Tab stays inside the bubble", () => {
  const { card, answers } = render("https://shop.example");
  const cancel = byAction(card, "cancel");
  const resubmit = byAction(card, "resubmit");
  card.ownerDocument = { activeElement: cancel };
  key(card, { key: "Tab" });
  assert.equal(Node.focused, resubmit);
  card.ownerDocument.activeElement = resubmit;
  key(card, { key: "Tab" });
  assert.equal(Node.focused, cancel, "Tab wraps around");
  key(card, { key: "Escape" });
  key(card, { key: "Escape" });
  for (const listener of resubmit.listeners.get("click")) listener({ isTrusted: true });
  assert.deepEqual(answers, ["cancel"], "one answer only; nothing after Escape");
});

test("only the destination origin is shown, never the path, query or form data", () => {
  const { card } = render("https://shop.example:8443/checkout/pay?card=4111&amount=99#confirm");
  const text = nodes(card).map(el => el.textContent || "").join(" ");
  assert.match(text, /https:\/\/shop\.example:8443/);
  assert.doesNotMatch(text, /checkout|card=|4111|amount|confirm\b/);
  const site = nodes(card).find(el => String(el.className || "").includes("obtp-resubmit-origin"));
  assert.equal(attr(site, "dir"), "ltr");
  assert.ok(attr(card, "aria-describedby").split(" ").includes(attr(site, "id")));
  const broken = render("not a url /secret?x=1").card;
  assert.equal(nodes(broken).some(el => String(el.className || "").includes("obtp-resubmit-origin")), false);
});
