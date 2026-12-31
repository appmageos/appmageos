// The same action, reached as an app command or as an RPC method, asks the person the same.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { differences, installProblems, reachedBy, readClient, sameActionProblems } from "../../../../../scripts/lib/same-action.mjs";
import { localWhenProblems } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { command as defineCommand } from "../src/client/core/ComponentCapabilities.js";
import { createCommandRegistry } from "../src/server/ai/commands/index.js";
import { decidePermission } from "../src/server/ai/permissions/PermissionEngine.js";
import { BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";
import { asksWith } from "../src/core/asks-person.js";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";

const catalogue = JSON.parse(await readFile(new URL("../../../../../project/agent-contracts/generated/catalogue.json", import.meta.url), "utf8"));
const entry = (id) => catalogue.entries.find((item) => item.id === id);

/** What a profile decides about an operation, by what the catalogue says of it. */
function decided(id, profile, mode = "assisted") {
  const { risk, everyday } = entry(id);
  const [, app, command] = /^app:([^:]+):(.+)$/u.exec(id) ?? [];
  return decidePermission({
    toolName: app ? "os_semantic_ui" : "os_rpc_call",
    args: app ? { kind: "command", id: command, target: { appId: app } } : { method: id.slice(4), params: {} },
    scope: { homeDir: "/home/person" }, operationRisk: { risk, ...(everyday ? { everyday } : {}) },
    policy: { profile, mode, osCfg: "approval" }, categoryOf: { os_semantic_ui: "osCfg", os_rpc_call: "osCfg" },
  }).decision;
}

/** What the session says about a call: the declaration itself, asked with these inputs. */
const personsQuestion = async (method, params) => {
  const [service] = method.split(".");
  const registry = new ServiceRegistry();
  registry.registerRpc((await import(`../src/server/rpc/${service}.js.transpiled.mjs`)).default);
  return asksWith(registry.getRpcMethod(method).metadata, params) ? {} : null;
};

/** The same with these inputs, by the class the tool loop gives the call. */
async function decidedWith(method, params, profile) {
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit() {} }, personsQuestion }, {}, { info() {}, warn() {}, error() {}, debug() {}, event() {} });
  loop.toolRegistry.declarationOf = async (id) => entry(id) || null;
  loop._rpcShardRisk = async ({ method: name }) => ({ risk: entry(`rpc:${name}`).risk });
  loop._catalogueEntry = async (id) => entry(id) || null;
  loop.policyByThread.set("t", { mode: "assisted", profile });
  const scope = { threadId: "t", homeDir: "/home/person" }, args = loop.toolRegistry.settle("os_rpc_call", { method, params });
  return loop._decide("os_rpc_call", args, scope, await loop._operationRisk("os_rpc_call", args, scope)).decision;
}

test("a link that stays on this computer, and trusting a source no more, need no question; everything else still does", async () => {
  const source = "publisher:0123456789abcdef0123456789abcdef";
  for (const profile of BUILT_IN_PROFILES.filter((item) => item.id !== "read-only")) {
    for (const [method, params] of [["StudioRpc.previewShare", { project: "trip" }], ["StudioRpc.previewShare", { project: "trip", lan: false }], ["CreationRpc.allowSource", { source, allowed: false }]]) assert.equal(await decidedWith(method, params, profile), "allow", `${profile.id} ${method} ${JSON.stringify(params)}`);
    for (const [method, params] of [["StudioRpc.previewShare", { project: "trip", lan: true }], ["StudioRpc.previewShare", { project: "trip", lan: "false" }], ["StudioRpc.previewShare", { project: "trip", lan: null }],
      ["CreationRpc.allowSource", { source }], ["CreationRpc.allowSource", { source, allowed: true }], ["CreationRpc.allowSource", { source, allowed: "false" }]]) assert.equal(await decidedWith(method, params, profile), "ask", `${profile.id} ${method} ${JSON.stringify(params)}`);
  }
});

test("taking trust back with the Assistant's command is the same call, with the same answer", async () => {
  const { args, to } = createCommandRegistry({ log: { info() {}, warn() {}, error() {}, debug() {} } }).commands.get("create allow-source");
  for (const [allowed, answer] of [[false, "allow"], [true, "ask"], [undefined, "ask"]]) {
    const { rpc, params } = to(args.parse({ source: "publisher:0123456789abcdef0123456789abcdef", ...(allowed === undefined ? {} : { allowed }) }));
    for (const profile of BUILT_IN_PROFILES.filter((item) => item.id !== "read-only")) assert.equal(await decidedWith(rpc, params, profile), answer, `${profile.id} ${allowed}`);
  }
});

test("localWhen is only for what reaches others, and only for yes/no inputs", () => {
  const item = (more) => ({ id: "ThingRpc.act", risk: "outward", switches: ["lan"], localWhen: { lan: "not on" }, ...more });
  assert.deepEqual(localWhenProblems([item(), item({ localWhen: { lan: false } }), item({ localWhen: { lan: true } }), { id: "Other", risk: "read" }]), []);
  for (const more of [{ risk: "destructive" }, { risk: "privileged" }, { risk: "local-write" }, { runsCode: true }, { sensitive: true }, { loses: { a: true } }, { localWhen: { to: "not on" } }, { localWhen: { lan: "x" } }]) assert.equal(localWhenProblems([item(more)]).length, 1, JSON.stringify(more));
  assert.equal(differences(command("outward", { localWhen: { lan: "not on" } }), [method("outward")]).length, 1);
  assert.equal(differences(command("outward"), [method("outward", { localWhen: { lan: "not on" } })]).length, 1);
  assert.deepEqual(differences(command("outward", { localWhen: { lan: "not on" } }), [method("outward", { localWhen: { lan: "not on" } })]), []);
});

for (const [command, ...methods] of [
  ["app:org.appmage.Studio:studio.preview.share", "rpc:StudioRpc.previewShare"],
  ["app:org.appmage.AppCenter:appcenter.app.change", "rpc:AppCenterRpc.install", "rpc:AppCenterRpc.uninstall"],
  ["app:org.appmage.AppCenter:appcenter.repository.add", "rpc:AppCenterRpc.addRepository"],
]) test(`${command} never runs without a question, as its RPC method, in every profile`, () => {
  for (const profile of BUILT_IN_PROFILES) for (const method of methods) {
    assert.notEqual(decided(method, profile), "allow", `${profile.id}: ${method}`);
    assert.notEqual(decided(command, profile), "allow", profile.id); // asked, or refused where the profile allows no such thing
    assert.equal(decided(command, profile, "locked"), "deny", `${profile.id}: a run that can't ask`);
  }
});

test("what sends to other people, replaces or joins what was there, installs an app or trusts a source of apps, never runs without a question", () => {
  for (const method of ["ChatRpc.addReaction", "ChatRpc.createGroup", "MailRpc.retryOutbox", "VoipRpc.answerWithAgent", "CalendarRpc.resolveConflict",
    "ContactsRpc.mergeContacts",
    "AppStoreRpc.install", "AppStoreRpc.update", "CreationRpc.installApp", "CreationRpc.updateApp",
    "CreationRpc.allowSource"]) {
    for (const profile of BUILT_IN_PROFILES) assert.notEqual(decided(`rpc:${method}`, profile), "allow", `${profile.id}: ${method}`);
  }
});

const command = (risk, more = {}) => ({ id: "app:x:thing.do", risk, ...more });
const method = (risk, more = {}) => ({ id: "ThingRpc.act", risk, ...more });

test("the build refuses a command that asks less than the method it ends in, and a method that asks less than its command", () => {
  assert.match(differences(command("local-write"), [method("outward")])[0], /the command is the lower one/u);
  assert.match(differences(command("destructive"), [method("local-write")])[0], /the method is the lower one/u);
  assert.match(differences(command("local-write", { everyday: true }), [method("local-write")])[0], /only the method asks/u);
  assert.match(differences(command("local-write"), [method("local-write", { everyday: true })])[0], /only the command asks/u);
  assert.match(differences(command("outward"), [method("outward", { runsCode: true })])[0], /always asks the person/u);
  assert.deepEqual(differences(command("outward"), [method("outward")]), []);
  assert.deepEqual(differences(command("destructive"), [method("local-write", { closed: true })]), [], "a method closed to the Assistant is no second way");
});

test("a difference needs its reason in the command itself, and a reason needs its difference", () => {
  const sameAction = { "ThingRpc.act": "Only puts the text in the box; the person sends it." };
  assert.deepEqual(differences(command("outward", { sameAction }), [method("local-write")]), []);
  assert.equal(differences(command("outward", { sameAction: { "ThingRpc.act": "fine" } }), [method("local-write")]).length, 1, "a word is no reason");
  assert.match(differences(command("outward", { sameAction }), [method("outward")])[0], /take it out/u);
});

test("software is never installed unasked: such a method says so itself", () => {
  const named = (name, risk, more) => ({ id: `StoreRpc.${name}`, risk, ...more });
  for (const name of ["install", "installApp", "addRepository", "allowSource"]) assert.equal(installProblems([named(name, "local-write")]).length, 1, name);
  assert.deepEqual(installProblems([named("installApp", "outward"), named("installFile", "local-write", { agent: false }), named("listInstalled", "read")]), []);
});

test("what an app command ends in is followed through the app's own files, but not into what only the person can press", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "same-action-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const client = path.join(root, "client");
  await mkdir(client);
  await writeFile(path.join(client, "App.js"), `import { Store } from "./Store.js";
export class App {
  store = new Store();
  model = new Model({ delegate: { onScan: async () => this.rpc("ThingRpc.scan") } });
  updateContact() { this.rpc("ThingRpc.update"); }
  updateMenu() { this.rpc("ThingRpc.drawn"); }
  go = command({ id: "thing.do", risk: "local-write" }, async function () { await this.step(); });
  step() { this.store.send(); this.updateContact(); this.updateMenu(); this.model.scan(); this.button.onclick = () => this.rpc("ThingRpc.erase"); this.ctx.restore(); this.context.publish(); }
}
export class Trash { restore() { return this.rpc("ThingRpc.restore"); } publish() { return this.rpc("ThingRpc.publish"); } }`);
  await writeFile(path.join(client, "Store.js"), `export class Store { send() { return this.rpc("ThingRpc.send"); } }
export class Model { scan() { return this.delegate?.onScan?.(); } }`);
  const repository = path.resolve(import.meta.dirname, "../../../../..");
  assert.deepEqual([...reachedBy(await readClient(repository, client), "thing.do").keys()].sort(), ["ThingRpc.publish", "ThingRpc.scan", "ThingRpc.send", "ThingRpc.update"]);
});

test("the catalogue generator runs both checks", async () => {
  const generator = await readFile(new URL("../../../../../scripts/generate-agent-catalogue.mjs", import.meta.url), "utf8");
  assert.match(generator, /await sameActionProblems\([\s\S]{0,500}throw new Error/u);
  assert.match(generator, /installProblems\([\s\S]{0,100}throw new Error/u);
  assert.equal(typeof sameActionProblems, "function");
});

test("a command's metadata takes the reason, by method", () => {
  const defined = (sameAction) => defineCommand({ id: "thing.do", description: "Do it", inputSchema: { type: "object", properties: {}, additionalProperties: false }, sameAction }, () => null);
  assert.throws(() => defined({ "ThingRpc.act": "short" }), /sameAction/u);
  assert.doesNotThrow(() => defined({ "ThingRpc.act": "Only puts the text in the box." }));
});

test("an os command shows the class of what it ends in, never \"read\" for a change", () => {
  for (const [id, risk] of [["app store install", "outward"], ["projects task create", "local-write"], ["contacts delete", "destructive"], ["app install", "privileged"]]) assert.equal(entry(`cmd:${id}`).risk, risk, id);
});
