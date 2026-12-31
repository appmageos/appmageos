import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { OsWalletApp } from "../src/client/components/OsWalletApp.js";
import { escapeHtml } from "@appmage/app-sdk";
import { walletComponent } from "./helpers/wallet-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { presentOwnedWindow } from "../../../../../scripts/test/wallet-live-contract.mjs";
import { agentSourceSync } from "../../../../../scripts/lib/agent-catalogue-sources.mjs";

test("manual qualification presents only its exact native Wallet incarnation", async () => {
  const window = { id: "native-fixture", nativeIncarnation: "native-generation", appId: "org.appmage.Wallet", windowInstanceId: "owned" };
  const calls = [];
  const rpc = async (method, input) => { if (method.endsWith("listWindows")) return [window, { ...window, windowInstanceId: "other", id: "other" }]; calls.push({ method, input }); };
  await presentOwnedWindow(rpc, "owned");
  assert.deepEqual(calls, ["unminimize", "activate"].map(action => ({ method: "DesktopWindowRpc.performAction", input: { id: window.id, expectedIncarnation: window.nativeIncarnation, action } })));
  for (const windows of [[], [window, window], [{ ...window, nativeIncarnation: null }], [{ ...window, appId: "org.appmage.Browser" }]]) {
    await assert.rejects(presentOwnedWindow(async method => { assert.equal(method, "DesktopWindowRpc.listWindows", "unsafe identity must never dispatch an action"); return windows; }, "owned"));
  }
});

const HOSTILE_IMG = '<img src=x onerror="globalThis.__pwned=1">';
const HOSTILE_ATTR = '" autofocus onfocus="globalThis.__pwned=2" x="';

/** A permissive node: records every innerHTML assignment and tolerates any DOM call the renderers make. */
function makeDom() {
  const html = [];
  const node = () => {
    const store = {};
    return new Proxy(function () {}, {
      get: (_target, key) => {
        if (key === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
        if (key === "style" || key === "dataset") return store[key] ??= {};
        if (key in store) return store[key];
        if (key === Symbol.toPrimitive) return () => "";
        return node();
      },
      set: (_target, key, value) => { store[key] = value; if (key === "innerHTML") html.push(String(value)); return true; },
      apply: () => node()
    });
  };
  return { node, html };
}

function build({ keyrings, secrets, locked = false, searchQuery = "" } = {}) {
  const dom = makeDom();
  const app = Object.create(OsWalletApp.prototype);
  const list = keyrings || [{ name: `Home ${HOSTILE_IMG}`, path: `/x/${HOSTILE_ATTR}.db`, isDefault: false, locked }];
  Object.assign(app, {
    keyrings: list, activeKeyring: list[0], secrets: secrets || [], filteredSecrets: secrets || [], searchQuery, revealedSecrets: new Set(), revealedValues: new Map(), keyringDir: "/k",
    showCreateDialog: false, showAddDialog: false, showSecretDialog: false, editingSecret: null,
    t: value => value, log: { warn() {}, error() {} }, el: () => dom.node(),
    sidebarEl: dom.node(), mainEl: dom.node(), modalContainer: dom.node(), gridEl: dom.node(),
    rpc: async () => ({ success: true })
  });
  return { app, dom };
}
const secretItem = (extra = {}) => ({ id: "s1", label: `Mail ${HOSTILE_IMG}`, secret: `pw${HOSTILE_IMG}`, attributes: { username: `u${HOSTILE_ATTR}`, url: `site${HOSTILE_IMG}` }, ...extra });

test("escapeHtml neutralizes markup, attribute breakouts, quotes and backticks, and tolerates non-strings", () => {
  assert.equal(escapeHtml(HOSTILE_IMG), "&lt;img src=x onerror=&quot;globalThis.__pwned=1&quot;&gt;");   // the shared client helper the Wallet uses
  assert.ok(!escapeHtml(HOSTILE_ATTR).includes('"'));
  assert.equal(escapeHtml("a&b'c"), "a&amp;b&#39;c");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(42), "42");
});

test("Regression: hostile database names, paths, labels, usernames, urls and revealed secrets never reach innerHTML as markup", () => {
  const { app, dom } = build({ secrets: [secretItem()], searchQuery: HOSTILE_ATTR });
  app.revealedSecrets.add("s1");
  app.revealedValues.set("s1", secretItem().secret);   // a value the person revealed with their login password
  app.renderSidebar();
  app.renderMain();
  app.renderSecretsGrid();
  app.editingSecret = JSON.parse(JSON.stringify(secretItem()));
  app.showSecretDialog = true;
  app.renderModals();
  const all = dom.html.join("\n");
  assert.ok(all.length > 0);
  assert.ok(!all.includes("<img"), "no raw image tag from stored text");
  assert.ok(!all.includes('onerror="'), "no raw event handler attribute");
  assert.ok(!all.includes('" autofocus'), "no attribute breakout");
  assert.ok(all.includes("&lt;img src=x"), "the text is shown, escaped");
});

test("Regression: the locked view also escapes the database name", () => {
  const { app, dom } = build({ locked: true });
  app.renderMain();
  const all = dom.html.join("\n");
  assert.ok(!all.includes("<img"), "no raw image tag from the database name");
  // The name is the title bar's title, which the shell sets as text (textContent), never markup.
  assert.deepEqual(app.titlebarSpec().title.text(), { name: app.activeKeyring.name });
});

test("the Wallet uses the shared Security.js helper and defines no private escape function", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsWalletApp.js", import.meta.url)), "utf8");
  assert.match(source, /import \{[^}]*escapeHtml[^}]*\} from "@appmage\/app-sdk"/u);
  assert.ok(!/function escapeHtml/u.test(source));
});

test("static: every data interpolation in the Wallet templates goes through escapeHtml", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsWalletApp.js", import.meta.url)), "utf8");
  const dataExpression = /\$\{([^}]*(?:kr\.|item\.(?:label|secret)|activeKeyring\.|editingSecret\.|searchQuery|\busername\b|\burl\b)[^}]*)\}/gu;
  const offenders = [...source.matchAll(dataExpression)].map(match => match[1].trim()).filter(expression => !expression.startsWith("escapeHtml(") && !/^this\.t\("[^"]*"\)$/u.test(expression) && !/^isRevealed \? escapeHtml\(/u.test(expression) && !/isEdit|!kr\.isDefault|kr\.locked|activeKeyring\.locked/u.test(expression) && !/^(?:username|url) \? `/u.test(expression));   // presence checks only choose whether a block renders
  assert.deepEqual(offenders, [], "unescaped interpolations of stored text");
});

// ---- contract tests: a fake keyring service behind the same RPC names, with the REAL window methods ----------------------------------------------------
const SECRET_VALUE = "SECRET-VALUE-XYZ-123";
const PASSPHRASE = "PASSPHRASE-DO-NOT-LEAK";
const code = expected => error => error.code === expected;
const anyOf = (...expected) => error => expected.includes(error.code);

function contractFixture({ rpcOverrides = {} } = {}) {
  const dom = makeDom();
  const databases = [
    { name: "Personal", path: "/k/personal.db", isDefault: true, locked: false },
    { name: "Work", path: "/k/work.db", isDefault: false, locked: true }
  ];
  const secrets = { "/k/personal.db": [
    { id: "c1", label: "Mail", secret: SECRET_VALUE, attributes: { username: "ada", url: "mail.example" } },
    { id: "c2", label: "Bank", secret: `${SECRET_VALUE}-2`, attributes: {} }
  ], "/k/work.db": [{ id: "w1", label: "VPN", secret: "w", attributes: {} }] };
  const calls = [];
  const app = walletComponent();
  Object.assign(app, {
    destroyed: false, keyrings: [], activeKeyring: null, secrets: [], filteredSecrets: [], searchQuery: "", revealedSecrets: new Set(), keyringDir: "/k",
    showCreateDialog: false, showAddDialog: false, showSecretDialog: false, editingSecret: null,
    t: value => value, log: { warn() {}, error() {} }, el: () => dom.node(), sidebarEl: dom.node(), mainEl: dom.node(), modalContainer: dom.node(), gridEl: dom.node(),
    async alertDialog(message) { app.alerts.push(message); }, alerts: [],
    rpc: async (method, params = {}) => {
      calls.push([method, params]);
      if (rpcOverrides[method]) return rpcOverrides[method](params);
      switch (method) {
        case "KeyringRpc.getDatabases": return databases.map(item => ({ ...item }));
        case "KeyringRpc.getSecrets": { const db = databases.find(item => item.path === params.path); if (db?.locked) return { success: false }; return { success: true, items: (secrets[params.path] || []).map(item => ({ ...item, attributes: { ...item.attributes } })) }; }
        case "KeyringRpc.revealSecret": { if (params.grant !== "person-grant") return { ok: false, code: "REAUTH_REQUIRED" }; const item = (secrets[params.path] || []).find(entry => entry.id === params.itemId); return item ? { ok: true, secret: item.secret } : { ok: false, code: "NOT_FOUND" }; }
        case "KeyringRpc.reportSecretOnScreen": return { success: true };
        case "KeyringRpc.endRevealGrant": return { ok: true };
        case "KeyringRpc.lockDatabase": databases.find(item => item.path === params.path).locked = true; return { success: true };
        case "KeyringRpc.deleteSecret": secrets[params.path] = secrets[params.path].filter(item => item.id !== params.itemId); return { success: true };
        case "KeyringRpc.removeDatabase": databases.splice(databases.findIndex(item => item.path === params.path), 1); return { success: true };
        case "KeyringRpc.addDatabase": if (params.path.endsWith("bad.db")) return { success: false, error: "Not a keyring" }; databases.push({ name: params.name, path: params.path, isDefault: false, locked: true }); return { success: true };
        default: throw new Error(`unexpected RPC ${method}`);
      }
    }
  });
  app.model.isLive = () => app.liveFlag !== false;
  app.initializeCapabilities();app.markCapabilitiesReady();
  return { app, commands: app.applicationContract, model: app.model, calls, databases, secrets, dom, load: async () => { app.sidebarEl = dom.node(); await app.loadDatabases(); } };
}
const run = (fixture, id, input = {}) => fixture.commands.execute(id, input);
const read = (fixture, id, input = {}) => fixture.commands.read(id, input).value;

test("Wallet generated schemas match all actual component command/state fields",()=>{
  const {commands}=contractFixture();
  const generated=agentSourceSync("apps");
  const app=generated.apps.find(item=>item.id==="org.appmage.Wallet");
  assert.equal(app.package.name,"wallet");
  for(const kind of ["commands","states"]) for(const live of commands.describe()[kind]) {
    const baked=app[kind].find(item=>item.id===live.id);
    assert.equal(baked?.schemaCoverage,"source-derived",live.id);
    assert.deepEqual(baked.inputSchema,JSON.parse(JSON.stringify(live.inputSchema)),live.id);
  }
});

test("actual Wallet component teardown disposes reader subscriptions and retained callables",async()=>{
  const {app}=contractFixture();
  await app.loadDatabases();
  assert.equal(app.model.listeners.size,3);
  app.destroy();
  assert.equal(app.model.listeners.size,0);
  assert.equal(app.model.alive,false);
  assert.throws(()=>app.setSearch({query:"mail"}),code("CONTRACT_CLOSED"));
});

test("contract is strict and bounded, and no schema, state or description can carry a passphrase or credential secret", async () => {
  const fixture = contractFixture(); await fixture.load();
  const description = fixture.commands.describe();
  assert.deepEqual(description.commands.map(item => item.id).sort(), ["wallet.credential.compose.request", "wallet.credential.copy.request", "wallet.credential.delete", "wallet.credential.open-url.request", "wallet.credential.reveal.request", "wallet.database.add", "wallet.database.create.request", "wallet.database.lock", "wallet.database.remove", "wallet.database.select", "wallet.database.unlock.request", "wallet.import.request", "wallet.search.set"]);
  assert.deepEqual(description.states.map(item => item.id).sort(), ["wallet.credentials", "wallet.request", "wallet.state"]);
  for (const item of [...description.commands, ...description.states]) { assert.equal(item.inputSchema.additionalProperties, false, item.id); assert.ok(item.description.length > 20, item.id); assert.ok(!/passphrase|password|secret(?!s)/iu.test(JSON.stringify(Object.keys(item.inputSchema.properties || {}))), `${item.id} has no secret-bearing input`); }
});

test("production registration on the real controller: one connection, duplicate rejected, release on disconnect and destroy", async () => {
  const fixture = contractFixture(); await fixture.load();
  const controller = Object.create(UiController.prototype); controller.commands = new Map(); controller.controls = new Map();
  const disconnect = fixture.commands.connectUi(controller);
  const ids = fixture.commands.describe().commands.map(item => item.id);
  for (const id of [...ids, "app.state.read", "app.events.read"]) assert.ok(controller.commands.has(id), id);
  assert.throws(() => fixture.commands.connectUi(controller), /Duplicate agent command id/u);
  disconnect();
  assert.equal(controller.commands.size, 0);
  fixture.commands.connectUi(controller); fixture.commands.destroy();
  assert.equal(controller.commands.size, 0);
});

test("select, search, lock follow the rules and are verified by the owning service and the rendered state", async () => {
  const fixture = contractFixture(); await fixture.load();
  assert.equal(read(fixture, "wallet.state").active.path, "/k/personal.db");
  const locked = await run(fixture, "wallet.database.select", { path: "/k/work.db" });
  assert.equal(locked.verification.passed, true);
  assert.equal(locked.result.locked, true);
  assert.equal(read(fixture, "wallet.state").credentials, null, "a locked database shows no credential counts");
  assert.throws(() => fixture.commands.read("wallet.credentials", {}), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.search.set", { query: "x" }), code("CONTROL_NOT_ACTIONABLE"), "searching a locked database");
  await assert.rejects(run(fixture, "wallet.database.lock", { path: "/k/work.db" }), code("CONTROL_NOT_ACTIONABLE"), "already locked");
  await assert.rejects(run(fixture, "wallet.database.select", { path: "/k/ghost.db" }), code("TARGET_NOT_FOUND"));
  await run(fixture, "wallet.database.select", { path: "/k/personal.db" });
  const state = read(fixture, "wallet.state");
  assert.deepEqual(state.credentials, { total: 2, matching: 2 });
  const search = await run(fixture, "wallet.search.set", { query: "ban" });
  assert.equal(search.verification.passed, true);
  assert.equal(search.result.matching, 1);
  const lock = await run(fixture, "wallet.database.lock", {});
  assert.equal(lock.verification.passed, true);
  assert.equal(read(fixture, "wallet.state").active.locked, true);
});

test("credential rows list ids and labels only, bounded and paged; deleting needs confirm, a real id, and is verified by re-querying the service", async () => {
  const fixture = contractFixture(); await fixture.load();
  const rows = read(fixture, "wallet.credentials", { limit: 1 });
  assert.equal(rows.total, 2);
  assert.equal(rows.truncated, true);
  assert.deepEqual(Object.keys(rows.rows[0]).sort(), ["hasUrl", "hasUsername", "id", "label"]);
  assert.equal(read(fixture, "wallet.credentials", { query: "mai" }).rows[0].id, "c1");
  await assert.rejects(run(fixture, "wallet.credential.delete", { id: "c2" }), code("INVALID_COMMAND_INPUT"));
  await assert.rejects(run(fixture, "wallet.credential.delete", { id: "c2", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.credential.delete", { id: "ghost", confirm: true }), code("TARGET_NOT_FOUND"));
  assert.ok(!fixture.calls.some(([method]) => method === "KeyringRpc.deleteSecret"), "nothing reached the service");
  const done = await run(fixture, "wallet.credential.delete", { id: "c2", confirm: true });
  assert.equal(done.verification.passed, true);
  assert.deepEqual(fixture.secrets["/k/personal.db"].map(item => item.id), ["c1"]);
  const silent = contractFixture({ rpcOverrides: { "KeyringRpc.deleteSecret": async () => ({ success: true }) } }); await silent.load();
  await assert.rejects(run(silent, "wallet.credential.delete", { id: "c1", confirm: true }), code("VERIFICATION_FAILED"), "a delete the service did not perform is not reported as done");
});

test("database references: add and remove need confirm, the default cannot be removed, the service decides validity, verification re-reads the list", async () => {
  const fixture = contractFixture(); await fixture.load();
  await assert.rejects(run(fixture, "wallet.database.remove", { path: "/k/personal.db", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "default keyring");
  await assert.rejects(run(fixture, "wallet.database.remove", { path: "/k/work.db", confirm: false }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.database.add", { name: "X", path: "/k/work.db", confirm: true }), code("CONTROL_NOT_ACTIONABLE"), "already registered");
  await assert.rejects(run(fixture, "wallet.database.add", { name: "X", path: "/k/bad.db", confirm: true }), /The keyring could not be added/u);
  await assert.rejects(run(fixture, "wallet.database.add", { name: " ", path: "/k/new.db", confirm: true }), code("INVALID_COMMAND_INPUT"));
  assert.equal((await run(fixture, "wallet.database.add", { name: "New", path: "/k/new.db", confirm: true })).verification.passed, true);
  assert.equal((await run(fixture, "wallet.database.remove", { path: "/k/new.db", confirm: true })).verification.passed, true);
  assert.equal(fixture.databases.some(item => item.path === "/k/new.db"), false);
});

test("no state, list, result or error ever contains a credential secret or a passphrase", async () => {
  const fixture = contractFixture(); await fixture.load();
  const seen = [JSON.stringify(read(fixture, "wallet.state")), JSON.stringify(read(fixture, "wallet.credentials", {}))];
  seen.push(JSON.stringify((await run(fixture, "wallet.search.set", { query: "mail" })).result));
  seen.push(JSON.stringify((await run(fixture, "wallet.database.lock", {})).result));
  try { await run(fixture, "wallet.search.set", { query: "mail" }); } catch (error) { seen.push(error.message); }
  seen.push(JSON.stringify(fixture.commands.describe()));
  for (const text of seen) { assert.ok(!text.includes(SECRET_VALUE) && !text.includes(PASSPHRASE) && !text.includes("ada") && !text.includes("mail.example"), "no username, url, secret or passphrase"); }
});

test("lifecycle: a closed or replaced window is stale and subscriptions are released", async () => {
  const fixture = contractFixture(); await fixture.load();
  fixture.app.liveFlag = false;
  await assert.rejects(run(fixture, "wallet.database.select", { path: "/k/work.db" }), anyOf("STALE_TARGET", "CONTROL_NOT_ACTIONABLE"));
  assert.equal(read(fixture, "wallet.state").ready, false);
  const live = contractFixture(); await live.load();
  const base = live.commands.sequence;
  await run(live, "wallet.database.select", { path: "/k/work.db" });
  assert.ok(live.commands.sequence > base);
  live.commands.destroy();
  assert.equal(live.model.listeners.size, 0);
});

test("human controls run the shared executor: no handler calls a deleting or locking RPC directly, the secret and passphrase flows stay human-only, and failures reach the user", async () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsWalletApp.js", import.meta.url)), "utf8");
  assert.ok(!source.includes("attachApplicationContract("), "common lifecycle discovers component fields");
  assert.ok(source.includes("readWalletState = state(") && source.includes("requestUnlock = command("));
  assert.ok(!source.includes("registerCommand(") && !/this\.applicationContract\s*=/u.test(source));
  for (const method of ["lockDatabase", "deleteSecret", "removeDatabase", "addDatabase"]) assert.ok(!source.includes(`rpc("KeyringRpc.${method}"`), `${method} is reached only through its command`);
  for (const id of ["wallet.database.select", "wallet.database.lock", "wallet.search.set", "wallet.credential.delete", "wallet.database.remove", "wallet.database.add"]) assert.ok(source.includes(`"${id}"`), `${id} is used by the window`);
  for (const method of ["unlockDatabase", "createDatabase", "saveSecret"]) assert.ok(source.includes(`rpc("KeyringRpc.${method}"`), `${method} stays a direct human-only flow`);
  const fixture = contractFixture(); await fixture.load();
  assert.equal(await OsWalletApp.prototype.runCommand.call(fixture.app, "wallet.credential.delete", { id: "ghost", confirm: true }), null);
  assert.match(fixture.app.alerts.at(-1), /No credential/u, "the failure is shown to the user");
});

test("human queue: actions that arrive while a command holds the contract for more than 3 s wait their turn instead of being dropped", async () => {
  const fixture = contractFixture({ rpcOverrides: { "KeyringRpc.lockDatabase": async () => { await new Promise(resolve => setTimeout(resolve, 5500)); return { success: true }; } } }); await fixture.load();
  const { app } = fixture;
  const order = [];
  const execute = fixture.commands.execute.bind(fixture.commands);
  fixture.commands.execute = (id, input) => { order.push(id); return execute(id, input); };
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const slow = OsWalletApp.prototype.runCommand.call(app, "wallet.database.lock", { path: "/k/personal.db" });
    await flush();
    const select = OsWalletApp.prototype.runCommand.call(app, "wallet.database.select", { path: "/k/work.db" });
    for (let elapsed = 0; elapsed < 5000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    assert.deepEqual([...new Set(order)], ["wallet.database.lock"], "nothing else ran while the slow command held the contract, and nothing was dropped yet");
    for (let elapsed = 0; elapsed < 12000; elapsed += 250) { mock.timers.tick(250); await flush(); }
    await Promise.all([slow, select]);
    assert.deepEqual([...new Set(order)], ["wallet.database.lock", "wallet.database.select"]);
    assert.equal(app.activeKeyring.path, "/k/work.db");
  } finally { mock.timers.reset(); }
});

test("Regression: a search with no match, then clearing it, shows the credential cards again (the empty state must not detach the grid)", () => {
  const { app } = build({ secrets: [secretItem({ label: "Mail" })] });
  const parent = { detached: false, set innerHTML(value) { this.detached = true; this._html = value; }, get innerHTML() { return this._html || ""; } };
  const grid = { parentNode: parent, children: [], html: "", appendChild(child) { this.children.push(child); }, set innerHTML(value) { this.html = value; if (value === "") this.children = []; }, get innerHTML() { return this.html; } };
  app.gridEl = grid;
  app.el = () => ({ classList: { add() {} }, set innerHTML(_) {}, querySelector: () => ({ addEventListener() {}, classList: { add() {}, remove() {} } }), querySelectorAll: () => [], addEventListener() {}, appendChild() {}, style: {} });
  app.filteredSecrets = [];
  app.renderSecretsGrid();
  assert.equal(parent.detached, false, "the empty state replaced the grid's parent markup, orphaning the grid element");
  assert.match(grid.html, /No credentials found/u, "the empty state is shown inside the grid");
  app.filteredSecrets = app.secrets;
  app.renderSecretsGrid();
  assert.equal(grid.children.length, 1, "clearing the search must render the matching card into the same live grid");
  assert.ok(!/No credentials found/u.test(grid.html));
});


/** Wires prompt rendering so the tests control what the window "shows" (the permissive DOM proxy would answer yes to everything). */
function withPrompts(fixture) {
  const { app } = fixture;
  fixture.databasesAdded = [];
  app.renderModals = () => {};
  const wrap = (node, query) => new Proxy(node, { get: (target, key) => (key === "querySelector" ? query : target[key]) });
  app.modalContainer = wrap(app.modalContainer, selector => ((selector === ".osa-wallet-approval" && app.approvalPrompt) || (selector === ".db-passphrase" && app.showCreateDialog) || (selector === ".sec-secret" && app.showSecretDialog && app.editingSecret) ? {} : null));
  app.mainEl = wrap(app.mainEl, selector => (selector === ".unlock-passphrase" && app.activeKeyring?.locked ? {} : null));
  return fixture;
}
const requestOf = fixture => read(fixture, "wallet.request").request;
const settle = fixture => fixture.model.settled();
const noLeak = (value, label) => { const textValue = JSON.stringify(value); assert.ok(!textValue.includes(SECRET_VALUE), label); assert.ok(!/passphrase-typed-by-human/u.test(textValue), label); };

test("human-approval unlock: the agent only opens the prompt (path only, no passphrase), completion is confirmed by the service, and wrong attempts keep waiting", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  const description = fixture.commands.describe().commands.find(item => item.id === "wallet.database.unlock.request");
  assert.deepEqual(Object.keys(description.inputSchema.properties), ["path"], "no field can carry a passphrase");
  await assert.rejects(run(fixture, "wallet.database.unlock.request", { path: "/k/personal.db" }), code("CONTROL_NOT_ACTIONABLE"), "already unlocked");
  await assert.rejects(run(fixture, "wallet.database.unlock.request", { path: "/k/ghost.db" }), code("TARGET_NOT_FOUND"));
  await assert.rejects(run(fixture, "wallet.database.unlock.request", { path: "/k/work.db", passphrase: "x" }), code("INVALID_COMMAND_INPUT"));
  assert.equal(requestOf(fixture), null);
  const opened = await run(fixture, "wallet.database.unlock.request", { path: "/k/work.db" });
  assert.equal(opened.verification.passed, true, "the prompt is rendered");
  assert.equal(opened.result.status, "awaiting-human");
  assert.equal(requestOf(fixture).promptOpen, true);
  assert.equal(requestOf(fixture).status, "awaiting-human", "opening the prompt is not completion");
  fixture.app.model.noteAttempt("unlock", "Incorrect passphrase");
  assert.equal(requestOf(fixture).attempts, 1);
  assert.equal(requestOf(fixture).status, "awaiting-human", "a wrong passphrase keeps waiting");
  fixture.databases.find(item => item.path === "/k/work.db").locked = false;   // the human typed it and the service unlocked
  fixture.app.model.finishRequest("unlock", "completed"); await settle(fixture);
  const done = requestOf(fixture);
  assert.equal(done.status, "completed"); assert.equal(done.confirmed, true);
  noLeak(done, "request state");
});

test("human-approval unlock: a window that claims success while the service still has the keyring locked is reported failed", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  await run(fixture, "wallet.database.unlock.request", { path: "/k/work.db" });
  fixture.app.model.finishRequest("unlock", "completed"); await settle(fixture);
  const result = requestOf(fixture);
  assert.equal(result.status, "failed"); assert.equal(result.confirmed, false);
});

test("human-approval create: name and path are prefilled, a registered path is refused, cancel and failure are reported, success needs the service to list it unlocked", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  const description = fixture.commands.describe().commands.find(item => item.id === "wallet.database.create.request");
  assert.deepEqual(Object.keys(description.inputSchema.properties).sort(), ["name", "path"]);
  await assert.rejects(run(fixture, "wallet.database.create.request", { name: "Dup", path: "/k/work.db" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.database.create.request", { name: "Bad\u0001", path: "/k/x.db" }), code("INVALID_COMMAND_INPUT"));
  const opened = await run(fixture, "wallet.database.create.request", { name: "Fresh", path: "/k/fresh.db" });
  assert.equal(opened.verification.passed, true);
  assert.deepEqual(fixture.app.createPrefill, { name: "Fresh", path: "/k/fresh.db" });
  await assert.rejects(run(fixture, "wallet.database.create.request", { name: "Second", path: "/k/second.db" }), code("CONTROL_NOT_ACTIONABLE"), "only one prompt waits at a time");
  fixture.app.showCreateDialog = false;
  fixture.app.model.finishRequest("create", "cancelled", "The user cancelled the dialog");
  assert.equal(requestOf(fixture).status, "cancelled");
  await run(fixture, "wallet.database.create.request", { name: "Fresh", path: "/k/fresh.db" });
  fixture.app.showCreateDialog = false;
  fixture.app.model.finishRequest("create", "completed"); await settle(fixture);   // the window claims success, the service never created it
  assert.equal(requestOf(fixture).status, "failed");
  await run(fixture, "wallet.database.create.request", { name: "Fresh", path: "/k/fresh.db" });
  fixture.app.showCreateDialog = false;
  fixture.databases.push({ name: "Fresh", path: "/k/fresh.db", isDefault: false, locked: false });
  fixture.app.model.finishRequest("create", "completed"); await settle(fixture);
  assert.equal(requestOf(fixture).status, "completed"); assert.equal(requestOf(fixture).confirmed, true);
});

test("human-approval compose: add and edit prefill only non-secret fields, no secret reaches any result or state, completion needs the stored secret", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  const description = fixture.commands.describe().commands.find(item => item.id === "wallet.credential.compose.request");
  assert.deepEqual(Object.keys(description.inputSchema.properties).sort(), ["generate", "id", "label", "url", "username"]);
  const edit = await run(fixture, "wallet.credential.compose.request", { id: "c1", label: "Mail 2" });
  noLeak(edit, "edit result"); noLeak(read(fixture, "wallet.state"), "state");
  assert.equal(fixture.app.editingSecret.label, "Mail 2");
  assert.equal(fixture.app.editingSecret.attributes.username, "ada", "untouched fields keep their value");
  fixture.app.showSecretDialog = false; fixture.app.editingSecret = null;
  fixture.app.model.finishRequest("compose", "cancelled", "The user cancelled the dialog");
  await assert.rejects(run(fixture, "wallet.credential.compose.request", { id: "ghost" }), code("TARGET_NOT_FOUND"));
  await run(fixture, "wallet.database.select", { path: "/k/work.db" });
  await assert.rejects(run(fixture, "wallet.credential.compose.request", { label: "X" }), code("CONTROL_NOT_ACTIONABLE"), "a locked keyring needs the human first");
  await run(fixture, "wallet.database.select", { path: "/k/personal.db" });
  const added = await run(fixture, "wallet.credential.compose.request", { label: "Newsite", username: "me", url: "new.example" });
  assert.equal(added.result.itemId, null);
  fixture.app.showSecretDialog = false; fixture.app.editingSecret = null;
  fixture.app.model.finishRequest("compose", "completed"); await settle(fixture);   // claimed but never saved
  assert.equal(requestOf(fixture).status, "failed");
  await run(fixture, "wallet.credential.compose.request", { label: "Newsite", username: "me" });
  fixture.app.showSecretDialog = false; fixture.app.editingSecret = null;
  fixture.secrets["/k/personal.db"].push({ id: "n1", label: "Newsite", secret: "typed-by-human", attributes: {} });
  fixture.app.model.finishRequest("compose", "completed"); await settle(fixture);
  const done = requestOf(fixture);
  assert.equal(done.status, "completed"); assert.equal(done.confirmed, true);
  assert.ok(!JSON.stringify(done).includes("typed-by-human"), "the secret never appears in the request state");
});

test("human-approval timeout: an unanswered prompt is closed and reported timed-out, then a new request is allowed", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const fixture = withPrompts(contractFixture()); await fixture.load();
    let dismissed = 0;
    fixture.app.dismissHumanPrompt = () => { dismissed += 1; fixture.app.showCreateDialog = false; };
    await run(fixture, "wallet.database.create.request", { name: "Slow", path: "/k/slow.db" });
    mock.timers.tick(119_000);
    assert.equal(requestOf(fixture).status, "awaiting-human");
    mock.timers.tick(2_000);
    const late = requestOf(fixture);
    assert.equal(late.status, "timed-out");
    assert.equal(dismissed, 1);
    const next = await run(fixture, "wallet.database.create.request", { name: "Next", path: "/k/next.db" });
    assert.equal(next.result.status, "awaiting-human");
  } finally { mock.timers.reset(); }
});

test("human-approval requests are refused while another Wallet dialog is open, and a closed window is stale", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  fixture.app.showAddDialog = true;
  await assert.rejects(run(fixture, "wallet.database.create.request", { name: "A", path: "/k/a.db" }), code("CONTROL_NOT_ACTIONABLE"));
  fixture.app.showAddDialog = false;
  fixture.app.liveFlag = false;
  await assert.rejects(run(fixture, "wallet.database.unlock.request", { path: "/k/work.db" }), /Unavailable/u, "a closed window cannot open a prompt");
});


test("approval requests (reveal, copy, open page): the user allows or denies in the window, the secret never reaches the agent, and completion is reported only after the action ran", async () => {
  const fixture = withPrompts(contractFixture()); await fixture.load();
  const { app } = fixture;
  for (const id of ["wallet.credential.reveal.request", "wallet.credential.copy.request", "wallet.credential.open-url.request"]) {
    const schema = fixture.commands.describe().commands.find(item => item.id === id).inputSchema;
    assert.ok(Object.keys(schema.properties).every(key => ["id", "field"].includes(key)), `${id}: only an id (and a field name) is accepted`);
  }
  app.renderSecretsGrid = () => {};
  app.revealGrant = { grant: "person-grant", expiresAt: Date.now() + 60_000 };   // the person already confirmed with their login password (wallet-reauth.test.js covers the prompt)
  // reveal: opening the prompt is not completion; allowing it shows the password on screen only
  const opened = await run(fixture, "wallet.credential.reveal.request", { id: "c1" });
  noLeak(opened, "reveal result");
  assert.equal(opened.verification.passed, true);
  assert.equal(requestOf(fixture).status, "awaiting-human");
  assert.equal(app.revealedSecrets.has("c1"), false, "nothing is revealed before the user allows it");
  app.approveRequestedAction(true); await settle(fixture); await new Promise(resolve => setImmediate(resolve)); await settle(fixture);
  assert.equal(requestOf(fixture).status, "completed"); assert.equal(requestOf(fixture).confirmed, true);
  assert.equal(app.revealedSecrets.has("c1"), true);
  noLeak(requestOf(fixture), "reveal state");
  // deny: no action, reported cancelled
  app.revealedSecrets.clear();
  await run(fixture, "wallet.credential.reveal.request", { id: "c2" });
  app.approveRequestedAction(false);
  assert.equal(requestOf(fixture).status, "cancelled");
  assert.equal(app.revealedSecrets.has("c2"), false);
  // copy: field validation, the clipboard write is reported failed when the browser refuses it
  await assert.rejects(run(fixture, "wallet.credential.copy.request", { id: "c2", field: "username" }), code("CONTROL_NOT_ACTIONABLE"), "c2 has no username");
  await assert.rejects(run(fixture, "wallet.credential.copy.request", { id: "c1", field: "password" }), code("INVALID_COMMAND_INPUT"));
  const written = [];
  app.copyCredentialField = async (item, field) => { written.push([item.id, field]); };
  await run(fixture, "wallet.credential.copy.request", { id: "c1", field: "username" });
  app.approveRequestedAction(true); await new Promise(resolve => setImmediate(resolve)); await settle(fixture); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(written, [["c1", "username"]]);
  assert.equal(requestOf(fixture).status, "completed");
  app.copyCredentialField = async () => { throw new Error("Clipboard permission denied"); };
  await run(fixture, "wallet.credential.copy.request", { id: "c1" });
  app.approveRequestedAction(true); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
  assert.equal(requestOf(fixture).status, "failed");
  assert.match(requestOf(fixture).message, /Clipboard permission denied/u);
  // open page: only http(s) addresses
  fixture.secrets["/k/personal.db"].push({ id: "c3", label: "Odd", secret: "x", attributes: { url: "javascript:alert(1)" } }, { id: "c4", label: "Files", secret: "x", attributes: { url: "ftp://host/x" } });
  await fixture.app.loadActiveSecrets();
  await assert.rejects(run(fixture, "wallet.credential.open-url.request", { id: "c3" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.credential.open-url.request", { id: "c4" }), code("CONTROL_NOT_ACTIONABLE"));
  await assert.rejects(run(fixture, "wallet.credential.open-url.request", { id: "c2" }), code("CONTROL_NOT_ACTIONABLE"), "no address");
  const opened2 = [];
  const originalWindow = globalThis.window;
  globalThis.window = { open: (href, target) => { opened2.push([href, target]); } };
  try {
    await run(fixture, "wallet.credential.open-url.request", { id: "c1" });
    assert.deepEqual(opened2, [], "nothing opens before the user allows it");
    app.approveRequestedAction(true); await new Promise(resolve => setImmediate(resolve)); await settle(fixture); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened2, [["https://mail.example/", "_blank"]]);
    assert.equal(requestOf(fixture).status, "completed");
    assert.equal(app.openCredentialUrl({ attributes: { url: "javascript:alert(1)" } }), false);
    assert.equal(app.openCredentialUrl({ attributes: { url: "data:text/html,x" } }), false);
  } finally { globalThis.window = originalWindow; }
});

test("Regression: an approval prompt is bound to its original keyring; switching or locking while it is open fails without any action", async () => {
  for (const change of ["switch", "lock"]) {
    const fixture = withPrompts(contractFixture()); await fixture.load();
    const { app } = fixture;
    app.renderSecretsGrid = () => {};
    const acted = [];
    app.copyCredentialField = async (item, field) => { acted.push(["copy", item.id, field]); };
    const originalWindow = globalThis.window;
    globalThis.window = { open: href => { acted.push(["open", href]); } };
    try {
      for (const [command, input] of [["wallet.credential.reveal.request", { id: "c1" }], ["wallet.credential.copy.request", { id: "c1" }], ["wallet.credential.open-url.request", { id: "c1" }]]) {
        await run(fixture, command, input);
        assert.equal(app.approvalPrompt.path, "/k/personal.db", "the prompt records the keyring it was opened for");
        if (change === "switch") {
          // another keyring that happens to hold a credential with the same id
          fixture.secrets["/k/work.db"] = [{ id: "c1", label: "Other", secret: "other-secret", attributes: { url: "other.example", username: "o" } }];
          fixture.databases.find(item => item.path === "/k/work.db").locked = false;
          await fixture.app.loadDatabases();
          app.activeKeyring = fixture.app.keyrings.find(item => item.path === "/k/work.db");
          await app.loadActiveSecrets();
        } else {
          app.activeKeyring = { ...app.activeKeyring, locked: true };
        }
        app.approveRequestedAction(true);
        await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve));
        const outcome = requestOf(fixture);
        assert.equal(outcome.status, "failed", `${command} after ${change} must fail`);
        assert.match(outcome.message, /changed|locked/u);
        assert.deepEqual(acted, [], `${command} after ${change}: no action ran`);
        assert.equal(app.revealedSecrets.size, 0);
        // restore the original keyring for the next command
        fixture.databases.find(item => item.path === "/k/work.db").locked = true;
        await app.loadDatabases();
        app.activeKeyring = app.keyrings.find(item => item.path === "/k/personal.db");
        await app.loadActiveSecrets();
      }
    } finally { globalThis.window = originalWindow; }
  }
});

test("Assistant use history links to the thread without exposing its id in markup", async () => {
  const entry = { origin: "https://login.example", outcome: "filled", time: 1700000000000, threadId: "private-thread" };
  const item = secretItem({ assistantUses: [entry], attributes: { origin: entry.origin } });
  const { app, dom } = build({ secrets: [item] });
  const calls = [];
  app.rpc = async (...args) => { calls.push(args); };
  app.renderSecretsGrid();
  const html = dom.html.join("");
  assert.ok(html.includes("Used by the Assistant") && html.includes("Filled") && html.includes(entry.origin));
  assert.ok(!html.includes(entry.threadId));
  await app.openAssistantUse(item, 0, { isTrusted: false });
  assert.equal(calls.length, 0);
  await app.openAssistantUse(item, 0, { isTrusted: true });
  assert.deepEqual(calls, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent", threadId: entry.threadId }]]);
});
