// Every os-cfg command and RPC method carries a risk class in the generated agent
// contracts; the Assistant's approval decision follows it. On the old code no contract had a
// class, every os_rpc_call (even a plain read) followed the osCfg policy, and a saved
// "always allow" rule or an "auto" policy also let sends, calls and root operations through.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { RISK_CLASSES, classifyRisk, defaultDecision, writesIn } from "../src/core/agent-risk.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../..");
const generated = (name) => agentSourceSync(name.replace(/\.json$/u, ""));
const rpc = new Map(generated("rpc.json").methods.map((m) => [m.id, m]));
const cli = new Map(generated("cli.json").commands.map((c) => [c.path, c]));
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test("every generated RPC method and os-cfg command has a valid risk class", () => {
  const missing = [...rpc.values()].filter((m) => !RISK_CLASSES.includes(m.risk)).map((m) => m.id)
    .concat([...cli.values()].filter((c) => !RISK_CLASSES.includes(c.risk)).map((c) => `os-cfg ${c.path}`));
  assert.deepEqual(missing, []);
  assert.ok(rpc.size > 500 && cli.size > 200, "the whole set, not a stub");
});

test("a method marked as a read whose code writes is found; words in comments and addresses are not", () => {
  assert.equal(writesIn("{ await writeJsonAtomic(file, x); }"), "writeJsonAtomic");
  assert.equal(writesIn("{ await fs.unlink(file); }"), "unlink");
  assert.equal(writesIn('{ db.prepare("UPDATE events SET a = 1").run(); }'), "UPDATE events SET");
  assert.equal(writesIn('{ db.run("INSERT OR REPLACE INTO t VALUES (1)"); }'), "INSERT OR REPLACE INTO");
  assert.equal(writesIn('{ // unlink(x) later\n return fetch("https://x.example/a"); }'), null);
  assert.equal(writesIn("{ return this.renamed(); }"), null);
});

test("the contract set classifies known operations correctly", () => {
  const expect = {
    read: ["WallpaperRpc.getWallpapers", "MailRpc.getMessages", "ContactsRpc.searchContacts", "DiskRpc.inventory", "UiControllerRpc.surfaces"],
    "local-write": ["ThemeRpc.setThemeMode", "SystemRpc.connectWifi", "DesktopWindowRpc.performAction", "TerminalRpc.saveRestoreOrder", "DesktopAppRegistryRpc.launchApp",
      "SystemRpc.scanDocument", "MediaRpc.scanLibrary", "OSConfigurationRpc.testSpeaker", "DesktopWindowRpc.peekDesktop",
      "StorageRpc.checkBackup", "StorageRpc.validateAccount", "VoipRpc.testAccount"],
    outward: ["VoiceSelectorRpc.getVoiceSample", "ChatRpc.verifyContact", "MailRpc.sendMail", "ChatRpc.sendMessage", "VoipRpc.dial", "VoipRpc.reject", "CalendarRpc.respondToEvent", "CalendarRpc.resolveConflict"],
    destructive: ["FileManagerRpc.deletePaths", "FileManagerRpc.emptyTrash", "DiskRpc.format", "AccountRpc.removeAccount", "StorageRpc.maintainBackup"],
    privileged: ["SystemRpc.createUser", "SystemRpc.powerOff", "SystemRpc.reboot", "AppCenterRpc.install", "DiskRpc.btrfs", "OSElevationRpc.requestElevation"],
  };
  for (const [risk, ids] of Object.entries(expect)) for (const id of ids) {
    assert.ok(rpc.has(id), `${id} exists`);
    assert.equal(rpc.get(id).risk, risk, id);
  }
  assert.equal(cli.get("chat send").risk, "outward");
  assert.equal(cli.get("user delete").risk, "destructive");
  assert.equal(cli.get("rpc call").risk, "privileged", "a generic dispatcher is gated as the worst case");
  assert.equal(cli.get("voip").risk, "read", "a group without an action only prints help");
});

test("writing into an open document stays on this computer: \"text\" is a verb only at the start of a name", () => {
  assert.equal(classifyRisk({ name: "textContact" }).risk, "outward");
  // an os-cfg command starts with its group: "chat text-contact" sends a text
  assert.equal(classifyRisk({ name: "chat text-contact", grouped: true }).risk, "outward");
  assert.equal(classifyRisk({ name: "text-editor replace-text", grouped: true }).risk, classifyRisk({ name: "replace" }).risk);
  assert.equal(classifyRisk({ name: "replace-text" }).risk, classifyRisk({ name: "replace" }).risk);
  assert.equal(classifyRisk({ name: "sendText" }).risk, "outward", "the verb before it decides");
  const app = new Map(JSON.parse(fs.readFileSync(path.join(root, "project/agent-contracts/generated/catalogue.json"), "utf8")).entries.map((entry) => [entry.id, entry]));
  for (const id of ["app:org.appmage.TextEditor:text-editor.append-plain-text", "app:org.appmage.TextEditor:text-editor.document.replace-text", "app:org.appmage.Office:office.writer.append-plain-text"]) {
    assert.equal(app.get(id).risk, "local-write", id);
  }
});

test("credentials and the agent's own access are marked sensitive", () => {
  for (const id of ["KeyringRpc.getSecrets", "KeyringRpc.saveSecret", "AccountRpc.setAgentAccess", "AccountRpc.upsertApiKeyAccount"]) {
    assert.equal(rpc.get(id).sensitive, true, id);
  }
  assert.equal(rpc.get("KeyringRpc.getDatabases").sensitive, undefined);
});

test("classification: declared class first, then elevation in the code, then the verb", () => {
  assert.equal(classifyRisk({ name: "getWallpapers", explicit: "read" }).risk, "read");
  assert.equal(classifyRisk({ name: "sendTestEmail" }).risk, "outward");
  assert.equal(classifyRisk({ name: "clearHistory" }).risk, "destructive");
  for (const name of ["getWallpapers", "getSendQueue", "resolveConflict", "checkNow"]) {
    assert.equal(classifyRisk({ name }).risk, null, `${name}: a name never makes a read, its author writes it`);
  }
  assert.equal(classifyRisk({ name: "setThing", code: "{ await this.verifyElevationToken(t); }" }).risk, "privileged");
  assert.equal(classifyRisk({ name: "launchApp", code: "{ return svc.launchApp(id, { elevationToken }); }" }).risk, "local-write", "passing a token through is not elevation");
  assert.equal(classifyRisk({ name: "deleteAll", explicit: "read" }).risk, "read", "a declaration wins");
  assert.equal(classifyRisk({ name: "frobnicate" }).risk, null, "no verb: generation must fail");
  assert.equal(classifyRisk({ name: "x", explicit: "dangerous" }).risk, null, "an unknown class is refused");
});

test("the default profile follows the class", () => {
  assert.equal(defaultDecision("read"), "allow");
  assert.equal(defaultDecision("local-write"), "ask");
  assert.equal(defaultDecision("local-write", { localWrites: "allow" }), "allow");
  for (const risk of ["outward", "destructive", "privileged", null]) assert.equal(defaultDecision(risk, { localWrites: "allow" }), "ask");
  assert.equal(defaultDecision("read", { sensitive: true }), "ask");
});

function loop({ policy = "ask", saved = null } = {}) {
  const l = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async () => ({}) }, quiet);
  l.toolRegistry = { requiresApproval: () => true, preparedActionRuns: new Set(), discovery: { readShard: async () => generated("rpc.json") } };
  l.approvalStore = { matches: () => saved };
  l.policyByThread = new Map([["t1", { osCfg: policy }]]);
  return l;
}
const scope = { threadId: "t1", homeDir: "/home/u", extraRoots: [] };
async function decide(l, method) {
  const risk = await l._operationRisk("os_rpc_call", { method });
  return l._needsApproval("os_rpc_call", { method }, scope, risk);
}

test("an Assistant RPC call: reads run, local writes follow the policy, the rest asks", async () => {
  const ask = loop({ policy: "ask" });
  assert.equal(await decide(ask, "WallpaperRpc.getWallpapers"), false, "a read runs even when osCfg asks");
  assert.equal(await decide(ask, "ThemeRpc.setThemeMode"), true);
  const auto = loop({ policy: "auto" });
  assert.equal(await decide(auto, "ThemeRpc.setThemeMode"), false, "local write under an auto policy");
  assert.equal(await decide(auto, "FileManagerRpc.deletePaths"), true, "destructive asks under auto");
  assert.equal(await decide(auto, "MailRpc.sendMail"), true, "outward asks under auto");
  assert.equal(await decide(auto, "SystemRpc.createUser"), true, "privileged asks under auto");
  assert.equal(await decide(auto, "KeyringRpc.getSecrets"), true, "a sensitive read asks");
  assert.equal(await decide(auto, "NoSuchRpc.thing"), false, "unknown to the contracts: the policy decides (the runtime refuses it)");
});

test("a saved 'always allow' rule holds for outward actions, never for privileged or sensitive ones", async () => {
  const saved = loop({ policy: "ask", saved: "allow" });
  assert.equal(await decide(saved, "FileManagerRpc.deletePaths"), false, "an explicit rule may allow a destructive operation");
  assert.equal(await decide(saved, "ChatRpc.sendMessage"), false, "the user's own always-allow is not asked again");
  assert.equal(await decide(saved, "SystemRpc.powerOff"), true);
  assert.equal(await decide(saved, "AccountRpc.setAgentAccess"), true);
  const denied = loop({ policy: "auto", saved: "deny" });
  assert.equal(await decide(denied, "WallpaperRpc.getWallpapers"), true, "a deny rule still beats a read");
});

test("other tools are unaffected and unreadable contracts fall back to the policy", async () => {
  const l = loop({ policy: "auto" });
  assert.equal(await l._operationRisk("run_shell_command", { command: "ls" }), null);
  l.toolRegistry.discovery.readShard = async () => { throw new Error("gone"); };
  assert.equal(await l._operationRisk("os_rpc_call", { method: "MailRpc.sendMail" }), null);
});

test("no os-cfg command hides the verb \"text\" behind a subgroup, where it would not count as sending", () => {
  const catalogue = JSON.parse(fs.readFileSync(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
  const paths = catalogue.sources.cli.commands.map((command) => command.path);
  assert.ok(paths.length > 100);
  assert.deepEqual(paths.filter((name) => name.split(/\s+/u).slice(2).some((word) => /^text(-|$)/u.test(word))), []);
});
