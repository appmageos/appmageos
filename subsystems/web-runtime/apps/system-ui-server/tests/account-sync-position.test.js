// How far this computer has read, and what it last agreed on, belongs to one account at one portal. Every
// account counts its changes by itself: with the position of another one, its records would never be asked for.
// And what is on this computer goes to another account only when the person turns sync on for it.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { withHomes, computer, fakePortal } from "./helpers/sync-harness.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";

const loginOf = (subscriptionId) => ({ attributes: { subscriptionId, email: "person@example.invalid" } });
const bookmark = (id) => ({ id, data: { title: id, url: `https://${id}.example.invalid/`, folder: "", icon: null } });
const ids = (list) => list.map(({ id }) => id).sort();
const onAccount = (portal) => ids(portal.live("bookmarks"));

/** A portal that notes from where on it was read. */
function notedPortal() {
  const portal = fakePortal(), read = portal.read;
  portal.asked = [];
  portal.read = (collection, since = 0) => { if (collection === "bookmarks") portal.asked.push(since); return read(collection, since); };
  return portal;
}

/** This computer has synced for a while with the first account; another computer syncs with a second, newer one. */
async function setup(home) {
  const first = notedPortal(), second = notedPortal(), notes = [];
  const now = { portal: first, login: loginOf("sub-first"), portalUrl: "http://portal.test" };
  const make = async () => {
    const svc = await computer({ portal: first, home: path.join(home, "here"), keyStore: make.keys, signedIn: () => now, notes });
    svc.portalOverride = async () => now.portal;
    return svc;
  };
  make.keys = memoryStore();
  const here = await make();
  await here.setSync({ on: true });
  const own = [bookmark("own-1"), bookmark("own-2")];
  for (let i = 0; i < 6; i += 1) await here.reconcile("bookmarks", [...own, bookmark(`passing-${i}`)]);
  await here.reconcile("bookmarks", own, { deleted: [0, 1, 2, 3, 4, 5].map((i) => ({ id: `passing-${i}`, at: Date.now() })) });
  const other = await computer({ portal: second, home: path.join(home, "other") });
  await other.setSync({ on: true });
  await other.reconcile("bookmarks", [bookmark("theirs-1"), bookmark("theirs-2")]);
  return { first, second, now, here, other, own, make, notes };
}

const stateOf = async (svc) => JSON.parse(await readFile(path.join(svc.dir(), "state.json"), "utf8"));

/** Everything a portal was asked or sent. */
function traffic(portal) {
  const seen = [];
  for (const name of ["read", "write", "info", "collections", "rotate", "wipe"]) {
    const real = portal[name];
    portal[name] = (...args) => { seen.push(name); return real.apply(portal, args); };
  }
  return seen;
}

const CHANGES = {
  "another account": (second) => ({ portal: second, login: loginOf("sub-second") }),
  "the same account at another portal": (second) => ({ portal: second, portalUrl: "https://other-portal.example.invalid" }),
};

for (const [what, change] of Object.entries(CHANGES)) {
  test(`${what}: sync turns itself off, nothing is sent or read, and it says so once`, () => withHomes(async (home) => {
    const { second, now, here, own, notes } = await setup(home);
    const seen = traffic(second);
    Object.assign(now, change(second));
    const shown = await here.status();
    assert.equal(shown.on, false, "the page shows it at once");
    assert.equal(shown.offReason, "account");
    assert.equal(shown.chosen, false, "turning it on asks what to sync, as at the first time");
    await assert.rejects(here.syncNow().then((r) => { if (r.ok === false) throw r; }), ({ code }) => ["SYNC_ACCOUNT_CHANGED", "SYNC_OFF"].includes(code));
    assert.equal((await here.reconcile("bookmarks", own)).off, true);
    await here.runTick("fast"); await here.runTick("background");
    assert.deepEqual(seen, []);
    assert.equal((await stateOf(here)).on, false);
    assert.equal(notes.length, 1);
    assert.match(notes[0].text, /^You signed in with another AppMage Account\. Sync is off/u);
  }));

  test(`${what}: turned on there, it is read from its beginning and gets what this computer has`, () => withHomes(async (home) => {
    const { first, second, now, here, other, own } = await setup(home);
    const before = first.rows.size;
    Object.assign(now, change(second));
    await here.reconcile("bookmarks", own).catch(() => {});
    await here.useSyncCode((await other.syncCode()).code);
    const on = await here.setSync({ on: true, chosen: true });
    assert.equal(on.on, true);
    assert.equal(on.offReason, undefined);
    const result = await here.reconcile("bookmarks", own);
    assert.deepEqual(ids(result.items), ["own-1", "own-2", "theirs-1", "theirs-2"]);
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(onAccount(second), ["own-1", "own-2", "theirs-1", "theirs-2"]);
    assert.equal(first.rows.size, before, "nothing more went to the first account");
  }));
}

// Each way that reaches the account, as the first thing that is done with another one.
const WAYS = {
  syncNow: (s) => s.syncNow(), computers: (s) => s.computers(), usage: (s) => s.usage(), keyRequests: (s) => s.keyRequests(),
  settings: (s) => s.syncSettings(), wifi: (s) => s.syncPersonal("wifi"), requestKey: (s) => s.requestKey(), checkKeyGrant: (s) => s.checkKeyGrant(),
  startOver: (s) => s.startOver(), removeComputer: (s) => s.removeComputer({ computerId: "pc-1" }), otherTabs: (s) => s.otherTabs(),
};
for (const [name, way] of Object.entries(WAYS)) {
  test(`${name} stops at another account`, () => withHomes(async (home) => {
    const { second, now, here } = await setup(home);
    const seen = traffic(second);
    Object.assign(now, CHANGES["another account"](second));
    await Promise.resolve(way(here)).catch(() => {});
    await here.serial(async () => {}).catch(() => {}); // what is asked next at the latest
    assert.deepEqual(seen, [], name);
    assert.equal((await stateOf(here)).on, false, name);
  }));
}

test("back in the earlier account it stays off until it is turned on", () => withHomes(async (home) => {
  const { first, second, now, here, own } = await setup(home);
  const login = now.login;
  Object.assign(now, CHANGES["another account"](second));
  await here.reconcile("bookmarks", own).catch(() => {});
  Object.assign(now, { portal: first, login });
  assert.equal((await here.reconcile("bookmarks", own)).off, true);
  assert.equal((await here.status()).on, false);
  await here.setSync({ on: true, chosen: true });
  assert.deepEqual(ids((await here.reconcile("bookmarks", own)).items), ["own-1", "own-2"]);
}));

test("changed while sync was off: turning it on is a first link, and it stays on", () => withHomes(async (home) => {
  const { second, now, here, other, own, notes } = await setup(home);
  await here.setSync({ on: false });
  Object.assign(now, CHANGES["another account"](second));
  await here.useSyncCode((await other.syncCode()).code);
  await here.setSync({ on: true, chosen: true });
  assert.deepEqual(ids((await here.reconcile("bookmarks", own)).items), ["own-1", "own-2", "theirs-1", "theirs-2"]);
  assert.equal((await here.status()).on, true);
  assert.deepEqual(notes, []);
}));

test("marks of what was deleted, and a half done change of the key, end with the account they belong to", () => withHomes(async (home) => {
  const { second, now, here } = await setup(home);
  await here.noteDeleted("wifi", ["Home"]);
  await here.saveRotation({ id: "r1", from: 0, to: 1, keyId: "k", step: "prepared", removed: { id: "pc-1", name: "Old" } });
  const seen = traffic(second);
  Object.assign(now, CHANGES["another account"](second));
  await here.syncNow().catch(() => {});
  await here.serial(async () => {});
  assert.deepEqual((await stateOf(here)).deleted, {});
  assert.equal(await here.loadRotation(), null);
  assert.deepEqual(seen, []);
}));

test("signed out and in again with the same account: it goes on where it was", () => withHomes(async (home) => {
  const { first, now, here, own } = await setup(home);
  const login = now.login;
  now.login = null;
  await here.reconcile("bookmarks", own);
  now.login = login;
  first.asked.length = 0;
  await here.reconcile("bookmarks", own);
  assert.ok(first.asked.length && first.asked.every((since) => since > 0), `asked from ${first.asked}`);
}));

test("a position from before the update counts as the present account's: nothing is read again", () => withHomes(async (home) => {
  const { first, second, now, here, own, make } = await setup(home);
  delete here.state.account;
  await here.saveState();
  first.asked.length = 0;
  const updated = await make();
  await updated.reconcile("bookmarks", own);
  assert.ok(first.asked.length && first.asked.every((since) => since > 0), `asked from ${first.asked}`);
  Object.assign(now, CHANGES["another account"](second));
  assert.equal((await updated.status()).on, false, "from then on it is known whose it is");
}));

test("another account is chosen in the middle of a sync: that sync stops before anything is sent", () => withHomes(async (home) => {
  const { second, now, here, own } = await setup(home);
  const seen = traffic(second);
  here.portalOverride = async () => { Object.assign(now, CHANGES["another account"](second)); return second; };
  await assert.rejects(here.reconcile("bookmarks", own), { code: "SYNC_ACCOUNT_CHANGED" });
  assert.equal((await here.reconcile("bookmarks", own)).off, true);
  assert.deepEqual(seen, []);
}));
