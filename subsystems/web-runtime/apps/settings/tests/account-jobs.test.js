// The jobs of the AppMage account, account sync, Online Accounts: each control asks the service for
// exactly that job; what deletes or removes asks the person first.
import { ownGlobals } from "./helpers/own-globals.js";
import test from "node:test";
import assert from "node:assert/strict";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

let page = fakeContainer();
ownGlobals({ window: { addEventListener() {}, removeEventListener() {} }, document: {
  querySelector: (selector) => (selector.includes("data-testid") ? null : page.querySelector(selector)),
  createElement: () => Object.assign(fakeContainer(), { textContent: "" }),
} });
const { default: AccountSyncCard } = await import("../src/client/components/panels/AccountSyncCard.js");
const { default: AppMageAccountCard } = await import("../src/client/components/panels/AppMageAccountCard.js");
const { default: OnlineAccountsPanel } = await import("../src/client/components/panels/OnlineAccountsPanel.js");

function shellWith(answers = {}, extra = {}) {
  answers = { "AccountRpc.accountRemoval": { unsent: { count: 0, apps: {}, unknown: [] }, canSend: false }, ...answers }; // nothing is lost
  const calls = [], asked = [];
  const answerFor = async (method, params, options) => { calls.push([method, params, options?.elevationToken]); const answer = answers[method]; if (answer instanceof Error) throw answer; return answer ?? { ok: true }; };
  return Object.assign(countingShell({ calls, asked, rpc: answerFor, elevationToken: "approved", runPanelOperation: (_options, run) => run(), alertDialog: async (text) => { asked.push(text); },
    destructiveDialog: async (text) => { asked.push(text); return shell.yes; }, ...extra }), { yes: true });
}
let shell;
const of = (service, name) => shell.calls.filter(([method]) => method === `${service}.${name}`).map(([, params]) => params);
const cardOf = (Card) => {
  const card = new Card({ log: { warn() {} }, t: (key) => key, shell });
  Object.assign(card, { host: Object.assign(fakeContainer(), { querySelector: () => null, querySelectorAll: () => [] }), paint() {}, refresh: async () => {}, load: async () => {}, status: { ok: true } });
  return card;
};

test("account sync: every switch and button is its own request", async () => {
  shell = shellWith();
  const card = cardOf(AccountSyncCard);
  for (const [action, data, checked, method, params] of [
    ["toggle", {}, true, "set", { on: true }], ["kind", { kind: "bookmarks" }, false, "set", { kinds: { bookmarks: false } }],
    ["category", { category: "look" }, true, "set", { categories: { look: true } }], ["auto", { syncAuto: "apps" }, true, "set", { auto: { apps: true } }],
    ["install-apps", {}, undefined, "installSyncedApps", {}], ["join-wifi", { ssid: "Home" }, undefined, "joinSyncedWifi", { ssid: "Home" }],
    ["ask", {}, undefined, "requestKey", {}], ["allow", { computer: "c", request: "r" }, undefined, "approveKeyRequest", { computerId: "c", requestId: "r" }],
    ["decline", { computer: "c" }, undefined, "declineKeyRequest", { computerId: "c" }],
  ]) {
    shell.calls.length = 0;
    await card.act(action, { dataset: data, checked });
    assert.deepEqual(of("AccountSyncRpc", method), [params], action);
  }
});

test("account sync: a computer is removed only after a yes", async () => {
  shell = shellWith();
  const press = () => cardOf(AccountSyncCard).act("remove-computer", { dataset: { computer: "c", name: "Laptop" } });
  shell.yes = false;
  await press();
  assert.deepEqual(of("AccountSyncRpc", "removeComputer"), []);
  shell.yes = true;
  await press();
  assert.deepEqual(of("AccountSyncRpc", "removeComputer"), [{ computerId: "c" }]);
});

test("account: signing in on another device, and giving it up", async () => {
  shell = shellWith({}, { elevationToken: "" }); // Settings locked: a personal sign-in, the computer joins nothing
  const card = cardOf(AppMageAccountCard);
  await card.act("device");
  await card.act("device-cancel");
  assert.deepEqual(of("AppMageAccountRpc", "signInOnAnotherDevice"), [{ join: false }]);
  assert.deepEqual(of("AppMageAccountRpc", "cancelDeviceSignIn"), [{}]);
});

const online = (answers) => {
  page = fakeContainer();
  shell = shellWith(answers);
  const panel = Object.assign(new OnlineAccountsPanel(), { shell, container: page, accounts: [], render: async () => {} });
  return { panel, press: (selector) => { const el = page.querySelector(selector); return el.fire("click", { currentTarget: el }); } };
};

test("Online Accounts: an account with a form is added; its password stays out of the plain settings", async () => {
  const { panel } = online();
  panel._renderProviderSetupForm({ id: "s3", name: "S3 storage", icon: "bi", category: "cloud_storage", authSpec: { type: "credentials", fields: [{ name: "endpoint", label: "Endpoint", type: "text" }, { name: "secretKey", label: "Secret", type: "password" }] } });
  page.querySelector("#account-label").value = "My cloud";
  page.querySelector("#field-endpoint").value = "https://s3.example.test";
  page.querySelector("#field-secretKey").value = "s3cret";
  await page.querySelector("#oa-setup-form").fire("submit");
  const [added] = of("AccountRpc", "addAccount");
  assert.partialDeepStrictEqual(added, { providerId: "s3", label: "My cloud", credentials: { endpoint: "https://s3.example.test", secretKey: "s3cret" }, config: { endpoint: "https://s3.example.test" } });
  assert.ok(!("secretKey" in added.config));
});

test("Online Accounts: Remove asks first, on the card and in the account's settings", async () => {
  for (const [open, button] of [[(panel) => panel._bindEvents(page), ".btn-card-delete-account"], [(panel) => panel._openAccountConfigModal({ id: "v", providerId: "google", label: "Me", services: {} }), "#btn-delete-account"]]) {
    const { panel, press } = online({ "AccountRpc.accountRemoval": { unsent: { count: 0, apps: {}, unknown: [] }, canSend: false } });
    open(panel);
    shell.yes = false;
    await press(button);
    assert.deepEqual(of("AccountRpc", "removeAccount"), []);
    shell.yes = true;
    await press(button);
    assert.deepEqual(of("AccountRpc", "removeAccount"), [{ accountId: "v" }]);
  }
});

test("Online Accounts: the connection test and the settings of an account", async () => {
  for (const [providerId, service, name] of [["google", "AccountRpc", "testConnection"], ["sip-voip", "VoipRpc", "testAccount"]]) {
    const { panel, press } = online();
    panel._openAccountConfigModal({ id: "v", providerId, label: "Me", services: { mail: { enabled: true } } });
    await press(".btn-test-conn");
    assert.deepEqual(of(service, name), [{ accountId: "v" }]);
    page.querySelector("#cfg-label").value = "Work";
    page.querySelector("#cfg-account-pause").checked = true;
    page.querySelector("#svc-toggle-mail").checked = false;
    await press(".btn-save-config");
    assert.partialDeepStrictEqual(of("AccountRpc", "updateAccount")[0], { accountId: "v", label: "Work", paused: true, services: { mail: { enabled: false } } });
  }
});
