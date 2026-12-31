// The Assistant co-browses sign-ups but never types into or reads a secret field. The
// real in-page script (BrowserPageControl's pageAction) runs here against a small fake DOM, so
// these tests exercise its own secret detection, not a stub.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { BrowserPageControl } from "../src/client/BrowserPageControl.js";

class FakeEvent { constructor(type) { this.type = type; } }
class HTMLInputElement {
  get value() { return this._value ?? ""; }
  set value(v) { this._value = String(v); }
}
class HTMLTextAreaElement extends HTMLInputElement {}

class FakeInput extends HTMLInputElement {
  constructor(attrs = {}, { label = "", value = "" } = {}) {
    super();
    this.tagName = "INPUT";
    this.attrs = { ...attrs };
    this.labels = label ? [{ innerText: label }] : [];
    this._value = value;
    this.disabled = false;
    this.readOnly = false;
    this.isContentEditable = false;
    this.form = null;
  }
  get type() { return (this.attrs.type || "text").toLowerCase(); }
  get id() { return this.attrs.id || ""; }
  getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  closest() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20 }; }
  scrollIntoView() {}
  focus() {}
  dispatchEvent() { return true; }
}

function page(elements) {
  const document = {
    title: "Sign up",
    body: { innerText: "Create your account" },
    documentElement: { scrollHeight: 800, appendChild() {} },
    querySelectorAll: (selector) => selector === "[data-appmage-ref]"
      ? elements.filter((el) => el.getAttribute("data-appmage-ref") != null)
      : elements,
    querySelector: (selector) => {
      const ref = /data-appmage-ref="(\d+)"/.exec(selector)?.[1];
      return elements.find((el) => el.getAttribute("data-appmage-ref") === ref) || null;
    },
    getElementById: () => null,
    execCommand() {}
  };
  const context = vm.createContext({
    document, location: { href: "https://signup.example/" }, getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    matchMedia: () => ({ matches: true }), scrollY: 0, innerHeight: 600, Event: FakeEvent, KeyboardEvent: FakeEvent,
    HTMLInputElement, HTMLTextAreaElement, setTimeout: () => 0
  });
  const control = new BrowserPageControl({ request: async (_action, { script }) => ({ ok: true, result: vm.runInContext(script, context) }) }, { highlight: () => false });
  return Object.assign(control, { context });
}

test("a password field shown as plain text by its 'show password' toggle stays secret", async () => {
  const field = new FakeInput({ type: "password", name: "Passwd" }, { label: "Password", value: "hunter2" });
  const control = page([field]);
  const first = await control.read("t1");
  assert.equal(first.elements[0].secret, true);
  field.attrs.type = "text"; // the page's eye icon reveals it
  const second = await control.read("t1");
  assert.equal(second.elements[0].secret, true);
  assert.equal(second.elements[0].value, undefined, "a revealed password is never read");
  const typed = await control.type("t1", { text: "Password" }, "guess");
  assert.equal(typed.code, "SECRET_FIELD");
  assert.equal(field.value, "hunter2", "nothing was typed into it");
});

test("fields that are secret by their name or label are refused even as type=text", async () => {
  for (const [attrs, label] of [
    [{ name: "otp" }, "Enter the code we sent"],
    [{ name: "code" }, "Verification code"],
    [{ name: "cvv" }, "CVV"],
    [{ name: "card" }, "Card number"],
    [{ name: "pin" }, "PIN"],
    [{ name: "passcode" }, ""],
    [{ name: "exp" }, "Expiry date"],
    [{ name: "holder" }, "Name on card"],
    [{ name: "iban" }, "IBAN"]
  ]) {
    const field = new FakeInput(attrs, { label, value: "" });
    const control = page([field]);
    const read = await control.read("t1");
    assert.equal(read.elements[0].secret, true, `${attrs.name} is secret`);
    const typed = await control.type("t1", { ref: 1 }, "123456");
    assert.equal(typed.code, "SECRET_FIELD", `${attrs.name} is refused`);
    assert.equal(field.value, "");
  }
});

test("ordinary sign-up fields, and a postal PIN code, are still typed and read back", async () => {
  const name = new FakeInput({ name: "firstName" }, { label: "First name" });
  const user = new FakeInput({ name: "Username" }, { label: "Choose a username" });
  const postal = new FakeInput({ name: "pincode", autocomplete: "postal-code" }, { label: "PIN code" });
  const control = page([name, user, postal]);
  const read = await control.read("t1");
  assert.deepEqual(Array.from(read.elements, (e) => Boolean(e.secret)), [false, false, false]);
  for (const [target, value, field] of [[{ text: "First name" }, "Asha", name], [{ text: "Choose a username" }, "asha.test", user], [{ text: "PIN code" }, "600001", postal]]) {
    const typed = await control.type("t1", target, value);
    assert.equal(typed.ok, true, JSON.stringify(typed));
    assert.equal(field.value, value);
  }
});

test("which file goes to a page is the person's choice", async () => {
  const field = new FakeInput({ type: "file", name: "cv" }, { label: "Your CV" });
  assert.equal((await page([field]).type("t1", { text: "Your CV" }, "/home/x/cv.pdf")).code, "HUMAN_ONLY");
  assert.equal(field.value, "");
});

test("closing the tab asks about text the Assistant filled in, as about typed text; reading or searching never makes it ask", async () => {
  const rust = await readFile(new URL("../../../shell/src/tab_lifecycle.rs", import.meta.url), "utf8");
  const script = (name) => new RegExp(`${name}: &str = r#"([\\s\\S]+?)"#;`, "u").exec(rust)[1];
  const field = (attrs, label) => Object.assign(new FakeInput(attrs, { label }), { isConnected: true, defaultValue: "" });
  const open = (...fields) => {
    const control = page(fields), { context } = control, told = [], window = context;
    Object.assign(context, { window, top: window, frames: [], WeakRef, addEventListener() {}, webkit: { messageHandlers: { tab_edited: { postMessage: () => told.push("edited") }, retain_tab: { postMessage: () => told.push("retain") } } } });
    context.document.addEventListener = () => {};
    vm.runInContext(script("TAB_LIFECYCLE_SCRIPT"), context);
    return { control, told, asks: () => vm.runInContext(script("TYPED_TEXT_SCRIPT"), context), dirty: () => JSON.parse(vm.runInContext(script("DISCARD_PROBE_SCRIPT"), context)).dirty };
  };
  const names = () => [field({ name: "first" }, "First name"), field({ name: "city" }, "City")];

  const filled = open(...names());
  await filled.control.read("t1");
  assert.deepEqual([filled.told, filled.asks(), filled.dirty()], [[], false, false], "only read");
  const done = await filled.control.fill("t1", [{ text: "First name", value: "Asha" }, { text: "City", value: "Madurai" }]);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual([filled.told, filled.asks(), filled.dirty()], [["edited"], true, true], "a form filled in");

  const typed = open(...names());
  await typed.control.type("t1", { text: "First name" }, "Asha");
  assert.equal(typed.asks(), false, "one short field, as when a person types it");
  await typed.control.type("t1", { text: "City" }, "Madurai");
  assert.deepEqual([typed.told, typed.asks()], [["edited"], true], "field by field");

  const searched = open(field({ name: "q", type: "search" }, "Search"));
  await searched.control.type("t1", { text: "Search" }, "a long question about the weather in Madurai next weekend");
  assert.equal(searched.asks(), false, "a search");

  // Sent: a page that takes it empties or removes its form (another page starts a record of its own). Not taken: the text is still there.
  for (const [what, taken, asks] of [
    ["emptied", (sent) => sent.forEach((el) => { el.value = ""; }), false],
    ["taken away", (sent) => sent.forEach((el) => { el.isConnected = false; }), false],
    ["refused by the page", () => {}, true]
  ]) {
    const fields = names(), sending = open(...fields);
    let sent = 0;
    for (const el of fields) el.form = { elements: fields, querySelector: () => null, querySelectorAll: () => [], requestSubmit: () => { sent += 1; taken(fields); } };
    await sending.control.fill("t1", [{ text: "First name", value: "Asha" }, { text: "City", value: "Madurai" }]);
    assert.equal(sending.asks(), true);
    const answer = await sending.control.submit("t1", { text: "City" });
    assert.deepEqual([answer.ok, sent, sending.asks()], [true, 1, asks], what);
  }

  const refused = open(field({ name: "otp" }, "Enter the code we sent"));
  await refused.control.type("t1", { text: "Enter the code we sent" }, "123456");
  assert.deepEqual([refused.told, refused.asks()], [[], false], "nothing was written");
});
