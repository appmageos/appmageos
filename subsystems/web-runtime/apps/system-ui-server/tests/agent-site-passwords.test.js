// The Assistant signs the person up on websites without ever seeing a password. It
// generates one into the keyring bound to the site (secret_generate site:), fills it into that
// site's password field by name (secret_fill: approved every time, nowhere else), and shows it to
// the person in Wallet (secret_show) where neither it nor the UI automation can read it.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { AgentSecrets } from "../src/server/ai/secrets/AgentSecrets.js";
import { siteOf, sameSite } from "../src/server/ai/secrets/SiteMatch.js";
import { fillPasswordSource } from "../src/server/ai/secrets/PasswordFill.js";
import { captureTyped, maskTyped, typedValue, _resetTyped } from "../src/server/ai/secrets/TypedSecrets.js";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";
import { capturesScreen, isAssistantSelfService, touchesSecretStore } from "../src/server/ai/tools/AgentToolRegistry.js";
import { BUILT_IN_PROFILES, normalizeProfile } from "../src/server/ai/permissions/PermissionProfiles.js";

const log = { info() {}, warn() {}, error() {}, debug() {} };
const DEFAULT = normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default"));
const DB = "/k/default.db";
const SAVED = "Zq8!long-saved-password-value";

function fakeKeyring() {
  const items = [
    { id: "1", label: "Example account", secret: SAVED, created: Date.UTC(2026, 11, 6), attributes: { type: "website login", site: "example.com", origin: "https://signup.example.com", username: "asha@example.org" } },
    { id: "2", label: "Old note", secret: "not-a-site-password", attributes: {} },
  ];
  return {
    items, onScreen: false, reveal: null, unlockedDatabases: new Map([[DB, { items }]]),
    async getDatabases() { return [{ name: "Login", path: DB, isDefault: true, locked: false }]; },
    async getSecrets() { return { success: true, items }; },
    async listCredentials() { return { success: true, items: items.map(({ secret, ...meta }) => meta) }; },
    async saveSecret({ item }) { items.push({ id: String(items.length + 1), created: Date.now(), ...item }); return { success: true }; },
    async promptUnlock() { return false; },
    secretOnScreen() { return this.onScreen; },
    requestReveal(request) { this.reveal = request; return { success: true }; },
  };
}

/** A tab of the Browser: the real fill script runs against a small fake DOM. */
function fakeBrowser(url, fields) {
  class Input {
    constructor(attrs, label) { this.tagName = "INPUT"; this.attrs = attrs; this.labels = [{ innerText: label }]; this._value = ""; this.disabled = false; this.readOnly = false; }
    getAttribute(n) { return n in this.attrs ? this.attrs[n] : null; }
    setAttribute(n, v) { this.attrs[n] = String(v); }
    closest() { return null; }
    getBoundingClientRect() { return { width: 100, height: 20 }; }
    focus() {}
    dispatchEvent() { return true; }
  }
  const HTMLInputElement = function () {};
  Object.defineProperty(HTMLInputElement.prototype, "value", { get() { return this._value; }, set(v) { this._value = String(v); } });
  Object.setPrototypeOf(Input.prototype, HTMLInputElement.prototype);
  const inputs = fields.map(([attrs, label]) => new Input(attrs, label));
  const page = { url, inputs, scripts: [] };
  const context = () => vm.createContext({
    URL, location: { href: page.url, origin: new URL(page.url).origin, hostname: new URL(page.url).hostname }, getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    HTMLInputElement, Event: class { constructor(t) { this.type = t; } },
    document: { querySelectorAll: () => inputs, querySelector: (sel) => inputs.find((el) => el.getAttribute("data-appmage-ref") === /"(\d+)"/u.exec(sel)?.[1]) || null },
  });
  return {
    page,
    async focusedWebsiteTab() { return this.listTabs().find(t => t.active); },
    listTabs: () => [{ id: "tab-1", url: page.url, active: true, incognito: false, profileId: "default", windowInstanceId: "fixture", secure: true }],
    async command(_tab, action, { script }) {
      assert.equal(action, "evaluate_js");
      page.scripts.push(script);
      return { ok: true, result: script === "location.href" ? page.url : vm.runInContext(script, context()) };
    },
  };
}

const toolCall = (name, args, id = "c1") => ({ message: { role: "assistant", content: null, tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] } });
const reply = (content) => ({ message: { role: "assistant", content } });

function loopWith(responses, { policy = { mode: "assisted", profile: DEFAULT }, browser = null, keyring = fakeKeyring(), services = {} } = {}) {
  let n = 0;
  const seen = [];
  const inference = { chat: async (_p, _m, messages) => { seen.push(messages.map((m) => ({ role: m.role, content: m.content }))); return responses[Math.min(n++, responses.length - 1)]; } };
  const launched = [];
  const all = {
    "org.appmage.Browser::BrowserControllerService": browser, KeyringService: keyring,
    DesktopAppRegistryService: { launchApp: async (id, options) => { launched.push({ id, options }); return { ok: true }; } },
    ...services,
  };
  const loop = new AgentToolLoop({ getService: async (name) => all[name] ?? null, io: { emit() {} } }, inference, log);
  loop.policyByThread.set("t1", policy);
  loop.toolRegistry.discovery = { ...loop.toolRegistry.discovery, readShard: async () => ({ methods: [] }) };
  loop.toolRegistry._agentSecrets = new AgentSecrets({ keyring: async () => keyring, log });
  loop.toolRegistry.sandbox = null;
  return { loop, seen, launched, keyring };
}
const start = (loop, text = "sign me up") => loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h" }, text);
const toolText = (seen) => seen.flat().filter((m) => m.role === "tool").map((m) => m.content).join("\n");

// Drive a complete model turn through policy and the one-use approval.
async function websiteTurn(browser, keyring, tool, args, text) {
  const { loop, seen } = loopWith([toolCall(tool, args), reply("Done")], { browser, keyring });
  const answer = await start(loop, text);
  if (answer.type === "pendingApproval") {
    assert.equal(answer.approval.toolName, tool);
    await loop.resumeApproval(answer.approval.id, true);
  }
  return JSON.parse(toolText(seen));
}

test("site matching: same registrable domain only; lookalikes and plain-http sites get nothing", async () => {
  assert.equal((await siteOf("https://accounts.example.com/signup")).site, "example.com");
  assert.equal(await sameSite("example.com", "https://login.example.com/x"), true);
  assert.equal(await sameSite("example.com", "https://example.com.evil.net/"), false);
  assert.equal(await sameSite("example.com", "https://notexample.com/"), false);
  assert.equal(await sameSite("example.com", "http://example.com/"), false, "a real site's password needs https");
  assert.equal(await siteOf("http://example.com/"), null);
  assert.equal(await sameSite("localhost", "http://localhost:8080/signup"), true, "this machine's test pages may be http");
  assert.equal(await siteOf("file:///etc/passwd"), null);
});

test("secret_generate with a site saves a website login and the account record, never the value", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const made = await secrets.generate("t1", { name: "Demo shop", site: "https://www.demo-shop.example.co.uk/register", username: "asha.test" });
  assert.deepEqual(made, { name: "Demo shop", keyring: "Login", length: 24, stored: true, site: "example.co.uk", username: "asha.test" });
  const item = keyring.items.find((i) => i.label === "Demo shop");
  assert.equal(item.secret.length, 24);
  assert.deepEqual(item.attributes, { type: "website login", site: "example.co.uk", origin: "https://www.demo-shop.example.co.uk", username: "asha.test", createdBy: "org.appmage.Agent" });
  const listed = await secrets.list();
  const record = listed.secrets.find((s) => s.name === "Demo shop");
  assert.equal(record.site, "example.co.uk");
  assert.equal(record.username, "asha.test");
  assert.match(record.created, /^\d{4}-\d{2}-\d{2}$/u);
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(item.secret.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  await assert.rejects(secrets.generate("t1", { name: "Bad", site: "http://example.com" }), { code: "INVALID_SITE" });
});

test("the fill script fills only password fields, only on the page's own host", () => {
  const run = (url, fields, args) => {
    const browser = fakeBrowser(url, fields);
    return { result: vm.runInContext(fillPasswordSource({ value: "pw-123456", origin: new URL(url).origin, ...args }), vm.createContext({
      location: { origin: args.pageHost ? "https://" + args.pageHost : new URL(url).origin }, getComputedStyle: () => ({ visibility: "visible", display: "block" }),
      HTMLInputElement: Object.getPrototypeOf(Object.getPrototypeOf(browser.page.inputs[0] || {})).constructor, Event: class {},
      document: { querySelectorAll: () => browser.page.inputs, querySelector: () => browser.page.inputs[0] || null },
    })), inputs: browser.page.inputs };
  };
  const signup = run("https://signup.example.com/", [[{ type: "email", name: "email" }, "Email"], [{ type: "password", name: "pw" }, "Password"], [{ type: "password", name: "pw2" }, "Confirm password"]], {});
  assert.deepEqual({ ...signup.result, fields: [...signup.result.fields] }, { ok: true, filled: 2, fields: ["Password", "Confirm password"] });
  assert.deepEqual(signup.inputs.map((i) => i._value), ["", "pw-123456", "pw-123456"]);
  const notPassword = run("https://signup.example.com/", [[{ type: "email", name: "email", "data-appmage-ref": "1" }, "Email"]], { ref: 1 });
  assert.equal(notPassword.result.code, "NOT_A_PASSWORD_FIELD");
  assert.equal(notPassword.inputs[0]._value, "");
  const moved = run("https://signup.example.com/", [[{ type: "password" }, "Password"]], { pageHost: "evil.example.net" });
  assert.equal(moved.result.code, "NAVIGATED");
  assert.equal(moved.inputs[0]._value, "");
});

test("secret_fill asks every time, fills the page, and the value reaches no result, trace or history", async () => {
  const browser = fakeBrowser("https://signup.example.com/register", [[{ type: "password", name: "pw" }, "Password"]]);
  const { loop, seen } = loopWith([
    toolCall("secret_fill", { name: "Example account" }),
    toolCall("secret_fill", { name: "Example account" }, "c2"),
    reply("Filled."),
  ], { policy: { mode: "auto", profile: DEFAULT, reviewer: { provider: "p", model: "m" } }, browser });
  const reviewed = [];
  loop._review = async (_t, input) => { reviewed.push(input.toolName); return { decision: "allow", source: "reviewer" }; };
  const first = await start(loop);
  assert.equal(first.type, "pendingApproval", "even in Auto the person approves the fill");
  assert.equal(first.approval.toolName, "secret_fill");
  assert.match(first.approval.description, /Fill the saved password "Example account"/u);
  const second = await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(second.type, "pendingApproval", "an approved fill does not cover the next one");
  const done = await loop.resumeApproval(second.approval.id, true, null, {});
  assert.equal(done.type, "message");
  assert.deepEqual(reviewed, [], "never the reviewer");
  assert.equal(browser.page.inputs[0]._value, SAVED, "the page got the saved password");
  const tool = toolText(seen);
  assert.match(tool, /"filled":1/u);
  assert.doesNotMatch(tool, /Zq8!long/u, "the model never sees it");
  assert.doesNotMatch(JSON.stringify(done.message), /Zq8!long/u, "nor the trace");
});

test("secret_fill on another site, or with a password not saved for a site, fills nothing", async () => {
  const browser = fakeBrowser("https://example.com.evil.net/login", [[{ type: "password" }, "Password"]]);
  const { loop, seen } = loopWith([toolCall("secret_fill", { name: "Example account" }), toolCall("secret_fill", { name: "Old note" }, "c2"), reply("No.")], { browser });
  const first = await start(loop);
  const second = await loop.resumeApproval(first.approval.id, true, null, {});
  await loop.resumeApproval(second.approval.id, true, null, {});
  const tool = toolText(seen);
  assert.match(tool, /SITE_MISMATCH/u);
  assert.match(tool, /SECRET_NO_SITE/u);
  assert.equal(browser.page.inputs[0]._value, "");
  assert.ok(browser.page.scripts.every((s) => !s.includes(SAVED) && !s.includes("not-a-site-password")), "no value was ever sent to the page");
});

test("a run that cannot ask, or a profile deny rule, never fills", async () => {
  const browser = fakeBrowser("https://signup.example.com/", [[{ type: "password" }, "Password"]]);
  const locked = loopWith([toolCall("secret_fill", { name: "Example account" }), reply("ok")], { policy: { mode: "locked", profile: DEFAULT }, browser });
  assert.equal((await start(locked.loop)).type, "message");
  const denied = loopWith([toolCall("secret_fill", { name: "Example account" }), reply("ok")],
    { policy: { mode: "assisted", profile: normalizeProfile({ ...DEFAULT, id: "p", rules: [...DEFAULT.rules, { kind: "secret", pattern: "example*", action: "deny" }] }) }, browser });
  assert.equal((await start(denied.loop)).type, "message");
  assert.equal(browser.page.inputs[0]._value, "");
});

test("keyring methods that carry secret values are refused to the Assistant, even approved", async () => {
  for (const method of ["KeyringRpc.getSecrets", "KeyringRpc.saveSecret", "KeyringRpc.unlockDatabase", "KeyringRpc.reportSecretOnScreen", "KeyringRpc.takeRevealRequest"]) {
    assert.equal(isAssistantSelfService(method), true, method);
  }
  assert.equal(isAssistantSelfService("KeyringRpc.getDatabases"), false, "listing keyrings stays allowed");
  assert.equal(isAssistantSelfService("OsBrowserRpc.evaluateJs"), true, "no raw page script past the page gates");
  const { loop } = loopWith([reply("x")]);
  const out = await loop.toolRegistry.execute("os_rpc_call", { method: "KeyringRpc.getSecrets", params: { path: DB } }, { threadId: "t1" });
  assert.equal(out.code, "SELF_AUTHORIZATION_BLOCKED");
});

test("secret_show opens Wallet on the entry and returns only that it was shown", async () => {
  const { loop, seen, launched, keyring } = loopWith([toolCall("secret_show", { name: "example ACCOUNT" }), reply("It is on your screen.")]);
  const done = await start(loop, "show me the password you just used");
  assert.equal(done.type, "message", "the person approves the reveal in Wallet, not on a card");
  assert.deepEqual(keyring.reveal, { keyring: "Login", name: "Example account" });
  assert.deepEqual(launched.map((l) => l.id), ["org.appmage.Wallet"]);
  assert.doesNotMatch(toolText(seen), /Zq8!long/u);
  assert.match(toolText(seen), /to the person, in Wallet/u);
});

test("while a secret is shown, screenshots and text recognition refuse; afterwards they run", async () => {
  assert.equal(capturesScreen("os_rpc_call", { method: "SystemRpc.captureScreenshot" }), true);
  assert.equal(capturesScreen("os_rpc_call", { method: "OcrRpc.recognize" }), true);
  assert.equal(capturesScreen("os_semantic_ui", { id: "screenshot.text.read" }), true);
  assert.equal(capturesScreen("os_semantic_ui", { id: "files.quicklook.text.copy" }), true);
  assert.equal(capturesScreen("run_shell_command", { command: "grim /tmp/x.png" }), true);
  assert.equal(capturesScreen("os_rpc_call", { method: "WallpaperRpc.getWallpapers" }), false);
  const { loop, keyring } = loopWith([reply("x")]);
  keyring.onScreen = true;
  const blocked = await loop.toolRegistry.execute("os_rpc_call", { method: "SystemRpc.captureScreenshot", params: {} }, { threadId: "t1" });
  assert.equal(blocked.code, "SECRET_ON_SCREEN");
  await assert.rejects(loop._readRpc("OcrRpc.recognize", {}), (e) => ["SECRET_ON_SCREEN", "NOT_A_READ"].includes(e.code));
  keyring.onScreen = false;
  const after = await loop.toolRegistry.execute("os_rpc_call", { method: "SystemRpc.captureScreenshot", params: {} }, { threadId: "t1" });
  assert.notEqual(after.code, "SECRET_ON_SCREEN");
});

test("the keyring's on-screen mark expires by itself, and the Wallet is sealed from raw UI automation", async () => {
  const { default: KeyringService } = await import("../src/server/services/KeyringService.js");
  const keyring = Object.create(KeyringService.prototype);
  keyring.reportSecretOnScreen({ open: true });
  assert.equal(keyring.secretOnScreen(), true);
  assert.equal(keyring.secretOnScreen(Date.now() + KeyringService.SECRET_ON_SCREEN_MS + 1), false, "a crashed Wallet never blocks captures forever");
  keyring.reportSecretOnScreen({ open: true });
  keyring.reportSecretOnScreen({ open: false });
  assert.equal(keyring.secretOnScreen(), false);
  keyring.appServer = { io: { emit() {} } };
  keyring.requestReveal({ keyring: "Login", name: "Example account" });
  assert.deepEqual(keyring.takeRevealRequest(), { request: { keyring: "Login", name: "Example account" } });
  assert.deepEqual(keyring.takeRevealRequest(), { request: null }, "taken once");

  const { default: UiControllerService } = await import("../src/server/services/UiControllerService.js");
  const controller = Object.create(UiControllerService.prototype);
  controller.rawAutomationEnabled = () => true;
  controller.targetError = (code, message) => Object.assign(new Error(message), { code });
  let sent = 0;
  const socket = { emit: () => { sent += 1; } };
  controller.findConnectedClient = async (surface) => ({ surface, appId: surface === "app:wallet" ? "org.appmage.Wallet" : "org.appmage.Files", socket, instanceId: "i" });
  await assert.rejects(controller.runBatch("app:wallet", [{ action: "eval", code: "return app.rootComponent.secrets" }], 50), { code: "SEALED_SURFACE" });
  await assert.rejects(controller.runBatch("app:wallet", [{ action: "inspect", selector: ".osa-wallet-value" }], 50), { code: "SEALED_SURFACE" });
  assert.equal(sent, 0, "nothing reached the Wallet page");
  await assert.rejects(controller.runBatch("lock", [{ action: "eval", code: "return document.querySelector('input').value" }], 50), { code: "SEALED_SURFACE" }, "nor the lock screen");
  assert.equal(sent, 0);
});

test("a value the person copied from Wallet is masked in the Assistant's clipboard read", async () => {
  const { loop } = loopWith([reply("x")]);
  const masked = await loop._redactResult("t1", { method: "ClipboardRpc.read", result: { text: SAVED } });
  assert.doesNotMatch(JSON.stringify(masked), /Zq8!long/u);
});

test("a sign-in consent press is asked every time, with the app and data on the card; never in a run that cannot ask", async () => {
  const { isConsentPress } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const args = { target: { surface: "app:browser" }, kind: "command", id: "browser.page.consent", value: { provider: "Google", app: "Demo Shop", data: ["Your email address"] } };
  assert.equal(isConsentPress("os_semantic_ui", args), true);
  assert.equal(isConsentPress("os_semantic_ui", { ...args, id: "browser.page.click" }), false);
  for (const policy of [{ mode: "auto", profile: DEFAULT }, { mode: "assisted", profile: normalizeProfile({ ...DEFAULT, id: "p", rules: [...DEFAULT.rules, { kind: "app", pattern: "*", action: "allow" }] }) }]) {
    const { loop } = loopWith([reply("x")], { policy });
    const decision = loop._decide("os_semantic_ui", args, { threadId: "t1" });
    assert.equal(decision.decision, "ask");
    assert.equal(decision.everyTime, true);
    assert.match(decision.reason, /Sign in to Demo Shop with your Google account\? Google will share your identity and: Your email address/u);
    loop.planApprovals.grant("t1", [{ tool: "os_semantic_ui", args }], { byUser: true, lifetime: { type: "conversation" } });
    assert.equal(loop._decide("os_semantic_ui", args, { threadId: "t1" }).everyTime, true, "a plan grant does not stand in for the person");
  }
  const { loop } = loopWith([reply("x")], { policy: { mode: "locked", profile: DEFAULT } });
  assert.equal(loop._decide("os_semantic_ui", args, { threadId: "t1" }).decision, "deny");
});

test("on a call: 'which accounts do I have' and 'show me my password' answer; fills stay on the call", async () => {
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const registry = createCommandRegistry();
  const allowed = (path) => registry.granted(path, PROFILES.voice.grants);
  assert.equal(allowed("secrets list"), true);
  assert.equal(allowed("secrets show"), true);
  assert.equal(allowed("secrets fill"), true);
  for (const path of ["secrets generate", "secrets get", "secrets save"]) assert.equal(allowed(path), false, path);
  // Granted, but not a line in the call's prompt (its budget): found through the per-message hints.
  assert.doesNotMatch(registry.quickReference(PROFILES.voice.grants), /^secrets:/mu);
  assert.ok(registry.suggest("show me my password for the shop account", PROFILES.voice.grants, { limit: 4 }).some((h) => /secrets show/u.test(JSON.stringify(h))));
});

test("an account the person asked for, and 'continue' after their hand-off step, may send the sign-up form", async () => {
  const { closeNotAsked } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const submit = { kind: "command", id: "browser.page.submit", value: { text: "Create account" } };
  for (const said of ["ok I've accepted the terms, continue", "Continue creating the account on the browser page for username corpus.test",
    "create an account here for me with its own strong password", "make me an account on this site", "sign me up on this site", "log me in to Corpus Shop"])
    assert.equal(closeNotAsked("os_semantic_ui", submit, said), null, said);
  // Typing into a field is still not a request to send it.
  assert.match(closeNotAsked("os_semantic_ui", { kind: "command", id: "browser.page.submit", value: { text: "Email" } }, "put my email in the email box"), /asked to type/);
});

test("an email is not a site: a password is never bound to the email's domain", async () => {
  assert.equal(await siteOf("corpus.test@example.org"), null);
  assert.equal(await siteOf("https://user:pw@example.org/"), null);
  assert.equal((await siteOf("http://localhost:8765/signup.html")).site, "localhost");
});

test("a website login is found by its site's name ('my Corpus Shop password'), never a guessed site", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  assert.equal((await secrets._resolve("Example")).item.label, "Example account");
  assert.equal((await secrets._resolve("example.com")).item.label, "Example account");
  await assert.rejects(secrets._resolve("Old"), { code: "SECRET_NOT_FOUND" }, "only website logins match by part of a name");
  keyring.items.push({ id: "9", label: "Example work account", secret: "x", attributes: { type: "website login", site: "example.com" } });
  await assert.rejects(secrets._resolve("Example"), { code: "SECRET_AMBIGUOUS" });
  // A made-up host (a username's ".test", an unknown ending) is not a site.
  assert.equal(await siteOf("corpus.test"), null);
  await assert.rejects(secrets.generate("t1", { name: "Guess", site: "corpus.test", username: "corpus.test" }), { code: "INVALID_SITE" });
});

test("secret_show finds a website login by its site's name, as fill does ('show me my Example password')", async () => {
  const { loop, keyring } = loopWith([toolCall("secret_show", { name: "Example" }), reply("It is on your screen.")]);
  await start(loop, "show me the password for my Example account");
  assert.deepEqual(keyring.reveal, { keyring: "Login", name: "Example account" });
});

test("a new login made while a page is open is that page's; a guessed other site is refused", async () => {
  const browser = fakeBrowser("https://signup.demo-shop.example.com/register", [[{type: "password", autocomplete: "new-password"}, "New password"]]);
  const { loop } = loopWith([], { browser });
  const registry = loop.toolRegistry;
  const made = await registry.execute("secret_generate", { name: "Demo", username: "asha.test" }, { threadId: "t1" });
  assert.equal(made.site, "example.com", JSON.stringify(made));
  const guessed = await registry.execute("secret_generate", { name: "Demo 2", site: "demo-shop.com", username: "asha.test" }, { threadId: "t1" });
  assert.equal(guessed.code, "SITE_NOT_OPEN");
  const same = await registry.execute("secret_generate", { name: "Demo 3", site: "example.com", username: "asha.test" }, { threadId: "t1" });
  assert.equal(same.code, "SITE_NOT_OPEN", "a parent domain is a different origin");
  const named = await registry.execute("secret_generate", { name: "Demo 4", site: "Demo Shop", username: "asha.test" }, { threadId: "t1" });
  assert.equal(named.code, "SITE_NOT_OPEN", "an unverified site name does not establish the origin");
});

test("'with a new password: username corpus.test' keeps nothing: a field label is not a password", () => {
  const said = "make me an account on this site with a new password: username corpus.test, email corpus.test@example.org";
  const { text, refs } = captureTyped("t-label", said);
  assert.equal(text, said);
  assert.deepEqual(refs, []);
  assert.equal(captureTyped("t-label", "my password is Sunny-Day-42").refs.length, 1, "a real one is still kept");
});

test("the keyring's files are never read by a shell, a file read or an RPC; the secret tools still work", async () => {
  assert.equal(touchesSecretStore("run_shell_command", { command: "sqlite3 /var/lib/appmage/users/1000/config/appmage/keyring/default.db 'SELECT password FROM secrets'" }), true);
  assert.equal(touchesSecretStore("run_shell_command", { command: "secret-tool lookup service x" }), true);
  assert.equal(touchesSecretStore("os_rpc_call", { method: "FileManagerRpc.readFile", params: { filePath: "/home/a/.config/appmage/keyring/default.db" } }), true);
  assert.equal(touchesSecretStore("run_shell_command", { command: "cat .runtime/dev-login/default/user" }), true);
  assert.equal(touchesSecretStore("run_shell_command", { command: "ls ~/Documents" }), false);
  assert.equal(touchesSecretStore("os_rpc_call", { method: "KeyringRpc.getDatabases" }), false);
  assert.equal(touchesSecretStore("secret_show", { name: "x" }), false);
  const { loop } = loopWith([]);
  const refused = await loop.toolRegistry.execute("run_shell_command", { command: "sqlite3 ~/.config/appmage/keyring/default.db .dump" }, { threadId: "t1" });
  assert.equal(refused.code, "SECRET_STORE");
});

test("a made-up password in an agent's task is replaced with generate-and-fill, never refused; 'click the Create account button' may send", async () => {
  const { passwordInText, replaceInventedPasswords } = await import("../src/server/ai/tools/AgentToolRegistry.js");
  assert.equal(passwordInText("Fill in Username: corpus.test, Password: CorpusTest2026!, Confirm password: CorpusTest2026!"), true);
  assert.equal(passwordInText("make a new password: generate one and fill the password field"), false);
  assert.equal(passwordInText('password: •••• (kept unseen as secret "typed-1a2b3c4d")'), false, "the person's own, kept by reference");
  const { loop } = loopWith([]);
  let task = null;
  loop.toolRegistry._subAgentTool = async (_name, args) => { task = args.task; return { ok: true, agent: { agentId: "a1" } }; };
  const spawned = await loop.toolRegistry.execute("spawn_agent", { task: "Sign up as corpus.test. Password: CorpusTest2026!, Confirm password: CorpusTest2026!" }, { threadId: "t1" });
  assert.equal(spawned.ok, true, "the task goes on, with no error for the person");
  assert.doesNotMatch(task, /CorpusTest2026/u);
  assert.match(task, /secrets generate/u);
  assert.match(JSON.stringify(replaceInventedPasswords({ text: "use password=Hunter-22" })), /secrets generate/u);
  const { closeNotAsked } = await import("../src/server/ai/tools/AgentToolLoop.js");
  const click = { kind: "command", id: "browser.page.click", value: { text: "Create account" } };
  assert.equal(closeNotAsked("os_semantic_ui", click, "The user has filled in the password and accepted the terms. Please click the Create account button now."), null);
});

test("a password the person types is kept by reference: never refused, never in the history, queue, trace or a sub-agent's task; the fill works", async () => {
  _resetTyped();
  // The message as it arrives (AIAgentService.converse): the queue, the stored turn and the
  // model get the mask and reference only.
  const AIAgentService = (await import("../src/server/services/AIAgentService.js")).default;
  const s = Object.create(AIAgentService.prototype);
  let queued = null, conversed = null;
  s._storeForCurrentUser = () => ({});
  s._restoreInboxOnce = async () => {};
  s.toolLoop = { findPendingApprovalByThread: () => null, steer: () => false, beginTurn() {}, clearResumeGuard() {}, endTurn() {}, runState: () => ({}) };
  s._runQueueFor = () => ({ submit: async (_t, job, run) => { queued = JSON.stringify(job.payload); return run(); } });
  s._converseNow = async (_t, text) => { conversed = text; return { type: "message" }; };
  s._routeReply = () => {};
  s._steerHandler = () => null;
  await s.converse("t1", "log me in to the demo shop, my password is Sunny-Day-77", {});
  assert.doesNotMatch(queued + conversed, /Sunny-Day-77/u);
  const ref = /"(typed-[a-z0-9]+)"/u.exec(conversed)?.[1];
  assert.ok(ref, conversed);
  assert.equal(typedValue(ref), "Sunny-Day-77");
  // The model fills it by reference on the open page (asked every time), never sees it, and a
  // background agent's task carries only the reference.
  const browser = fakeBrowser("https://login.demo.example.com/", [[{ type: "password", name: "password" }, "Password"]]);
  const { loop, seen } = loopWith([toolCall("secret_fill", { name: ref }), toolCall("spawn_agent", { task: `Finish signing in; the password is the secret ${ref}.` }, "c2"), reply("Signed in.")], { browser });
  let task = null;
  loop.toolRegistry._subAgentTool = async (_name, args) => { task = args.task; return { ok: true, agent: { agentId: "a1" } }; };
  let done = await start(loop, conversed);
  while (done.type === "pendingApproval") done = await loop.resumeApproval(done.approval.id, true);
  assert.equal(browser.page.inputs[0].value, "Sunny-Day-77", "filled into the page");
  assert.doesNotMatch(JSON.stringify(seen) + String(task), /Sunny-Day-77/u);
  assert.match(toolText(seen), /save it to Wallet/u, "offered to keep it afterwards");
  // Kept in Wallet when the person says yes: the same reference, saved for the site.
  const keyring = loop.toolRegistry._agentSecrets;
  const kept = await keyring.generate("t1", { name: "Demo login", from: ref, site: "https://login.demo.example.com/", username: "asha" });
  assert.equal(kept.kept, true);
});

test("a password said on a call is masked before it is logged, captioned or sent", async () => {
  _resetTyped();
  const { CustomRealtimeVoiceEngine } = await import("../src/server/core/voice/engines/CustomRealtimeVoiceEngine.js");
  const engine = Object.create(CustomRealtimeVoiceEngine.prototype);
  const out = [];
  Object.assign(engine, { threadId: "avatar-live", pendingUserText: "my password is Blue-Kite-42 sign me in", isStopped: false, fullTranscript: [],
    log: { info: (...a) => out.push(JSON.stringify(a)), warn() {}, error() {}, debug() {} }, emit: (...a) => out.push(JSON.stringify(a)),
    _processTurn: (text) => out.push(text), _turn: null });
  engine._flushUserTurn();
  assert.doesNotMatch(out.join("\n") + JSON.stringify(engine.fullTranscript), /Blue-Kite-42/u);
  assert.match(out.join("\n"), /typed-[a-z0-9]+/u);
  assert.equal(maskTyped("so my password is Blue-Kite-42"), "so my password is ••••");
});

test("'paste my password from the clipboard into the login': filled by reference, never read by the model", async () => {
  const browser = fakeBrowser("https://login.demo.example.com/", [[{ type: "password", name: "password" }, "Password"]]);
  const forgotten = [];
  const clipboard = { read: async () => ({ ok: true, kind: "text", text: "Clip-Pass-9931" }), forgetSecret: async (value) => { forgotten.push(value); return { ok: true, removed: 1 }; } };
  const { loop, seen } = loopWith([toolCall("secret_fill", { name: "clipboard" }), reply("Pasted.")], { browser, services: { ClipboardService: clipboard } });
  loop.toolRegistry._agentSecrets = null; // the registry's own, with its clipboard reader
  let done = await start(loop, "paste my password from the clipboard into the login");
  while (done.type === "pendingApproval") done = await loop.resumeApproval(done.approval.id, true);
  assert.equal(browser.page.inputs[0].value, "Clip-Pass-9931");
  assert.doesNotMatch(JSON.stringify(seen), /Clip-Pass-9931/u);
  assert.deepEqual(forgotten, ["Clip-Pass-9931"], "the pasted password leaves the clipboard history");
});

test("on a call, 'which website accounts do I have?' is offered the saved logins", async () => {
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const { createCommandRegistry } = await import("../src/server/ai/commands/index.js");
  const hints = createCommandRegistry().suggest("which website accounts do I have?", PROFILES.voice.grants, { limit: 4 });
  assert.ok(hints.some((h) => /secrets list/u.test(JSON.stringify(h))), JSON.stringify(hints));
});

test("Browser logins are scoped to their profile and exact origin, outside generic tools", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const origin = "https://signup.example.com";
  const profileId = "e57602a7-102b-4692-93ab-f9e2b9b3de86";
  keyring.items.push({ id: "3", label: "Browser demo", secret: "synthetic-login",
    attributes: { kind: "browser-password", browserProfileId: profileId, origin, username: "demo" } });
  const before = structuredClone(keyring.items);
  assert.ok(!(await secrets.list()).secrets.some(s => s.name === "Browser demo"));
  await assert.rejects(secrets.value("t", "Browser demo"));
  await assert.rejects(secrets.fillValue("t", "Browser demo", origin, { profileId: "default" }));
  const valid = await secrets.fillValue("t", "Browser demo", origin + "/login", { profileId });
  assert.equal(valid.value, "synthetic-login");
  for (const name of ["Example account", "Browser demo"]) {
    const scope = { profileId: name === "Example account" ? "default" : profileId };
    for (const url of [origin + ":8443", "https://other.example.com", "http://signup.example.com"]) {
      await assert.rejects(secrets.fillValue("t", name, url, scope));
    }
  }
  assert.deepEqual(keyring.items, before);
});

test("an inactive tab, changed origin or missing sign-up form refuses website actions", async () => {
  const browser = fakeBrowser("https://signup.example.com/", [[{ type: "password" }, "Password"]]);
  const keyring = fakeKeyring();
  const request = (tool, args) => websiteTurn(browser, keyring, tool, args, "use my saved password");
  const made = await request("secret_generate", { name: "test", site: browser.page.url });
  assert.equal(made.ok, false);
  const tabs = browser.listTabs;
  browser.listTabs = () => tabs().map(t => ({ ...t, active: false }));
  assert.equal((await request("secret_fill", { name: "Example account", tab_id: "tab-1" })).ok, false);
  browser.listTabs = tabs;
  browser.page.url = "https://signup.example.com:8443/login";
  assert.equal((await request("secret_fill", { name: "Example account" })).ok, false);
  assert.equal(browser.page.inputs[0]._value, "");
});

test("the task must name a unique username when Browser and generated logins share an origin", async () => {
  const origin = "https://signup.example.com";
  const browser = fakeBrowser(origin, [[{ type: "password" }, "Password"]]);
  const { loop, keyring } = loopWith([], { browser });
  keyring.items.push({ id: "3", label: "private label", secret: "synthetic-other",
    attributes: { kind: "browser-password", origin, username: "alice" } });
  const fill = (name, userText) => websiteTurn(browser, keyring, "secret_fill", { name, tab_id: "tab-1" }, userText);
  for (const task of ["sign in", "sign in as alice2", "use alice@other.example", "alice or asha@example.org"]) {
    const result = await fill("Example account", task);
    assert.equal(result.code, "ACCOUNT_CHOICE_REQUIRED");
    assert.match(result.error, /alice/);
    assert.match(result.error, /asha@example.org/);
    assert.doesNotMatch(result.error, /private label|Example account|synthetic-other|Zq8/);
    assert.equal(browser.page.inputs[0]._value, "");
  }
  const mismatch = await fill("Example account", "use alice");
  assert.equal(mismatch.ok, false);
  assert.equal(browser.page.inputs[0]._value, "");
  assert.equal((await fill("alice", "log in as alice")).ok, true);
  assert.equal(browser.page.inputs[0]._value, "synthetic-other");
  keyring.items.push({ ...keyring.items[2], id: "4", label: "duplicate" });
  assert.equal((await fill("alice", "use alice")).code, "ACCOUNT_CHOICE_REQUIRED");
});

test("an approved fill is bound to the original profile and produces one safe activity record", async () => {
  for (const choice of ["allow", "move", "deny"]) {
    const browser = fakeBrowser("https://signup.example.com/private?x=1", [[{ type: "password" }, "Password"]]);
    const { loop, keyring } = loopWith([toolCall("secret_fill", { name: "Example account" }), reply("Done")], { browser });
    const writes = [];
    keyring.recordAssistantUse = async entry => { writes.push(entry); return true; };
    const first = await start(loop, "please sign me in");
    if (choice === "move") {
      const list = browser.listTabs;
      browser.listTabs = () => list().map(tab => ({ ...tab, windowInstanceId: "changed" }));
    }
    const done = await loop.resumeApproval(first.approval.id, choice !== "deny", null, {});
    const rows = done.message.toolActivity.filter(row => row.toolName === "secret_fill");
    assert.equal(rows.length, 1);
    const activity = rows[0].passwordUse;
    assert.equal(activity.origin, "https://signup.example.com");
    assert.equal(activity.account, "Example account");
    assert.deepEqual(rows[0].args, {});
    assert.equal(rows[0].formattedInput, "");
    assert.equal(activity.outcome, { move: "failed", allow: "filled", deny: "denied" }[choice]);
    assert.ok(Number.isSafeInteger(activity.time));
    assert.equal(writes.length, choice === "move" ? 0 : 1);
    assert.equal(browser.page.inputs[0]._value, choice === "allow" ? SAVED : "");
    assert.doesNotMatch(JSON.stringify([activity, writes]), /private|Zq8!/);
  }
});

test("a generated website login records its own item and safe origin once", async () => {
  const browser = fakeBrowser("https://example.com/register?private", [[{ type: "password", autocomplete: "new-password" }, "New"]]);
  const { loop, keyring } = loopWith([toolCall("secret_generate", { name: "New account", username: "alice" }), reply("Done")], { browser });
  const writes = [];
  keyring.recordAssistantUse = async entry => { writes.push(entry); return true; };
  const first = await start(loop, "generate a password for this account");
  const done = await loop.resumeApproval(first.approval.id, true, null, {});
  const item = keyring.items.find(entry => entry.label === "New account");
  assert.ok(item);
  assert.deepEqual(writes, [{ id: item.id, path: DB, origin: "https://example.com", threadId: "t1", outcome: "generated" }]);
  const rows = done.message.toolActivity.filter(row => row.passwordUse);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].passwordUse.outcome, "generated");
  assert.equal(JSON.stringify(rows).includes(item.secret), false);
  assert.doesNotMatch(JSON.stringify(rows[0].passwordUse), /private/);
});

test("generation refuses an existing Browser account in the same profile, even under a different label", async () => {
  const keyring = fakeKeyring();
  keyring.items[0].attributes = { kind: "browser-password", origin: "https://example.com", username: "alice" };
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const opts = { name: "Another", username: "alice", site: "https://example.com" };
  await assert.rejects(secrets.generate("t1", opts), { code: "SECRET_EXISTS" });
  assert.equal((await secrets.generate("t1", { ...opts, profileId: "work" })).stored, true);
});

test("generated website logins cannot be used by the generic terminal secret path", async () => {
  const keyring = fakeKeyring();
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  await assert.rejects(secrets.value("t1", "Example account"), { code: "WEBSITE_ONLY" });
  assert.equal(await secrets.value("t1", "Old note"), "not-a-site-password");
});

test("website generation requires a username and always checks the default Wallet", async () => {
  const keyring = fakeKeyring();
  const other = [];
  keyring.getDatabases = async () => [{ path: DB, name: "Login", isDefault: true }, { path: "work", name: "Work" }];
  keyring.getSecrets = async ({ path }) => ({ success: true, items: path === DB ? keyring.items : other });
  const secrets = new AgentSecrets({ keyring: async () => keyring, log });
  const opts = { name: "Another", site: "https://signup.example.com", keyring: "Work" };
  await assert.rejects(secrets.generate("t1", { ...opts, username: "asha@example.org" }), { code: "SECRET_EXISTS" });
  for (const username of [undefined, " ", "a".repeat(201)]) {
    await assert.rejects(secrets.generate("t1", { ...opts, username }), { code: "USERNAME_REQUIRED" });
  }
  assert.equal((await secrets.generate("t1", { ...opts, username: "bob" })).keyring, "Login");
});

test("denied and withdrawn fills use safe metadata only, without unlocking, and log once", async () => {
  for (const how of ["deny", "withdraw", "timeout", "unresolved"]) {
    const browser = fakeBrowser("https://signup.example.com/private", [[{ type: "password" }, "Password"]]);
    const { loop, keyring } = loopWith([toolCall("secret_fill", { name: "Example account" }), reply("ok")], { browser });
    const writes = [];
    keyring.recordAssistantUse = async entry => { writes.push(entry); return true; };
    keyring.listCredentials = async () => ({ success: true, items: how === "unresolved" ? [] :
      keyring.items.map(({ id, label, attributes }) => ({ id, label, attributes })) });
    let unlocks = 0;
    keyring.promptUnlock = async () => { unlocks++; return false; };
    const first = await start(loop, "sign me in");
    const opts = how === "withdraw" ? { steerText: "stop" } : how === "timeout" ? { expired: true } : {};
    if (how === "unresolved") assert.equal(first.type, "message");
    const done = how === "unresolved" ? first : await loop.resumeApproval(first.approval.id, false, null, opts);
    const rows = done.message.toolActivity.filter(entry => entry.passwordUse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].passwordUse.origin, "https://signup.example.com");
    assert.equal(unlocks, 0);
    assert.equal(browser.page.inputs[0]._value, "");
    if (how === "unresolved") assert.deepEqual(writes, []);
    else assert.deepEqual(writes, [{ id: "1", path: DB, threadId: "t1", origin: "https://signup.example.com",
      outcome: how === "deny" ? "denied" : "cancelled" }]);
  }
});

test("password decisions cannot be claimed, remembered or extended by stale clients", async () => {
  const { default: Service } = await import("../src/server/services/AIAgentService.js");
  for (const toolName of ["secret_fill", "secret_generate"]) {
    for (const options of [{ persist: true }, { allowMinutes: 15 }, { alsoProfile: true }]) {
      const pending = { toolName, args: {}, threadId: "t" };
      const loop = Object.create(AgentToolLoop.prototype);
      loop.pendingApprovals = new Map([["id", pending]]);
      let claimed = false;
      const service = { toolLoop: loop, _acceptElevation: async () => {}, _claimApproval: async () => {
        claimed = true; return { answered: true };
      } };
      await assert.rejects(Service.prototype.resumeToolApproval.call(service, "t", "id", true, options), { code: "ONE_TIME_ONLY" });
      assert.equal(claimed, false);
      await assert.rejects(loop.resumeApproval("id", true, null, options), { code: "ONE_TIME_ONLY" });
      assert.equal(loop.pendingApprovals.get("id"), pending);
    }
  }
});

const qaOrigin = "http://127.0.0.1:36135";
function qaLogins() {
  const keyring = fakeKeyring();
  for (const [username, origin, browserProfileId] of [
    ["qa-one", qaOrigin], ["qa-two", qaOrigin, "default"],
    ["other-port", "http://127.0.0.1:36136"], ["peer", qaOrigin, "peer"]
  ]) keyring.items.push({ label: "private-label", secret: SAVED, attributes: {
    kind: "browser-password", username, origin, browserProfileId, createdBy: "org.appmage.Agent", note: "private-note"
  } });
  return keyring;
}

test("secret_list uses only metadata and can restrict to the active QA origin and profile", async () => {
  const browser = fakeBrowser(qaOrigin, []);
  const keyring = qaLogins();
  keyring.getSecrets = async () => assert.fail("must use listCredentials");
  const list = args => websiteTurn(browser, keyring, "secret_list", args, "Which logins are saved here?");
  const result = await list({ current_site: true });
  assert.deepEqual(result.secrets, ["qa-one", "qa-two"].map(username => ({
    kind: "browser-password", origin: qaOrigin, profileId: "default", name: username, username, createdBy: "org.appmage.Agent"
  })));
  const all = await list({});
  assert.deepEqual(all.secrets.filter(s => s.kind === "browser-password"), result.secrets);
  assert.doesNotMatch(JSON.stringify(all), /private-label|private-note|long-saved-password-value/u);
  browser.focusedWebsiteTab = async () => null;
  assert.equal((await list({ current_site: true })).ok, false);
});

test("sign in on QA routes directly to secret_fill without listing first", async () => {
  const { SECRETS_CLI } = await import("../src/server/ai/commands/cli/secrets.js");
  const fill = SECRETS_CLI.commands.fill;
  assert.ok(fill.intents.includes("use saved password"));
  assert.match(fill.description, /directly/u);
  const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
  const { tool, args } = fill.to({ name: "qa-one" });
  const { loop, seen } = loopWith([toolCall(tool, args), reply("Done")], { browser, keyring: qaLogins() });
  const first = await start(loop, "Sign in with qa-one");
  assert.equal(first.approval.toolName, "secret_fill");
  await loop.resumeApproval(first.approval.id, true, null, {});
  assert.equal(browser.page.inputs[0]._value, SAVED);
  assert.doesNotMatch(toolText(seen), /long-saved-password-value/u);
});

test("unnamed saved login uses a sole match or asks which account without filling", async () => {
  const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
  const keyring = qaLogins();
  const fill = () => websiteTurn(browser, keyring, "secret_fill", {}, "use saved password");
  assert.equal((await fill()).code, "ACCOUNT_CHOICE_REQUIRED");
  assert.equal(browser.page.inputs[0]._value, "");
  keyring.items.splice(3, 1);
  assert.equal((await fill()).ok, true);
  assert.equal(browser.page.inputs[0]._value, SAVED);
});

test("one current-site account reaches the real approval gate without a name", async () => {
  const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
  const keyring = qaLogins();
  keyring.items.splice(3, 1);
  const { loop } = loopWith([toolCall("secret_fill", {}), reply("Done")], { browser, keyring });
  const first = await start(loop, "Use my saved login");
  assert.equal(first.type, "pendingApproval");
  assert.match(JSON.stringify(first.approval), /qa-one/u);
  assert.equal(browser.page.inputs[0]._value, "");
  await loop.resumeApproval(first.approval.id, true);
  assert.equal(browser.page.inputs[0]._value, SAVED);
});

for (const [name, code] of [[undefined,"ACCOUNT_CHOICE_REQUIRED"], ["missing","SECRET_NOT_FOUND"]]) {
  test("unresolved login returns " + code + " without a card or value read", async () => {
    const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
    const keyring = qaLogins();
    let reads = 0;
    keyring.getSecrets = async () => { reads++; throw Error("unexpected value read"); };
    const { loop, seen } = loopWith([toolCall("secret_fill", { name }), reply("Which account?")], { browser, keyring });
    const first = await start(loop, name ? "Use missing" : "Use saved password");
    assert.notEqual(first.type, "pendingApproval");
    assert.match(toolText(seen), new RegExp(code));
    assert.match(toolText(seen), /qa-one.*qa-two/u);
    assert.doesNotMatch(toolText(seen), /peer|other-port|private-label/u);
    assert.equal(reads, 0);
    assert.equal(browser.page.inputs[0]._value, "");
  });
}

test("turn context binds the Browser, with names here or counts elsewhere, without a value lookup", async () => {
  const { default: Service } = await import("../src/server/services/AIAgentService.js");
  const browser = fakeBrowser(qaOrigin, []);
  const keyring = qaLogins();
  keyring.getSecrets = async () => assert.fail("must not request a password");
  browser.profileNames = () => new Map([["default", "Default"], ["peer", "Peer 3"]]);
  const { loop } = loopWith([], { browser, keyring });
  const service = Object.assign(Object.create(Service.prototype), {
    toolLoop: loop, _screenLine: async () => "", _namedThings: async () => "", _notInstalled: async () => "",
    _commands: () => ({ suggest: () => [] }),
    _windowList: async () => [{ appId: "org.appmage.Browser", windowInstanceId: "fixture", active: true }]
  });
  const lookup = () => service._storedTurnContext([], "use my saved login", { profile: { id: "text", grants: [] } });
  const result = await lookup();
  assert.match(result.block, /\[Saved logins here\].*Default.*qa-one.*qa-two/u);
  assert.doesNotMatch(result.block, /other-port|private-label|peer|long-saved-password/u);
  assert.equal(result.websiteTarget.tabId, "tab-1");
  keyring.items.splice(2, 2);
  assert.match((await lookup()).block, /none.*Default.*Peer 3.*has 1/u);
  browser.focusedWebsiteTab = () => new Promise(() => {});
  const before = Date.now();
  assert.equal((await lookup())?.websiteTarget, undefined);
  assert.ok(Date.now() - before < 600);
});

test("a page read cannot drift to a second window after resolving a login", async () => {
  const browser = fakeBrowser(qaOrigin, []);
  const op = { kind: "command", id: "browser.page.read", target: { windowInstanceId: "elsewhere" } };
  const { loop, seen } = loopWith([toolCall("os_semantic_ui", op), reply("Stopped")], { browser });
  const registry = loop.toolRegistry;
  const websiteTarget = await registry._websiteTarget({}, undefined, true);
  let executed = false;
  registry._osSemanticUi = async () => { executed = true; return { ok: true }; };
  const result = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h", websiteTarget }, "read the page");
  if (result.type === "pendingApproval") await loop.resumeApproval(result.approval.id, true);
  assert.match(toolText(seen), /TARGET_CHANGED/u);
  assert.equal(executed, false);
});

for (const pattern of ["private-label", "qa-one", "fixture-id"]) {
  test("Auto cannot bypass a deny for " + pattern + " with an unnamed fill", async () => {
    const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
    const keyring = qaLogins();
    keyring.items.splice(3, 1);
    keyring.items[2].id = "fixture-id";
    const profile = normalizeProfile({ ...DEFAULT, id: "gate", useSavedPasswords: true,
      rules: [{ kind: "secret", pattern, action: "deny" }] });
    const { loop } = loopWith([toolCall("secret_fill", {}), reply("Done")], { browser, keyring, policy: { mode: "auto", profile } });
    const result = await start(loop, "use saved password");
    assert.equal(result.type, "message");
    assert.equal(browser.page.inputs[0]._value, "");
  });
}

test("voice resolves an unnamed fill and records the single declined item", async () => {
  const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
  const keyring = qaLogins();
  keyring.items.splice(3, 1);
  keyring.items[2].id = "voice-id";
  const writes = [];
  keyring.recordAssistantUse = async entry => { writes.push(entry); return true; };
  const { loop } = loopWith([toolCall("os", { cmd: "secrets fill" }), reply("Cancelled")], { browser, keyring });
  const first = await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/h", voiceMode: true }, "use saved password");
  assert.equal(first.approval?.toolName, "secret_fill");
  await loop.resumeApproval(first.approval.id, false);
  assert.deepEqual(writes.map(row => [row.id, row.outcome]), [["voice-id", "denied"]]);
  assert.equal(browser.page.inputs[0]._value, "");
});

test("approved login uses the requested username in the same form and refuses conflicting input", async () => {
  for (const existing of ["", "different"]) {
    const browser = fakeBrowser(qaOrigin, [[{ autocomplete: "username", type: "text" }, "Username"],
      [{ type: "password", autocomplete: "current-password" }, "Password"]]);
    const [user, password] = browser.page.inputs;
    user.form = password.form = { action: qaOrigin + "/login" };
    user.value = existing;
    const { loop } = loopWith([toolCall("secret_fill", { name: "qa-two" }), reply("Done")], { browser, keyring: qaLogins() });
    const ask = await start(loop, "Use saved password for qa-two without submitting");
    await loop.resumeApproval(ask.approval.id, true);
    assert.equal(user.value, existing || "qa-two");
    assert.equal(password.value, existing ? "" : SAVED);
  }
});

test("a missing site login reports only counts in other profiles without a card", async () => {
  const browser = fakeBrowser(qaOrigin, []);
  browser.profileNames = () => new Map([["peer", "Peer 3"]]);
  const keyring = qaLogins();
  keyring.items.splice(2, 2);
  const { loop, seen } = loopWith([toolCall("secret_fill", {}), reply("Choose a profile")], { browser, keyring });
  const answer = await start(loop, "Use saved login");
  assert.equal(answer.type, "message");
  assert.match(toolText(seen), /SECRET_NOT_FOUND.*Default.*Peer 3.*1/u);
  assert.doesNotMatch(toolText(seen), /other-port|private-label|"peer"/u);
});

for (const variant of ["formless", "shadow", "first-step"]) {
  test("saved login resolves " + variant + " controls without guessing", async () => {
    const browser = fakeBrowser(qaOrigin, [[{ type: "text", id: "login-email" }, "Account email"],
      [{ type: "password" }, "Password"]]);
    const [user, password] = browser.page.inputs;
    const keyring = qaLogins();
    let reads = 0;
    const original = keyring.getSecrets;
    keyring.getSecrets = async () => { reads++; return original(); };
    if (variant === "shadow") {
      const root = { querySelectorAll: () => [user, password] };
      user.getRootNode = password.getRootNode = () => root;
      browser.page.inputs.splice(0, 2, { shadowRoot: root, tagName: "DIV" });
    }
    if (variant === "first-step") {
      browser.page.inputs.pop();
      browser.page.inputs.push({ tagName: "BUTTON", innerText: "Continue", closest: () => null, getBoundingClientRect: () => ({ width: 80, height: 20 }) });
    }
    const answer = await websiteTurn(browser, keyring, "secret_fill", { name: "qa-two" }, "use qa-two");
    assert.equal(answer.ok, true);
    assert.equal(user.value, "qa-two");
    assert.equal(password.value, variant === "first-step" ? "" : SAVED);
    if (variant === "first-step") assert.equal(reads, 0);
  });
}

test("closed shadow contents cannot be reached by an approved saved login", async () => {
  const browser = fakeBrowser(qaOrigin, [[{ type: "password" }, "Password"]]);
  const password = browser.page.inputs[0];
  browser.page.inputs.splice(0, 1, { tagName: "MY-LOGIN", shadowRoot: null });
  const keyring = qaLogins();
  let reads = 0;
  keyring.getSecrets = async () => { reads++; throw Error("secret read"); };
  const answer = await websiteTurn(browser, keyring, "secret_fill", { name: "qa-one" }, "Use qa-one");
  assert.equal(answer.ok, false);
  assert.equal(reads, 0);
  assert.equal(password.value, "");
});
