// The permission vocabulary, the gate, the grants store and the router hook.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PermissionGate, trustOf } from "../src/server/permissions/PermissionGate.js";
import { APP_PERMISSIONS, PERMISSION_TAGS, describePermissions, normalizeRequested, parseGrant, effectiveCommandRisk, grantablePermissions } from "../src/server/permissions/AppPermissions.js";
import { permissionProblems } from "../../../../../scripts/lib/agent-catalogue.mjs";
import { agentSource } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";
import { ServiceRegistry } from "../../user-session-server/src/session/ServiceRegistry.js";
import { RequestContext } from "../../user-session-server/src/session/RequestContext.js";
import { RpcRouter } from "../../user-session-server/src/session/RpcRouter.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { BaseRpc, defineRpcMethod } from "../../user-session-server/src/runtime-kit/index.js";
import { requestEnvelope } from "../../user-session-server/src/shared/protocol.js";
import { permissionGate } from "../src/server/permissions/PermissionGate.js";

const HOME = "/home/someone";
const METHODS = {
  "ContactsRpc.listContacts": { metadata: { permission: "contacts.read" } },
  "ContactsRpc.deleteContact": { metadata: { permission: "contacts.write" } },
  "NotificationRpc.receiveNotification": { metadata: { permission: "notifications" } },
  "FileManagerRpc.readFile": { metadata: { permission: "files.read" } },
  "OSConfigurationRpc.getSettings": { metadata: { permission: "settings.read" } },
  "SystemRpc.reboot": { metadata: { permission: "system-only" } },
  "LegacyRpc.untagged": { metadata: {} },
  "AppStateRpc.getAppState": { metadata: { permission: "own-data" } },
};
const app = (appId = "local.me.Notes", trust = "local") => ({ userId: "unix:1000", appId, trust, osUser: { home: HOME } });

async function gateWith(t, prompter) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-permissions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gate = new PermissionGate({ file: path.join(dir, "app-permissions.json") });
  gate.attach({ resolveMethod: (m) => METHODS[m], prompter: prompter || null });
  await gate.load();
  return { gate, dir };
}

test("vocabulary: every tag has a label, a known risk and a prompt flag; system-only is never grantable", () => {
  for (const tag of PERMISSION_TAGS) {
    const spec = APP_PERMISSIONS[tag];
    assert.ok(spec.label && ["read", "local-write", "outward", "destructive", "privileged"].includes(spec.risk), tag);
    assert.equal(typeof spec.prompt, "boolean", tag);
  }
  assert.ok(!grantablePermissions().includes("system-only"));
  assert.throws(() => parseGrant("system-only"), { code: "PERMISSION_NOT_GRANTABLE" });
  assert.throws(() => parseGrant("root"), { code: "PERMISSION_INVALID" });
  assert.throws(() => parseGrant("files.read:/etc"), { code: "PERMISSION_INVALID" });
  assert.throws(() => parseGrant("files.read:Documents/../.ssh"), { code: "PERMISSION_INVALID" });
  assert.throws(() => parseGrant("camera:front"), { code: "PERMISSION_INVALID" });
  assert.deepEqual(parseGrant("files.read:Documents"), { permission: "files.read", scope: "Documents" });
});

test("what an app gets without a question is only the reviewed five; the rest is off until allowed", async (t) => {
  const silent = PERMISSION_TAGS.filter((tag) => !APP_PERMISSIONS[tag].prompt && APP_PERMISSIONS[tag].grantable !== false);
  assert.deepEqual(silent.sort(), ["clipboard.write", "file-picker", "notifications", "own-data", "system-basics"]);
  const { gate } = await gateWith(t);
  const every = ["network:api.example.org", "media.read", "media.write", "media.control", "apps.launch", "settings.read:appearance"];
  assert.deepEqual((await gate.install({ appId: "local.me.Notes", trust: "store", permissions: every })).granted, []);
  assert.equal(gate.decide(app(), { metadata: { permission: "system-basics" } }, {}).ok, true, "the look and the online state need no permission");
  assert.deepEqual(describePermissions(["network:api.example.org", "notifications"]), [
    { value: "network:api.example.org", label: "reach the internet", scope: "api.example.org", asks: true },
    { value: "notifications", label: "show notifications", scope: null, asks: false }]);
});

test("network names each site, settings name an app's group; the system's own groups are never granted", () => {
  for (const bad of ["network", "network:*.example.org", "network:127.0.0.1", "network:localhost", "network:example.org/x", "settings.write", "settings.write:developer", "settings.read:ai", "settings.write:greeter"]) {
    assert.throws(() => parseGrant(bad), { code: "PERMISSION_INVALID" }, bad);
  }
  assert.deepEqual(parseGrant("network:API.Example.org"), { permission: "network", scope: "api.example.org" });
  assert.deepEqual(normalizeRequested(["settings.read"]).map((g) => g.scope), ["appearance", "locale", "accessibility"]);
});

test("grants stored by an earlier version: what is ask-first now is asked again, once; everything else stays", async (t) => {
  const { dir } = await gateWith(t);
  const file = path.join(dir, "earlier.json");
  await writeFile(file, JSON.stringify({ version: 1, apps: { "local.me.Notes": { name: "Notes", trust: "local",
    requested: ["network", "network:api.example.org", "media.read", "contacts.read", "notifications"],
    granted: ["network", "network:api.example.org", "media.read", "contacts.read", "notifications"] } } }));
  const open = async () => { const gate = new PermissionGate({ file }); await gate.load(); return gate; };
  const gate = await open();
  assert.deepEqual(gate.grantedOf("local.me.Notes"), ["contacts.read", "notifications"]);
  assert.deepEqual(gate.describe("local.me.Notes").permissions.map((p) => p.key), ["network:api.example.org", "media.read", "contacts.read", "notifications"]);
  await gate.grant("local.me.Notes", "media.read");
  assert.deepEqual((await open()).grantedOf("local.me.Notes"), ["contacts.read", "notifications", "media.read"], "a choice made since is kept");
  // Back to a package from before: it runs without what is no longer accepted.
  await gate.update({ appId: "local.me.Notes", trust: "local", permissions: ["network", "notifications"] });
  assert.deepEqual(gate.grantedOf("local.me.Notes"), ["notifications"]);
});

test("generator: a missing, unknown or non-system-only privileged tag is a problem; the real RPCs have none", async () => {
  assert.equal(permissionProblems([{ id: "A.b", risk: "read" }]).length, 1);
  assert.match(permissionProblems([{ id: "A.b", risk: "read", permission: "everything" }])[0], /unknown permission/u);
  assert.match(permissionProblems([{ id: "A.b", risk: "privileged", permission: "files.read" }])[0], /must be "system-only"/u);
  assert.deepEqual(permissionProblems([{ id: "A.b", risk: "privileged", permission: "system-only" }]), []);
  const rpc = await agentSource("rpc");
  assert.ok(rpc.methods.length > 900, "every RPC method is extracted");
  assert.deepEqual(permissionProblems(rpc.methods), []);
  // The generator itself refuses to write a catalogue with an untagged method.
  const sources = await readFile(new URL("../../../../../scripts/lib/agent-sources.mjs", import.meta.url), "utf8");
  assert.match(sources, /permissionProblems\(methods\)[\s\S]{0,120}throw new Error/u);
});

test("system callers (no trust claim: shell, built-ins, Assistant) pass everything, untagged included", async (t) => {
  const { gate } = await gateWith(t);
  const system = { userId: "unix:1000", appId: "user-session-server", permissions: ["*"] };
  assert.equal(trustOf(system), "system");
  for (const method of Object.keys(METHODS)) assert.equal(gate.check(system, method).ok, true, method);
});

test("an installed app is refused untagged, system-only and ungranted RPCs, and allowed granted ones", async (t) => {
  const { gate } = await gateWith(t);
  assert.deepEqual(gate.check(app(), "LegacyRpc.untagged"), { ok: false, permission: null, reason: "UNTAGGED" });
  assert.equal(gate.check(app(), "SystemRpc.reboot").reason, "SYSTEM_ONLY");
  assert.equal(gate.check(app(), "ContactsRpc.listContacts").reason, "NOT_GRANTED");
  assert.equal(gate.check(app(), "NotificationRpc.receiveNotification").reason, "NOT_GRANTED");
  // Install: low-risk granted now, sensitive asked at first use.
  const installed = await gate.install({ appId: "local.me.Notes", name: "Notes", trust: "local", permissions: ["notifications", "contacts.read"] });
  assert.deepEqual(installed, { requested: ["notifications", "contacts.read"], granted: ["notifications"] });
  assert.equal(gate.check(app(), "NotificationRpc.receiveNotification").ok, true);
  assert.equal(gate.check(app(), "ContactsRpc.listContacts").reason, "NEEDS_CONSENT");
  assert.equal(gate.check(app(), "ContactsRpc.deleteContact").reason, "NOT_GRANTED", "never declared, never asked");
  await gate.grant("local.me.Notes", "contacts.read");
  assert.equal(gate.check(app(), "ContactsRpc.listContacts").ok, true);
  // Another installed app gets nothing from Notes' grants; an unknown trust claim fails closed.
  assert.equal(gate.check(app("local.me.Other"), "NotificationRpc.receiveNotification").ok, false);
  assert.equal(gate.check(app("local.me.Notes", "root"), "NotificationRpc.receiveNotification").reason, "UNKNOWN_TRUST");
});

test("no trust claim is system only for built-in ids; any other id without trust is side-loaded and refused", async (t) => {
  const { gate } = await gateWith(t);
  for (const appId of ["user-session-server", "os-core", "org.appmage.Wallet", "org.appmage.Settings"]) {
    assert.equal(trustOf({ appId }), "system", appId);
  }
  const stranger = { userId: "unix:1000", appId: "local.someone.Unknown", permissions: ["*"] };
  assert.equal(trustOf(stranger), "side-loaded");
  assert.equal(trustOf({ ...stranger, trust: "system" }), "side-loaded", "claiming system does not make it so");
  assert.equal(gate.check(stranger, "NotificationRpc.receiveNotification").reason, "NOT_GRANTED");
  assert.equal(gate.check(stranger, "LegacyRpc.untagged").reason, "UNTAGGED");
  assert.equal((await gate.authorize(stranger, METHODS["ContactsRpc.listContacts"], {})).ok, false);
});

test("system-only can never be granted: not at install, not later", async (t) => {
  const { gate } = await gateWith(t);
  await assert.rejects(gate.install({ appId: "local.me.Evil", trust: "side-loaded", permissions: ["system-only"] }), { code: "PERMISSION_NOT_GRANTABLE" });
  await gate.install({ appId: "local.me.Evil", trust: "side-loaded", permissions: ["notifications"] });
  await assert.rejects(gate.grant("local.me.Evil", "system-only"), { code: "PERMISSION_NOT_GRANTABLE" });
  await assert.rejects(gate.grant("local.me.Evil", "contacts.read"), { code: "PERMISSION_NOT_REQUESTED" });
  assert.equal(gate.check(app("local.me.Evil", "side-loaded"), "SystemRpc.reboot").reason, "SYSTEM_ONLY");
});

test("revoke takes effect immediately and survives a restart", async (t) => {
  const { gate, dir } = await gateWith(t);
  await gate.install({ appId: "local.me.Notes", name: "Notes", trust: "local", permissions: ["notifications"] });
  assert.equal(gate.check(app(), "NotificationRpc.receiveNotification").ok, true);
  const pending = gate.revoke("local.me.Notes", "notifications");
  await pending;
  assert.equal(gate.check(app(), "NotificationRpc.receiveNotification").ok, false);
  const again = new PermissionGate({ file: path.join(dir, "app-permissions.json") });
  again.attach({ resolveMethod: (m) => METHODS[m] });
  await again.load();
  assert.equal(again.check(app(), "NotificationRpc.receiveNotification").ok, false);
  assert.deepEqual(again.describe("local.me.Notes").permissions.map((p) => [p.key, p.granted]), [["notifications", false]]);
});

test("scoped grants: a folder grant covers that folder only; a settings grant that group only", async (t) => {
  const { gate } = await gateWith(t);
  await gate.install({ appId: "local.me.Notes", trust: "local", permissions: ["files.read:Documents", "settings.read:appearance"] });
  await gate.grant("local.me.Notes", "files.read:Documents");
  const d = { metadata: { permission: "files.read" } };
  assert.equal(gate.decide(app(), d, { path: `${HOME}/Documents/a.txt` }).ok, true);
  assert.equal(gate.decide(app(), d, { path: "~/Documents/sub/b.md" }).ok, true);
  assert.equal(gate.decide(app(), d, { path: `${HOME}/Documents/../.ssh/id_ed25519` }).reason, "PROTECTED_PLACE");
  assert.equal(gate.decide(app(), d, { path: `${HOME}/DocumentsOther/x` }).reason, "OUT_OF_SCOPE");
  assert.equal(gate.decide(app(), d, { sourcePaths: [`${HOME}/Documents/a`, "/etc/passwd"] }).reason, "OUT_OF_SCOPE");
  assert.equal(gate.decide(app(), d, {}).reason, "OUT_OF_SCOPE", "nothing to check against the folder: refused");
  const s = { metadata: { permission: "settings.read" } };
  assert.equal(gate.decide(app(), s, { name: "appearance" }).reason, "NEEDS_CONSENT", "settings are off until allowed");
  await gate.grant("local.me.Notes", "settings.read:appearance");
  assert.equal(gate.decide(app(), s, { name: "appearance" }).ok, true);
  assert.equal(gate.decide(app(), s, { name: "network" }).reason, "OUT_OF_SCOPE");
  // Declared but not yet granted: inside the folder asks, outside is out of scope (never a dialog).
  await gate.install({ appId: "local.me.Photos", trust: "local", permissions: ["files.read:Pictures"] });
  const photos = app("local.me.Photos");
  assert.equal(gate.decide(photos, d, { path: `${HOME}/Pictures/a.png` }).reason, "NEEDS_CONSENT");
  assert.equal(gate.decide(photos, d, { path: `${HOME}/Documents/secret.txt` }).reason, "OUT_OF_SCOPE");
});

test("a file named in a non-files call needs a files grant covering it (clipboard image copy)", async (t) => {
  const { gate } = await gateWith(t);
  await gate.install({ appId: "local.me.Notes", trust: "local", permissions: ["clipboard.write", "files.read:Pictures"] });
  const write = { metadata: { permission: "clipboard.write" } };
  assert.equal(gate.decide(app(), write, { text: "hi" }).ok, true);
  assert.equal(gate.decide(app(), write, { imagePath: `${HOME}/.ssh/id_ed25519` }).reason, "PROTECTED_PLACE");
  assert.equal(gate.decide(app(), write, { imagePath: `${HOME}/Documents/a.png` }).reason, "FILE_NOT_GRANTED");
  assert.equal(gate.decide(app(), write, { imagePath: `${HOME}/Pictures/a.png` }).reason, "FILE_NOT_GRANTED", "asked, not yet granted");
  await gate.grant("local.me.Notes", "files.read:Pictures");
  assert.equal(gate.decide(app(), write, { imagePath: `${HOME}/Pictures/a.png` }).ok, true);
  assert.equal(gate.decide(app(), write, { filePaths: [`${HOME}/Pictures/a.png`, "/etc/shadow"] }).reason, "FILE_NOT_GRANTED");
});

test("a file named inside a list or an object needs the files grant as well (mail and chat attachments)", async (t) => {
  const { gate } = await gateWith(t);
  const send = { metadata: { permission: "mail.send", paths: { "attachments[].path": "read", "to[]": "none" } } };
  await gate.install({ appId: "local.me.Notes", trust: "local", permissions: ["mail.send"] });
  await gate.grant("local.me.Notes", "mail.send");
  const mail = (file) => ({ to: ["a@example.org"], attachments: [{ name: "a", path: file }] });
  const decide = (params) => gate.decide(app(), send, params).reason;
  assert.equal(decide(mail(`${HOME}/Pictures/a.png`)), "FILE_NOT_GRANTED");
  assert.notEqual(decide({ to: ["a@example.org"], attachments: [] }), "FILE_NOT_GRANTED");
});

test("built-in apps pass as system: Wallet's secret copy reaches ClipboardRpc.write (never falls back to a plain copy)", async () => {
  const rpc = await agentSource("rpc");
  const write = rpc.methods.find((m) => m.id === "ClipboardRpc.write");
  assert.equal(write.permission, "clipboard.write");
  const gate = new PermissionGate({ file: "/nonexistent/never-read.json" });
  const descriptor = { metadata: { permission: write.permission } };
  // Today's Wallet identity: the gateway's token carries an app id and no trust claim.
  for (const wallet of [{ userId: "unix:1000", appId: "org.appmage.Wallet", permissions: ["*"] },
    { userId: "unix:1000", appId: "user-session-server", permissions: ["*"] },
    { userId: "unix:1000", appId: "org.appmage.Wallet", trust: "system", permissions: ["*"] }]) {
    assert.deepEqual(await gate.authorize(wallet, descriptor, { text: "hunter2", secret: true }), { ok: true, permission: "clipboard.write", reason: "system" });
  }
});

test("own-data: an app reaches its own state only", async (t) => {
  const { gate } = await gateWith(t);
  const d = METHODS["AppStateRpc.getAppState"];
  assert.equal(gate.decide(app(), d, { appId: "local.me.Notes" }).ok, true);
  assert.equal(gate.decide(app(), d, { appId: "org.appmage.Mail" }).reason, "OWN_DATA_ONLY");
  assert.equal(gate.decide(app(), { metadata: { permission: "own-data" }, ownerAppId: "local.me.Notes" }, {}).ok, true);
});

test("first use asks once per app and permission: Allow once is not kept, Always is, Don't allow is not asked again", async (t) => {
  const answers = ["once", "always"];
  const asked = [];
  const { gate } = await gateWith(t, async (request) => { asked.push(request.permission); return answers.shift() || "deny"; });
  await gate.install({ appId: "local.me.Notes", name: "Notes", trust: "local", permissions: ["contacts.read", "calendar.read"] });
  const contacts = METHODS["ContactsRpc.listContacts"];
  const [a, b] = await Promise.all([gate.authorize(app(), contacts, {}), gate.authorize(app(), contacts, {})]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(asked.length, 1, "two concurrent calls share one dialog");
  assert.equal(gate.check(app(), "ContactsRpc.listContacts").reason, "NEEDS_CONSENT", "Allow once is not remembered");
  assert.equal((await gate.authorize(app(), contacts, {})).ok, true);
  assert.equal(gate.check(app(), "ContactsRpc.listContacts").ok, true, "Always allow is remembered");
  const calendar = { metadata: { permission: "calendar.read" } };
  assert.equal((await gate.authorize(app(), calendar, {})).reason, "DECLINED");
  assert.equal((await gate.authorize(app(), calendar, {})).reason, "DECLINED");
  assert.deepEqual(asked, ["contacts.read", "contacts.read", "calendar.read"]);
});

test("a question that could not be shown is no refusal: the app is told so, and it is asked again next time", async (t) => {
  let shown = false;
  const { gate } = await gateWith(t, async () => { if (!shown) throw new Error("not shown"); return "once"; });
  await gate.install({ appId: "local.me.Notes", name: "Notes", trust: "local", permissions: ["contacts.read"] });
  const contacts = METHODS["ContactsRpc.listContacts"];
  const first = await gate.authorize(app(), contacts, {});
  assert.deepEqual([first.ok, first.reason], [false, "COULD_NOT_ASK"]);
  shown = true;
  assert.equal((await gate.authorize(app(), contacts, {})).ok, true);
});

test("a site question that could not be shown opens no site, and is asked again for the next request", async (t) => {
  let shown = false;
  const { gate } = await gateWith(t, async () => { if (!shown) throw new Error("not shown"); return "once"; });
  await gate.install({ appId: "local.me.Notes", name: "Notes", trust: "local", permissions: ["network:api.example.com"] });
  assert.deepEqual(await gate.authorizeSite("local.me.Notes", "api.example.com"), { ok: false, reason: "COULD_NOT_ASK", sites: [] });
  shown = true;
  assert.deepEqual(await gate.authorizeSite("local.me.Notes", "api.example.com"), { ok: true, reason: "allowed once", sites: ["api.example.com"] });
});

test("update: dropped permissions go, added sensitive ones ask again, earlier choices stay", async (t) => {
  const { gate } = await gateWith(t);
  await gate.install({ appId: "local.me.Notes", trust: "local", permissions: ["notifications", "contacts.read"] });
  await gate.grant("local.me.Notes", "contacts.read");
  const diff = await gate.update({ appId: "local.me.Notes", trust: "local", permissions: ["contacts.read", "mail.send", "clipboard.write"] });
  assert.deepEqual(diff, { added: ["mail.send", "clipboard.write"], removed: ["notifications"] });
  assert.deepEqual(gate.grantedOf("local.me.Notes").sort(), ["clipboard.write", "contacts.read"]);
  assert.equal(gate.decide(app(), { metadata: { permission: "mail.send" } }, {}).reason, "NEEDS_CONSENT");
});

test("an installed app's command runs at no less than its riskiest granted permission (§11.2 security 5)", () => {
  assert.equal(effectiveCommandRisk("read", []), "read");
  assert.equal(effectiveCommandRisk("read", ["notifications"]), "local-write");
  assert.equal(effectiveCommandRisk("read", ["notifications", "mail.send"]), "outward");
  assert.equal(effectiveCommandRisk("local-write", ["files.readwrite:Documents"]), "destructive");
  assert.equal(effectiveCommandRisk("destructive", ["clipboard.write"]), "destructive");
});

test("the router: an installed app is refused before a module loads; system and granted calls run", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "appmage-permissions-router-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const registry = new ServiceRegistry(), context = new RequestContext();
  class DemoRpc extends BaseRpc {
    async reboot() { return { rebooted: true }; }
    async notify() { return { shown: true }; }
  }
  defineRpcMethod(DemoRpc, "reboot", { permission: "system-only" });
  defineRpcMethod(DemoRpc, "notify", { permission: "notifications" });
  registry.registerRpc(DemoRpc);
  const server = { getContextManager: () => context, getService: (n) => registry.getService(n) };
  await registry.initialize(server);
  const transport = new EventTransport({ logger: { error() {} } });
  const router = new RpcRouter({ registry, context, transport, appServer: null, logger: { error() {} } });
  const saved = permissionGate.file;
  // The process gate, pointed at a private file for this test.
  Object.defineProperty(permissionGate, "file", { configurable: true, get: () => path.join(dir, "grants.json") });
  t.after(() => { delete permissionGate.file; assert.equal(permissionGate.file, saved); });
  const call = async (identity, method) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    const state = transport.attach(ws, { userId: "unix:1000", session: {}, permissions: ["*"], ...identity });
    await router.handle(state, requestEnvelope("1", method, {}));
    return ws.sent[0];
  };
  assert.equal((await call({ appId: "user-session-server" }, "DemoRpc.reboot")).result.rebooted, true);
  const refused = await call({ appId: "local.me.Notes", trust: "local" }, "DemoRpc.reboot");
  assert.equal(refused.error.code, "PERMISSION_DENIED");
  assert.match(refused.error.message, /system-only/u);
  assert.equal((await call({ appId: "local.me.Notes", trust: "local" }, "DemoRpc.notify")).error.code, "PERMISSION_DENIED");
  await permissionGate.install({ appId: "local.me.Notes", trust: "local", permissions: ["notifications"] });
  assert.equal((await call({ appId: "local.me.Notes", trust: "local" }, "DemoRpc.notify")).result.shown, true);
  await permissionGate.revoke("local.me.Notes", "notifications");
  assert.equal((await call({ appId: "local.me.Notes", trust: "local" }, "DemoRpc.notify")).error.code, "PERMISSION_DENIED");
  await permissionGate.remove("local.me.Notes");
});

test("an installed app's call with too many values is refused before its schema looks at them; the person's own surfaces keep theirs", async () => {
  const registry = new ServiceRegistry(), context = new RequestContext();
  let looked = 0;
  class ListRpc extends BaseRpc { async take({ items }) { return { taken: items.length }; } }
  defineRpcMethod(ListRpc, "take", { permission: "clipboard.write", schema: (value) => { looked += 1; return Array.isArray(value?.items); } });
  registry.registerRpc(ListRpc);
  await registry.initialize({ getContextManager: () => context, getService: (n) => registry.getService(n) });
  const transport = new EventTransport({ logger: { error() {} } });
  const router = new RpcRouter({ registry, context, transport, appServer: null, limits: { maxAppCallValues: 50 }, logger: { error() {} } });
  const call = async (identity, items) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    await router.handle(transport.attach(ws, { userId: "unix:1000", session: {}, permissions: ["*"], ...identity }), requestEnvelope("1", "ListRpc.take", { items }));
    return ws.sent[0];
  };
  const app = { appId: "local.me.Lists", trust: "local" }, flat = Array(60).fill(1), nested = Array(6).fill(Array(10).fill(1));
  for (const items of [flat, nested]) assert.equal((await call(app, items)).error?.code, "PAYLOAD_TOO_LARGE");
  assert.equal(looked, 0);
  assert.notEqual((await call(app, [1])).error?.code, "PAYLOAD_TOO_LARGE");
  assert.equal(looked, 1);
  assert.equal((await call({ appId: "user-session-server" }, flat)).result?.taken, 60);
});

test("the login screen (greeter) cannot reach the AI-agent call bridge: system-only plus the voip.agent.use capability", async (t) => {
  const source = await readFile(new URL("../src/server/rpc/VoipRpc.js", import.meta.url), "utf8");
  for (const method of ["answerWithAgent", "agentDial", "attachAgent", "detachAgent"]) {
    const decorator = source.match(new RegExp(`@rpcMethod\\(\\{[^\\n]*?\\}\\)\\s*async ${method}\\(`, "u"))?.[0] || "";
    assert.match(decorator, /permission: "system-only"/u, method);
    assert.match(decorator, /capability: "voip.agent.use"/u, method);
  }
  const registry = new ServiceRegistry(), context = new RequestContext();
  class CallRpc extends BaseRpc { async attachAgent() { return { attached: true }; } }
  defineRpcMethod(CallRpc, "attachAgent", { permission: "system-only", capability: "voip.agent.use" });
  registry.registerRpc(CallRpc);
  await registry.initialize({ getContextManager: () => context, getService: (n) => registry.getService(n) });
  const transport = new EventTransport({ logger: { error() {} } });
  const router = new RpcRouter({ registry, context, transport, appServer: null, logger: { error() {} } });
  const call = async (identity) => {
    const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
    await router.handle(transport.attach(ws, { userId: "unix:953", session: {}, ...identity }), requestEnvelope("1", "CallRpc.attachAgent", {}));
    return ws.sent[0];
  };
  // The greeter's identity: a system id with its fixed list of methods, no "*".
  const greeter = await call({ appId: "os-core", permissions: ["AuthRpc.isLoggedIn", "WallpaperRpc.getWallpapers"] });
  assert.equal(greeter.error?.code, "PERMISSION_DENIED");
  assert.equal((await call({ userId: "unix:1000", appId: "user-session-server", permissions: ["*"] })).result?.attached, true);
});

