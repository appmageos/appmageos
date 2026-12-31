// Settings says what it could not read or do. A failed read used to be shown as "nothing here" or as an invented value,
// a refused action as nothing at all, and some switches changed nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ document: globalThis.document });

const panel = async (name) => new (await import(`../src/client/components/panels/${name}.js`)).default();
const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_m, name) => values[name]);
/** A shell whose RPCs answer from ANSWERS (an Error is thrown; a function is called); everything else gives {}. */
function shellWith(answers, extra = {}) {
  const calls = [], dialogs = [];
  const shell = countingShell({ t, calls, dialogs, alertDialog: async (text) => { dialogs.push(text); }, confirmDialog: async () => true, ensureElevated: async () => "token",
    rpc: async (method, params) => {
      calls.push([method, params]);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params) : answer ?? {};
    }, ...extra });
  return shell;
}
const down = new Error("ECONNREFUSED /run/x.sock");

// (The printers page says it itself and asks again: printers-panel-silent-print-system.test.js.)
test("a page whose main read fails does not draw an empty list or an invented value", async () => {
  for (const [name, method] of [["CloudDrivesPanel", "StorageRpc.listDrives"], ["SyncPanel", "StorageRpc.listSyncPolicies"], ["BackupPanel", "StorageRpc.listBackups"],
    ["BackupPanel", "StorageRpc.listAccounts"], ["OnlineAccountsPanel", "AccountRpc.listAccounts"], ["SubsystemsPanel", "SubsystemRpc.list"], ["DisksPanel", "DiskRpc.inventory"],
    ["SecurityPanel", "SecurityRpc.listEvents"], ["HardwarePanel", "SystemRpc.getHardwareInventory"], ["SystemIdentityPanel", "SystemRpc.getHardwareInventory"],
    ["PhoneSettingsPanel", "AccountRpc.listAccounts"], ["StorageAnalyzerPanel", "DiskRpc.getStorageCategories"]]) {
    const container = fakeContainer();
    await assert.rejects((await panel(name)).render(shellWith({ [method]: down }), container), down, `${name}: ${method}`);
    assert.equal(container.innerHTML, "", name);
  }
});

test("a page that fails to read after it was open shows Try again too, and binds no controls", async () => {
  const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");
  const shell = Object.create(OsSettingsShell.prototype), container = fakeContainer(), root = { querySelector: () => container };
  let reloads = 0, bound = 0, fails = false;
  const values = { log: { warn() {} }, t, activeTab: "x", panelsMetadata: [{ id: "x", label: "Printers" }], panelLoadState: null, notifyStateChange() {}, refreshAvailability: async () => {}, loadTabSettings: async () => { reloads += 1; } };
  for (const [key, value] of Object.entries(values)) Object.defineProperty(shell, key, { value, writable: true, configurable: true });
  const open = () => { const page = { async render(_shell, target) { if (fails) throw down; target.innerHTML = "page"; }, async bindEvents() { bound += 1; } }; shell.activePanelInstance = page; return page; };
  // The page draws itself again after its own action.
  const page = open();
  shell.openPage(root); // a page is guarded once it is open
  shell.guardRedraw(page, root, container, values.panelsMetadata[0]);
  await page.render(shell, container); await page.bindEvents(shell, container);
  assert.deepEqual([container.innerHTML, bound], ["page", 1]);
  fails = true;
  await page.render(shell, container); await page.bindEvents(shell, container);
  assert.match(container.innerHTML, /data-settings-retry/u);
  assert.equal(/ECONNREFUSED/u.test(container.innerHTML), false, "no raw error");
  assert.deepEqual([bound, shell.panelLoadState.phase], [1, "failed"]);
  await container.querySelector("[data-settings-retry]").fire("click");
  assert.equal(reloads, 1);
  // The shell draws it again.
  container.innerHTML = ""; open();
  await shell.refreshActivePanel(root);
  assert.match(container.innerHTML, /data-settings-retry/u);
  assert.equal(bound, 1);
});

test("Launcher & Search shows the saved choices and keeps them when one changes", async () => {
  const saved = { providers: { contacts: { enabled: false }, web: { enabled: true } }, maxResults: 30 };
  const shell = shellWith({ "OSConfigurationRpc.getSettings": ({ name }) => (name === "omnisearch" ? structuredClone(saved) : {}), "DesktopAppRegistryRpc.listApps": [], "OmniSearchRpc.listProviders": ["contacts", "web", "files"].map((id) => ({ id, label: id })) });
  const it = await panel("LauncherAppsPanel"), container = fakeContainer();
  await it.render(shell, container);
  assert.match(container.innerHTML, /data-id="contacts" >/u);
  assert.match(container.innerHTML, /data-id="web" checked>/u);
  assert.match(container.innerHTML, /value="30" selected/u);
  assert.equal(/omnisearch-(?:master|history)-toggle/u.test(container.innerHTML), false, "no switch that changes nothing");
  await it.bindEvents(shell, container);
  await container.querySelector(".provider-toggle").fire("change", { target: { dataset: { id: "files" }, checked: false } });
  const { settings } = shell.calls.find(([method]) => method === "OSConfigurationRpc.saveSettings")[1];
  assert.deepEqual(settings.providers, { ...saved.providers, files: { enabled: false } });
  assert.equal(settings.maxResults, 30);
});

test("a permission that could not be taken away is said, and an accepted one is not", async () => {
  const it = await panel("AppPermissionsPanel");
  it.render = async () => {};
  it.shell = shellWith({ "AppPermissionsRpc.revoke": down });
  await it.change("a.b", "camera", "revoke");
  assert.deepEqual(it.shell.dialogs, ["The permission was not taken away. The app still has it. Try again."]);
  it.shell = shellWith({ "AppPermissionsRpc.revoke": { success: true } });
  await it.change("a.b", "camera", "revoke");
  assert.deepEqual(it.shell.dialogs, []);
});

test("an automatic login that was refused is not Saved", async () => {
  const it = await panel("LoginScreenPanel");
  it.shell = shellWith({ "SystemRpc.enableAutologin": down, "SystemRpc.disableAutologin": down });
  await assert.rejects(it.save(it.shell), /Automatic login was not changed/u);
});

test("automatic login: only for an account whose home folder opens without a password, and a refusal says why", async () => {
  const render = async (users, greeter) => {
    const it = await panel("LoginScreenPanel"), container = fakeContainer();
    await it.render(shellWith({ "OSConfigurationRpc.getGreeterSettings": greeter, "OSConfigurationRpc.getLoginUserRecords": users }), container);
    return container.innerHTML;
  };
  const homed = { username: "dee", homeStorage: "subvolume" }, classic = { username: "lab", homeStorage: "classic" };
  const none = await render([homed], {});
  assert.match(none, /id="greeter-autologin-toggle"\s+disabled/u);
  assert.match(none, /No account on this computer can log in automatically/u);
  const some = await render([homed, classic], {});
  assert.doesNotMatch(some, /disabled|value="dee"/u);
  assert.match(some, /value="lab"/u);
  assert.doesNotMatch(await render([homed, classic], { autologinEnabled: true, autologinUser: "lab" }), /disabled/u);
  for (const [code, said] of [["AUTOLOGIN_NEEDS_PASSWORD", /opens only with the password/u], ["AUTOLOGIN_NOT_ALLOWED", /isn't allowed to sign in/u]]) {
    const it = await panel("LoginScreenPanel"), refused = () => { throw Object.assign(new Error("root's words"), { code }); }, saved = [];
    it.shell = shellWith({ "SystemRpc.enableAutologin": refused, "SystemRpc.disableAutologin": refused, "OSConfigurationRpc.saveGreeterSettings": () => saved.push(1) });
    await assert.rejects(it.save(it.shell), said);
    assert.equal(saved.length, 0, "the page does not show it as on afterwards");
  }
});

test("an automatic login that can't work is said, can be turned off, and keeps nothing else from being saved", async () => {
  const homed = { username: "dee", displayName: "Dee <b>", homeStorage: "subvolume" }, classic = { username: "lab", homeStorage: "classic" };
  const open = async (users, greeter = { autologinEnabled: true, autologinUser: "dee" }) => {
    const it = await panel("LoginScreenPanel"), container = fakeContainer();
    it.bgSelector = { render() {} };
    it.shell = shellWith({ "OSConfigurationRpc.getGreeterSettings": () => ({ ...greeter }), "OSConfigurationRpc.getLoginUserRecords": users,
      "SystemRpc.enableAutologin": () => { throw Object.assign(new Error("root"), { code: "AUTOLOGIN_NEEDS_PASSWORD" }); },
      "OSConfigurationRpc.saveGreeterSettings": ({ settings }) => Object.assign(greeter, settings) });
    await it.redraw(it.shell, container);
    return { it, container, greeter, asked: (method) => it.shell.calls.filter(([name]) => name === method) };
  };
  for (const users of [[homed], [homed, classic], [classic]]) {
    const page = await open(users);
    assert.match(page.container.innerHTML, /it doesn't work for this account/u);
    assert.doesNotMatch(page.container.innerHTML, /greeter-autologin-toggle|<b>/u);
    await page.it.save(page.it.shell);
    assert.equal(page.asked("OSConfigurationRpc.saveGreeterSettings").length, 1, "the other settings are saved");
    assert.deepEqual([page.asked("SystemRpc.enableAutologin").length, page.greeter.autologinEnabled, page.greeter.autologinUser], [0, true, "dee"], "for nobody else");
    await page.container.querySelector("#greeter-autologin-off").fire("click");
    assert.equal(page.asked("SystemRpc.disableAutologin").length, 1);
    assert.equal(page.greeter.autologinEnabled, false);
    assert.match(page.container.innerHTML, /greeter-autologin-toggle/u, "the ordinary switch is back");
  }
  for (const page of [await open([]), await open([homed, classic], { autologinEnabled: true, autologinUser: "lab" })])
    assert.doesNotMatch(page.container.innerHTML, /it doesn't work for this account/u, "not said when it works or the accounts could not be read");
});

test("automatic login: off is always sent, and what root already did is remembered when saving the rest fails", async (context) => {
  const before = globalThis.document;
  context.after(() => { globalThis.document = before; });
  const open = async (greeter) => {
    const it = await panel("LoginScreenPanel"), page = { on: Boolean(greeter.autologinEnabled), user: greeter.autologinUser, fails: false };
    it.bgSelector = { render() {} };
    globalThis.document = { querySelector: () => ({ querySelector: (id) => ({ "#greeter-autologin-toggle": { checked: page.on }, "#greeter-autologin-user": { value: page.user } })[id] || null }) };
    it.shell = shellWith({ "OSConfigurationRpc.getGreeterSettings": greeter,
      "OSConfigurationRpc.getLoginUserRecords": ["ann", "ben"].map((username) => ({ username, homeStorage: "classic" })),
      "OSConfigurationRpc.saveGreeterSettings": () => { if (page.fails) throw down; return {}; } });
    await it.render(it.shell, fakeContainer());
    page.save = async (values) => {
      Object.assign(page, values);
      it.shell.calls.length = 0;
      await it.save(it.shell).catch((error) => assert.equal(error, down));
      return it.shell.calls.filter(([method]) => /ableAutologin$/u.test(method)).map(([method, params]) => [method.split(".")[1], params?.username].filter(Boolean).join(" "));
    };
    return page;
  };
  assert.deepEqual(await (await open({})).save({}), ["disableAutologin"], "root's record can be on while the page shows off");
  const first = await open({});
  assert.deepEqual(await first.save({ on: true, user: "ann", fails: true }), ["enableAutologin ann"]);
  assert.deepEqual(await first.save({ on: false, fails: false }), ["disableAutologin"]);
  const second = await open({ autologinEnabled: true, autologinUser: "ann" });
  assert.deepEqual(await second.save({}), [], "on and unchanged");
  assert.deepEqual(await second.save({ user: "ben", fails: true }), ["enableAutologin ben"]);
  assert.deepEqual(await second.save({ user: "ann", fails: false }), ["enableAutologin ann"], "back to the first account");
});

test("disks show the temperature the drive reports or none, and no invented pool state", async () => {
  const it = await panel("DisksPanel");
  const disk = (health) => ({ type: "disk", kernelName: "sda", name: "sda", path: "/dev/sda", deviceId: "d", sizeBytes: 1e9, health });
  const card = (health) => it.renderDiskCard(shellWith({}), disk(health), [], []);
  it.shell = shellWith({});
  assert.equal(/°C/u.test(card({ available: true, passed: true })), false);
  assert.match(card({ available: true, passed: true, temperatureCelsius: 41 }), /\(41°C\)/u);
  const container = fakeContainer();
  await it.render(shellWith({ "DiskRpc.inventory": { devices: [disk({})], btrfs: [] } }), container);
  assert.equal(/Self-Healing|Auto-Rebalancing/u.test(container.innerHTML), false);
});

test("a failed Wi-Fi scan does not look like an empty one", async () => {
  const status = { available: true, enabled: true };
  for (const [scan, expected] of [[down, /The Wi-Fi networks could not be read\./u], [[], /No networks found/u]]) {
    const it = await panel("WifiPanel"), container = fakeContainer();
    await it.render(shellWith({ "SystemRpc.getWifiStatus": status, "SystemRpc.scanWifiNetworks": scan }), container);
    assert.match(container.innerHTML, expected);
  }
});

test("a paired Bluetooth device can be forgotten", async () => {
  const it = await panel("BluetoothPanel");
  const shell = shellWith({}); it.shell = shell;
  it.devices = [{ address: "AA:BB", name: "Mouse", paired: true }];
  it.refresh = async () => {};
  assert.match(it.deviceRow(it.devices[0]), /data-bt-forget="AA:BB"/u);
  assert.equal(/data-bt-forget/u.test(it.deviceRow({ address: "CC", name: "New", paired: false })), false);
  await it.forget(shell, fakeContainer(), "AA:BB");
  assert.deepEqual(shell.calls, [["SystemRpc.removeBluetoothDevice", { address: "AA:BB" }]]);
});

test("an account can be made administrator or standard, but not the last administrator", async () => {
  const it = await panel("UsersPanel"), shell = shellWith({});
  it.shell = shell; it.render = async () => {}; it.bindEvents = async () => {};
  it.users = [{ username: "asha", isAdmin: true }, { username: "ben", isAdmin: false }];
  assert.match(it.privilegeButton(shell, it.users[0]), /disabled/u);
  assert.match(it.privilegeButton(shell, it.users[1]), /Make administrator/u);
  await it.changePrivilege(shell, fakeContainer(), "ben", null);
  assert.deepEqual(shell.calls, [["SystemRpc.updateUserPrivileges", { username: "ben", isAdmin: true }]]);
});

test("a refusal of the computer to lose its last administrator is said as what to do", async () => {
  const last = "This computer needs at least one administrator who can sign in. Make another person an administrator first.";
  const refused = Object.assign(new Error("refused"), { code: "LAST_ADMINISTRATOR" });
  const it = await panel("UsersPanel"), shell = shellWith({ "SystemRpc.updateUserPrivileges": refused });
  it.shell = shell; it.users = [{ username: "asha", isAdmin: true }, { username: "ben", isAdmin: true }];
  await it.changePrivilege(shell, fakeContainer(), "asha", null);
  assert.deepEqual(shell.dialogs, [last]);
  assert.equal(it.deleteErrorText(shell, "asha", refused), last);
  const { accountRefusalText } = await import("../src/client/components/panels/helpers/accountRefusal.js");
  assert.equal(accountRefusalText(shell, { code: "HOME_LIMIT_BELOW_USE" }, "Asha"), "Asha already uses more than that.");
  assert.equal(accountRefusalText(shell, { code: "CHANGE_NOT_CONFIRMED" }), "The change of this account is not confirmed yet. Look at the account again in a moment.");
  assert.equal(accountRefusalText(shell, down), "");
  for (const code of ["RPC_TIMEOUT", "TRANSPORT_DISCONNECTED"]) assert.match(accountRefusalText(shell, { code }), /not confirmed yet/, code);
  assert.equal(accountRefusalText(shell, { code: "TRANSPORT_BACKPRESSURE" }), "", "it was never sent");
  const broken = shellWith({ "SystemRpc.updateUserPrivileges": down });
  await it.changePrivilege(broken, fakeContainer(), "asha", null);
  assert.deepEqual(broken.dialogs, ["The account was not changed. Try again."]);
});

test("a page waits for a change of an account longer than the server waits for root", async () => {
  const { readFile } = await import("node:fs/promises");
  const { ACCOUNT_CHANGE, ACCOUNT_CREATE_OR_DELETE } = await import("../src/client/components/panels/helpers/accountRefusal.js");
  const service = await readFile(new URL("../../system-ui-server/src/server/services/HomedUserService.js", import.meta.url), "utf8");
  const [, long, short] = /\["create", "remove"\]\.includes\(action\) \? ([\d_]+) : ([\d_]+)/.exec(service).map((n) => Number(String(n).replaceAll("_", "")));
  assert.ok(ACCOUNT_CHANGE.timeoutMs > short && ACCOUNT_CREATE_OR_DELETE.timeoutMs > long);
  for (const name of ["UsersPanel", "MyAccountPanel"]) {
    const source = await readFile(new URL(`../src/client/components/panels/${name}.js`, import.meta.url), "utf8");
    const calls = source.split("\n").filter((line) => /rpc\("SystemRpc\.(?:setHomeLimit|updateUserPrivileges|createUser|updateUserProfile|updateMyProfile|changeMyPassword|setUserPassword|deleteUser)"/.test(line));
    assert.ok(calls.length >= 2, name);
    for (const line of calls) assert.match(line, /, ACCOUNT_(?:CHANGE|CREATE_OR_DELETE)\)/, line.trim());
  }
});

test("printers: a found one has its own name, removing asks first, and a failure is said", async () => {
  const { default: PrintersPanel } = await import("../src/client/components/panels/PrintersPanel.js");
  assert.equal(PrintersPanel.deviceName("dnssd://Office%20Laser._ipp._tcp.local/?uuid=1"), "Office Laser");
  assert.equal(PrintersPanel.deviceName("usb://HP/LaserJet%201020?serial=9"), "HP LaserJet 1020 (USB)");
  assert.equal(PrintersPanel.queueName("dnssd://Office%20Laser._ipp._tcp.local/"), "Office_Laser");
  for (const [agrees, answer, removed, said] of [[false, {}, 0, 0], [true, down, 1, 1]]) {
    const it = new PrintersPanel(), container = fakeContainer();
    const shell = shellWith({ "SystemRpc.removePrinter": answer }, { confirmDialog: async () => agrees });
    await it.bindEvents(shell, container);
    await container.querySelector("[data-remove-printer]").fire("click");
    assert.equal(shell.calls.filter(([method]) => method === "SystemRpc.removePrinter").length, removed);
    assert.equal(shell.dialogs.length, said);
  }
});

test("the last panel stays", async () => {
  const it = await panel("DockPanel"), container = fakeContainer();
  const shell = shellWith({ "OSConfigurationRpc.getSettings": ({ name }) => (name === "panel" ? { panels: [{ id: "p1", layout: {} }, { id: "p2", layout: {} }] } : {}) }, { destructiveDialog: async () => true });
  it.shell = shell; it.renderPanelsList = it.renderSelectedPanel = () => {};
  container.querySelector("#select-preset-mode").dispatchEvent = () => true;
  await it.render(shell, container); // it binds its controls while it draws
  const remove = container.querySelector("#btn-delete-panel");
  await remove.fire("click");
  assert.deepEqual([it.panels.length, shell.changes], [1, 1], "one of two can go");
  await remove.fire("click");
  assert.deepEqual([it.panels.length, shell.changes], [1, 1], "the last one can't");
  assert.match(shell.statuses.at(-1).text, /at least one panel/u);
});

test("an AppMage Account that could not be read is not shown as signed out", async () => {
  const { default: AppMageAccountCard } = await import("../src/client/components/panels/AppMageAccountCard.js");
  const shell = shellWith({ "AppMageAccountRpc.status": down });
  const card = new AppMageAccountCard({ shell, log: shell.log, t }), host = fakeContainer();
  await card.mount(host);
  assert.match(host.innerHTML, /Couldn(?:'|&#39;|&#039;)t read your AppMage Account\./u);
  assert.equal(/Add AppMage Account/u.test(host.innerHTML), false);
});
