import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ElementFixture } from "./helpers/browser-component-fixture.js";
import { LoginDecisionPanel } from "../src/client/components/panels/LoginDecisionPanel.js";

// Structure and accessibility of every saved-login bubble mode. Synthetic data only.
const origin = "https://login.example";
const nodes = node => [node, ...(node.children || []).flatMap(nodes)];
const attr = (node, key) => node.getAttribute?.(key);
const byAction = (root, action) => nodes(root).find(el => attr(el, "data-login-action") === action);
const byClass = (root, name) => nodes(root).filter(el => String(el.className || "").split(" ").includes(name));

class Node extends ElementFixture {
  focus() { Node.focused = this; }
}

const render = (props, { t } = {}) => {
  const container = new Node();
  const interactions = [];
  const host = {
    container, request: { requestId: "r1" },
    el: (tag, className = "", text = "") => {
      const node = new Node(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    },
    t: t || (text => text),
    interact: action => { interactions.push(action); }
  };
  Node.focused = null;
  const prior = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = callback => callback();
  try { new LoginDecisionPanel(host).render(props); } finally { globalThis.requestAnimationFrame = prior; }
  const card = container.children[0];
  return { host, card, interactions };
};
const press = async (node, event = { isTrusted: true }) => {
  for (const listener of node.listeners.get("click") || []) await listener(event);
};
const key = async (node, init) => {
  for (const listener of node.listeners.get("keydown") || []) await listener({ isTrusted: true, preventDefault() {}, ...init });
};
const labelled = card => {
  const title = nodes(card).find(el => attr(el, "id") === attr(card, "aria-labelledby"));
  assert.ok(title, "the dialog is labelled by its visible title");
  assert.equal(title.tagName, "H2");
  return title;
};

test("save bubble: labelled dialog, site, username, masked password, Save primary and Never tucked away", async () => {
  const { card, interactions } = render({ origin, username: "alice", update: false });
  assert.equal(attr(card, "role"), "dialog");
  assert.equal(attr(card, "data-login-mode"), "save");
  assert.equal(labelled(card).textContent, "Save password?");
  const site = byClass(card, "obtp-login-origin")[0];
  assert.equal(site.textContent, origin);
  assert.equal(attr(site, "dir"), "ltr", "an origin reads left to right inside RTL text");
  assert.ok(attr(card, "aria-describedby").split(" ").includes(attr(site, "id")));
  assert.equal(byClass(card, "obtp-login-tile")[0].textContent, "L");
  assert.ok(nodes(card).some(el => el.tagName === "BDI" && el.textContent === "alice"));
  const mask = byClass(card, "obtp-login-mask")[0];
  assert.equal(attr(mask, "aria-label"), "Hidden");
  assert.match(mask.children[0].textContent, /^•{10}$/, "fixed-length dots, never the password length");
  assert.equal(attr(mask.children[0], "aria-hidden"), "true");
  const save = byAction(card, "save");
  assert.ok(save.className.includes("obtp-btn-primary"));
  assert.equal(Node.focused, save, "Enter on open saves (primary focused)");
  const start = byClass(card, "obtp-login-actions-start")[0];
  assert.equal(byAction(start, "never").textContent, "Never");
  assert.ok(byAction(start, "never").className.includes("obtp-btn-link"));
  const end = byClass(card, "obtp-login-actions-end")[0];
  assert.deepEqual(end.children.map(el => attr(el, "data-login-action")), ["dismiss", "save"]);
  assert.equal(byAction(end, "dismiss").textContent, "Not now");
  assert.equal(attr(byClass(card, "obtp-login-close")[0], "aria-label"), "Close");
  for (const control of nodes(card).filter(el => el.tagName === "BUTTON")) assert.equal(control.type, "button");
  await press(save, { isTrusted: false });
  assert.deepEqual(interactions, []);
  await press(save);
  assert.deepEqual(interactions, ["save"]);
});

test("update bubble has no Never, an Update primary and explains the replacement", () => {
  const { card } = render({ origin, username: "", update: true });
  assert.equal(attr(card, "data-login-mode"), "update");
  assert.equal(byAction(card, "never"), undefined);
  assert.equal(Node.focused, byAction(card, "update"));
  assert.ok(byClass(card, "obtp-login-note")[0].textContent.includes("replaced"));
  assert.ok(nodes(card).some(el => el.textContent === "No username"));
});

test("Enter on the bubble is the primary action, only for a trusted key and the live request", async () => {
  const { host, card, interactions } = render({ origin, username: "alice" });
  await key(card, { key: "Enter", target: card, isTrusted: false });
  assert.deepEqual(interactions, []);
  await key(card, { key: "Enter", target: card });
  assert.deepEqual(interactions, ["save"]);
  host.request = { requestId: "newer" };
  await key(card, { key: "Enter", target: card });
  await press(byAction(card, "save"));
  assert.deepEqual(interactions, ["save"], "a stale render never decides");
});

test("account picker is a listbox, most recent first, with nothing preselected and arrow navigation", async () => {
  const accounts = [{ username: "bob", createdByAssistant: true, lastUsed: Date.now() - 3 * 86400000 }, { username: "alice" }];
  const { card, interactions } = render({ mode: "choose", origin, accounts });
  assert.equal(labelled(card).textContent, "Sign in to login.example");
  const list = nodes(card).find(el => attr(el, "role") === "listbox");
  assert.equal(attr(list, "aria-labelledby"), attr(card, "aria-labelledby"));
  const options = nodes(list).filter(el => attr(el, "role") === "option");
  assert.deepEqual(options.map(el => el.textContent), ["bob", "alice"]);
  assert.ok(nodes(card).some(el => el.textContent === "Created by the Assistant"));
  assert.ok(options.every(el => attr(el, "aria-selected") === "false"));
  assert.deepEqual(options.map(el => attr(el, "tabindex")), ["0", "-1"]);
  assert.equal(Node.focused, card, "focus lands on the bubble, not an account");
  const meta = nodes(card).find(el => attr(el, "id") === attr(options[0], "aria-describedby"));
  assert.equal(meta.tagName, "TIME");
  assert.match(meta.textContent, /^Last used .*3 days ago$/);
  assert.ok(attr(meta, "datetime"));
  assert.equal(nodes(card).find(el => attr(el, "id") === attr(options[1], "aria-describedby")).textContent, "Not used yet");
  await key(list, { key: "ArrowDown", target: options[0] });
  assert.equal(Node.focused, options[1]);
  assert.deepEqual(options.map(el => attr(el, "tabindex")), ["-1", "0"]);
  await key(list, { key: "ArrowDown", target: options[1] });
  assert.equal(Node.focused, options[0], "wraps around");
  assert.deepEqual(interactions, [], "moving focus never chooses");
  await key(card, { key: "Enter", target: card });
  assert.deepEqual(interactions, [], "no primary action in the picker");
  await press(options[1]);
  assert.deepEqual(interactions, ["choose-1"]);
});

test("locked Wallet and error bubbles", () => {
  const locked = render({ mode: "unlock", origin });
  assert.equal(labelled(locked.card).textContent, "Wallet is locked");
  assert.equal(Node.focused, byAction(locked.card, "unlock"));
  assert.ok(byAction(locked.card, "unlock").className.includes("obtp-btn-primary"));
  assert.ok(byClass(locked.card, "obtp-login-tile-accent").length);
  const error = render({ mode: "error" });
  assert.equal(labelled(error.card).textContent, "Couldn't use the saved login");
  assert.equal(attr(error.card, "aria-describedby"), attr(byClass(error.card, "obtp-login-note")[0], "id"));
  assert.equal(byAction(byClass(error.card, "obtp-login-actions-end")[0], "dismiss").textContent, "Close");
});

test("password manager groups by site, labels removal, and shows Assistant use per account", async () => {
  const now = Date.now();
  const accounts = [
    { origin, username: "alice", lastUsed: now - 60000, createdByAssistant: true, assistantUses: [
      { time: now - 2 * 3600000, origin, threadId: "thread-a", outcome: "filled" },
      { time: now - 2 * 86400000, origin, threadId: "thread-b", outcome: "denied" }
    ] },
    { origin, username: "bob" },
    { origin: "https://other.example", username: "carol", assistantUses: [] }
  ];
  const { card, interactions } = render({ mode: "manage", accounts, exclusions: ["https://never.example"] });
  assert.equal(labelled(card).textContent, "Password manager");
  const groups = byClass(card, "obtp-login-group").filter(el => !el.className.includes("obtp-login-never"));
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(group => byClass(group, "obtp-login-site")[0].children[1].textContent), [origin, "https://other.example"]);
  assert.ok(nodes(card).filter(el => attr(el, "role") === "list").length >= 2);
  const remove = byAction(card, "remove-1");
  assert.equal(remove.textContent, "Remove");
  assert.equal(attr(remove, "aria-label"), "Remove bob");
  const details = byClass(card, "obtp-login-assistant");
  assert.ok(nodes(card).some(el => el.textContent === "Created by the Assistant"));
  assert.equal(details.length, 1);
  assert.equal(details[0].tagName, "DETAILS");
  assert.equal(details[0].children[0].tagName, "SUMMARY");
  assert.equal(attr(details[0].children[0], "aria-label"), "Used by the Assistant, 2 times");
  const uses = nodes(details[0]).filter(el => attr(el, "data-login-action")?.startsWith("use-"));
  assert.deepEqual(uses.map(el => attr(el, "data-login-action")), ["use-0-0", "use-0-1"]);
  assert.match(byClass(uses[0], "obtp-login-use-time")[0].textContent, /2 hours ago/);
  assert.equal(byClass(uses[0], "obtp-login-outcome")[0].textContent, "Filled");
  assert.equal(byClass(uses[1], "obtp-login-outcome")[0].textContent, "Declined");
  assert.match(attr(uses[1], "aria-label"), /^Open Assistant conversation: .+, Declined$/);
  assert.equal(byClass(card, "obtp-login-assistant-none").length, 2, "bob and carol have the empty state");
  assert.ok(nodes(byClass(card, "obtp-login-assistant-none")[0]).some(el => el.textContent === "Not used by the Assistant"));
  assert.equal(byAction(card, "allow-0").textContent, "Allow saving for https://never.example");
  await press(uses[1], { isTrusted: false });
  await press(uses[1]);
  await press(remove);
  assert.deepEqual(interactions, ["use-0-1", "remove-1"]);
});

test("empty password manager shows one empty state", () => {
  const { card } = render({ mode: "manage", accounts: [], exclusions: [] });
  assert.ok(nodes(byClass(card, "obtp-login-empty-state")[0]).some(el => el.textContent === "No saved logins or excluded sites."));
});

test("removal is an alert dialog that focuses Cancel and shows what will be removed", async () => {
  const { card, interactions } = render({ mode: "remove", origin, username: "bob" });
  assert.equal(attr(card, "role"), "alertdialog");
  assert.equal(labelled(card).textContent, "Remove saved password?");
  assert.equal(Node.focused, byAction(byClass(card, "obtp-login-actions-end")[0], "cancel"));
  assert.ok(byAction(card, "confirm").className.includes("obtp-btn-danger"));
  assert.equal(byAction(card, "confirm").textContent, "Confirm removal");
  assert.ok(nodes(card).some(el => el.textContent === "bob"));
  await key(card, { key: "Enter", target: card });
  assert.deepEqual(interactions, [], "Enter never confirms a removal");
  await press(byClass(card, "obtp-login-close")[0]);
  assert.deepEqual(interactions, ["cancel"], "the close icon cancels back to the list");
});

test("placeholders are filled even when the translator returns the key", () => {
  const translated = render({ mode: "choose", origin, accounts: [] }, { t: (text, values) => text === "Sign in to {site}" ? "تسجيل الدخول إلى {site}" : text });
  assert.equal(labelled(translated.card).textContent, "تسجيل الدخول إلى login.example");
});

test("bubble hangs under its anchor with a caret, start-aligned in LTR and RTL", async () => {
  const { OsBrowserTransientPanel } = await import("../src/client/components/OsBrowserTransientPanel.js");
  const names = ["getComputedStyle", "innerWidth", "innerHeight"];
  const prior = Object.fromEntries(names.map(name => [name, globalThis[name]]));
  try {
    for (const direction of ["ltr", "rtl"]) {
      const style = { setProperty(key, value) { this[key] = value; } };
      const fake = { container: { style, dataset: {} } };
      Object.assign(globalThis, { getComputedStyle: () => ({ direction }), innerWidth: 1200, innerHeight: 800 });
      const anchor = direction === "ltr" ? { x: 100, y: 40, width: 28, height: 28 } : { x: 1072, y: 40, width: 28, height: 28 };
      OsBrowserTransientPanel.prototype._placeLogin.call(fake, anchor, { width: 360, height: 240 }, "bottom-start");
      assert.equal(style.top, "78px", "10px below the anchor");
      assert.equal(fake.container.dataset.caret, "up");
      const left = parseFloat(style.left);
      const caret = parseFloat(style["--obtp-caret-inline"]);
      const physicalCaret = direction === "ltr" ? left + caret : left + 360 - caret;
      assert.equal(physicalCaret, anchor.x + anchor.width / 2, direction + ": caret points at the anchor's centre");
      if (direction === "rtl") assert.ok(left + 360 <= 1200 - 8 && left > 600, "RTL bubble opens toward the inline start");
    }
    const style = { setProperty() {} };
    const fake = { container: { style, dataset: { caret: "up" } } };
    Object.assign(globalThis, { getComputedStyle: () => ({ direction: "ltr" }), innerWidth: 1200, innerHeight: 200 });
    OsBrowserTransientPanel.prototype._placeLogin.call(fake, { x: 100, y: 40, width: 28, height: 28 }, { width: 360, height: 240 });
    assert.equal(fake.container.dataset.caret, undefined, "no caret when the bubble had to move off its anchor");
  } finally { Object.assign(globalThis, prior); }
});

test("login styles use theme tokens and logical properties only", async () => {
  const source = await readFile(new URL("../src/client/components/OsBrowserTransientPanel.js", import.meta.url), "utf8");
  const css = source.slice(source.indexOf("/* Saved-login bubbles"), source.indexOf("    .obtp-actions {\n"));
  assert.ok(css.length > 1000);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i, "no hard-coded colours");
  assert.doesNotMatch(css, /(^|[\s;{])(left|right|margin-left|margin-right|padding-left|padding-right|text-align:\s*(left|right))\s*:/m);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /:hover/);
  assert.match(css, /:active/);
});
