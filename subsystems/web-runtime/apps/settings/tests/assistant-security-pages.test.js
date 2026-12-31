// The pages AI Agent, AI Models, Avatar, Security and About: what failed is said in our own words and never
// shown as done, a scan that checked nothing is never "no threats", and a switch that can't be used is not saved as off.
import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, fakeElement, countingShell } from "./helpers/panel-harness.js";
import { scanResult } from "../../system-ui-server/src/server/helpers/scan-result.js";
import { ownGlobals } from "./helpers/own-globals.js";

const bodies = [];
const document = {
  body: { appendChild: (element) => bodies.push(element) }, head: { appendChild() {} },
  createElement: () => Object.assign(fakeContainer(), { className: "", dataset: {} }), querySelector: () => null, getElementById: () => null,
};
class Logger { warn() {} info() {} error() {} debug() {} }
ownGlobals({ document, window: { Logger, AppMageDialog: { confirm: async () => true } } });

const load = async (name) => (await import(`../src/client/components/panels/${name}.js`));
const t = (key, values = {}) => key.replace(/\{\{?(\w+)\}?\}/gu, (all, name) => values[name] ?? all);
const down = new Error("ECONNREFUSED /run/x.sock");
function shellWith(answers = {}, extra = {}) {
  const calls = [], dialogs = [];
  return countingShell({ t, calls, dialogs, alertDialog: async (text) => { dialogs.push(text); }, confirmDialog: async () => true,
    withLiveSpaceConfirm: (operation) => operation(false),
    rpc: async (method, params) => {
      calls.push([method, params]);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params) : answer ?? {};
    }, ...extra });
}
const said = (shell) => [...shell.dialogs, ...shell.statuses.map(({ text }) => text)].join("\n");
const status = { active: true, signatureCount: 3, dbVersion: "daily 1" };
const SECURITY = { "SecurityRpc.getStatus": status, "SecurityRpc.getIngressConfig": { enabled: true }, "SecurityRpc.listEvents": [{ eventId: "v", path: "/home/me/x", threat: "Eicar" }] };

test("pages whose main read fails don't draw made-up values", async () => {
  for (const [name, method] of [["AboutPanel", "SystemRpc.getSystemInfo"], ["LocalAiModelsPanel", "LocalModelsRpc.list"], ["AvatarSettingsPanel", "AiAgentRpc.getAgentSettings"],
    ["AiAgentSettingsPanel", "AiAgentRpc.getAgentSettings"], ["AiAgentSettingsPanel", "AiAgentRpc.listBackends"], ["AiAgentSettingsPanel", "AiAgentRpc.listModels"], ["AiAgentSettingsPanel", "AiAgentRpc.listModelChoices"]]) {
    const container = fakeContainer();
    await assert.rejects(new (await load(name)).default().render(shellWith({ [method]: down }), container), down, `${name}: ${method}`);
    assert.equal(container.innerHTML, "", name);
  }
});

test("a quarantined file that could not be deleted or released stays in the list, without the server's words", async () => {
  for (const [method, selector, words] of [["SecurityRpc.deleteEvent", ".btn-delete-quarantine", /could not be deleted/u], ["SecurityRpc.releaseEvent", ".btn-release-quarantine", /could not be released/u]]) {
    const Panel = (await load("SecurityPanel")).default, panel = new Panel(), container = fakeContainer();
    const shell = shellWith({ ...SECURITY, [method]: down });
    await panel.render(shell, container);
    await container.querySelector(selector).fire("click");
    assert.ok(shell.calls.some(([name]) => name === method));
    assert.match(said(shell), words);
    assert.doesNotMatch(said(shell), /ECONNREFUSED|success|deleted permanently/u);
    assert.equal(panel.events.length, 1);
  }
});

test("a quarantined file that was deleted leaves the list", async () => {
  const panel = new (await load("SecurityPanel")).default(), container = fakeContainer(), shell = shellWith(SECURITY);
  await panel.render(shell, container);
  await container.querySelector(".btn-delete-quarantine").fire("click");
  assert.equal(panel.events.length, 0);
});

test("the Security page says Unknown for what it does not know, and claims no fixed time between updates", async () => {
  const panel = new (await load("SecurityPanel")).default(), container = fakeContainer();
  await panel.render(shellWith({ ...SECURITY, "SecurityRpc.getStatus": { active: true } }), container);
  assert.doesNotMatch(container.innerHTML, /Daily Updates|every 2 hours/u);
  assert.equal(panel.eventDate({}), "Unknown");
});

test("a scan that could not be cancelled still shows as running", async () => {
  const panel = new (await load("SecurityPanel")).default(), container = fakeContainer(), shell = shellWith({ ...SECURITY, "SecurityRpc.cancelScan": down });
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  panel.activeScan = { taskId: "s1" };
  const banner = container.querySelector("#sec-active-scan-banner");
  banner.style.display = "block";
  await container.querySelector("#btn-cancel-active-scan").fire("click");
  assert.equal(banner.style.display, "block");
  assert.deepEqual(panel.activeScan, { taskId: "s1" });
  assert.doesNotMatch(said(shell), /Malware scan cancelled/u);
  assert.match(said(shell), /could not be cancelled/u);
});

test("the Security page follows a scan with one listener, and with none once it is left", async () => {
  const listeners = new Set();
  const socket = { on: (_name, run) => listeners.add(run), off: (_name, run) => listeners.delete(run) };
  const panel = new (await load("SecurityPanel")).default(), container = fakeContainer(), shell = shellWith(SECURITY, { appClient: { socket } });
  await panel.render(shell, container);
  await panel.bindEvents(shell, container);
  await panel.bindEvents(shell, container);
  assert.equal(listeners.size, 1);
  panel.destroy?.();
  assert.equal(listeners.size, 0);
});

test("a scan's result is told in the server's words, clean only when nothing was left out", async () => {
  const panel = new (await load("SecurityPanel")).default(), shell = shellWith();
  panel.shell = shell;
  const shown = (scan) => { panel.showScanResultModal(shell, { targetPath: "/x", durationMs: 10, ...scanResult(scan) }); return bodies.at(-1).innerHTML; };
  assert.match(shown({ checkedFiles: 4 }), /text-success[\s\S]*No threats detected!/u);
  const incomplete = shown({ checkedFiles: 4, notChecked: [{ reason: "no-permission", count: 3 }] });
  assert.match(incomplete, /Not everything could be checked/u);
  assert.match(incomplete, /this account may not read them: 3/u);
  assert.doesNotMatch(incomplete, /No threats detected|text-success/u);
  assert.match(shown({ threats: [{ path: "/a", threat: "X" }, { path: "/b", threat: "X" }], checkedFiles: 4 }), /2 threat\(s\) detected!/u);
  assert.doesNotMatch(shown({ checkedFiles: 0 }), /No threats detected/u);
});

test("AI Models says when a download could not start or stop, or a link not open", async () => {
  const model = { id: "m1", kind: "llm", runnable: true, state: "available" };
  for (const [method, selector, words] of [["LocalModelsRpc.download", ".lam-download-btn", /could not be started/u], ["LocalModelsRpc.cancelDownload", ".lam-cancel-btn", /could not be cancelled/u], ["DesktopAppRegistryRpc.openUrl", ".lam-link", /link could not be opened/u]]) {
    const panel = new (await load("LocalAiModelsPanel")).default(), container = fakeContainer();
    const shell = shellWith({ "LocalModelsRpc.list": { models: [model] }, [method]: down });
    container.querySelector(".lam-badge-downloading"); // the stand-in answers every selector; the page is gone for the poll
    container.isConnected = false;
    await panel.render(shell, container);
    await panel.bindEvents(shell, container);
    await container.querySelector(selector).fire("click");
    assert.match(said(shell), words, method);
    assert.doesNotMatch(said(shell), /ECONNREFUSED/u);
  }
});

test("a model that failed without a code says so in our words, not in a program's", async () => {
  const panel = new (await load("LocalAiModelsPanel")).default();
  panel.shell = shellWith();
  const html = panel._renderRow({ id: "m1", kind: "llm", runnable: true, state: "error", errorReason: "curl: (56) /var/lib/x" });
  assert.doesNotMatch(html, /curl/u);
  assert.match(html, /The download could not be completed/u);
});

test("an avatar motion, expression or line that did not arrive is said", async () => {
  for (const selector of [".av-motion-card", ".av-emotion-badge", "#av-speak-btn"]) {
    const container = fakeContainer();
    let root;
    container.appendChild = (element) => { root = element; };
    const shell = shellWith({ "AiAgentRpc.controlAvatar": down });
    await new (await load("AvatarSettingsPanel")).default().render(shell, container);
    root.querySelector("#av-speech-input").value = "Hello";
    await root.querySelector(selector).fire("click");
    assert.equal(shell.calls.at(-1)[0], "AiAgentRpc.controlAvatar", selector);
    assert.match(said(shell), /avatar didn't get this/u, selector);
  }
});

test("a tour that did not start is said", async () => {
  const shell = shellWith({ "DesktopWindowRpc.startWelcomeTour": down, "DesktopAppRegistryRpc.launchApp": down }), container = fakeContainer();
  const about = new (await load("AboutPanel")).default();
  about.shell = shell;
  await about.bindEvents(shell, container);
  await container.querySelector("#about-start-tour").fire("click");
  assert.match(said(shell), /tour could not be started/u);
});

const agentPage = async (boxes) => {
  const panel = new (await load("AiAgentSettingsPanel")).default(), shell = shellWith();
  panel.shell = shell;
  Object.assign(panel, { _modelsConfig: { providers: {}, models: [] }, _pickers: {}, _pickerInputs: {}, _choices: {}, _avatarSettings: { enabled: true, themeId: "x" }, _root: { querySelector: (selector) => boxes[selector] ?? null } });
  await panel.save(shell);
  return shell.calls.at(-1)[1].settings;
};
test("a switch that can't be used without an AI account is not saved as turned off", async () => {
  const off = { checked: false, disabled: true };
  const names = { enabled: "#aia-enabled", standardVoiceEnabled: "#aia-standard-voice-enabled" };
  const kept = await agentPage({ ...Object.fromEntries(Object.values(names).map((selector) => [selector, off])), "#aia-avatar-enabled": off });
  for (const name of Object.keys(names)) assert.equal(name in kept, false, name);
  assert.equal(kept.avatar, undefined);
  for (const name of ["ttsVoice", "ttsStreamingVoice"]) assert.equal(name in kept, false, name);
  const turnedOff = await agentPage({ ...Object.fromEntries(Object.values(names).map((selector) => [selector, { checked: false, disabled: false }])), "#aia-avatar-enabled": { checked: false, disabled: false } });
  for (const name of Object.keys(names)) assert.equal(turnedOff[name], false, name);
  assert.deepEqual(turnedOff.avatar, { enabled: false }, "the look is the Avatar page's");
});

test("a channel that was chosen elsewhere has a box, so a save keeps it", async () => {
  const { AssistantNotifySection } = await load("helpers/AssistantNotifySection");
  const html = new AssistantNotifySection({ t, escape: String })._channelBoxes("approval", ["desktop", "phone"]);
  assert.match(html, /data-notify-channel="phone" checked/u);
  assert.equal(html.match(/data-notify-channel="desktop"/gu).length, 1);
});

const editor = async (answers) => {
  const { PermissionProfilesEditor } = await load("helpers/PermissionProfilesEditor");
  const shell = shellWith(answers), page = new PermissionProfilesEditor(shell, t), root = fakeElement();
  Object.assign(root, { contains: () => true, querySelector: () => null });
  await page.mount(root);
  const press = (act) => page._onClick({ isTrusted: true, target: { closest: () => Object.assign(fakeElement(), { dataset: { act }, closest: () => ({ dataset: { profile: "p1", rule: "0" } }) }) } });
  return { page, root, shell, press };
};
const PROFILES = { defaultId: "default", profiles: [{ id: "p1", name: "Mine", rules: [] }] };

test("permission profiles that could not be read offer Try again", async () => {
  let fails = true;
  const { root, press } = await editor({ "AiAgentRpc.listPermissionProfiles": () => { if (fails) throw down; return PROFILES; } });
  assert.match(root.innerHTML, /Could not load permission profiles/u);
  assert.match(root.innerHTML, /data-act="reload"/u);
  assert.doesNotMatch(root.innerHTML, /ECONNREFUSED/u);
  fails = false;
  await press("reload");
  assert.match(root.innerHTML, /Mine/u);
  assert.doesNotMatch(root.innerHTML, /Could not load/u);
});

test("a profile change that failed says which one, in our words", async () => {
  for (const [act, method, words] of [["default", "setDefaultPermissionProfile", /made the default/u], ["duplicate", "duplicatePermissionProfile", /could not be duplicated/u], ["delete", "deletePermissionProfile", /could not be deleted/u]]) {
    const { root, press } = await editor({ "AiAgentRpc.listPermissionProfiles": PROFILES, [`AiAgentRpc.${method}`]: down });
    await press(act);
    assert.match(root.innerHTML, words);
    assert.doesNotMatch(root.innerHTML, /ECONNREFUSED/u);
  }
  const { page, root, press, shell } = await editor({ "AiAgentRpc.listPermissionProfiles": PROFILES, "AiAgentRpc.savePermissionProfile": down });
  await press("edit");
  await press("save");
  assert.match(root.innerHTML, /Your changes are still here/u);
  assert.equal(page.editing.id, "p1");
  page.editing.name = " ";
  const before = shell.calls.length;
  await press("save");
  assert.match(root.innerHTML, /Give the profile a name/u);
  assert.equal(shell.calls.length, before, "nothing is sent");
});

test("Updates says 'up to date' only after a check that ended with it", async () => {
  const Panel = (await load("UpdatesPanel")).default;
  const shown = async (status) => {
    const panel = new Panel(), box = fakeContainer();
    await panel.render(shellWith({ "UpdateRpc.getStatus": { state: "IDLE", runningVersion: "0.4.0", ...status }, "UpdateRpc.getPreferences": { preferences: {} }, "UpdateRpc.getHistory": { history: [] } }), box);
    panel.destroy();
    return box.innerHTML;
  };
  assert.match(await shown({ lastCheckedAt: 1, message: "AppMageOS is up to date." }), /AppMageOS is up to date/u);
  const never = await shown({});
  assert.match(never, /has not checked for updates yet/u);
  assert.doesNotMatch(never, /is up to date/u);
  const blocked = await shown({ lastCheckedAt: 1, message: "This update is not compatible with your data. Reinstall required." });
  assert.match(blocked, /not compatible with your data/u);
  assert.doesNotMatch(blocked, /is-safe/u);
});

test("the Security page has nothing to save while nothing reads its switch", async () => {
  const { default: SecurityPanel } = await load("SecurityPanel");
  const page = fakeContainer(), ask = document.querySelector;
  document.querySelector = () => page;
  try {
    const shell = shellWith(SECURITY), panel = Object.assign(new SecurityPanel(), { shell, status, ingressConfig: { enabled: true, downloads: false } });
    await panel.save(shell);
    assert.deepEqual(shell.calls.filter(([method]) => method === "SecurityRpc.setIngressConfig"), []);
    assert.deepEqual(panel.ingressConfig, { enabled: true, downloads: false });
  } finally { document.querySelector = ask; }
});

test("the Assistant's page offers no switch or model that nothing reads", async () => {
  const names = ["voiceModeEnabled", "embeddingsEnabled", "embeddingsModel", "imageGenEnabled", "imageGenModel", "videoGenEnabled", "videoGenModel"];
  const saved = await agentPage({});
  for (const name of names) assert.equal(name in saved, false, name);
  assert.equal("embeddings" in saved.routing, false);
  const page = await readFile(new URL("../src/client/components/panels/AiAgentSettingsPanel.js", import.meta.url), "utf8");
  assert.doesNotMatch(page, /aia-(?:voice-mode|embeddings|image-gen|video-gen)-/u);
});
