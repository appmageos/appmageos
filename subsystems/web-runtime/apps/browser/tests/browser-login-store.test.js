import test from "node:test";
import assert from "node:assert/strict";
import { BrowserLoginStore } from "../src/server/BrowserLoginStore.js";

const origin = "https://login.example";
const work = "2809be2e-3c97-448a-90dc-11bf3b86c2dd";
function fixture() {
  const login = (id, username, extra) => ({
    id, secret: "synthetic-" + id, attributes: { kind: "browser-password", origin, username, ...extra }
  });
  const items = [login("a", "alice"), login("b", "bob"), login("c", "alice", { browserProfileId: work }),
    login("d", "alice", { origin: origin + ":8443" }), login("e", "alice", { kind: "other" })];
  const writes = [];
  const keyring = {
    async getDatabases() { return [{ path: "unrelated" }, { path: "fixture", isDefault: true }]; },
    async getSecrets({ path }) { assert.equal(path, "fixture"); return { success: true, items }; },
    async saveSecret({ item }) { writes.push(item); return { success: true }; },
    async deleteSecret({ itemId }) { writes.push(itemId); return { success: true }; }
  };
  return { store: new BrowserLoginStore(keyring), items, writes, keyring };
}
const scope = { profileId: "default", origin };

test("login lists return only matching metadata, preserving legacy Default and port isolation", async () => {
  const { store } = fixture();
  assert.deepEqual(await store.list(scope), { success: true, items: [
    { id: "a", username: "alice", origin }, { id: "b", username: "bob", origin }
  ] });
  assert.deepEqual((await store.list({ profileId: work })).items, [{ id: "c", username: "alice", origin }]);
  assert.deepEqual((await store.list({ profileId: "default" })).items.map(i => i.id), ["a", "b", "d"]);
});

test("submission comparison is scoped, read-only and returns only a decision", async () => {
  const { store, items, writes, keyring } = fixture();
  const submit = overrides => store.loginOffer({ ...scope, username: "alice", password: "synthetic-a", ...overrides });
  assert.deepEqual(await submit(), { success: true, action: "none" });
  assert.deepEqual(await submit({ password: "synthetic-a " }), { success: true, action: "update" });
  assert.deepEqual(await submit({ profileId: work }), { success: true, action: "update" });
  assert.deepEqual(await submit({ origin: origin + ":8443" }), { success: true, action: "update" });
  assert.deepEqual(await submit({ username: "new" }), { success: true, action: "save" });
  assert.equal((await submit({ password: "" })).success, false);
  items.push({ ...items[0], id: "duplicate" });
  assert.equal((await submit()).success, false);
  keyring.getDatabases = async () => [{ path: "fixture", isDefault: true, locked: true }];
  assert.deepEqual(await submit(), { success: false, error: "keyring-locked" });
  assert.deepEqual(writes, []);
});

test("writes select the account by profile, origin and username, never an arbitrary supplied id", async () => {
  const { store, writes } = fixture();
  const save = username => store.save({ ...scope, username, password: "synthetic", id: "e" });
  await save("bob");
  await save("carol");
  assert.equal(writes[0].id, "b");
  assert.equal(writes[1].id, undefined);
  assert.equal(writes[1].attributes.kind, "browser-password");
  for (const id of ["c","d","e"]) assert.equal((await store.remove({ ...scope, id })).success, false);
  assert.equal(writes.length, 2);
  await store.remove({ ...scope, id: "b" });
  assert.equal(writes[2], "b");
});

test("ambiguous, insecure, unavailable and locked stores fail without leaking diagnostics", async () => {
  const { store, items, keyring, writes } = fixture();
  for (const invalid of ["null", "http://login.example", origin + "/path", "https://name@login.example"]) {
    assert.equal((await store.list({ ...scope, origin: invalid })).success, false);
  }
  items.push({ ...items[0], id: "duplicate" });
  assert.equal((await store.save({ ...scope, username: "alice", password: "synthetic" })).success, false);
  keyring.getSecrets = async () => ({ success: false, error: "synthetic-sensitive" });
  assert.deepEqual(await store.list(scope), { success: false, error: "keyring-unavailable" });
  keyring.getDatabases = async () => { throw Error("synthetic-sensitive"); };
  assert.deepEqual(await store.remove({ ...scope, id: "a" }), { success: false, error: "keyring-unavailable" });
  assert.deepEqual(writes, []);
});

test("fill refuses agent actors, wrong window, mismatched account and late navigation", async () => {
  const { store, keyring } = fixture();
  const events = [];
  const socket = { id: "only", emit: (type, data) => events.push([type, data]) };
  const client = { windowInstanceId: "one", profileId: "default", activeTabId: "tab", tabs: [{id:"tab",url:origin+"/login"}] };
  const clients = new Map([[socket.id, client]]);
  const params = { ...scope, id: "b", username: "bob", windowInstanceId: "one", tabId: "tab", nonce: "synthetic-request" };
  for (const actor of ["assistant", "automation"]) {
    assert.equal((await store.fill(params, { actor, socket, clients, ownsWindow: async () => true })).success, false);
  }
  for (const change of [{windowInstanceId:"other"}, {tabId:"wrong"}, {profileId:work}, {username:"alice"}, {id:"a"}, {origin:origin+":8443"}]) {
    assert.equal((await store.fill({ ...params, ...change }, { socket, clients, ownsWindow: async () => true })).success, false);
  }
  assert.deepEqual(events, []);
  assert.equal((await store.fill(params, { socket, clients })).success, false);
  assert.equal((await store.fill(params, { socket, clients, ownsWindow: async () => false })).success, false);
  const reply = await store.fill(params, { socket, clients, ownsWindow: async () => true });
  assert.deepEqual(reply, { success: true });
  assert.equal(events.length, 1);
  assert.equal(events[0][1].nonce, params.nonce);
  const original = keyring.getSecrets;
  keyring.getSecrets = async args => { client.activeTabId = "other"; return original(args); };
  assert.equal((await store.fill(params, { socket, clients, ownsWindow: async () => true })).success, false);
  assert.equal(events.length, 1);
});

test("Assistant site-fill stays separate from human Browser actions", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = file => readFile(new URL(file, import.meta.url), "utf8");
  const rpc = await source("../src/server/rpc/OsBrowserRpc.js");
  for (const method of ["listLogins", "loginOffer", "saveLogin", "deleteLogin", "fillLogin"]) {
    const declaration = rpc.split("@rpcMethod(").find(part => part.includes("async " + method + "("));
    assert.match(declaration, /agent: false/);
    assert.match(declaration, /sensitive: true/);
  }
  const tools = await source("../../system-ui-server/src/server/ai/tools/AgentToolRegistry.js");
  assert.match(tools, /case "secret_fill":/);
  assert.doesNotMatch(tools, /OsBrowserRpc\.fillLogin|browser:chosen-login|BrowserLoginStore/);
});

test("a locked Wallet is silent until a person requests unlock, then checked again", async () => {
  const { store, keyring } = fixture();
  let locked = true, asked = 0;
  keyring.getDatabases = async () => [{ path: "fixture", isDefault: true, locked }];
  keyring.promptUnlock = async () => { asked++; locked = false; return true; };
  assert.deepEqual(await store.list(scope), { success: false, error: "keyring-locked" });
  assert.equal(asked, 0);
  assert.deepEqual(await store.unlock(), { success: true });
  assert.equal(asked, 1);
  assert.equal((await store.list(scope)).items.length, 2);
  await store.unlock();
  assert.equal(asked, 1);
});

test("session router blocks Assistant and automation before any Browser login RPC reads Wallet", async () => {
  const { ServiceRegistry } = await import("../../user-session-server/src/session/ServiceRegistry.js");
  const { RequestContext } = await import("../../user-session-server/src/session/RequestContext.js");
  const { RpcRouter } = await import("../../user-session-server/src/session/RpcRouter.js");
  const { EventTransport } = await import("../../user-session-server/src/session/EventTransport.js");
  const { default: Rpc } = await import("../src/server/rpc/OsBrowserRpc.js");
  const registry = new ServiceRegistry(), context = new RequestContext();
  // Bun uses standard decorators. Their metadata initializer runs at construction.
  new Rpc({}, {});
  registry.registerRpc(Rpc);
  await registry.initialize({ getContextManager: () => context, getService: () => assert.fail("No Wallet access") });
  const logger = { error() {} };
  const transport = new EventTransport({ logger });
  const router = new RpcRouter({ registry, context, transport, appServer: null, logger });
  const ws = { bufferedAmount: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); return text.length; }, close() {} };
  const state = transport.attach(ws, { userId: "unix:1000", appId: "user-session-server", session: {}, permissions: ["*"] });
  for (const actor of ["assistant", "automation"]) {
    for (const name of ["listLogins", "loginOffer", "saveLogin", "deleteLogin", "fillLogin", "unlockLogins"]) {
      await router.handle(state, { type: "request", id: actor + name, method: "OsBrowserRpc." + name, params: {}, context: { actor } });
      assert.equal(ws.sent.at(-1).error?.code, "NOT_FOR_AGENTS", name);
    }
  }
});

test("saving a new username adds a login and removal leaves the other accounts intact", async () => {
  const { store, keyring, items } = fixture();
  keyring.saveSecret = async ({ item }) => {
    if (item.id) items[items.findIndex(entry => entry.id === item.id)] = item;
    else items.push({ ...item, id: "new-account" });
    return { success: true };
  };
  keyring.deleteSecret = async ({ itemId }) => {
    items.splice(items.findIndex(item => item.id === itemId), 1);
    return { success: true };
  };
  const next = { ...scope, username: "carol", password: "synthetic-test" };
  assert.equal((await store.loginOffer(next)).action, "save");
  await store.save(next);
  assert.equal((await store.loginOffer(next)).action, "none");
  const changed = { ...next, password: "changed" };
  assert.equal((await store.loginOffer(changed)).action, "update");
  await store.save(changed);
  assert.deepEqual((await store.list(scope)).items.map(account => account.username), ["alice", "bob", "carol"]);
  await store.remove({ ...scope, id: "new-account" });
  assert.deepEqual((await store.list(scope)).items.map(account => account.username), ["alice", "bob"]);
});

test("password manager history contains only the selected site's safe activity fields", async () => {
  const { store, items } = fixture();
  const entry = { time: 123, origin, threadId: "thread-a", outcome: "filled" };
  items[0].assistantUses = [{ ...entry, secret: "omit" }, { ...entry, origin: origin + "/path" },
    { ...entry, time: Infinity }, { ...entry, outcome: "unexpected" }];
  const rows = (await store.list({ profileId: "default" })).items;
  assert.deepEqual(rows[0].assistantUses, [entry]);
  assert.ok(!JSON.stringify(rows).includes("omit"));
});

test("generated accounts share the picker and update in place without broadening origin or profile", async () => {
  const { store, items, writes } = fixture();
  const attributes = { type: "website login", site: "login.example", origin, username: "new", createdBy: "org.appmage.Agent" };
  items.push({ id: "generated", secret: "synthetic", attributes },
    { id: "unrelated", attributes: { ...attributes, createdBy: "other" } },
    { id: "empty", attributes: { ...attributes, username: "" } });
  assert.deepEqual((await store.list(scope)).items.slice(2), [{ id: "generated", username: "new", origin, createdByAssistant: true }]);
  assert.equal((await store.list({ ...scope, profileId: work })).items.length, 1);
  const events = [];
  const socket = { id: "one", emit: (_, event) => events.push(event) };
  const clients = new Map([["one", { windowInstanceId: "w", profileId: "default", activeTabId: "t",
    tabs: [{ id: "t", url: origin + "/signin" }] }]]);
  const fill = () => store.fill({ ...scope, id: "generated", username: "new", windowInstanceId: "w",
    tabId: "t", nonce: "test" }, { socket, clients, ownsWindow: async () => true });
  assert.deepEqual(await fill(), { success: true });
  assert.equal(events[0].password, "synthetic");
  const params = { ...scope, username: "new", password: "changed" };
  assert.equal((await store.loginOffer(params)).action, "update");
  assert.equal((await store.save(params)).success, true);
  assert.equal(writes[0].id, "generated");
  assert.deepEqual(writes[0].attributes, attributes);
  items.push({ ...items[0], id: "dup", attributes: { ...items[0].attributes, username: "new" } });
  assert.equal((await store.save(params)).success, false);
  assert.equal((await fill()).success, false);
  assert.equal(events.length, 1);
  assert.equal((await store.remove({ ...scope, id: "generated" })).success, true);
  assert.equal(writes[1], "generated");
});
