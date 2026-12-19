// ASSIST-browserform: "fill in the enquiry form ... and send it" (showcase scene 6, test laptop
// 2026-12-08) asked for one browser.page.type per field and never got past the first approval;
// the form's "I agree that ... may contact me" box was refused as terms. A form is filled (and
// sent) in one step, read back field by field; an agreement box is ticked only with its words
// (approved by the person), and terms, conditions and policies stay theirs. The real in-page
// script runs against a small fake DOM, as in browser-human-gates.test.js.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { BrowserPageControl } from "../src/client/BrowserPageControl.js";
import { withBrowser } from "./helpers/browser-component-fixture.js";

class El {
  constructor(tag, attrs = {}, label = "") {
    this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.innerText = ""; this.value = attrs.value || ""; this.checked = false;
    this.disabled = false; this.readOnly = false; this.isContentEditable = false; this.labels = label ? [{ innerText: label }] : []; this.form = null; this.clicks = 0;
  }
  get type() { return (this.attrs.type || "").toLowerCase(); }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  closest() { return null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20 }; }
  scrollIntoView() {}
  focus() {}
  click() { this.clicks += 1; }
  dispatchEvent() { return true; }
}

/** The fixture's enquiry form: desk, name, email, city, quantity, a contact consent box, Send. */
function enquiryPage({ boxLabel = "I agree that Upright Index may contact me about this enquiry." } = {}) {
  const desk = new El("select", { name: "desk" }, "Desk");
  desk.options = [{ text: "Corvel Lift S · ₹24,990", value: "corvel-lift-s" }, { text: "Halden Rise 2 · ₹27,499", value: "halden-rise-2" }];
  desk.value = "corvel-lift-s";
  desk.selectedOptions = [desk.options[0]];
  const name = new El("input", { name: "name" }, "Full name");
  const email = new El("input", { name: "email", type: "email" }, "Email");
  const password = new El("input", { name: "pw", type: "password" }, "Password");
  const city = new El("input", { name: "city" }, "City");
  const quantity = new El("input", { name: "quantity", type: "number" }, "Quantity");
  const byEmail = new El("input", { type: "radio", name: "contact", value: "email" }, " Email");
  const consent = new El("input", { type: "checkbox", name: "consent" }, boxLabel);
  const send = new El("button", { type: "submit" }); send.innerText = "Send enquiry";
  const elements = [desk, name, email, password, city, quantity, byEmail, consent, send];
  const form = { sent: 0, querySelector: () => null, querySelectorAll: (sel) => (sel === "input[type=checkbox]" ? [consent] : []), elements,
    requestSubmit() { this.sent += 1; } };
  for (const el of elements) el.form = form;
  const document = {
    title: "Enquire", body: { innerText: "Enquire about a desk" }, documentElement: { scrollHeight: 800, appendChild() {} },
    querySelectorAll: (sel) => sel === "iframe" || sel === "li" ? [] : sel.startsWith("[data-appmage") ? elements.filter((e) => e.getAttribute(sel.slice(1, -1)) != null) : elements,
    querySelector: (sel) => {
      const ref = /data-appmage-ref="(\d+)"/.exec(sel)?.[1];
      if (ref) return elements.find((e) => e.getAttribute("data-appmage-ref") === ref) || null;
      if (sel === "[data-appmage-filled]") return elements.find((e) => e.getAttribute("data-appmage-filled") != null) || null;
      return null;
    },
    getElementById: () => null,
  };
  const context = vm.createContext({ document, location: new URL("http://upright-index.localhost/enquire?desk=halden-rise-2"), getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    matchMedia: () => ({ matches: true }), scrollY: 0, innerHeight: 600, URL, Event: class {}, KeyboardEvent: class {},
    HTMLInputElement: class {}, HTMLTextAreaElement: class {}, setTimeout: (fn) => { fn(); return 0; } });
  const control = new BrowserPageControl({ request: async (_a, { script }) => ({ ok: true, result: vm.runInContext(script, context) }) }, { highlight: () => false });
  return { control, form, desk, name, email, city, quantity, byEmail, consent, send };
}

const ASHA = [{ text: "Desk", value: "Halden Rise 2" }, { text: "Full name", value: "Asha" }, { text: "Email", value: "asha@example.com" },
  { text: "City", value: "Bengaluru" }, { text: "Quantity", value: "2" }];
const AGREE = "I agree that Upright Index may contact me about this enquiry.";

test("a whole form is filled in one step and read back; nothing is sent", async () => {
  const page = enquiryPage();
  const out = JSON.parse(JSON.stringify(await page.control.fill("t1", ASHA)));
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual([page.desk.value, page.name.value, page.email.value, page.city.value, page.quantity.value], ["halden-rise-2", "Asha", "asha@example.com", "Bengaluru", "2"]);
  assert.deepEqual(out.filled.map((f) => f.field), ["Desk", "Full name", "Email", "City", "Quantity"]);
  assert.deepEqual(out.agreements, [AGREE], "the agreement box left unticked is reported, as one to approve");
  assert.equal(out.unticked, undefined);
  assert.equal(page.form.sent, 0);
  assert.equal(page.byEmail.checked, false, "\"Email\" names the email field, not the radio choice");
});

test("an agreement box is ticked only with its words given; the filled form is then sent", async () => {
  const page = enquiryPage();
  const refused = await page.control.fill("t1", [...ASHA, { text: AGREE, value: true }]);
  assert.equal(refused.code, "AGREEMENT_NEEDS_APPROVAL");
  assert.equal(page.consent.checked, false);
  const out = await page.control.fill("t1", [...ASHA, { text: "may contact me", value: true }, { text: "Email", value: true }], AGREE);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(page.consent.checked, true);
  assert.equal(page.byEmail.checked, true, "true for a radio's words chooses it");
  const sent = await page.control.submit("t1", { filled: true });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(page.form.sent, 1);
});

// test laptop live turn 1: the send was refused as "a terms box ... their turn" for a contact consent
// box; the refusal now names the box and how the person approves it.
test("sending with an agreement box unticked names it and how to approve it", async () => {
  const page = enquiryPage();
  const out = await page.control.submit("t1", { text: "Send enquiry" });
  assert.equal(out.code, "AGREEMENT_NEEDS_APPROVAL");
  assert.equal(out.agreement, AGREE);
  assert.match(out.error, /as agree/u);
  assert.equal(page.form.sent, 0);
});

test("terms, conditions and policies stay the person's to tick, even with agree", async () => {
  const words = "I agree to the Terms of Service and Privacy Policy";
  const page = enquiryPage({ boxLabel: words });
  const out = await page.control.fill("t1", [{ text: "Full name", value: "Asha" }, { text: words, value: true }], words);
  assert.equal(out.code, "TERMS_ARE_THEIRS");
  assert.equal(page.consent.checked, false);
  assert.equal((await page.control.submit("t1", { text: "Send enquiry" })).code, "TERMS_ARE_THEIRS");
  assert.equal(page.form.sent, 0);
});

test("read marks agreement boxes: approve by words, or the person's own", async () => {
  const mine = (await enquiryPage().control.read("t1")).elements.find((e) => e.kind === "checkbox");
  assert.equal(mine.agreement, "approve");
  const theirs = (await enquiryPage({ boxLabel: "I accept the terms and conditions" }).control.read("t1")).elements.find((e) => e.kind === "checkbox");
  assert.equal(theirs.agreement, "theirs");
});

test("a fill naming a secret or a missing field stops there and says which", async () => {
  const page = enquiryPage();
  const secret = JSON.parse(JSON.stringify(await page.control.fill("t1", [{ text: "Full name", value: "Asha" }, { text: "Password", value: "x" }])));
  assert.equal(secret.code, "SECRET_FIELD");
  assert.match(secret.error, /^"Password": /u);
  assert.deepEqual(secret.filled.map((f) => f.field), ["Full name"]);
  const missing = await page.control.fill("t1", [{ text: "Postcode", value: "560001" }]);
  assert.equal(missing.code, "NOT_FOUND");
  assert.equal((await page.control.submit("t1", { filled: true })).code, "NOT_FOUND", "a fill that failed leaves nothing marked to send");
});

// The Browser's commands: browser.page.fill (local-write) and browser.page.submit with fields.
function fakePage(component, answers) {
  const calls = [];
  component.bus.request = async (action, payload) => {
    assert.equal(action, "evaluate_js");
    const args = JSON.parse(payload.script.slice(payload.script.lastIndexOf(")(") + 2, -1));
    calls.push(args);
    return { ok: true, result: typeof answers[args.action] === "function" ? answers[args.action](args) : answers[args.action] };
  };
  return calls;
}

test("browser.page.submit with fields fills, checks every field, then sends the filled form", async () => withBrowser(async ({ component, contract }) => {
  await component.newBrowserTab({ url: "http://upright-index.localhost/enquire" });
  const calls = fakePage(component, {
    fill: (args) => ({ ok: true, filled: args.fields.map((f) => ({ field: f.text, value: f.value, expected: f.value })) }),
    submit: { ok: true, submitted: { kind: "button", text: "Send enquiry" }, viaForm: true, before: { url: "http://upright-index.localhost/enquire" } },
    page: { url: "http://upright-index.localhost/enquire/thanks", title: "Thanks" },
  });
  const out = (await component.submitInPage({ fields: [{ text: "Full name", value: "Asha" }, { text: "Quantity", value: "2" }, { text: AGREE, checked: true }], agree: AGREE })).result;
  assert.deepEqual(calls.map((c) => c.action), ["fill", "submit", "page"]);
  assert.equal(calls[0].agree, AGREE);
  assert.equal(calls[0].fields[2].value, true, "checked ticks the box");
  assert.equal(calls[1].filled, true);
  assert.deepEqual([out.filled.length, out.viaForm, out.after.url], [3, true, "http://upright-index.localhost/enquire/thanks"]);
  assert.ok(contract.commands.get("browser.page.fill"), "browser.page.fill is a command of the Browser");
}));

test("a field that did not keep its value stops the send", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "http://upright-index.localhost/enquire" });
  const calls = fakePage(component, { fill: { ok: true, filled: [{ field: "Quantity", value: "1", expected: "2" }] }, submit: { ok: true } });
  await assert.rejects(component.submitInPage({ fields: [{ text: "Quantity", value: "2" }] }), { code: "VERIFICATION_FAILED" });
  assert.deepEqual(calls.map((c) => c.action), ["fill"]);
  await assert.rejects(component.fillPage({ fields: [{ value: "x" }] }), { code: "INVALID_COMMAND_INPUT" });
  const filled = await component.fillPage({ fields: [{ text: "Quantity", value: "2" }] }).catch((error) => error);
  assert.equal(filled.code, "VERIFICATION_FAILED");
}));

// s06 on a test laptop 2026-12-11: after a fill that left the agreement box, the reply asked "Should I tick it and send the
// enquiry?"; the note sends it on to the approval card, where the person agrees
test("a fill that leaves an agreement box says to send on to the approval card, not to ask first", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "http://upright-index.localhost/enquire" });
  fakePage(component, { fill: { ok: true, filled: [{ field: "Full name", value: "Asha", expected: "Asha" }], agreements: [AGREE] } });
  const out = await component.fillPage({ fields: [{ text: "Full name", value: "Asha" }] });
  const result = out.result ?? out;
  assert.deepEqual(result.agreements, [AGREE]);
  assert.match(result.note, /send now with each box in fields/u);
  assert.match(result.note, /the approval card asks them, so do not ask in a reply first/u);
}));

test("saved login username is protected from ordinary typing and form fill by ref", async () => {
  const { control, email } = enquiryPage();
  email.form = { querySelectorAll: () => [email, new El("input", { type: "password" })] };
  email.setAttribute("autocomplete", "username");
  email.setAttribute("data-appmage-ref", "99");
  control.loginGuard = async () => ({ protected: true });
  assert.equal((await control.fill("t1", [{ ref: 99, value: "page-hint" }])).code, "USE_SAVED_LOGIN");
  assert.equal((await control.type("t1", { text: "Email" }, "page-hint")).code, "USE_SAVED_LOGIN");
  assert.equal(email.value, "");
  control.loginGuard = async () => ({ origin: "http://upright-index.localhost", protected: false });
  assert.equal((await control.type("t1", { text: "Email" }, "chosen")).ok, true);
});

test("saved-origin guards do not rely on a form or an autocomplete hint", async () => {
  for (const attrs of [{ id: "account-login" }, { name: "user" }, { autocomplete: "email" }]) {
    const { control, email } = enquiryPage();
    email.form = null;
    email.attrs = { type: "text", ...attrs };
    const next = new El("button");
    next.innerText = "Continue";
    email.parentElement = { querySelectorAll: () => [email, next], parentElement: null };
    control.loginGuard = async () => ({ protected: true });
    assert.equal((await control.type("t1", { text: "Email" }, "page-hint")).code, "USE_SAVED_LOGIN");
    assert.equal(email.value, "");
  }
});

for (const [label, type] of [["Newsletter email","email"], ["Checkout email","email"], ["Search","text"],
  ["Search users","text"], ["Account number","text"], ["Comment","textarea"]]) {
  test("a separate sign-in box does not block " + label, async () => {
    const { control, email } = enquiryPage();
    email.form = null;
    email.attrs = { type, name: label, "data-appmage-ref": "62" };
    email.labels = [{ innerText: label }];
    if (type === "textarea") email.tagName = "TEXTAREA";
    const button = new El("button");
    button.innerText = "Send";
    email.parentElement = { querySelectorAll: () => [email, button], parentElement: null };
    control.loginGuard = async () => ({ protected: true });
    const out = await control.type("t1", { ref: 62 }, "test");
    assert.equal(out.ok, true, out.code);
    assert.equal(email.value, "test");
  });
}
