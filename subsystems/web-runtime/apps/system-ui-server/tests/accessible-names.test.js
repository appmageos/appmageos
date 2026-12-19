// Controls a screen reader cannot name (icon-only buttons, placeholder-only fields,
// settings whose visible label is not tied to the control) get a name from what is on screen,
// on every first-party surface. A name the app's markup already gives is never replaced.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { hasOwnName, nameFromScreen, nameControls, ICON_NAMES } from "../src/client/core/AccessibleNames.js";

// A tiny element model: just what the module reads.
function el(tagName, { attrs = {}, text = "", children = [], classes = [], type, labels } = {}) {
  const node = {
    tagName: tagName.toUpperCase(), type, children, parent: null, _attrs: { ...attrs }, _text: text,
    classList: { [Symbol.iterator]: function* () { yield* classes; }, contains: (c) => classes.includes(c) },
    get dataset() { return Object.fromEntries(Object.entries(this._attrs).filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5).replace(/-./gu, (m) => m[1].toUpperCase()), v])); },
    getAttribute(name) { return name in this._attrs ? this._attrs[name] : null; },
    setAttribute(name, value) { this._attrs[name] = String(value); },
    hasAttribute(name) { return name in this._attrs; },
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); },
    labels: labels || null,
    contains(other) { for (let n = other; n; n = n.parent) if (n === this) return true; return false; },
    closest(selector) { for (let n = this; n; n = n.parent) if (n.matches(selector)) return n; return null; },
    matches(selector) {
      return selector.split(",").map((s) => s.trim()).some((s) => {
        if (s.startsWith(".")) return classes.includes(s.slice(1));
        if (/^\[[\w-]+\]$/u.test(s)) return s.slice(1, -1) in this._attrs;
        return s.split(/[:[]/u)[0].toUpperCase() === this.tagName;
      });
    },
    querySelectorAll(selector) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { if (selector.split(",").some((s) => c.matches(s.trim()) || (s.includes("bi-") && [...c.classList].some((k) => k.startsWith("bi-"))) || (s.trim() === "img[alt]" && c.tagName === "IMG" && c.hasAttribute("alt")))) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    ownerDocument: { getElementById: () => null },
  };
  for (const c of children) c.parent = node;
  return node;
}
const icon = (cls) => el("i", { classes: ["bi", cls] });

test("an icon-only button is named from its icon; a titled or labelled one keeps its own name", () => {
  const back = el("button", { children: [icon("bi-arrow-left")] });
  assert.equal(hasOwnName(back), false);
  assert.equal(nameFromScreen(back, (s) => `[${s}]`), "[Back]", "the name is translated");
  assert.equal(hasOwnName(el("button", { attrs: { title: "Go back" }, children: [icon("bi-arrow-left")] })), true);
  assert.equal(hasOwnName(el("button", { attrs: { "aria-label": "Open menu" } })), true);
  assert.equal(hasOwnName(el("button", { text: "Save" })), true);
  assert.equal(nameFromScreen(el("button", { children: [icon("bi-emoji-smile")] })), "", "an unknown icon is not guessed");
});

test("a field with only a placeholder is named from it; the tooltip comes first", () => {
  const search = el("input", { type: "text", attrs: { placeholder: "Search files..." } });
  assert.equal(hasOwnName(search), false, "a placeholder is not a label");
  assert.equal(nameFromScreen(search), "Search files...");
  assert.equal(nameFromScreen(el("input", { type: "text", attrs: { placeholder: "x", title: "Find" } })), "Find");
});

test("a setting control takes its row's visible label, only when the row has one control", () => {
  const select = el("select");
  const row = el("div", { classes: ["settings-row"], children: [el("label", { text: "Theme" }), select] });
  assert.equal(row.children[1], select);
  assert.equal(nameFromScreen(select), "Theme");
  const a = el("input", { type: "range" });
  const b = el("input", { type: "range" });
  el("div", { classes: ["settings-row"], children: [el("label", { text: "Two things" }), a, b] });
  assert.equal(nameFromScreen(a), "", "two controls share no single label");
});

test("the shared settings row's leading text names its one control; an icon's own tooltip names its button", () => {
  const contrast = el("select");
  el("div", { classes: ["settings-row"], children: [el("span", { text: "Contrast" }), contrast] });
  assert.equal(nameFromScreen(contrast), "Contrast");
  const lock = el("button", { children: [el("i", { classes: ["bi", "bi-lock-fill"], attrs: { title: "Locked (Click to Unlock)" } })] });
  assert.equal(nameFromScreen(lock), "Locked (Click to Unlock)");
});

test("a name this module gave follows the screen; the app's own names are never touched", () => {
  const icon2 = el("i", { classes: ["bi", "bi-lock-fill"], attrs: { title: "Locked" } });
  const button = el("button", { children: [icon2] });
  const root = el("div", { children: [button] });
  nameControls(root);
  assert.equal(button.getAttribute("aria-label"), "Locked");
  icon2.setAttribute("title", "Unlocked");
  assert.equal(nameControls(root), 1);
  assert.equal(button.getAttribute("aria-label"), "Unlocked", "a stale name is replaced");
});

test("a field inside a small group is named by the group's own text", () => {
  const picker = el("input", { type: "color" });
  const group = el("div", { children: [picker] });
  group.childNodes = [{ nodeType: 3, textContent: "Stroke: " }, picker];
  assert.equal(nameFromScreen(picker), "Stroke");
});

test("an icon-only command button is named from its command; fields are left to their labels", async () => {
  const { commandLabel } = await import("../src/client/core/ComponentBase.js");
  assert.equal(commandLabel({ description: "Redo the previously undone operation." }), "Redo the previously undone operation");
  assert.equal(commandLabel({ description: "Undo the last adjustment, transform, crop, or paint operation." }), "Undo the last adjustment");
  assert.equal(commandLabel({ label: "Save", description: "Save the image somewhere." }), "Save");
  const source = await readFile(new URL("../src/client/core/ComponentBase.js", import.meta.url), "utf8");
  assert.match(source, /if \(!\/\^\(INPUT\|SELECT\|TEXTAREA\)\$\/u\.test\(element\.tagName/u);
});

test("naming adds aria-label once and never overrides", () => {
  const named = el("button", { attrs: { "aria-label": "Keep me" }, children: [icon("bi-x-lg")] });
  const unnamed = el("button", { children: [icon("bi-x-lg")] });
  const root = el("div", { children: [named, unnamed] });
  assert.equal(nameControls(root), 1);
  assert.equal(named.getAttribute("aria-label"), "Keep me");
  assert.equal(unnamed.getAttribute("aria-label"), "Close");
  assert.equal(nameControls(root), 0, "a second pass does nothing");
  assert.ok(ICON_NAMES.length > 20);
});

test("every first-party surface installs it, through the UI Controller", async () => {
  const source = await readFile(new URL("../src/client/core/UiController.js", import.meta.url), "utf8");
  assert.match(source, /import \{ installAccessibleNames \} from "\.\/AccessibleNames\.js";/u);
  assert.match(source, /installAccessibleNames\(win\);\n {2}return controller;/u);
});
