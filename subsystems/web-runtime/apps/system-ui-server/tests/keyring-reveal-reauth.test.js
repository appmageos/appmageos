// Revealing or copying a saved password needs the person's own login password, checked at the
// service boundary (not only in the Wallet UI): the listing never carries a stored value, and the
// one method that returns a value needs a fresh re-authentication grant (2 minutes). Grants end on
// a keyring lock, a session lock, or when the Wallet window closes. The Assistant is refused.
// Run with bun (the RPC class uses decorators).
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import KeyringService from "../src/server/services/KeyringService.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";
import { isAssistantSelfService } from "../src/core/agent-self-services.js";

// The RPC class uses decorators: bun loads it; plain node (the package's node --test run) cannot,
// so the RPC-level tests skip there and the service-level ones still run.
const KeyringRpc = await import("../src/server/rpc/KeyringRpc.js").then((m) => m.default, () => null);
const rpcSkip = KeyringRpc ? false : "needs decorator support (run with bun)";

const SECRET = "STORED-SECRET-ABC";
const LOGIN_PW = "own-login-password";
const DB = "/k/p.db";

function service() {
  const logs = [];
  const emitted = [];
  const s = Object.create(KeyringService.prototype);
  Object.assign(s, {
    unlockedDatabases: new Map([[DB, { items: [{ id: "c1", label: "Mail", secret: SECRET, attributes: { username: "ada" } }, { id: "c2", label: "Empty", secret: "", attributes: {} }] }]]),
    databaseKeys: new Map(),
    registeredKeyrings: [{ name: "P", path: DB, isDefault: true }],
    appServer: { io: { emit: (name, data) => emitted.push([name, data]) } },
    log: { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a), debug: (...a) => logs.push(a) },
    passwordCheck: async (pw) => pw === LOGIN_PW,
    emitKeyringsChanged() {}
  });
  return { s, logs, emitted };
}
// A connection (the RPC socket facade): an id and its "disconnect" event.
function conn(id) {
  const handlers = new Map();
  return { id, on: (name, fn) => { handlers.set(name, [...(handlers.get(name) || []), fn]); }, fire: (name) => (handlers.get(name) || []).forEach(fn => fn()) };
}
const A = conn("conn-A");
const W = "window-1";
const ctx = (socket = A) => ({ socket });
function rpcFor(s, socket = A) {
  const rpc = Object.create(KeyringRpc.prototype);
  rpc.appServer = { getService: async () => s };
  rpc.socket = socket;
  return rpc;
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test("KeyringRpc.getSecrets never returns a stored value, only whether one exists", { skip: rpcSkip }, async () => {
  const { s } = service();
  const out = await rpcFor(s).getSecrets({ path: DB });
  assert.equal(out.success, true);
  assert.deepEqual(out.items.map(i => [i.id, i.hasSecret]), [["c1", true], ["c2", false]]);
  assert.ok(!JSON.stringify(out).includes(SECRET));
  assert.equal(out.items[0].attributes.username, "ada", "labels and attributes stay");
  assert.equal((await s.getSecrets({ path: DB })).items[0].secret, SECRET, "in-process callers (Secret Service, autofill) are unchanged");
});

test("revealSecret without a re-authentication is refused and returns no value", { skip: rpcSkip }, async () => {
  const { s } = service();
  for (const grant of [undefined, "", "made-up"]) {
    const out = await rpcFor(s).revealSecret({ path: DB, itemId: "c1", grant, windowId: W });
    assert.equal(out.ok, false);
    assert.equal(out.code, "REAUTH_REQUIRED");
    assert.ok(!JSON.stringify(out).includes(SECRET));
  }
});

test("a wrong login password gives no grant; the right one allows a reveal", { skip: rpcSkip }, async () => {
  const { s } = service();
  const rpc = rpcFor(s);
  const wrong = await rpc.confirmOwnPassword({ password: "nope", windowId: W });
  assert.deepEqual(wrong, { ok: false, code: "PASSWORD_WRONG" });
  const right = await rpc.confirmOwnPassword({ password: LOGIN_PW, windowId: W });
  assert.equal(right.ok, true);
  assert.equal(typeof right.grant, "string");
  assert.ok(right.grant.length >= 32);
  assert.equal(right.graceMs, 120_000);
  assert.deepEqual(await rpc.revealSecret({ path: DB, itemId: "c1", grant: right.grant, windowId: W }), { ok: true, secret: SECRET });
  assert.equal((await rpc.revealSecret({ path: DB, itemId: "ghost", grant: right.grant, windowId: W })).code, "NOT_FOUND");
});

test("the grace is two minutes from the password check", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    const { s } = service();
    const { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx());
    mock.timers.tick(119_000);
    assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).ok, true);
    mock.timers.tick(1_001);
    assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).code, "REAUTH_REQUIRED");
  } finally { mock.timers.reset(); }
});

test("locking a keyring, a session lock, or closing the window ends the grace", { skip: rpcSkip }, async () => {
  const { s, emitted } = service();
  let { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx());
  await s.lockDatabase({ path: "/k/other.db" });
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).code, "REAUTH_REQUIRED", "any keyring lock ends every grant");
  assert.ok(emitted.some(([name]) => name === "keyring:reveal-grants-ended"), "open Wallet windows are told");

  ({ grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx()));
  s.sessionLockPresence().setLocked(true);   // what the session-lock watcher (lock screen / logind LockedHint) reports
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).code, "REAUTH_REQUIRED", "session lock");

  ({ grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx()));
  s.endRevealGrants("session-lock");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).code, "REAUTH_REQUIRED");

  ({ grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx()));
  const other = (await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx())).grant;
  await rpcFor(s).endRevealGrant({ grant });
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())).code, "REAUTH_REQUIRED", "closed window");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant: other, windowId: W }, ctx())).ok, true, "another window's grant is its own");
});

test("the lock-screen request also ends reveal grants", async () => {
  const source = await readFile(new URL("../src/server/rpc/SystemRpc.js", import.meta.url), "utf8");
  assert.match(source, /async lockSession\(\)[\s\S]{0,400}endRevealGrants(?:\?\.)?\("session-lock"\)/u);
  const session = await readFile(new URL("../src/server/services/DesktopSessionService.js", import.meta.url), "utf8");
  assert.match(session, /action === "lock"[\s\S]{0,300}endRevealGrants(?:\?\.)?\("session-lock"\)/u);
});

test("an agent actor is refused: no grant, no value, even with a person's grant", { skip: rpcSkip }, async () => {
  const { s } = service();
  const { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx());
  await assert.rejects(runAsAgent(() => s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx())), (e) => e.code === "HUMAN_ONLY");
  await assert.rejects(runAsAgent(() => s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx())), (e) => e.code === "HUMAN_ONLY");
  await assert.rejects(rpcFor(s).revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, { actor: "assistant" }), (e) => e.code === "HUMAN_ONLY", "the sandboxed os-cfg's marked actor");
  await assert.rejects(rpcFor(s).confirmOwnPassword({ password: LOGIN_PW, windowId: W }, { actor: "automation" }), (e) => e.code === "HUMAN_ONLY");
  for (const method of ["KeyringRpc.revealSecret", "KeyringRpc.confirmOwnPassword", "KeyringRpc.endRevealGrant"]) assert.equal(isAssistantSelfService(method), true, method);
  const source = await readFile(new URL("../src/server/rpc/KeyringRpc.js", import.meta.url), "utf8");
  for (const name of ["revealSecret", "confirmOwnPassword", "endRevealGrant"]) {
    const block = source.match(new RegExp(`@rpcMethod\\(\\{([\\s\\S]*?)\\}\\)\\s*async ${name}\\(`, "u"));
    assert.ok(block, name);
    assert.match(block[1], /agent: false/u, `${name} is agent: false`);
  }
});

test("no password, grant or stored value reaches a log", async () => {
  const { s, logs } = service();
  await s.confirmOwnPassword({ password: "wrong-typed", windowId: W }, ctx());
  const { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx());
  await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx());
  await s.revealSecret({ path: DB, itemId: "c1", grant: "bogus", windowId: W }, ctx());
  s.endRevealGrants("session-lock");
  const text = JSON.stringify(logs);
  for (const value of [LOGIN_PW, "wrong-typed", grant, SECRET]) assert.ok(!text.includes(value), value);
});

test("editing a credential without retyping its password keeps the stored one", async () => {
  const { s } = service();
  s.persistDatabase = async () => {};   // the encrypted write to disk is not under test here
  const out = await s.saveSecret({ path: DB, item: { id: "c1", label: "Mail 2", secret: "", attributes: {} }, keepSecret: true });
  assert.equal(out.success, true, out.error);
  assert.equal(s.unlockedDatabases.get(DB).items.find(i => i.id === "c1").secret, SECRET);
  assert.equal(s.unlockedDatabases.get(DB).items.find(i => i.id === "c1").label, "Mail 2");
});

// ---- review hardening: in-flight checks, connection binding, disconnect ----------------------------

test("a lock that lands while the password check is still running voids its result (no grant)", async () => {
  for (const lock of [(s) => s.lockDatabase({ path: DB }), (s) => s.endRevealGrants("session-lock"), (s) => s.sessionLockPresence().setLocked(true)]) {
    const { s } = service();
    const pam = deferred();
    s.passwordCheck = () => pam.promise;
    const pending = s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx());
    await lock(s);                  // the lock lands mid-check
    pam.resolve(true);              // PAM then says the password was right
    const out = await pending;
    assert.equal(out.ok, false, "a check that straddled a lock gives no grant");
    assert.equal(out.code, "LOCKED_DURING_CHECK");
    assert.equal(out.grant, undefined);
    assert.equal(s.revealGrants?.size || 0, 0);
  }
});

test("a grant is bound to the connection and window that asked: another connection or window is refused", async () => {
  const { s } = service();
  const B = conn("conn-B");
  const { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx(A));
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx(B))).code, "REAUTH_REQUIRED", "another connection holding the bearer string");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: "window-2" }, ctx(A))).code, "REAUTH_REQUIRED", "another window on the same connection");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, {})).code, "REAUTH_REQUIRED", "no connection at all");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx(A))).ok, true, "the owner still can");
  await s.endRevealGrant({ grant }, ctx(B));
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant, windowId: W }, ctx(A))).ok, true, "another connection cannot end it either");
  assert.equal((await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, {})).code, "NO_CONNECTION", "a grant needs a connection to bind to");
});

test("a disconnect ends that connection's grants, and a disconnect during the check gives no grant", async () => {
  const { s } = service();
  const C = conn("conn-C");
  const B = conn("conn-B2");
  const { grant } = await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx(C));
  const kept = (await s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx(B))).grant;
  C.fire("disconnect");
  assert.equal(s.revealGrants.has(grant), false, "gone after disconnect");
  assert.equal((await s.revealSecret({ path: DB, itemId: "c1", grant: kept, windowId: W }, ctx(B))).ok, true, "other connections keep theirs");
  const D = conn("conn-D");
  const pam = deferred();
  s.passwordCheck = () => pam.promise;
  const pending = s.confirmOwnPassword({ password: LOGIN_PW, windowId: W }, ctx(D));
  await Promise.resolve();
  D.fire("disconnect");
  pam.resolve(true);
  const out = await pending;
  assert.equal(out.ok, false);
  assert.equal(out.code, "CONNECTION_CLOSED");
});

test("website use history is bounded encrypted metadata and a card edit cannot forge or erase it", async () => {
  const { s } = service();
  const item = s.unlockedDatabases.get(DB).items[0];
  const origin = "https://example.test";
  Object.assign(item.attributes, { kind: "browser-password", origin });
  const event = { path: DB, id: item.id, threadId: "conversation", outcome: "filled", origin, secret: SECRET };
  let persisted;
  s.persistDatabase = async (path, db) => { assert.equal(path, DB); persisted = structuredClone(db); };
  for (const patch of [{ origin: origin + "/path" }, { id: "c2" }, { outcome: SECRET }, { threadId: "" }]) {
    assert.equal(await s.recordAssistantUse({ ...event, ...patch }), false);
  }
  assert.equal(persisted, undefined);
  for (let i = 0; i < 22; i++) {
    assert.ok(await s.recordAssistantUse({ ...event, threadId: "thread-" + i }));
  }
  const history = persisted.items[0].assistantUses;
  assert.equal(history.length, 20);
  assert.equal(history[0].threadId, "thread-21");
  assert.equal(history.at(-1).threadId, "thread-2");
  assert.deepEqual(Object.keys(history[0]).sort(), ["origin", "outcome", "threadId", "time"]);
  assert.ok(Number.isSafeInteger(history[0].time));
  assert.ok(!JSON.stringify(history).includes(SECRET));
  await s.saveSecret({ path: DB, keepSecret: true, item: { ...item, assistantUses: [{ threadId: "forged" }] } });
  assert.deepEqual((await s.listCredentials({ path: DB })).items[0].assistantUses, history);
  s.unlockedDatabases.clear();
  assert.equal(await s.recordAssistantUse(event), false);
});
