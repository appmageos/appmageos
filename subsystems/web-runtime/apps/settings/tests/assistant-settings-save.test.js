// AI Agent and Firewall: each choice on the page is in what the page saves, and the list of the Assistant's work and
// the answer about remote login are shown as they are.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeContainer, fakeElement, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";

class Logger { warn() {} info() {} error() {} debug() {} }
let page = null;
const document = { body: { appendChild() {} }, head: { appendChild() {} }, createElement: () => fakeContainer(), getElementById: () => null, querySelector: () => page };
ownGlobals({ document, window: { Logger } });
const { default: AiAgentSettingsPanel } = await import("../src/client/components/panels/AiAgentSettingsPanel.js");
const { AssistantNotifySection } = await import("../src/client/components/panels/helpers/AssistantNotifySection.js");
const { LocalVoiceSection } = await import("../src/client/components/panels/helpers/LocalVoiceSection.js");
const { default: FirewallPanel } = await import("../src/client/components/panels/FirewallPanel.js");

function shellWith(answers = {}) {
  const calls = [];
  return countingShell({ calls, rpc: async (method, params) => {
    calls.push([method, params]);
    if (answers[method] instanceof Error) throw answers[method];
    return answers[method] ?? {};
  } });
}
const model = (id) => ({ getValue: () => ({ model: id, providerId: "test" }) });

async function saved(fields = {}, pickers = {}, more = {}) {
  const shell = shellWith(), panel = new AiAgentSettingsPanel();
  Object.assign(panel, { shell, _modelsConfig: { providers: {}, models: [] }, _pickers: pickers, _pickerInputs: {}, _choices: {}, _avatarSettings: { themeId: "x" },
    _wakeWordConfig: null, _root: { querySelector: (selector) => fields[selector] ?? null }, ...more });
  await panel.save(shell);
  const [method, { settings }] = shell.calls.at(-1);
  assert.equal(method, "AiAgentRpc.saveAgentSettings");
  return settings;
}
const on = { checked: true }, off = { checked: false };

test("each switch of the Assistant's page is saved as it stands", async () => {
  const switches = {
    "#aia-enabled": (s) => s.enabled, "#aia-standard-voice-enabled": (s) => s.standardVoiceEnabled,
    "#aia-avatar-enabled": (s) => s.avatar.enabled, "#aia-context-retrieval": (s) => s.contextRetrieval, "#aia-cross-memory": (s) => s.crossConversationMemory,
    "#aia-arrange-windows": (s) => s.arrangeWindows, "#aia-web-tools": (s) => s.webTools.enabled, "#aia-privileged-every-time": (s) => s.privileged.askEveryTime,
    "#aia-wakeword-enabled": (s) => s.wakeWord.enabled, "#aia-wakeword-route-assistant": (s) => s.wakeWord.routes.assistant.enabled,
    "#aia-wakeword-route-avatar": (s) => s.wakeWord.routes.avatar.enabled,
  };
  for (const [selector, read] of Object.entries(switches)) {
    assert.equal(read(await saved({ [selector]: on })), true, selector);
    assert.equal(read(await saved({ [selector]: off })), false, selector);
  }
});

test("the voice on this computer and its switch are saved, and left as stored where it is not offered", async () => {
  const section = (offered) => ({ localVoiceSection: Object.assign(new LocalVoiceSection({ t: (key) => key, escape: String }), { state: { offered } }) });
  const fields = (box) => ({ "#aia-local-voice-enabled": box, "#aia-local-voice-name": { value: "hugh" } });
  for (const box of [on, off]) {
    const settings = await saved(fields(box), {}, section(true));
    assert.deepEqual([settings.localSpeechEnabled, settings.localSpeechVoice], [box.checked, "hugh"]);
  }
  const settings = await saved(fields(on), {}, section(false));
  assert.equal("localSpeechEnabled" in settings || "localSpeechVoice" in settings, false);
});

test("names, instructions, wake phrases and limits are saved as typed", async () => {
  const settings = await saved({
    "#aia-name": { value: " Nova " }, "#aia-address-mode": { value: "nickname" }, "#aia-address-nickname": { value: "Captain" }, "#aia-prompt": { value: "Be brief." },
    "#aia-searxng-url": { value: "https://search.example" }, "#aia-compact-max": { value: "100000" }, "#aia-compact-reserve": { value: "30" },
    "#aia-wake-phrase-assistant": { value: "Hello computer" },
  });
  assert.equal(settings.name, "Nova");
  assert.deepEqual(settings.addressAs, { mode: "nickname", nickname: "Captain" });
  assert.equal(settings.systemPrompt, "Be brief.");
  assert.equal(settings.webTools.searxngUrl, "https://search.example");
  assert.deepEqual(settings.compaction, { maxTokens: 100000, reservePercent: 30 });
  assert.equal(settings.wakeWord.keywordPhrases.hey_assistant, "Hello computer");
  assert.equal(settings.wakeWord.keywordPhrases.hey_avatar, "Hey Avatar", "the others stay");
});

test("the model chosen for each use is the one that is saved for it", async () => {
  const uses = ["chat", "avatar", "stt", "tts", "stt-realtime", "tts-streaming"];
  const settings = await saved({}, Object.fromEntries(uses.map((use) => [use, model(`${use}-model`)])));
  for (const use of uses) assert.equal(settings.routing[use].model, `${use}-model`, use);
});

test("the notification choices are read from their own controls", () => {
  const box = (channel, checked) => ({ checked, getAttribute: () => channel });
  const fields = { "#aia-notify-hold-locked": off, "#aia-notify-escalate-normal": { value: "20" },
    '[data-notify-kind="approval"]': { querySelectorAll: () => [box("desktop", true), box("phone", false)] } };
  const notify = new AssistantNotifySection({ t: (key) => key, escape: String }).read({ querySelector: (selector) => fields[selector] ?? null });
  assert.equal(notify.holdWhileLocked, false);
  assert.equal(notify.escalateAfterSec.normal, 1200);
  assert.deepEqual(notify.channels.approval, ["desktop"]);
});

test("the Assistant's work is listed, and a list that could not be read is not called empty", async () => {
  const listed = async (answer) => {
    const box = fakeElement();
    const section = Object.assign(new AssistantNotifySection({ t: (key) => key, escape: String }), { root: { querySelector: () => box }, rpc: shellWith({ "AiAgentRpc.listJobs": answer }).rpc });
    await section.loadJobs();
    return box.innerHTML + box.textContent;
  };
  assert.match(await listed({ agents: [{ name: "Tidy photos", status: "running" }] }), /Tidy photos.*running/u);
  assert.match(await listed({}), /Nothing running or paused/u);
  const failed = await listed(new Error("ECONNREFUSED"));
  assert.match(failed, /Could not load/u);
  assert.doesNotMatch(failed, /ECONNREFUSED|Nothing running/u);
});

test("remote login is changed only when the person chose the other answer", async () => {
  const save = async (enabled, choice) => {
    const shell = shellWith({ "FirewallRpc.setRemoteLogin": { available: true, enabled: choice } }), panel = new FirewallPanel();
    Object.assign(panel, { shell, policy: { enabled: true }, customRules: [], remoteLogin: { available: true, enabled } });
    page = fakeContainer();
    page.querySelector("#fw-master-toggle-group .fw-toggle-btn.active").dataset.val = "true";
    page.querySelector("#fw-remote-login-toggle-group .fw-toggle-btn.active").dataset.val = String(choice);
    await panel.save(shell);
    page = null;
    return shell.calls.filter(([method]) => method === "FirewallRpc.setRemoteLogin").map(([, params]) => params);
  };
  assert.deepEqual(await save(false, true), [{ enabled: true }]);
  assert.deepEqual(await save(true, false), [{ enabled: false }]);
  assert.deepEqual(await save(true, true), []);
});
