import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { ContactsDetailPane } from "../src/client/components/ContactsDetailPane.js";

function button(value = "owned synthetic value") {
  const attributes = new Map(), listeners = new Map();
  return { dataset: { val: value }, title: "Copy", innerHTML: '<i class="bi bi-clipboard"></i>', disabled: false, isConnected: true,
    addEventListener(name, callback) { listeners.set(name, callback); },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.get(name) ?? null; },
    removeAttribute(name) { attributes.delete(name); },
    click() { return listeners.get("click")?.({ currentTarget: this }); }
  };
}

function fixture(t, writeText) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: writeText ? { writeText } : undefined } });
  const pane = Object.create(ContactsDetailPane.prototype), valueButton = button(), cardButton = button(), logs = [];
  pane._log = { warn(...args) { logs.push(args); } };
  pane.store = {};
  pane.container = { querySelector: selector => selector === "#btn-channel-copy-card" ? cardButton : null,
    querySelectorAll: selector => selector === ".btn-copy-val" ? [valueButton] : [] };
  const contact = { displayName: "Ada & <Crew> 🧑🏽‍💻", phones: [{ label: "Home & work 家", value: "+1 <2>" }], emails: [{ label: "Work", value: "ada+tag@example.invalid" }] };
  pane._bindEvents(contact);
  t.after(() => { pane.destroy(); if (original) Object.defineProperty(globalThis, "navigator", original); else delete globalThis.navigator; });
  return { pane, valueButton, cardButton, logs, contact };
}

test("copy feedback waits for the real clipboard promise and invokes it within the click", async t => {
  let resolve, calls = 0;
  const pending = new Promise(done => { resolve = done; });
  t.after(() => resolve());
  const { valueButton } = fixture(t, value => { calls++; assert.equal(value, "owned synthetic value"); return pending; });
  const action = valueButton.click();
  assert.equal(calls, 1, "no await or command queue before the gesture-bound write");
  assert.doesNotMatch(valueButton.innerHTML, /bi-check/u, "pending is not successful delivery");
  resolve(); await action;
  assert.match(valueButton.innerHTML, /bi-check/u);
  assert.equal(valueButton.dataset.copyState, "copied");
});

test("denied clipboard never shows false Copied feedback or leaks copied content", async t => {
  const denied = Promise.reject(Object.assign(new Error("SECRET-CLIPBOARD-CONTENT"), { name: "NotAllowedError" }));
  denied.catch(() => {}); // keep the pre-fix callback's unhandled rejection from hiding its UI defect
  const { valueButton, logs } = fixture(t, () => denied);
  const result = await valueButton.click();
  assert.equal(result?.copied, false);
  assert.equal(valueButton.dataset.copyState, "failed");
  assert.doesNotMatch(valueButton.innerHTML, /bi-check/u);
  assert.match(valueButton.title, /could not copy/iu);
  assert.ok(!JSON.stringify(logs).includes("SECRET-CLIPBOARD-CONTENT"));
});

test("unavailable clipboard is a visible localized failure rather than silent success", async t => {
  const { pane, valueButton } = fixture(t, null);
  pane.store.appClient = { t: key => key === "Could not copy to clipboard" ? "COPIE-REFUSÉE" : key };
  assert.deepEqual(await valueButton.click(), { copied: false, code: "NotAllowedError" });
  assert.equal(valueButton.dataset.copyState, "failed");
  assert.equal(valueButton.title, "COPIE-REFUSÉE");
  assert.doesNotMatch(valueButton.innerHTML, /bi-check/u);
});

test("copy card preserves literal text instead of HTML-escaping clipboard data", async t => {
  let copied;
  const { cardButton } = fixture(t, async text => { copied = text; });
  await cardButton.click();
  assert.equal(copied, "Ada & <Crew> 🧑🏽‍💻\nHome & work 家: +1 <2>\nWork: ada+tag@example.invalid");
});

test("a destroyed pane cannot apply late copy feedback", async t => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  t.after(() => resolve());
  const { pane, valueButton } = fixture(t, () => pending);
  const original = valueButton.innerHTML, action = valueButton.click();
  pane.destroy(); resolve(); await action;
  assert.equal(valueButton.innerHTML, original);
});

test("feedback invalidated by re-render cannot update a retired control", async t => {
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  t.after(() => resolve());
  const { pane, valueButton } = fixture(t, () => pending);
  const original = valueButton.innerHTML, action = valueButton.click();
  pane._clearCopyFeedback();
  resolve(); await action;
  assert.equal(valueButton.innerHTML, original);
});

test("successful feedback resets once and disposal clears pending feedback state", async t => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { pane, valueButton } = fixture(t, async () => {});
  const original = valueButton.innerHTML;
  await valueButton.click();
  mock.timers.tick(1499);
  assert.equal(valueButton.dataset.copyState, "copied");
  mock.timers.tick(1);
  assert.equal(valueButton.innerHTML, original);
  assert.equal(valueButton.dataset.copyState, "idle");
  assert.equal(pane._copyFeedback.size, 0);
  await valueButton.click();
  pane.destroy();
  assert.equal(pane._copyFeedback.size, 0);
  const retired = valueButton.innerHTML;
  mock.timers.tick(2000);
  assert.equal(valueButton.innerHTML, retired);
});
