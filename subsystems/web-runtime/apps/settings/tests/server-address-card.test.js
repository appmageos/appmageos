// The server address is a closed row of Settings › AppMage Account since 0.4; it was the page Portal Connection. Nothing of
// that page is lost: the address, Default or Custom, Save, Reset to default, the lock while the computer is joined, a leave
// the portal hasn't heard of, and the reason when something didn't work. The old page id still opens it.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer } from "./helpers/panel-harness.js";
import { settingsComponent } from "./helpers/settings-component-fixture.js";

const listeners = {};
ownGlobals({
  window: { addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; } },
  document: { hidden: false, addEventListener: (type, fn) => { listeners[type] = fn; }, removeEventListener: (type) => { delete listeners[type]; } },
});
const { default: ServerAddressCard } = await import("../src/client/components/panels/ServerAddressCard.js");
const { default: AppMageAccountPanel } = await import("../src/client/components/panels/AppMageAccountPanel.js");
const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");

const FREE = { enrolled: false, portalUrl: "https://portal.example.test", isDefaultUrl: false };
function card({ status = FREE, token = "UNLOCKED", account = null, set = () => ({ ok: true }) } = {}) {
  const calls = [];
  const it = { status, calls, kept: [] };
  const shell = { elevationToken: token, activeTabOptions: {}, runPanelOperation: (_options, run) => run(), toggleAdmin: async () => { calls.push(["unlock"]); },
    rpc: async (method, params) => { calls.push([method, params]); if (method === "SupernetRpc.setPortalUrl") return set(params); if (it.status instanceof Error) throw it.status; return it.status; } };
  it.card = new ServerAddressCard({ log: { warn() {} }, t: (key) => key, shell, accountStatus: () => account, keepSection: (section) => it.kept.push(section) });
  it.host = fakeContainer();
  it.html = () => it.host.innerHTML;
  it.input = () => it.host.querySelector("#server-address-url");
  it.set = () => calls.filter(([method]) => method === "SupernetRpc.setPortalUrl").map(([, params]) => params);
  return it;
}
const FIELD_OFF = /id="server-address-url"[^>]*\sdisabled/u, SAVE_OFF = /data-address-act="save"[^>]*\sdisabled/u, RESET_OFF = /data-address-act="reset"[^>]*\sdisabled/u;

test("the row is closed, with the address and Default or Custom on it; an old link opens it", async () => {
  const it = card();
  await it.card.mount(it.host);
  assert.match(it.html(), /Advanced: server address/u);
  assert.match(it.html(), /settings-accordion-subtitle">https:\/\/portal\.example\.test</u);
  assert.match(it.html(), /Custom/u);
  assert.match(it.html(), /aria-expanded="false"/u);
  assert.doesNotMatch(it.html(), FIELD_OFF);
  it.card.destroy();
  const linked = card({ status: { ...FREE, isDefaultUrl: true } });
  await linked.card.mount(linked.host, { focus: true });
  assert.match(linked.html(), /aria-expanded="true"/u);
  assert.match(linked.html(), /Default/u);
  assert.match(linked.html(), RESET_OFF);
  assert.doesNotMatch(linked.html(), SAVE_OFF);
  linked.card.destroy();
});

test("locked: an administrator is offered Unlock, anybody else is told who can", async () => {
  const it = card({ token: null });
  await it.card.mount(it.host, { focus: true });
  assert.match(it.html(), /Unlock Settings to change this\./u);
  assert.match(it.html(), /data-act="unlock-settings"/u);
  for (const off of [FIELD_OFF, SAVE_OFF, RESET_OFF]) assert.match(it.html(), off);
  await it.card.unlock();
  assert.deepEqual(it.kept, ["server-address"], "the page drawn after the unlock has the row open");
  assert.deepEqual(it.calls.at(-1), ["unlock"]);
  it.card.destroy();
  const member = card({ token: null, account: { machineAdmin: { administrator: false } } });
  await member.card.mount(member.host);
  assert.match(member.html(), /An administrator must unlock Settings to change this\./u);
  assert.doesNotMatch(member.html(), /data-act="unlock-settings"/u);
  member.card.destroy();
});

test("joined: locked even for an administrator, says how to free it, and offers Leave only on the Account row", async () => {
  const it = card({ status: { ...FREE, enrolled: true } });
  await it.card.mount(it.host);
  assert.match(it.html(), /Leave the account first \(under Account, above\)/u);
  for (const off of [FIELD_OFF, SAVE_OFF, RESET_OFF]) assert.match(it.html(), off);
  assert.doesNotMatch(it.html(), /data-act="release"|<button[^>]*>[^<]*Leave the account/u);
  it.status = { ...FREE, portalLeavePending: true }; // left on the Account row, the portal wasn't reachable
  await it.card.refresh();
  assert.doesNotMatch(it.html(), FIELD_OFF);
  assert.match(it.html(), /It tells the portal by itself when it can\./u);
  it.card.destroy();
});

test("Save checks the address first; Reset goes back to the default; a refusal is told and keeps what was typed", async () => {
  const it = card();
  await it.card.mount(it.host);
  it.input().value = "portal.example.test";
  await it.card.act("save", null, it.input());
  assert.deepEqual(it.set(), []);
  assert.match(it.html(), /Enter a valid server address\./u);
  it.input().value = " https://other.example.test ";
  await it.card.act("save", null, it.input());
  await it.card.act("reset", null, it.input());
  assert.deepEqual(it.set(), [{ url: "https://other.example.test" }, { url: null }]);
  assert.doesNotMatch(it.html(), /role="alert"/u);
  it.card.destroy();
  const refused = card({ set: () => { throw new Error("ECONNREFUSED 10.0.0.1:443"); } });
  await refused.card.mount(refused.host);
  refused.input().value = "https://typed.example.test";
  await refused.card.act("save", null, refused.input());
  assert.match(refused.html(), /role="alert"[^>]*>The server address was not changed\./u);
  assert.match(refused.html(), /value="https:\/\/typed\.example\.test"/u);
  assert.doesNotMatch(refused.html(), /ECONNREFUSED/u);
  refused.card.destroy();
});

test("an address changed elsewhere is there when the page is shown again; typing isn't disturbed", async () => {
  const it = card();
  await it.card.mount(it.host);
  it.input().value = "https://half-typed";
  for (const fn of it.input().listeners.input) fn();
  const before = it.host.innerHTML = `${it.html()}<!-- same drawing -->`;
  await listeners.focus();
  await new Promise((done) => setTimeout(done, 5));
  assert.equal(it.html(), before, "nothing changed, so nothing is drawn and the cursor stays");
  it.status = { ...FREE, portalUrl: "https://elsewhere.example.test" };
  await listeners.visibilitychange();
  await new Promise((done) => setTimeout(done, 5));
  assert.match(it.html(), /settings-accordion-subtitle">https:\/\/elsewhere\.example\.test</u);
  assert.match(it.html(), /value="https:\/\/half-typed"/u);
  it.card.destroy();
  assert.deepEqual(listeners, {}, "a page that was left listens to nothing");
});

test("an address that couldn't be read is said with Try again, never an empty field", async () => {
  const it = card({ status: new Error("socket hang up") });
  await it.card.mount(it.host);
  assert.match(it.html(), /Couldn&#39;t read the server address\.|Couldn't read the server address\./u);
  assert.match(it.html(), /data-action="retry-card"/u);
  assert.doesNotMatch(it.html(), /socket hang up|server-address-url/u);
  it.card.destroy();
});

test("the old page id opens the account page with the row open, from a link, a command and a saved task", async () => {
  const opened = [];
  const shell = Object.assign(Object.create(OsSettingsShell.prototype), { app: null });
  Object.defineProperty(shell, "element", { value: { querySelector: (selector) => ({ click: () => opened.push(selector) }) } });
  shell.openPanel("portal-connection");
  assert.deepEqual(opened, ['[data-tab="appmage-account"]']);
  assert.equal(shell.activeTabOptions.section, "server-address");

  const app = settingsComponent();
  app.settingsShell = { panelsMetadata: [{ id: "appmage-account" }], _settingsLoadId: 0, activeTab: "wifi", panelLoadState: {}, isPanelVisible: () => true,
    openPanel(id) { this.asked = id; this.activeTab = "appmage-account"; this._settingsLoadId = 1; this.panelLoadState = { panelId: "appmage-account", loadId: 1, phase: "ready" }; } };
  app.initializeCapabilities(); app.markCapabilitiesReady();
  try {
    const outcome = await app.openSettingsPanel({ panelId: "portal-connection" });
    assert.equal(outcome.verification.passed, true);
    assert.equal(app.settingsShell.asked, "portal-connection", "the frame knows which row to open");
  } finally { app.destroy(); }
});

test("the page shows the row last, keeps it open when Settings is unlocked, and frees it after Leave", async () => {
  const panel = new AppMageAccountPanel();
  const container = fakeContainer();
  const shell = { elevationToken: null, activeTabOptions: { section: "server-address" }, t: (key) => key, log: { warn() {}, info() {} },
    rpc: async (method) => (method === "SupernetRpc.getStatus" ? FREE : { ok: true }) };
  await panel.render(shell, container); // drawn again: the frame gives no options then
  await new Promise((done) => setTimeout(done, 20));
  assert.ok(container.innerHTML.indexOf("server-address-card-host") > container.innerHTML.indexOf("account-sync-card-host"));
  assert.match(container.querySelector("#server-address-card-host").innerHTML, /aria-expanded="true"/u);
  panel.keepSection(null);
  assert.deepEqual(shell.activeTabOptions, {});
  let read = 0;
  panel.addressCard.refresh = async () => { read += 1; };
  await panel.accountChanged();
  assert.equal(read, 1);
  panel.destroy();
});
