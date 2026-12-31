// Showing or copying a saved password asks for the person's own login password first, like a
// browser's password manager, even when the keyring is already unlocked. A successful check opens a
// short grace (2 minutes, this window only) that ends on lock, window close or session lock.
// The Wallet only ever receives a value from KeyringRpc.revealSecret with a fresh grant.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { walletComponent } from "./helpers/wallet-component-fixture.js";

const SECRET = "SECRET-VALUE-REAUTH-1";
const LOGIN_PW = "own-login-password-typed-by-human";
const GRACE_MS = 120_000;

function node() {
  const store = {};
  return new Proxy(function () {}, {
    get: (_t, key) => {
      if (key === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (key === "style" || key === "dataset") return store[key] ??= {};
      if (key in store) return store[key];
      if (key === Symbol.toPrimitive) return () => "";
      return node();
    },
    set: (_t, key, value) => { store[key] = value; return true; },
    apply: () => node()
  });
}

/** A fake keyring service with the real server rules: listing never carries a value; a value needs a fresh grant. */
function fixture({ overrides = {} } = {}) {
  const calls = [];
  const logs = [];
  const server = { grants: new Map(), locked: false, now: () => Date.now() };
  const items = [{ id: "c1", label: "Mail", secret: SECRET, attributes: { username: "ada" } }];
  const app = walletComponent();
  const handlers = {};
  const alerts = [];
  Object.assign(app, {
    destroyed: false, keyringDir: "/k", t: value => value, el: () => node(),
    sidebarEl: node(), mainEl: node(), modalContainer: node(), gridEl: node(),
    log: { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a), debug: (...a) => logs.push(a) },
    async alertDialog(message) { alerts.push(String(message)); },
    renderSecretsGrid() {}, renderSidebar() {}, renderMain() {},
    rpc: async (method, params = {}) => {
      calls.push([method, params]);
      if (overrides[method]) return overrides[method](params);
      switch (method) {
        case "KeyringRpc.getDatabases": return [{ name: "Personal", path: "/k/p.db", isDefault: true, locked: server.locked }];
        case "KeyringRpc.getSecrets": return server.locked ? { success: false } : { success: true, items: items.map(({ secret, ...rest }) => ({ ...rest, hasSecret: Boolean(secret) })) };
        case "KeyringRpc.confirmOwnPassword": {
          if (params.password !== LOGIN_PW) return { ok: false, code: "PASSWORD_WRONG" };
          const grant = `g${server.grants.size + 1}`;
          server.grants.set(grant, server.now() + GRACE_MS);
          return { ok: true, grant, expiresAt: server.now() + GRACE_MS, graceMs: GRACE_MS };
        }
        case "KeyringRpc.revealSecret": {
          const until = server.grants.get(params.grant);
          if (!until || until <= server.now()) return { ok: false, code: "REAUTH_REQUIRED" };
          return { ok: true, secret: items.find(i => i.id === params.itemId).secret };
        }
        case "KeyringRpc.endRevealGrant": server.grants.delete(params.grant); return { ok: true };
        case "KeyringRpc.lockDatabase": server.locked = true; server.grants.clear(); return { success: true };
        case "KeyringRpc.reportSecretOnScreen": return { success: true };
        case "ClipboardRpc.write": return { ok: true };
        default: throw new Error(`unexpected RPC ${method}`);
      }
    }
  });
  app.appClient = { socket: { on: (name, fn) => { handlers[name] = fn; }, off() {} } };
  app.initializeCapabilities(); app.markCapabilitiesReady();
  return { app, calls, logs, server, handlers, alerts, load: () => app.loadDatabases() };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const revealCalls = calls => calls.filter(([m]) => m === "KeyringRpc.revealSecret");
const clipboardWrites = calls => calls.filter(([m]) => m === "ClipboardRpc.write");

test("the listing the Wallet loads never carries a stored value", async () => {
  const f = fixture(); await f.load();
  assert.equal(f.app.secrets[0].hasSecret, true);
  assert.ok(!JSON.stringify(f.app.secrets).includes(SECRET));
});

test("Show without a fresh password check asks for the login password and reveals nothing", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1");
  await tick();
  assert.ok(f.app.reauthPrompt, "the own-password prompt is open");
  assert.equal(f.app.reauthPrompt.purpose, "reveal");
  assert.equal(revealCalls(f.calls).length, 0, "no value is asked for before the password check");
  assert.equal(f.app.revealedSecrets.has("c1"), false);
  f.app.cancelReauth();
  assert.equal(await shown, false);
  assert.equal(f.app.revealedSecrets.has("c1"), false, "cancelling leaves it hidden");
  assert.equal(revealCalls(f.calls).length, 0);
});

test("Copy without a fresh password check asks for the login password and writes nothing", async () => {
  const f = fixture(); await f.load();
  const copied = f.app.copyCredentialField(f.app.secrets[0], "secret");
  await tick();
  assert.equal(f.app.reauthPrompt?.purpose, "copy");
  f.app.cancelReauth();
  assert.equal(await copied, false);
  assert.equal(clipboardWrites(f.calls).length, 0);
});

test("a wrong password keeps asking; the right one reveals, and within the grace a copy needs no retyping", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1");
  await tick();
  assert.equal(await f.app.submitReauth("wrong"), false);
  assert.ok(f.app.reauthPrompt, "still asking after a wrong password");
  assert.ok(f.app.reauthPrompt.error, "says the password is not right");
  assert.equal(await f.app.submitReauth(LOGIN_PW), true);
  assert.equal(await shown, true);
  assert.equal(f.app.reauthPrompt, null);
  assert.equal(f.app.revealedSecrets.has("c1"), true);
  assert.equal(f.app.revealedValues.get("c1"), SECRET);
  // the copy within the grace goes straight through, on the secret clipboard (sensitive, auto-cleared)
  assert.equal(await f.app.copyCredentialField(f.app.secrets[0], "secret"), true);
  assert.equal(f.app.reauthPrompt, null);
  assert.deepEqual(clipboardWrites(f.calls).at(-1)[1], { text: SECRET, secret: true });
  // the username is not a secret: no prompt, no reveal call
  const before = revealCalls(f.calls).length;
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const typed = [];
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (v) => { typed.push(v); } } }, configurable: true });
  try { await f.app.copyCredentialField(f.app.secrets[0], "username"); }
  finally { if (saved) Object.defineProperty(globalThis, "navigator", saved); else delete globalThis.navigator; }
  assert.deepEqual(typed, ["ada"]);
  assert.equal(revealCalls(f.calls).length, before);
  assert.equal(f.app.reauthPrompt, null);
});

test("the grace expires after two minutes: the next Show asks again", async () => {
  mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  try {
    const f = fixture(); await f.load();
    const first = f.app.toggleReveal("c1"); await tick();
    await f.app.submitReauth(LOGIN_PW); await first;
    f.app.toggleReveal("c1", false);
    mock.timers.tick(GRACE_MS - 1_000);
    assert.equal(await f.app.toggleReveal("c1", true), true, "still inside the grace");
    f.app.toggleReveal("c1", false);
    mock.timers.tick(2_000);
    const again = f.app.toggleReveal("c1", true); await tick();
    assert.ok(f.app.reauthPrompt, "asks again after the grace");
    f.app.cancelReauth(); await again;
  } finally { mock.timers.reset(); }
});

test("locking the keyring ends the grace and hides shown values", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1"); await tick();
  await f.app.submitReauth(LOGIN_PW); await shown;
  await f.app.applicationContract.execute("wallet.database.lock", {});
  assert.equal(f.app.revealGrant, null);
  assert.equal(f.app.revealedValues.size, 0);
});

test("a session lock (server ends every grant) clears this window's grace and hides shown values", async () => {
  const f = fixture(); await f.load();
  await f.app.initializeSocketHandlers?.();
  const shown = f.app.toggleReveal("c1"); await tick();
  await f.app.submitReauth(LOGIN_PW); await shown;
  f.server.grants.clear();
  f.handlers["keyring:reveal-grants-ended"]?.({ reason: "session-lock" }) ?? f.app.onRevealGrantsEnded({ reason: "session-lock" });
  assert.equal(f.app.revealGrant, null);
  assert.equal(f.app.revealedSecrets.size, 0);
  assert.equal(f.app.revealedValues.size, 0);
});

test("closing the window ends its grant on the server", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1"); await tick();
  await f.app.submitReauth(LOGIN_PW); await shown;
  f.app.destroy();
  assert.ok(f.calls.some(([m, p]) => m === "KeyringRpc.endRevealGrant" && p.grant === "g1"));
  assert.equal(f.server.grants.size, 0);
});

test("an Assistant-approved reveal still asks for the login password before showing", async () => {
  const f = fixture(); await f.load();
  f.app.renderModals = () => {};
  f.app.approvalPrompt = { kind: "reveal", id: "c1", field: "secret", label: "Mail", path: "/k/p.db" };
  f.app.approveRequestedAction(true); await tick(); await tick();
  assert.equal(f.app.reauthPrompt?.purpose, "reveal");
  assert.equal(f.app.revealedSecrets.has("c1"), false);
  await f.app.submitReauth(LOGIN_PW); await tick(); await tick();
  assert.equal(f.app.revealedSecrets.has("c1"), true);
});

test("the password prompt is human-only, and neither the password nor a value reaches a log or the agent state", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1"); await tick();
  await f.app.submitReauth("wrong"); await f.app.submitReauth(LOGIN_PW); await shown;
  const text = JSON.stringify(f.logs) + JSON.stringify(f.app.applicationContract.read("wallet.state", {}).value) + JSON.stringify(f.app.applicationContract.read("wallet.request", {}).value);
  assert.ok(!text.includes(LOGIN_PW) && !text.includes(SECRET));
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsWalletApp.js", import.meta.url)), "utf8");
  assert.match(source, /osa-wallet-reauth[^\n]*\n[^\n]*data-human-only/u, "the own-password dialog is marked human-only");
  assert.match(source, /type="password" class="form-control reauth-password"/u);
});

// ---- review hardening: late results after a lock, close or keyring change; no unmarked clipboard ----
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const grantOk = { ok: true, grant: "late-grant", expiresAt: 0, graceMs: GRACE_MS };

test("the window sends its own window id with the check and the reveal (the server binds the grant to it)", async () => {
  const f = fixture(); await f.load();
  const shown = f.app.toggleReveal("c1"); await tick();
  await f.app.submitReauth(LOGIN_PW); await shown;
  const confirm = f.calls.find(([m]) => m === "KeyringRpc.confirmOwnPassword")[1];
  const reveal = revealCalls(f.calls)[0][1];
  assert.ok(confirm.windowId && confirm.windowId.length >= 16);
  assert.equal(reveal.windowId, confirm.windowId);
  assert.notEqual(fixture().app.revealWindowId, f.app.revealWindowId, "each window has its own id");
});

test("a lock while the password check is in flight closes the prompt and ignores the late success", async () => {
  const pending = deferred();
  const f = fixture({ overrides: { "KeyringRpc.confirmOwnPassword": () => pending.promise } }); await f.load();
  const shown = f.app.toggleReveal("c1"); await tick();
  const submitted = f.app.submitReauth(LOGIN_PW); await tick();
  f.app.onRevealGrantsEnded({ reason: "session-lock" });   // the lock lands mid-check
  assert.equal(f.app.reauthPrompt, null, "the pending prompt is closed by the lock");
  assert.equal(await shown, false);
  pending.resolve(grantOk);
  assert.equal(await submitted, false);
  assert.equal(f.app.revealGrant, null, "the late grant is not kept");
  assert.equal(revealCalls(f.calls).length, 0);
});

test("a pending prompt is closed when the server ends every grant", async () => {
  const f = fixture(); await f.load();
  f.app.bindKeyringEvents(f.app.appClient.socket);   // what initialize() wires
  const copied = f.app.copyCredentialField(f.app.secrets[0], "secret"); await tick();
  assert.ok(f.app.reauthPrompt);
  f.handlers["keyring:reveal-grants-ended"]({ reason: "keyring-lock" });
  assert.equal(f.app.reauthPrompt, null);
  assert.equal(await copied, false);
  assert.equal(clipboardWrites(f.calls).length, 0);
});

for (const [name, interrupt] of [
  ["a lock", (app) => app.onRevealGrantsEnded({ reason: "keyring-lock" })],
  ["closing the window", (app) => app.destroy()],
  ["switching to another keyring", (app) => { app.activeKeyring = { name: "Work", path: "/k/w.db", locked: false }; app.secretsGeneration += 1; }],
]) {
  test(`${name} while a reveal or copy is in flight drops the late value`, async () => {
    for (const action of ["reveal", "copy"]) {
      const pending = deferred();
      const f = fixture({ overrides: { "KeyringRpc.revealSecret": () => pending.promise } }); await f.load();
      f.app.revealGrant = { grant: "g-held", expiresAt: Date.now() + 60_000 };
      const running = action === "reveal" ? f.app.toggleReveal("c1") : f.app.copyCredentialField(f.app.secrets[0], "secret");
      await tick();
      interrupt(f.app);
      pending.resolve({ ok: true, secret: SECRET });
      assert.equal(await running, false, `${action}: dropped`);
      assert.equal(f.app.revealedValues.size, 0, `${action}: nothing shown`);
      assert.equal(clipboardWrites(f.calls).length, 0, `${action}: nothing copied`);
    }
  });
}

test("a failed secret clipboard write never falls back to a plain copy; the person sees an error", async () => {
  const f = fixture({ overrides: { "ClipboardRpc.write": () => ({ ok: false }) } }); await f.load();
  f.app.revealGrant = { grant: "g1", expiresAt: Date.now() + 60_000 };
  f.server.grants.set("g1", Date.now() + 60_000);
  const plain = [];
  const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (v) => { plain.push(v); }, readText: async () => "" } }, configurable: true });
  try {
    assert.equal(await f.app.copyCredentialField(f.app.secrets[0], "secret"), false);
    const thrown = fixture({ overrides: { "ClipboardRpc.write": () => { throw new Error("no clipboard service"); } } }); await thrown.load();
    thrown.app.revealGrant = { grant: "g1", expiresAt: Date.now() + 60_000 };
    thrown.server.grants.set("g1", Date.now() + 60_000);
    assert.equal(await thrown.app.copyCredentialField(thrown.app.secrets[0], "secret"), false);
    assert.equal(thrown.alerts.length, 1);
  } finally { if (saved) Object.defineProperty(globalThis, "navigator", saved); else delete globalThis.navigator; }
  assert.deepEqual(plain, [], "no unmarked write of the password");
  assert.equal(f.alerts.length, 1, "a visible error");
  assert.ok(!f.alerts[0].includes(SECRET));
});

test("an export that the disk did not confirm is not told as safe", async () => {
  for (const notConfirmed of [true, false]) {
    const f = fixture({ overrides: { "KeyringRpc.exportDatabase": () => ({ ok: true, count: 2, path: "/m/k.json", ...(notConfirmed ? { notConfirmed } : {}) }) } }); await f.load();
    const made = new Map(), at = key => { if (!made.has(key)) made.set(key, { value: "a long passphrase", style: {}, on: {}, addEventListener(name, fn) { this.on[name] = fn; }, focus() {} }); return made.get(key); };
    f.app.el = () => ({ setAttribute() {}, querySelector: at });
    f.app.liveRevealGrant = () => "g1";
    f.app.renderExportDialog();
    await at(".btn-save-dialog").on.click();
    assert.equal(f.alerts.length, 1);
    assert.equal(f.alerts[0].includes("the disk did not confirm it"), notConfirmed);
  }
});
