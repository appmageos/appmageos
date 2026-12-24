import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { focusIsAbove, keepTabInside } from "../src/client/TabRing.js";

globalThis.getComputedStyle = (element) => ({ visibility: element.visibility || "visible" });

function screen(controls) {
  const target = new EventTarget();
  target.activeElement = null;
  const stops = controls.map(([name, tabIndex = 0, more = {}]) => ({ name, tabIndex, shown: true, getClientRects() { return this.shown ? [1] : []; }, focus() { target.activeElement = this; }, ...more }));
  const page = { dialogs: [], contains: (element) => stops.includes(element), querySelectorAll: (selector) => (selector.includes("aria-modal") ? page.dialogs : stops) };
  const stop = keepTabInside(target, page);
  const press = (more = {}) => {
    const event = new Event("keydown", { cancelable: true });
    Object.assign(event, { key: "Tab", shiftKey: false, ctrlKey: false, altKey: false, ...more });
    target.dispatchEvent(event);
    return event.defaultPrevented ? target.activeElement?.name ?? "nothing" : "left to the browser";
  };
  return { target, stops, page, press, stop, named: (name) => stops.find((control) => control.name === name) };
}

test("Tab goes round, forwards and backwards, and never leaves the page", () => {
  const { press, named } = screen([["password"], ["unlock"]]);
  named("password").focus();
  assert.deepEqual([press(), press(), press(), press()], ["unlock", "password", "unlock", "password"]);
  assert.deepEqual([press({ shiftKey: true }), press({ shiftKey: true })], ["unlock", "password"]);
  // As our WebKit reports Shift+Tab.
  const back = { key: "Unidentified", code: "Tab", shiftKey: true };
  assert.deepEqual([press(back), press(back), press(back)], ["unlock", "password", "unlock"]);
});

test("the order is the browser's: a positive tabindex first, then the page's order", () => {
  const { press } = screen([["menu item"], ["power", 9], ["theme", 1], ["never", -1], ["password", 5]]);
  assert.deepEqual([press(), press(), press(), press(), press()], ["theme", "password", "power", "menu item", "theme"]);
});

test("what is hidden, disabled or invisible is no stop, and is one again when it returns", () => {
  const { press, named } = screen([["password"], ["unlock"], ["restart", 0, { shown: false }], ["shade", 0, { visibility: "hidden" }]]);
  named("password").focus();
  named("unlock").disabled = true;
  assert.equal(press(), "password");
  named("unlock").disabled = false;
  named("restart").shown = true;
  assert.deepEqual([press(), press(), press()], ["unlock", "restart", "password"]);
});

test("while everything is disabled Tab stays on the page, and works again after that", () => {
  const { target, press, named } = screen([["password", 0, { disabled: true }], ["unlock", 0, { disabled: true }]]);
  assert.equal(press(), "nothing");
  named("password").disabled = named("unlock").disabled = false;
  assert.equal(target.activeElement, null);
  assert.equal(press(), "password");
});

test("an open question keeps Tab to itself", () => {
  const { page, press, stops } = screen([["password"], ["cancel"], ["confirm"]]);
  page.dialogs = [{ getClientRects: () => [1], querySelectorAll: () => stops.slice(1) }];
  assert.deepEqual([press(), press(), press()], ["cancel", "confirm", "cancel"]);
  page.dialogs = [{ getClientRects: () => [], querySelectorAll: () => [] }];
  assert.equal(press(), "confirm");
});

test("a form of its own above the page keeps its Tab; focus on nothing comes back to the page", () => {
  const { target, press } = screen([["password"], ["unlock"]]);
  target.activeElement = { name: "recovery key form" };
  assert.equal(focusIsAbove(target, { contains: () => false }), true);
  assert.equal(press(), "left to the browser");
  target.activeElement = target.body = { name: "body" };
  assert.equal(focusIsAbove(target, { contains: () => false }), false);
  assert.equal(press(), "password");
});

test("other keys and combinations are left alone, and it lets go", () => {
  const { press, stop } = screen([["password"]]);
  assert.equal(press({ key: "a" }), "left to the browser");
  assert.equal(press({ ctrlKey: true }), "left to the browser");
  stop();
  assert.equal(press(), "left to the browser");
});

test("the recovery key form above the login page goes round with Shift+Tab too", async () => {
  const source = await readFile(new URL("../../system-ui-server/src/client/components/OsRecoveryKeyReveal.js", import.meta.url), "utf8");
  assert.equal(source.match(/if \(event\.key !== "Tab" && event\.code !== "Tab"\) return;/gu)?.length, 2);
  assert.doesNotMatch(source, /if \(event\.key !== "Tab"\) return;/u);
});

test("the login page takes no letter of the recovery key form, and Space presses the focused button", async () => {
  const source = await readFile(new URL("../src/client/components/login/OsLoginShell.js", import.meta.url), "utf8");
  // Letters typed in the recovery key form are the form's: they went into the password field behind it.
  assert.match(source, /focusIsAbove\(document, root\)\) return;\s*const isDropdownOpen/u);
  assert.match(source, /!isDropdownOpen && e\.key\.length === 1 && e\.key !== " " &&/u);
});

test("the login and the lock page use it and let go of it", async () => {
  for (const file of ["lock/OsLockScreen.js", "login/OsLoginShell.js"]) {
    const source = await readFile(new URL(`../src/client/components/${file}`, import.meta.url), "utf8");
    assert.match(source, /this\._stopTab = keepTabInside\(document, root\);/u, file);
    assert.match(source, /destroy\(\) \{[\s\S]*?this\._stopTab\?\.\(\);/u, file);
  }
});
