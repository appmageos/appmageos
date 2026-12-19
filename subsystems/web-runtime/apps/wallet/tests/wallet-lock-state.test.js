// The title bar's lock items (they replaced the in-page header control) show the selected
// database's state unmistakably (icon and words), their action matches that state, and they follow
// lock/unlock made anywhere else (another app such as the Browser, a lock from the keyring service)
// through keyrings-changed.
import test from "node:test";
import assert from "node:assert/strict";
import { walletComponent } from "./helpers/wallet-component-fixture.js";

function makeDom() {
  const html = [];
  const node = () => {
    const store = {};
    return new Proxy(function () {}, {
      get: (_t, key) => {
        if (key === "classList") return { add() {}, remove() {}, toggle() {}, contains: () => false };
        if (key === "style" || key === "dataset") return store[key] ??= {};
        if (key in store) return store[key];
        if (key === Symbol.toPrimitive) return () => "";
        return node();
      },
      set: (_t, key, value) => { store[key] = value; if (key === "innerHTML") html.push(String(value)); return true; },
      apply: () => node()
    });
  };
  return { node, html };
}

function fixture({ locked = false } = {}) {
  const dom = makeDom();
  const db = { name: "Personal", path: "/k/p.db", isDefault: true, locked };
  const calls = [];
  const app = walletComponent();
  Object.assign(app, {
    destroyed: false, keyringDir: "/k", t: value => value, el: () => dom.node(),
    sidebarEl: dom.node(), mainEl: dom.node(), modalContainer: dom.node(), gridEl: dom.node(),
    log: { info() {}, warn() {}, error() {}, debug() {} }, async alertDialog() {},
    rpc: async (method, params = {}) => {
      calls.push([method, params]);
      switch (method) {
        case "KeyringRpc.getDatabases": return [{ ...db }];
        case "KeyringRpc.getSecrets": return db.locked ? { success: false } : { success: true, items: [] };
        case "KeyringRpc.lockDatabase": db.locked = true; return { success: true };
        case "KeyringRpc.reportSecretOnScreen": return { success: true };
        default: throw new Error(`unexpected RPC ${method}`);
      }
    }
  });
  let syncs = 0;
  app.titlebar = { sync() { syncs += 1; } };
  app.initializeCapabilities(); app.markCapabilitiesReady();
  return { app, dom, db, calls, syncs: () => syncs };
}

/** What the bar shows for the lock state: the one lock item not hidden, with its label, icon and command. */
function lockItem(app) {
  const items = app.titlebarSpec().trailing.filter(item => item.id === "wallet.database.lock" || item.id === "wallet.database.unlock");
  const shown = items.filter(item => !item.hidden());
  assert.equal(shown.length, 1, "exactly one lock item shows at a time");
  return shown[0];
}

test("unlocked: an open lock, 'Unlocked: Lock now', bound to wallet.database.lock", async () => {
  const f = fixture(); await f.app.loadDatabases();
  const item = lockItem(f.app);
  assert.equal(item.id, "wallet.database.lock");
  assert.equal(item.command, "wallet.database.lock");
  assert.equal(item.icon, "unlock-fill");
  assert.equal(item.label, "Unlocked: Lock now");
  assert.ok(!item.humanOnly);
});

test("locked: a closed lock, 'Locked', human-only (unlocking needs the passphrase), never a command", async () => {
  const f = fixture({ locked: true }); await f.app.loadDatabases();
  const item = lockItem(f.app);
  assert.equal(item.id, "wallet.database.unlock");
  assert.equal(item.humanOnly, true);
  assert.equal(item.command, undefined, "no command unlocks: the person types the passphrase");
  assert.equal(item.icon, "lock-fill");
  assert.equal(item.label, "Locked");
});

test("the tones use the shared theme tokens, never hard-coded colours, and keep body-colour text (AA in light and dark)", async () => {
  const { OsWalletApp } = await import("../src/client/components/OsWalletApp.js");
  const css = OsWalletApp.LOCK_STATE_STYLES;
  const rule = (id) => (css.match(new RegExp(`\\[data-tb-item="${id.replace(/\./gu, "\\.")}"\\] > \\.oas-tb-item\\s*\\{([^}]*background[^}]*)\\}`, "u")) || [])[1] || "";
  assert.match(rule("wallet.database.unlock"), /var\(--os-success\)/u, "locked is the safe state: the success (calm green) token");
  assert.match(rule("wallet.database.lock"), /var\(--os-warning\)/u, "unlocked is the exposed state: the warning (amber) token");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/iu, "no hex colours");
  for (const id of ["wallet.database.unlock", "wallet.database.lock"]) assert.match(rule(id), /color:\s*var\(--bs-body-color\)/u, `${id}: text stays the body colour`);
});

test("the action matches the state: unlocked locks through its command; locked never calls lock and goes to the passphrase field", async () => {
  const f = fixture(); await f.app.loadDatabases();
  await f.app.titlebarCommand(lockItem(f.app).command, {});
  assert.ok(f.calls.some(([m]) => m === "KeyringRpc.lockDatabase"), "unlocked -> lock now");
  assert.equal(f.app.activeKeyring.locked, true);
  const g = fixture({ locked: true }); await g.app.loadDatabases();
  let focused = 0;
  g.app.mainEl = { querySelector: (sel) => (sel === ".unlock-passphrase" ? { focus: () => { focused += 1; } } : null) };
  await lockItem(g.app).onActivate();
  assert.ok(!g.calls.some(([m]) => m === "KeyringRpc.lockDatabase"), "locked -> no lock call");
  assert.equal(focused, 1, "locked -> the passphrase field to unlock");
});

test("a lock made elsewhere (Browser, keyring service) updates the bar live via keyrings-changed", async () => {
  const f = fixture(); await f.app.loadDatabases();
  const handlers = {};
  f.app.bindKeyringEvents({ on: (name, fn) => { handlers[name] = fn; }, off() {} });
  assert.equal(lockItem(f.app).id, "wallet.database.lock");
  const before = f.syncs();
  f.db.locked = true;   // locked by another app, not this window
  await handlers["keyrings-changed"]({});
  assert.equal(lockItem(f.app).id, "wallet.database.unlock");
  assert.ok(f.syncs() > before, "the bar re-read its items");
});
