// What is closed to the Assistant under one name is not open to it under a wider one. setAgentAccess was the person's
// alone while updateAccount took the same field as an ordinary change, and a password that only the person sets had a
// second, open method. The first tests drive the accounts; the last one compares every operation, so a new one is found.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import UserAccountService from "../src/server/services/UserAccountService.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { asCaller } from "../src/server/helpers/whose-words.js";

const OWN = [{ agentAccess: { enabled: true, services: ["voip"] } }, { agentAccess: { enabled: false } }, { config: { agentIncomingPolicy: "agent-auto" } },
  { config: { agentReceiveCalls: true } }, { config: { defaultAgentId: "a" } }];

async function accounts(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-access-")), before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  const service = new UserAccountService({ getService: async () => null, io: { emit() {} } });
  t.after(async () => {
    await service.destroy?.();
    if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const line = { id: "acc_line", providerId: "sip-voip", scope: "device", label: "Line", services: {}, config: {}, agentAccess: { enabled: false, services: [] } };
  service._accounts = new Map([[line.id, line]]);
  service._isVisibleToCurrentCaller = () => true;
  service._saveAccounts = async () => {};
  service.getAccount = async () => structuredClone(line);
  return { service, line };
}
const change = (service, more) => service.updateAccount({ accountId: "acc_line", isElevated: true, ...more });
const ROUTES = { "the Assistant's tool": (run) => runAsAgent(run), "an automation": (run) => runAsAgent(run, "automation"),
  "the Assistant's os-cfg": (run) => asCaller("assistant", run), "an installed app": (run) => asCaller("app", run) };

test("the Assistant can't give itself an account or a line's calls, on any route; the account stays as it was", async (t) => {
  const { service, line } = await accounts(t), before = structuredClone(line);
  for (const [name, as] of Object.entries(ROUTES)) for (const wish of OWN) {
    await assert.rejects(async () => as(() => change(service, { label: "Taken", ...wish })), { code: "HUMAN_ONLY" }, `${name}: ${JSON.stringify(wish)}`);
    assert.deepEqual(line, before, name);
  }
  await assert.rejects(async () => runAsAgent(() => service.setAgentAccess("acc_line", { enabled: true })), { code: "HUMAN_ONLY" });
  for (const wish of [{ config: { agentIncomingPolicy: "agent-auto" } }, { credentials: { defaultAgentId: "a" } }]) {
    await assert.rejects(async () => runAsAgent(() => service.addAccount({ providerId: "sip-voip", ...wish })), { code: "HUMAN_ONLY" });
  }
});

test("the person can, and the Assistant still changes the rest of an account", async (t) => {
  const { service, line } = await accounts(t);
  await runAsAgent(() => change(service, { label: "Work", config: { ringTimeoutSeconds: 20, agentIncomingInstructions: "Take a message." } }));
  assert.deepEqual([line.label, line.config.ringTimeoutSeconds, line.agentAccess.enabled], ["Work", 20, false]);
  await asCaller("person", () => change(service, { agentAccess: { enabled: true, services: ["voip"] }, config: { agentIncomingPolicy: "agent-auto" } }));
  assert.deepEqual([line.agentAccess, line.config.agentIncomingPolicy], [{ enabled: true, services: ["voip"] }, "agent-auto"]);
});

// A closed operation and an open one of the same class that take an input of the same name. Either the open one refuses
// it to the Assistant (REFUSED: how), or the two only share a word (SHARED: what it means in the open one).
const REFUSED = {
  "AccountRpc.setAgentAccess > AccountRpc.updateAccount": "agentAccess: refuseOwnAccess, tested above; enabled and services are its parts and a service's own switch",
  "AccountRpc.setAgentAccess > AccountRpc.addAccount": "agentAccess: a new account has it by default; the calls are refused, tested above",
  "CaptureRpc.setCamera > CaptureRpc.setSettings": "camera: takes only false; refusePersonOnly holds the stored value",
  "AppStoreRpc.install > AppStoreRpc.update": "acceptPermissions: update asks a person whenever it is given",
  "CreationRpc.installUnsigned > CreationRpc.installApp": "acceptPermissions: of a signed package, asked as an outward change; an unsigned one is refused",
  "CreationRpc.installUnsigned > CreationRpc.updateApp": "acceptPermissions: of a signed package, asked as an outward change; an unsigned one is refused",
};
const SHARED = {
  ...Object.fromEntries(["chat", "generateMusic", "generateSoundEffect", "saveProviderKey", "setBackgroundModel", "setNotifySettings", "setThreadModel"]
    .map((open) => [`AiAgentRpc.setOwnReview > AiAgentRpc.${open}`, "a model or a message for the work itself; the reviewer has only its own setting"])),
  ...Object.fromEntries(["addScreenshot", "captureScreenshots", "changeId", "removeScreenshot", "updateListing"]
    .map((open) => [`AppStoreRpc.publish > AppStoreRpc.${open}`, "which project, and its listing before it is published"])),
  "AccountRpc.completeCliOnboarding > AccountRpc.addAccount": "displayName: a name", "AccountSyncRpc.setWifiAutoJoin > AccountSyncRpc.set": "on: sync itself; auto takes only apps",
  "AiAgentRpc.resumeToolApproval > AiAgentRpc.setAvatarLook": "pattern: the drawing on the avatar, one of a fixed list",
  "AiAgentRpc.savePermissionProfile > AiAgentRpc.setAvatarLook": "pattern: the drawing on the avatar, one of a fixed list",
  "AiAgentRpc.setThreadRunMode > AiAgentRpc.setAddressAs": "mode: how the person is addressed",
  "DesktopWindowRpc.dismissTransientSurface > DesktopWindowRpc.openTransientSurface": "which panel", "DesktopWindowRpc.registerTransientSurfaceHost > DesktopWindowRpc.openTransientSurface": "the screen's scale",
  "DesktopWindowRpc.setPreviewMirror > DesktopWindowRpc.configureWorkspaceGrid": "which monitor", "DesktopWindowRpc.setPreviewMirror > DesktopWindowRpc.placeWindow": "which workspace",
  "DesktopWindowRpc.setPreviewMirror > DesktopWindowRpc.setAppPinned": "which workspace", "DesktopWindowRpc.setPreviewMirror > DesktopWindowRpc.setWorkspace": "which monitor",
  "FileManagerRpc.appendUpload > FileManagerRpc.writeFileVerified": "a file's content", "FileManagerRpc.beginUpload > FileManagerRpc.writeFileVerified": "never over an existing file",
  "FileManagerRpc.finishUpload > FileManagerRpc.writeFileVerified": "a checksum",
  "KeyringRpc.exportDatabase > KeyringRpc.createDatabase": "a new database's own password", "KeyringRpc.exportDatabase > KeyringRpc.unlockDatabase": "that database's password",
  "KeyringRpc.respondToPrompt > KeyringRpc.createDatabase": "a new database's own password", "KeyringRpc.respondToPrompt > KeyringRpc.unlockDatabase": "that database's password",
  "MediaPlaybackRpc.report > MediaPlaybackRpc.control": "the volume", "OSConfigurationRpc.useLoginKeyboard > OSConfigurationRpc.setKeyboardLayouts": "a keyboard layout",
  "OSConfigurationRpc.useLoginKeyboard > OSConfigurationRpc.switchKeyboardLayout": "a keyboard layout",
  "SystemRpc.setUserPassword > SystemRpc.connectHiddenWifi": "a network's password", "SystemRpc.setUserPassword > SystemRpc.connectWifi": "a network's password",
  "SystemRpc.setUserPassword > SystemRpc.createUser": "a new account's first password", "SystemRpc.updateUserPassword > SystemRpc.connectHiddenWifi": "a network's password",
  "SystemRpc.updateUserPassword > SystemRpc.connectWifi": "a network's password", "SystemRpc.updateUserPassword > SystemRpc.createUser": "a new account's first password",
  "UiControllerRpc.runBatch > UiControllerRpc.executeSemantic": "which window, how long; a control that is the person's is refused in both", "WakeWordRpc.setDebugLogging > WakeWordRpc.setEnabled": "enabled: another switch",
};
/** Inputs that only name a thing or say where it is. */
const NAMES_A_THING = /(?:Id|Ids|Path|Generation)$|^(?:id|name|title|label|username|path|text|x|y|width|height|kind|url|action|state|config|scope|generation|index|appId|file|files|rect|data)$/u;

test("no operation open to the Assistant takes what another one keeps for the person", () => {
  const { methods } = JSON.parse(fs.readFileSync(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8")).sources.rpc;
  const inputs = (method) => new Set([...(method.schemaExpression || "").matchAll(/(\w+)"?: /gu)].map(([, name]) => name).filter((name) => !NAMES_A_THING.test(name)));
  const changing = methods.filter(({ risk }) => risk !== "read"), found = new Map();
  const persons = (method) => method.agent === false || (Boolean(method.asksPerson) && !method.asksPersonWhen); // closed, or asked on a card each time
  for (const closed of changing.filter(persons)) for (const open of changing.filter((method) => !persons(method) && method.class === closed.class)) {
    const taken = inputs(open), both = [...inputs(closed)].filter((name) => taken.has(name));
    if (both.length) found.set(`${closed.id} > ${open.id}`, both);
  }
  const known = new Set([...Object.keys(REFUSED), ...Object.keys(SHARED)]);
  assert.deepEqual([...found].filter(([pair]) => !known.has(pair)), [], "refuse the input to the Assistant in the open operation, or say above what it means there");
  assert.deepEqual([...known].filter((pair) => !found.has(pair)), [], "a pair that is gone");
});
