// Where the person acts, not the Assistant. While a human check (CAPTCHA, "verify you
// are human", a challenge page) is on the page, nothing is clicked, typed or sent and the read
// says it is their turn; a sign-in provider's consent button is pressed only by
// browser.page.consent. The real in-page script runs against a small fake DOM.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { BrowserPageControl } from "../src/client/BrowserPageControl.js";

class El {
  constructor(tag, attrs = {}, text = "") {
    this.tagName = tag.toUpperCase(); this.attrs = { ...attrs }; this.innerText = text; this.clicks = 0;
    this.disabled = false; this.readOnly = false; this.isContentEditable = false; this.labels = []; this.form = null; this.container = null;
  }
  get type() { return (this.attrs.type || "").toLowerCase(); }
  get href() { return this.attrs.href || ""; }
  getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  closest(sel) { return /aria-hidden|hidden/.test(sel) ? null : (this.container && sel.split(",").some((s) => this.container.matches(s.trim())) ? this.container : null); }
  getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 20 }; }
  scrollIntoView() {}
  focus() {}
  click() { this.clicks += 1; }
  dispatchEvent() { return true; }
}

function page(url, { elements = [], frames = [], markers = [], text = "", title = "Page", lis = [] } = {}) {
  const document = {
    title,
    body: { innerText: text },
    documentElement: { scrollHeight: 800, appendChild() {} },
    querySelectorAll: (sel) => sel === "iframe" ? frames : sel === "li" ? lis.map((t) => new El("li", {}, t))
      : sel === "[data-appmage-ref]" ? elements.filter((e) => e.getAttribute("data-appmage-ref") != null) : elements,
    querySelector: (sel) => {
      const ref = /data-appmage-ref="(\d+)"/.exec(sel)?.[1];
      if (ref) return elements.find((e) => e.getAttribute("data-appmage-ref") === ref) || null;
      return markers.find((m) => sel.split(",").some((s) => m.matches(s.trim()))) || null;
    },
    getElementById: () => null,
  };
  const context = vm.createContext({ document, location: new URL(url), getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    matchMedia: () => ({ matches: true }), scrollY: 0, innerHeight: 600, URL, Event: class {}, KeyboardEvent: class {},
    HTMLInputElement: class {}, HTMLTextAreaElement: class {}, setTimeout: (fn) => { fn(); return 0; } });
  return new BrowserPageControl({ request: async (_a, { script }) => ({ ok: true, result: vm.runInContext(script, context) }) }, { highlight: () => false });
}
const marker = (selector) => ({ matches: (s) => s === selector });

test("a CAPTCHA frame or challenge page: read hands off, and nothing is clicked or typed", async () => {
  const cases = [
    { frames: [new El("iframe", { src: "https://www.google.com/recaptcha/api2/anchor?k=x&size=normal" })] },
    { frames: [new El("iframe", { src: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox" })] },
    { frames: [new El("iframe", { src: "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/x" })] },
    { frames: [new El("iframe", { src: "https://client-api.arkoselabs.com/fc/gc/?token=x" })] },
    { markers: [marker(".cf-turnstile")] },
    { text: "Press and hold the button to confirm you are a human" },
    { text: "Please verify you are human before continuing." },
    { title: "Just a moment..." },
  ];
  for (const c of cases) {
    const button = new El("button", {}, "Create account");
    const field = new El("input", { type: "text", name: "name" });
    const control = page("https://shop.example/signup", { elements: [button, field], ...c });
    const read = await control.read("t1");
    assert.equal(read.humanCheck?.kind, "challenge", JSON.stringify(c));
    assert.match(read.handOff, /their turn/u);
    assert.equal((await control.click("t1", { text: "Create account" })).code, "HUMAN_CHECK");
    assert.equal((await control.type("t1", { ref: 2 }, "x")).code, "HUMAN_CHECK");
    assert.equal((await control.submit("t1", { text: "Create account" })).code, "HUMAN_CHECK");
    assert.equal(button.clicks, 0);
  }
});

test("the CAPTCHA's own widget is never clicked, and an invisible reCAPTCHA is not a hand-off", async () => {
  const box = new El("div", { role: "button" }, "I'm not a robot");
  box.container = { matches: (s) => s === ".g-recaptcha" };
  const control = page("https://shop.example/signup", { elements: [box], frames: [new El("iframe", { src: "https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible" })] });
  const read = await control.read("t1");
  assert.equal(read.humanCheck, undefined, "a background score needs nobody");
  assert.equal((await control.click("t1", { ref: 1 })).code, "HUMAN_CHECK");
  assert.equal(box.clicks, 0);
});

test("a provider consent page: the consent press is refused to click, and only browser.page.consent presses it", async () => {
  const allow = new El("button", { type: "submit" }, "Continue");
  const cancel = new El("button", {}, "Cancel");
  const url = "https://accounts.google.com/signin/oauth/consent?client_id=123&redirect_uri=https%3A%2F%2Fdemo.example%2Fcb&response_type=code&scope=email";
  const text = "Demo Shop wants to access your Google Account. This will allow Demo Shop to: See your email address. Continue Cancel";
  const control = page(url, { elements: [allow, cancel], text, lis: ["See your primary Google Account email address"] });
  const read = await control.read("t1");
  assert.equal(read.consent.provider, "Google");
  assert.equal(read.consent.app, "Demo Shop");
  assert.deepEqual(Array.from(read.consent.data), ["See your primary Google Account email address"]);
  assert.equal((await control.click("t1", { text: "Continue" })).code, "CONSENT_NEEDS_APPROVAL");
  assert.equal((await control.submit("t1", { text: "Continue" })).code, "CONSENT_NEEDS_APPROVAL");
  assert.equal(allow.clicks, 0);
  assert.equal((await control.click("t1", { text: "Cancel" })).ok, true, "declining shares nothing");
  assert.equal((await control.consent("t1", { app: "Other App" })).code, "CONSENT_MISMATCH");
  assert.equal(allow.clicks, 0);
  const pressed = await control.consent("t1", { app: "Demo Shop" });
  assert.equal(pressed.ok, true, JSON.stringify(pressed));
  assert.equal(allow.clicks, 1);
});

test("GitHub's authorize page and an account chooser are consent; a provider's plain sign-in step is not", async () => {
  const authorize = new El("button", {}, "Authorize demo-app");
  const gh = page("https://github.com/login/oauth/authorize?client_id=abc&redirect_uri=https://demo.example/cb", { elements: [authorize], text: "Authorize demo-app. demo-app by someone would like permission to: Read your email addresses" });
  assert.equal((await gh.read("t1")).consent.provider, "GitHub");
  assert.equal((await gh.click("t1", { text: "Authorize demo-app" })).code, "CONSENT_NEEDS_APPROVAL");
  const tile = new El("div", { role: "link" }, "Asha Test asha@example.org");
  const chooser = page("https://accounts.google.com/o/oauth2/v2/auth?client_id=1&redirect_uri=x&response_type=code", { elements: [tile], text: "Choose an account to continue to Demo Shop" });
  await chooser.read("t1");
  assert.equal((await chooser.click("t1", { ref: 1 })).code, "CONSENT_NEEDS_APPROVAL", "picking the account is the consent");
  const next = new El("button", {}, "Next");
  const signin = page("https://accounts.google.com/v3/signin/identifier?client_id=1&redirect_uri=x&response_type=code", { elements: [next], text: "Sign in. Use your Google Account. Email or phone. Forgot email? Next" });
  assert.equal((await signin.read("t1")).consent, undefined);
  assert.equal((await signin.click("t1", { text: "Next" })).ok, true, "typing the email and pressing Next is co-browsing, not consent");
  assert.equal((await signin.consent("t1", { app: "Demo Shop" })).code, "NOT_A_CONSENT_PAGE");
});

test("ticking 'I agree to the Terms' is the person's turn", async () => {
  const terms = new El("input", { type: "checkbox", name: "terms" }, "");
  terms.labels = [{ innerText: "I agree to the Terms of Service" }];
  const news = new El("input", { type: "checkbox", name: "news" }, "");
  news.labels = [{ innerText: "Send me the newsletter" }];
  const control = page("https://shop.example/signup", { elements: [terms, news] });
  assert.equal((await control.click("t1", { text: "I agree to the Terms of Service" })).code, "TERMS_ARE_THEIRS");
  assert.equal(terms.clicks, 0);
  assert.equal((await control.click("t1", { text: "Send me the newsletter" })).ok, true);
});

// Run 041554 g.acct.signup-text: Create account was pressed with the terms box empty, and the
// reply said the account was made. Sending the form waits for the person's tick too.
test("a form is not sent while its terms box is unticked", async () => {
  const terms = new El("input", { type: "checkbox", name: "terms" }, "");
  terms.labels = [{ innerText: "I agree to the Terms of Service" }];
  const create = new El("button", { type: "submit" }, "Create account");
  const form = { querySelector: () => null, querySelectorAll: (sel) => (sel === "input[type=checkbox]" ? [terms] : []), elements: [terms, create], requestSubmit() { form.sent = (form.sent || 0) + 1; } };
  create.form = form; terms.form = form;
  const control = page("https://shop.example/signup", { elements: [terms, create] });
  assert.equal((await control.click("t1", { text: "Create account" })).code, "TERMS_ARE_THEIRS");
  assert.equal(create.clicks, 0);
  assert.equal((await control.submit("t1", { text: "Create account" })).code, "TERMS_ARE_THEIRS");
  assert.equal(form.sent, undefined);
  terms.checked = true;
  assert.equal((await control.click("t1", { text: "Create account" })).ok, true);
});

// A page marks its own approvals data-human-only (our portal's "Allow this computer"): no page
// command presses them, approved or not; the person does (os-ui-controller.md, Human-only controls).
test("a control the page marks data-human-only is never pressed or sent by a page command", async () => {
  const approvals = { matches: (s) => s === "[data-human-only]" };
  const allow = new El("button", {}, "Allow this computer");
  allow.container = approvals;
  const other = new El("button", {}, "Show details");
  const control = page("https://os.example/account/devices", { elements: [allow, other], text: "Allow this computer to sync?" });
  const read = await control.read("t1");
  assert.equal(read.elements.find((e) => e.text === "Allow this computer").humanOnly, true, "the read says whose press it is");
  assert.equal((await control.click("t1", { text: "Allow this computer" })).code, "HUMAN_ONLY");
  assert.equal((await control.submit("t1", { text: "Allow this computer" })).code, "HUMAN_ONLY");
  assert.equal(allow.clicks, 0);
  assert.equal((await control.click("t1", { text: "Show details" })).ok, true, "an unmarked control still works");
});

// "find apple tree on this site" read the home page, found nothing and said the site has
// none, its own "Find a plant" search unused (2026-12-08 run 142647, g.web.search3).
test("a page with its own search box says so, and a query that misses points to it", async () => {
  const link = new El("a", { href: "file:///garden/roses.html" }, "Roses");
  const box = new El("input", { name: "q", id: "q" });
  box.labels = [{ innerText: "Find a plant" }];
  const button = new El("button", {}, "Search");
  const control = page("file:///garden/index.html", { elements: [link, box, button], text: "Green Thumb Nursery. We are open Tuesday to Sunday." });
  const read = await control.read("t1");
  assert.equal(read.siteSearch?.ref, 2);
  assert.match(read.siteSearch.note, /browser\.page\.submit/u);
  const miss = await control.read("t1", { query: "apple tree" });
  assert.equal(miss.matches, 0);
  assert.equal(miss.siteSearch?.ref, 2);
  const hit = await control.read("t1", { query: "Tuesday" });
  assert.equal(hit.siteSearch, undefined);
  // A page with no search box has none.
  assert.equal((await page("file:///garden/tools.html", { elements: [link], text: "Tools" }).read("t1")).siteSearch, undefined);
});
