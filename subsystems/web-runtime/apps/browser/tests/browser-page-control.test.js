// The Browser's page commands run one fixed script per action in the tab, report the
// page's own answer, refuse private tabs and secret fields, and verify what they changed.
import test from "node:test";
import assert from "node:assert/strict";
import { withBrowser } from "./helpers/browser-component-fixture.js";

// A fake tab: answers each page action the way the in-page script would, and records the script.
function fakePage(component, answers, nativeUrls = null) {
  const scripts = [];
  component.bus.request = async (action, payload) => {
    assert.equal(action, "evaluate_js");
    if (payload.script === "location.href") return { ok: true, result: nativeUrls?.get(payload.tabId) ?? null };
    scripts.push(payload.script);
    const args = JSON.parse(payload.script.slice(payload.script.lastIndexOf(")(") + 2, -1));
    return { ok: true, result: typeof answers[args.action] === "function" ? answers[args.action](args) : answers[args.action] };
  };
  return scripts;
}

test("read returns the page as untrusted text with numbered elements; scripts are fixed", async () => withBrowser(async ({ component, contract }) => {
  await component.newBrowserTab({ url: "https://shop.example/" });
  const scripts = fakePage(component, { read: (args) => ({ url: "https://shop.example/", title: "Shop", text: `q=${args.query}`, elements: [{ ref: 1, kind: "link", text: "Deals" }] }) });
  const out = (await component.readPage({ query: "price" })).result;
  assert.deepEqual([out.untrusted, out.title, out.text, out.elements[0].ref], [true, "Shop", "q=price", 1]);
  assert.match(scripts[0], /^\(\(humanGate, CONSENT_BUTTON\) => \(function pageAction\(args\)/); // The gate helpers come in by closure
  assert.equal(contract.commands.get("browser.page.read").metadata?.risk, undefined);
}));

test("follow-link navigates to the link's own href and is verified by the real URL", async () => withBrowser(async ({ component, nativeUrls }) => {
  const tab = (await component.newBrowserTab({ url: "https://news.example/" })).result;
  fakePage(component, { link: { ok: true, href: "https://news.example/story", text: "Story" } }, nativeUrls);
  const out = await component.followPageLink({ text: "story" });
  assert.equal(out.result.href, "https://news.example/story");
  assert.equal(nativeUrls.get(tab.id), "https://news.example/story");
}));

test("typing is read back; a secret field is refused, not typed", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  fakePage(component, { type: (args) => args.text === "Password" ? { ok: false, code: "SECRET_FIELD", error: "no" } : { ok: true, label: "Search", value: args.value, expected: args.value } });
  const typed = await component.typeInPage({ text: "Search", value: "red shoes" });
  assert.deepEqual([typed.verification.passed, typed.result.value], [true, "red shoes"]);
  await assert.rejects(component.typeInPage({ text: "Password", value: "x" }), { code: "SECRET_FIELD" });
}));

test("a field that kept a different value is not verified", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  fakePage(component, { type: (args) => ({ ok: true, label: "Qty", value: "1", expected: args.value }) });
  await assert.rejects(component.typeInPage({ text: "Qty", value: "5" }), { code: "VERIFICATION_FAILED" });
}));

test("click and submit report the page after; nothing named is an error", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  fakePage(component, {
    click: (args) => args.ref === 9 ? { ok: false, code: "NOT_FOUND", error: "gone" } : { ok: true, clicked: { kind: "button", text: "Accept" }, before: { url: "https://site.example/" } },
    submit: { ok: true, submitted: { kind: "field", text: "Search" }, viaForm: true, before: { url: "https://site.example/" } },
    page: { url: "https://site.example/after", title: "After" },
  });
  const clicked = (await component.clickInPage({ text: "Accept" })).result;
  assert.deepEqual([clicked.clicked.text, clicked.after.url], ["Accept", "https://site.example/after"]);
  assert.equal((await component.submitInPage({ text: "Search" })).result.viaForm, true);
  await assert.rejects(component.clickInPage({ ref: 9 }), { code: "NOT_FOUND" });
  await assert.rejects(component.clickInPage({}), { code: "INVALID_COMMAND_INPUT" });
}));

test("scrolling that did not move is not verified unless already at that edge", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  fakePage(component, { scroll: (args) => args.to === "down" ? { ok: true, before: 0, after: 600, atTop: false, atBottom: false } : { ok: true, before: 0, after: 0, atTop: true, atBottom: false } });
  assert.equal((await component.scrollPage({ to: "down" })).verification.passed, true);
  assert.equal((await component.scrollPage({ to: "top" })).verification.passed, true);
  await assert.rejects(component.scrollPage({ to: "bottom" }), { code: "VERIFICATION_FAILED" });
}));

test("private windows: pages are never read or used", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://bank.example/" });
  fakePage(component, { read: { text: "secret" } });
  await assert.rejects(component.readPage({}), { code: "PRIVATE_TAB" });
}, { incognito: true }));

// The Assistant called the toggle twice and undid its own bookmark.
test("bookmarking sets the wanted state (adding by default) and is safe to repeat", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://shop.example/" });
  const run = (input) => component.bookmarkBrowserTab(input);
  const first = await run({ bookmarked: true });
  assert.equal(first.result.bookmarked, true);
  const again = await run({ bookmarked: true });
  assert.deepEqual([again.result.bookmarked, again.result.unchanged], [true, true]);
  // Run 19: two plain calls removed the bookmark again. A plain call now adds (or keeps) it.
  assert.deepEqual([(await run({})).result.bookmarked, (await run({})).result.bookmarked], [true, true], "a plain call bookmarks");
  assert.equal((await run({ bookmarked: false })).result.bookmarked, false, "bookmarked false removes it");
}));

// "search this site for red shoes" in one step: type, check, then send.
test("submit with a value types it first; a secret field is refused before anything is sent", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  const scripts = fakePage(component, {
    type: (args) => args.text === "Password" ? { ok: false, code: "SECRET_FIELD", error: "no" } : { ok: true, label: "Search", value: args.value, expected: args.value },
    submit: { ok: true, submitted: { kind: "field", text: "Search" }, viaForm: true, before: { url: "https://site.example/" } },
    page: { url: "https://site.example/?q=red+shoes", title: "Results" },
  });
  const out = await component.submitInPage({ text: "Search", value: "red shoes" });
  assert.equal(out.result.viaForm, true);
  const actions = scripts.map((s) => JSON.parse(s.slice(s.lastIndexOf(")(") + 2, -1)).action);
  assert.deepEqual(actions.slice(0, 2), ["type", "submit"]);
  await assert.rejects(component.submitInPage({ text: "Password", value: "x" }), (e) => e.code === "SECRET_FIELD");
  assert.equal(scripts.filter((s) => s.includes('"action":"submit"')).length, 1, "nothing sent after the refusal");
}));

// Back/forward reported only that they were dispatched, so they read as unverified.
test("back is verified by the tab's real URL changing", async () => withBrowser(async ({ component, nativeUrls }) => {
  const tab = (await component.newBrowserTab({ url: "https://a.example/" })).result;
  nativeUrls.set(tab.id, "https://a.example/two");
  component.bus.goBack = (id) => nativeUrls.set(id, "https://a.example/");
  const out = await component.backBrowser({});
  assert.deepEqual([out.verification.passed, out.verification.evidence.url], [true, "https://a.example/"]);
  component.bus.goBack = () => {};
  await assert.rejects(component.backBrowser({}), (e) => e.code === "VERIFICATION_FAILED");
}));

test("sending a form whose field is empty says so", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  fakePage(component, { submit: { ok: true, submitted: { kind: "field", text: "Search", value: "" }, viaForm: true, before: { url: "https://site.example/" } }, page: { url: "https://site.example/?q=" } });
  const out = await component.submitInPage({ text: "Search" });
  assert.equal(out.result.emptyField, true);
  assert.match(out.result.note, /nothing was searched/u);
}));

// 2026-12-06: "search this site for tulips" came as {text: "tulips"}, a field that does not exist.
test("submit with words that name nothing searches for them in the page's one field", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  const scripts = fakePage(component, {
    submit: (args) => (args.text === "tulips" ? { ok: false, code: "NOT_FOUND", error: "Nothing on the page matches \"tulips\"." }
      : args.dryRun ? { ok: true } : { ok: true, submitted: { kind: "field", text: "Find a plant", value: "tulips" }, viaForm: true, before: { url: "https://site.example/" } }),
    type: (args) => ({ ok: true, label: "Find a plant", value: args.value, expected: args.value, guessed: !args.text }),
    page: { url: "https://site.example/results.html?q=tulips", title: "Results" },
  });
  const out = await component.submitInPage({ text: "tulips" });
  assert.equal(out.result.submitted.value, "tulips");
  const sent = scripts.map((s) => JSON.parse(s.slice(s.lastIndexOf(")(") + 2, -1)));
  assert.deepEqual(sent.filter((a) => a.action === "type").map((a) => a.value), ["tulips"]);
}));

// 2026-12-06: "find apple tree on this site" pressed the Search button with the box still empty.
test("sending a form whose text fields are all empty is refused before anything is sent", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  const scripts = fakePage(component, {
    submit: (args) => (args.dryRun ? { ok: true, empty: true } : { ok: true, submitted: { kind: "button", text: "Search" }, viaForm: true, before: { url: "https://site.example/" } }),
    page: { url: "https://site.example/results.html?q=", title: "Results" },
  });
  await assert.rejects(component.submitInPage({ ref: 4 }), (e) => e.code === "EMPTY_FIELD");
  const sent = scripts.map((s) => JSON.parse(s.slice(s.lastIndexOf(")(") + 2, -1))).filter((a) => a.action === "submit" && !a.dryRun);
  assert.equal(sent.length, 0, "nothing was sent");
}));

// What the Assistant uses in a page is outlined briefly (typing, clicking, sending),
// never for reads or a dry run, and not when Settings turned it off.
test("acting page steps ask the page to outline the element; reads and dry runs do not", async () => withBrowser(async ({ component }) => {
  await component.newBrowserTab({ url: "https://site.example/" });
  const scripts = fakePage(component, {
    read: { url: "https://site.example/", title: "S", text: "", elements: [] },
    type: (args) => ({ ok: true, label: "Search", value: args.value, expected: args.value }),
    click: { ok: true, clicked: { kind: "button", text: "Go" } },
  });
  const argsOf = (script) => JSON.parse(script.slice(script.lastIndexOf(")(") + 2, -1));
  await component.readPage({});
  await component.typeInPage({ text: "Search", value: "ferns" });
  const flags = scripts.map((s) => [argsOf(s).action, argsOf(s).highlight]);
  assert.deepEqual(flags.find(([a]) => a === "read"), ["read", false]);
  assert.deepEqual(flags.find(([a]) => a === "type"), ["type", true]);
  assert.equal(component.pageControl.highlight(), true);
  component._showAssistantActions = false;
  assert.equal(component.pageControl.highlight(), false, "Settings turned it off");
  const source = String(scripts[0]);
  assert.match(source, /flash = \(el\) => \{\s*if \(!args\.highlight/u, "the page script draws nothing unless asked");
  assert.match(source, /pointer-events:none/u, "the outline is click-through");
}));
