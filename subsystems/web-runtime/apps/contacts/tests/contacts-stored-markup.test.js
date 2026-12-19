// Contact fields synced from remote address books (name, notes, org, address, phones, photos) must never
// run or inject markup in a Contacts pane or the OmniSearch results that reuse them, and their call/mail/chat links
// open only through the OS's open-with routing, never by navigating the app's own page.
import test from "node:test";
import assert from "node:assert/strict";
import { safeUrl, telHref, openLink } from "../src/client/escape.js";
import { ContactsDetailPane } from "../src/client/components/ContactsDetailPane.js";
import { ContactsListPane } from "../src/client/components/ContactsListPane.js";
import { ContactsSearchProvider } from "../../system-ui-server/src/server/search/providers/ContactsSearchProvider.js";

const IMG = '<img src=x onerror="globalThis.pwned=1">';
const SCRIPT = "<script>globalThis.pwned=1</script>";
const SVG = '<svg onload="globalThis.pwned=1"></svg>';
const BREAKOUT = '" onmouseover="globalThis.pwned=true" x="';

function assertInert(html) {
  assert.doesNotMatch(html, /<img src=x/iu, "an <img onerror> payload stays text");
  assert.doesNotMatch(html, /<script>/iu, "a <script> payload stays text");
  assert.doesNotMatch(html, /<svg onload/iu, "an SVG onload payload stays text");
  assert.doesNotMatch(html, /"\s*onmouseover=/iu, "no payload breaks out of an attribute");
  assert.doesNotMatch(html, /href="\s*(javascript|data|file):/iu, "no unsafe link is clickable");
}

/** Element stub with real listeners, so a click runs exactly what the pane bound. */
function element(attributes = {}) {
  const listeners = new Map();
  return { innerHTML: "", style: {}, dataset: { ...attributes.dataset }, title: "",
    addEventListener(name, callback) { listeners.set(name, callback); },
    getAttribute(name) { return attributes[name] ?? null; }, setAttribute() {}, removeAttribute() {},
    click() { const event = { currentTarget: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; listeners.get("click")?.(event); return event; } };
}

function hostileContact() {
  return {
    id: "c1", displayName: `Ada ${IMG}${BREAKOUT}`, givenName: `Ada ${SCRIPT}`, familyName: `Lovelace ${SVG}`,
    phones: [{ label: `mobile${BREAKOUT}`, value: `+1 555-0100${BREAKOUT}`, isPrimary: true }],
    emails: [{ label: `work ${IMG}`, value: `ada${BREAKOUT}@example.invalid` }],
    organizations: [{ name: `Analytical ${SCRIPT}`, title: `Countess ${IMG}` }],
    addresses: [{ label: `home ${SVG}`, formatted: `1 Main St ${IMG}`, street: `1 Main ${SCRIPT}`, city: `London ${SVG}` }],
    notes: [{ text: `Met at ${IMG} ${SCRIPT}` }], photoUrl: "javascript:globalThis.pwned=1", sources: [{ providerType: `google${BREAKOUT}`, name: `Acct ${IMG}` }]
  };
}

function renderDetail(contact, rpc = async () => ({})) {
  const pane = Object.create(ContactsDetailPane.prototype);
  pane._log = { warn() {}, error() {}, info() {} };
  pane.store = { rpc, appClient: null };
  pane.t = value => value;
  const tel = element({ href: telHref(contact.phones[0].value) });
  const whatsapp = element({ dataset: { phone: contact.phones[0].value } });
  const email = element({ dataset: { email: "ada@example.invalid" } });
  pane.container = {
    innerHTML: "",
    querySelector: selector => ({ "#btn-channel-whatsapp": whatsapp, "#btn-channel-email": email })[selector] || null,
    querySelectorAll: selector => (selector === "a.contact-tel-link" ? [tel] : [])
  };
  pane.render({ selectedContact: contact, lists: [], sources: [] });
  return { pane, tel, whatsapp, email };
}

test("safeUrl and telHref admit only http(s), mailto and dialable tel links", () => {
  for (const url of ["https://wa.me/15550100", "mailto:ada@example.invalid", "tel:+15550100"]) assert.equal(safeUrl(url), url);
  for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", " JAVASCRIPT:x", "tel:javascript:x"]) assert.equal(safeUrl(url), "", url);
  assert.equal(telHref(`+1 555-0100${BREAKOUT}`), "tel:+15550100");
  assert.equal(telHref("javascript:alert(1)"), "tel:1");
});

test("the detail pane writes every hostile contact field as inert text", () => {
  const { pane } = renderDetail(hostileContact());
  const html = pane.container.innerHTML;
  assertInert(html);
  assert.match(html, /Met at &lt;img src=x onerror=/u, "notes show literally");
  assert.match(html, /href="tel:\+15550100"/u, "a call link carries only the dialable digits");
  assert.doesNotMatch(html, /src="javascript:/iu, "an unsafe photo URL never reaches <img src>");
});

test("call, chat and mail actions open through DesktopAppRegistryRpc.openUrl, never by navigating the page", async () => {
  const calls = [];
  const prior = globalThis.window;
  const location = { href: "app://contacts" };
  globalThis.window = { location, open: () => { throw new Error("window.open must not be used"); }, appClient: {} };
  try {
    const { tel, whatsapp, email } = renderDetail(hostileContact(), async (...args) => { calls.push(args); return {}; });
    const event = tel.click();
    whatsapp.click();
    email.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(event.defaultPrevented, true, "the tel: link does not navigate the app");
    assert.equal(location.href, "app://contacts", "mail does not navigate the app");
    assert.deepEqual(calls, [
      ["DesktopAppRegistryRpc.openUrl", { url: "tel:+15550100" }],
      ["DesktopAppRegistryRpc.openUrl", { url: "https://wa.me/15550100" }],
      ["DesktopAppRegistryRpc.openUrl", { url: "mailto:ada%40example.invalid" }]
    ]);
  } finally { globalThis.window = prior; }
});

test("openLink refuses javascript:, data: and file: before any RPC", async () => {
  const calls = [];
  for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"]) assert.equal(await openLink(async (...a) => calls.push(a), url), false);
  assert.deepEqual(calls, []);
});

test("the list pane does not write the search query (the title bar holds it) and stays inert", () => {
  const pane = Object.create(ContactsListPane.prototype);
  pane.container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  pane.t = value => value;
  pane.store = { getState: () => ({}) };
  try {
    pane._buildShell({ searchQuery: `ada${BREAKOUT}`, activeFilter: { sourceId: "all", listId: "all" }, sources: [], lists: [] });
  } catch { /* event binding needs a DOM; the markup is already written */ }
  assertInert(pane.container.innerHTML);
  assert.ok(!pane.container.innerHTML.includes("ada"), "the query is not rendered in the list pane any more");
});

test("the list pane writes hostile names and organisations as inert text", () => {
  const list = { innerHTML: "", querySelectorAll: () => [] };
  const pane = Object.create(ContactsListPane.prototype);
  pane.container = { querySelector: sel => (sel === "#contacts-cards-list" ? list : null), querySelectorAll: () => [] };
  pane.renderedChunkLimit = 50;
  pane.t = s => s;
  pane._bindCardEvents = () => {};
  try {
    pane._renderCards({ contacts: [hostileContact()], selectedContactId: null, selectedContactIds: new Set(), isMultiSelectMode: false, isLoading: false });
  } catch { /* event binding needs a DOM */ }
  assertInert(list.innerHTML);
  assert.match(list.innerHTML, /Ada &lt;img src=x/u);
});

test("OmniSearch never hands the launcher an unsafe contact photo URL", async () => {
  const provider = Object.create(ContactsSearchProvider.prototype);
  provider.getContactsService = async () => ({ searchContacts: async () => [
    { id: "c1", displayName: "Ada", photoUrl: "javascript:globalThis.pwned=1", phoneNumbers: [], emails: [] },
    { id: "c2", displayName: "Grace", photoUrl: "https://example.com/grace.png", phoneNumbers: [], emails: [] }] });
  const results = await provider.search("ada");
  assert.deepEqual(results.map(r => [r.iconType, r.icon]), [["bi", "bi bi-person-circle"], ["url", "https://example.com/grace.png"]]);
});
