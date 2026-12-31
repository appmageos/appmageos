// docs/index.md "Saving and changes made elsewhere": a page that can't read its settings says so, shows no
// controls and saves nothing. The firewall page showed a failed read as an empty policy, and the next change
// then replaced the stored rules with nothing; other pages did the same with their own settings.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {}, document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => fakeContainer(), head: { appendChild() {} }, body: { appendChild() {} } } });
const { OsSettingsShell } = await import("../src/client/components/OsSettingsShell.js");
const { default: AvatarSettingsPanel } = await import("../src/client/components/panels/AvatarSettingsPanel.js");
const { default: SecurityService } = await import("../../system-ui-server/src/server/services/SecurityService.js");

const RULES = [{ id: "b", name: "Web", type: "port", direction: "inbound", protocol: "tcp", port: 8080, action: "accept", enabled: true }];
const PANELS = [
  { id: "firewall", label: "Firewall", fileName: "FirewallPanel.js" },
  { id: "power", label: "Power", fileName: "PowerPanel.js" },
  { id: "window-behavior", label: "Windows", fileName: "WindowBehaviorPanel.js" },
  { id: "security", label: "Security", fileName: "SecurityPanel.js" },
];

/** The real shell over a fake server; ANSWERS maps a method (or "group:name") to a value or an Error. */
function openShell(activeTab, answers) {
  const sent = [], statuses = [];
  const rpcClient = { call: async (method, params) => {
    sent.push({ method, params });
    const key = method === "OSConfigurationRpc.getSettings" ? `group:${params.name}` : method;
    const answer = answers[key];
    if (answer instanceof Error) throw answer;
    if (method === "OSConfigurationRpc.getSettings") return answer || {};
    return answer ?? {};
  } };
  const content = fakeContainer();
  const root = { querySelector: (selector) => (selector === ".settings-content" ? content : null) };
  const shell = Object.create(OsSettingsShell.prototype);
  Object.assign(shell, { appClient: { rpcClient }, config: {}, activeTab, panelsMetadata: PANELS, settings: {}, _settingsLoadId: 0, _settingsRevisions: new Map(),
    elevationToken: "t", log: { warn() {}, info() {}, error() {} }, t: (key, params) => String(key).replace("{reason}", params?.reason ?? ""), element: root,
    showStatus: (text, type) => statuses.push({ text, type }), setPanelLoading() {}, refreshAvailability: async () => {} });
  return { shell, root, content, sent, statuses, saves: () => sent.filter(({ method }) => /\.(save|set|configure)/.test(method)) };
}
const failed = () => new Error("org.freedesktop.DBus.Error.NoReply: raw");
const unread = /couldn(?:'|&#0?39;)t be read/;

test("Firewall: a policy that can't be read is said plainly, with no controls, and nothing can be saved", async () => {
  const answers = { "FirewallRpc.getPolicy": failed(), "FirewallRpc.getRemoteLogin": { available: false } };
  const { shell, root, content, saves } = openShell("firewall", answers);
  await shell.loadTabSettings(root);
  assert.match(content.innerHTML, unread);
  assert.doesNotMatch(content.innerHTML, /DBus|fw-|<input/);
  assert.equal(shell.panelLoadState.phase, "failed");
  assert.equal(await shell.save(), false);
  await assert.rejects(shell.rpc("FirewallRpc.configure", { enabled: true, customRules: [] }), { code: "SETTINGS_UNREAD" });
  assert.deepEqual(saves(), []);

  // Try again reads it anew, and the stored rules are there.
  answers["FirewallRpc.getPolicy"] = { enabled: true, workloads: [], supernet: {}, customRules: RULES };
  await content.querySelector("[data-settings-retry]").fire("click");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shell.panelLoadState.phase, "ready");
  assert.deepEqual(shell.activePanelInstance.customRules, RULES);
  await shell.rpc("FirewallRpc.configure", { enabled: true, customRules: RULES });
  assert.equal(saves().length, 1);
});

test("an empty answer is not an empty policy", async () => {
  const { shell, root, content } = openShell("firewall", { "FirewallRpc.getPolicy": "" });
  await shell.loadTabSettings(root);
  assert.match(content.innerHTML, unread);
});

test("the same on every page: a group read by the page itself, and protection settings", async () => {
  for (const [tab, key] of [["window-behavior", "group:desktop-behavior"], ["security", "SecurityRpc.getIngressConfig"]]) {
    const { shell, root, content, saves } = openShell(tab, { [key]: failed() });
    await shell.loadTabSettings(root);
    assert.match(content.innerHTML, unread, tab);
    assert.equal(shell.activePanelInstance, null, tab);
    assert.deepEqual(saves(), [], tab);
  }
});

test("the avatar's settings are not saved while the Assistant's own could not be read", async () => {
  const answers = { "AiAgentRpc.getAgentSettings": failed() };
  const { shell, statuses, saves } = openShell("avatar", answers);
  const panel = new AvatarSettingsPanel();
  await assert.rejects(panel.render(shell, fakeContainer()));
  await panel._savePatch({ enabled: false });
  assert.deepEqual(saves(), []);
  assert.match(statuses.at(-1).text, unread);
  answers["AiAgentRpc.getAgentSettings"] = { model: "mine", avatar: { enabled: true, voice: "nova" } };
  await shell.rpc("AiAgentRpc.getAgentSettings");
  await panel._savePatch({ enabled: false });
  assert.deepEqual(saves()[0].params.settings, { avatar: { enabled: false } }, "only what was chosen");
});

test("a page whose settings were read still saves, and a failed read of another group doesn't stop it", async () => {
  const { shell, saves } = openShell("power", { "group:sounds": failed() });
  await shell.rpc("OSConfigurationRpc.getSettings", { name: "power" });
  await shell.rpc("OSConfigurationRpc.getSettings", { name: "sounds" }).catch(() => null);
  await shell.rpc("OSConfigurationRpc.saveSettings", { name: "power", settings: { a: 1 } });
  assert.equal(saves().length, 1);
  await assert.rejects(shell.rpc("OSConfigurationRpc.saveSettings", { name: "sounds", settings: {} }), { code: "SETTINGS_UNREAD" });
});

test("server: protection settings that can't be read are not saved over as \"everything on\"", async () => {
  const written = [];
  const service = Object.create(SecurityService.prototype);
  Object.assign(service, { appServer: { getService: async () => ({ run: async (args) => { written.push(args); } }) }, read: async () => { throw failed(); } });
  await assert.rejects(service.getIngressConfig());
  await assert.rejects(service.setIngressConfig({ downloads: false }));
  assert.deepEqual(written, []);
  service.read = async () => ({ enabled: true, removable: false });
  await service.setIngressConfig({ downloads: false });
  assert.deepEqual(JSON.parse(written[0][1]), { enabled: true, removable: false, downloads: false });
});
