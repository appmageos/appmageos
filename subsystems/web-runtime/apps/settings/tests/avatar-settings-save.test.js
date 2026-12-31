// The Avatar page keeps its choices where the desktop reads them when it starts, and the Assistant's page, which saves
// the same store, leaves them as they are.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakeContainer, countingShell } from "./helpers/panel-harness.js";
import { ownGlobals } from "./helpers/own-globals.js";
import { UserAiSettingsStore } from "../../system-ui-server/src/server/ai/UserAiSettingsStore.js";

class Logger { warn() {} info() {} error() {} debug() {} }
ownGlobals({ window: { Logger }, document: { body: { appendChild() {} }, head: { appendChild() {} }, createElement: () => fakeContainer(), querySelector: () => null, getElementById: () => null } });
const { default: AvatarSettingsPanel } = await import("../src/client/components/panels/AvatarSettingsPanel.js");
const { default: AiAgentSettingsPanel } = await import("../src/client/components/panels/AiAgentSettingsPanel.js");

async function withStore(run) {
  const folder = await mkdtemp(path.join(tmpdir(), "avatar-settings-"));
  try {
    const user = { username: "someone", uid: 1000 };
    const store = new UserAiSettingsStore({}, { getCurrentUserConfigDir: () => folder }, { getCurrentUser: () => user, requireCurrentUser: () => user }, null);
    store.deviceSettingsFile = path.join(folder, "device.json");
    const saved = [];
    const shell = countingShell({ rpc: async (method, params) => {
      if (method === "AiAgentRpc.getAgentSettings") return store.read(user);
      if (method === "AiAgentRpc.saveAgentSettings") { saved.push(params.settings); return store.write(params.settings); }
      return {};
    } });
    await run({ shell, store, saved, avatar: async () => (await store.read(user)).avatar });
  } finally { await rm(folder, { recursive: true, force: true }); }
}

test("each choice of the Avatar page is in the Assistant's own settings, the rest stays", () => withStore(async ({ shell, avatar, saved }) => {
  const panel = new AvatarSettingsPanel();
  await panel.render(shell, fakeContainer());
  const before = await avatar(), boxes = { "#av-enabled": false, "#av-wander": true, "#av-sound": false, "#av-bubble": true, "#av-assistant-animates": false };
  const choices = { "#av-model": before.modelId, "#av-size": "large", "#av-theme": "own-theme", "#av-pattern": "own-pattern", "#av-voice": "nova" };
  for (const [selector, checked] of Object.entries(boxes)) panel._root.querySelector(selector).checked = checked;
  for (const [selector, value] of Object.entries(choices)) panel._root.querySelector(selector).value = value;
  await panel.save(shell);
  assert.deepEqual(await avatar(), { ...before, enabled: false, sizeId: "large", themeId: "own-theme", patternId: "own-pattern", voice: "nova",
    wanderEnabled: true, soundEnabled: false, bubbleEnabled: true, assistantAnimates: false });
  assert.deepEqual(Object.keys(saved[0]), ["avatar"], "nothing else of the Assistant is sent");
}));

test("a choice made on the Avatar page is still there after the Assistant's page saved", () => withStore(async ({ shell, avatar }) => {
  const page = new AvatarSettingsPanel();
  page.shell = shell;
  await shell.rpc("AiAgentRpc.getAgentSettings");
  await page._savePatch({ sizeId: "large" });
  const assistant = new AiAgentSettingsPanel(), stored = await shell.rpc("AiAgentRpc.getAgentSettings");
  Object.assign(assistant, { shell, _modelsConfig: { providers: {}, models: [] }, _pickers: {}, _pickerInputs: {}, _choices: {}, _avatarSettings: stored.avatar,
    _wakeWordConfig: null, _root: { querySelector: () => null } });
  await assistant.save(shell);
  assert.equal((await avatar()).sizeId, "large");
}));
