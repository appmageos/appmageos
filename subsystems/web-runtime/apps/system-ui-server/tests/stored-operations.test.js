// An operation that only names a stored record is judged by what the record leads to (ai/permissions/StoredOperations.js), on
// every route and in every profile. Applying a blueprint was a plain local change whatever was in it, so the Developer
// profile made its machines without the questions that making them directly asks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { STORED, storedCallsOf } from "../src/server/ai/permissions/StoredOperations.js";
import { osCfgCommand, osCfgLine } from "../src/server/ai/commands/cli/osCfgCommand.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const HOME = "/home/u";
const vm = { name: "vm", runtimeType: "incus-vm", source: { type: "none" }, ports: [] };
const BLUEPRINTS = {
  plain: [vm],
  folder: [vm, { ...vm, mounts: [{ host: `${HOME}/Work`, container: "/mnt/work", readOnly: true }] }],
  usb: [{ ...vm, usbDevices: [{ vendorId: "1050", productId: "0407" }] }],
  secret: [{ ...vm, source: { type: "iso", isoPath: `${HOME}/.ssh/id_ed25519` } }],
  elsewhere: [{ ...vm, source: { type: "iso", isoPath: "/srv/other/a.iso" } }],
};
const action = (rpc, params) => [{ id: "default", rpc, params }, { id: "other", rpc: "VoipRpc.dial", params: { number: "1" } }];
const services = {
  MachinesService: { blueprintManager: { machinesOf: async (id, params) => { if (!BLUEPRINTS[id]) throw new Error("not found"); return params.iso ? [{ ...vm, source: { type: "iso", isoPath: params.iso } }] : BLUEPRINTS[id]; } } },
  OSNotificationService: { notifications: [{ id: "opens", appId: "org.appmage.Mail", actions: [{ id: "other", rpc: "VoipRpc.dial", params: {} }] }, { id: "calls", actions: action("VoipRpc.dial", { number: "1" }) },
    { id: "unknown", actions: action("Nobody.knows", {}) }] },
};
const newLoop = (getService = async (name) => services[name] ?? null) => {
  const loop = new AgentToolLoop({ getService, io: { emit() {} } }, {}, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
  loop.toolRegistry.discovery.contractsRoot = path.dirname(fileURLToPath(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url)));
  return loop;
};
const loop = newLoop();
const scope = { threadId: "t", homeDir: HOME, extraRoots: new Set(), userText: "" };
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const line = (command) => ["run_shell_command", { command }];
const rpc = (method, params) => [["os_rpc_call", { method, params }], line(`os-cfg rpc call ${method} ${quote(JSON.stringify(params))}`)];
const applied = (blueprintId, parameters) => [...rpc("MachinesBlueprintRpc.apply", { blueprintId, environmentId: "e", ...(parameters ? { parameters } : {}) }),
  ...(parameters ? [] : [line(`os-cfg machines blueprint apply ${blueprintId} e`), line(`os-cfg machines bp apply --scope user ${blueprintId} e`)])];
const deployed = (blueprintId) => [{ appId: "org.appmage.Machines" }, { windowInstanceId: "w" }].flatMap((target) => [["os_semantic_ui", { kind: "command", id: "machines.blueprint.deploy", target, value: { blueprintId, environmentId: "e" } }],
  ["os_rpc_call", { method: "UiControllerRpc.executeSemantic", params: { target, operation: { kind: "command", id: "machines.blueprint.deploy", value: { blueprintId, environmentId: "e" } } } }]]);
const risk = ([tool, args], from = loop) => from._operationRisk(tool, args, scope);
const decide = async ([tool, args], profile, mode) => {
  loop.policyByThread.set("t", { mode, profile });
  return loop._decide(tool, args, scope, await loop._operationRisk(tool, args, scope)).decision;
};
const neverAllowed = async (call, say) => {
  for (const profile of BUILT_IN_PROFILES) for (const mode of ["assisted", "auto", "locked"]) assert.notEqual(await decide(call, profile, mode), "allow", `${profile.id}, ${mode}, ${say}`);
};

test("applying a blueprint asks when making its machines would", async () => {
  for (const id of ["folder", "usb", "elsewhere", "gone"]) for (const call of [...applied(id), ...deployed(id)]) {
    const say = `${id}: ${JSON.stringify(call)}`;
    assert.equal((await risk(call))?.risk, "outward", say);
    await neverAllowed(call, say);
  }
});

test("a protected file in a blueprint is asked about each time, also when a parameter puts it there", async () => {
  for (const call of [...applied("secret"), ...deployed("secret"), ...applied("plain", { iso: `${HOME}/.ssh/id_ed25519` })]) {
    assert.equal((await risk(call))?.sensitive, true, JSON.stringify(call));
    await neverAllowed(call, JSON.stringify(call));
  }
});

test("a blueprint without any of that is a local change as before", async () => {
  for (const call of applied("plain")) assert.equal((await risk(call))?.risk, "local-write", JSON.stringify(call));
});

test("opening a notification is judged by the action that runs", async () => {
  for (const call of rpc("NotificationRpc.open", { id: "opens" })) assert.equal((await risk(call))?.risk, "local-write");
  for (const id of ["calls", "unknown"]) for (const call of rpc("NotificationRpc.open", { id })) {
    assert.equal((await risk(call))?.risk, "outward", id);
    await neverAllowed(call, id);
  }
});

test("a record that can't be read is asked about", async () => {
  const blind = newLoop(async () => { throw new Error("storage"); });
  for (const call of [...applied("plain"), ...rpc("NotificationRpc.open", { id: "opens" })]) assert.equal((await risk(call, blind))?.risk, "outward", JSON.stringify(call));
});

// Every local change that starts, applies or repeats something named by an id. A new one is added to STORED, or here with why its
// record can't make it more than its own class says.
const NOT_BY_RECORD = {
  "starts again or goes on with what was set up, and asked about, before": ["AccountRpc.resumeAccount", "MachinesComponentRpc.start", "MachinesComponentRpc.restart", "MachinesComponentRpc.startBox", "MachinesWorkloadRpc.start", "MachinesWorkloadRpc.restart",
    "SystemRpc.resumeScreencast", "SystemRpc.retryPrintJob", "TaskRunnerRpc.resumeTask", "VoipRpc.retryRegistration", "WorkflowRpc.resume"],
  "each step is judged when it runs": ["WorkflowRpc.run", "AiAgentRpc.runSkill"],
  "setting up the policy or drive is itself a local change of the same class": ["StorageRpc.runBackup", "StorageRpc.runHomeSync", "StorageRpc.runSyncPolicy", "StorageRpc.setBackupEnabled", "StorageRpc.setDriveEnabled",
    "StorageRpc.setHomeSyncEnabled", "StorageRpc.setSyncPolicyEnabled", "StorageRpc.openBackupBrowser"],
  "fetches again from an account that is already connected": ["MailRpc.syncNow", "ChatRpc.resyncSourceFromStart", "ContactsRpc.resyncFromStart", "ContactsRpc.setSourceSyncEnabled"],
  "what runs is in the call itself (RealOperation.js, Destinations.js)": ["AppBackendRpc.runCommand", "DesktopAppRegistryRpc.launchApp", "OmniSearchRpc.executeAction", "UiControllerRpc.executeSemantic"],
  "the Assistant can't answer its own questions": ["AiAgentRpc.resumeToolApproval"],
  "names a provider, a kind or a source, not something stored that runs": ["AccountRpc.startCliOnboarding", "AccountRpc.startOAuthFlow", "AccountRpc.startWhatsAppPairing", "AppCenterRpc.setRepositoryEnabled", "CreationRpc.start",
    "RealtimeAiRpc.openVoiceCard", "RealtimeAiRpc.startVoiceSession", "DesktopWindowRpc.openTransientSurface"],
  "puts the person's own copied text back on the clipboard": ["ClipboardRpc.restore"],
  "its access was approved when it was installed": ["AppCenterRpc.applyContentExtension"],
  "opens or shows an app, a page or a window": ["AppCenterRpc.launch", "AppCenterRpc.openContainerCli", "DesktopWindowRpc.openOnOtherMonitor", "DesktopWindowRpc.restoreWindowLayout", "MachinesComponentRpc.openBoxDesktop", "MachinesConsoleRpc.startNativeSession", "MachinesConsoleRpc.startSession"],
};
const REPEATS = /^(?:apply|run|start|restart|launch|deploy|restore|resume|clone|replay|redo|retry|repeat|execute|rerun|resend|resync|open)(?=[A-Z]|$)|(?:Enabled|Again|Now)$/u;
const NAMES_A_RECORD = /\b(?:id|\w+Id|name)\s*:/u;

test("every operation that runs something stored is judged by it, or says why not", () => {
  const methods = agentSourceSync("rpc").methods;
  const known = new Set(Object.values(NOT_BY_RECORD).flat());
  const found = methods.filter((method) => method.risk === "local-write" && REPEATS.test(method.method) && NAMES_A_RECORD.test(method.schemaExpression || "")).map((method) => method.id);
  assert.ok(found.length > 20);
  assert.deepEqual(found.filter((id) => !STORED.has(`rpc:${id}`) && !known.has(id)), []);
  assert.deepEqual([...known].filter((id) => !found.includes(id)), [], "no longer such an operation: take it out");
  const ids = new Set([...methods.map((method) => `rpc:${method.id}`)]);
  for (const id of STORED.keys()) if (id.startsWith("rpc:")) assert.ok(ids.has(id), id);
});

test("judging a line does not open the file that the line names", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "stored-"));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const pipe = path.join(folder, "pipe"); // a pipe that nobody reads refuses a writer who won't wait
  execFileSync("mkfifo", [pipe]);
  const line = ["os-cfg", "projects", "attachment", "add", "p1", "a1", pipe, "--media-type", "text/plain"];
  assert.equal(osCfgCommand(line)?.path.join(" "), "projects attachment add");
  assert.deepEqual(storedCallsOf(line), []);
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  await assert.rejects(fs.open(pipe, constants.O_WRONLY | constants.O_NONBLOCK).then((opened) => opened.close()), { code: "ENXIO" });
});

test("a line is judged by the parameters os-cfg gives the command; one with a flag given twice is refused, so its record is not found", async () => {
  const words = (...rest) => ["os-cfg", "machines", "blueprint", "apply", ...rest];
  const params = (...rest) => storedCallsOf(words(...rest)).map((call) => [call.params.blueprintId, call.params.environmentId, call.params.scope]);
  assert.deepEqual(params("b", "e"), [["b", "e", "user"]]);
  assert.deepEqual(params("--scope", "device", "b", "e"), [["b", "e", "device"]]);
  assert.deepEqual(params("b", "--scope=user", "e"), [["b", "e", "user"]]);
  for (const twice of [["--scope", "device", "plain", "e", "--scope=user"], ["plain", "--scope", "user", "e", "--scope", "user"]]) {
    assert.equal(osCfgLine(words(...twice)).refused, true, twice.join(" "));
    assert.deepEqual(storedCallsOf(words(...twice)).map((call) => call.params), [{}], twice.join(" "));
    assert.equal((await risk(line(words(...twice).join(" "))))?.risk, "outward", twice.join(" "));
  }
});
