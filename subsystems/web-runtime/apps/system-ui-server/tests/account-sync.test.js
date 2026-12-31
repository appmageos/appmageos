// Browser sync across the account's computers. Two computers share one fake portal (the
// same change-number/cursor/tombstone rules as OSPortal's SyncStore); the portal only ever holds
// ciphertext; newest edit wins; a delete reaches the other computer; per-computer tabs; the sync
// code moves the key; a sign-in without the sync scope is asked to sign in again.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SyncEngine, emptyMirror } from "../src/server/sync/SyncEngine.js";
import { newSyncKey, encryptRecord, decryptRecord, syncCodeOf, keyFromSyncCode, keyIdOf } from "../src/server/sync/SyncCrypto.js";
import AccountSyncService, { expiredVisits } from "../src/server/services/AccountSyncService.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";

function fakePortal() {
  const rows = new Map(); // `${collection}/${id}` -> { collection, id, payload, deleted, modified, device }
  let clock = 0;
  const api = {
    rows,
    async read(collection, since = 0) {
      const records = [...rows.values()].filter((r) => r.collection === collection && r.modified > since).sort((a, b) => a.modified - b.modified)
        .map(({ id, modified, deleted, payload, device }) => ({ id, modified, deleted, payload: deleted ? null : payload, device }));
      return { ok: true, records, cursor: records.length ? records.at(-1).modified : Number(since) || 0, more: false };
    },
    async write(collection, records, device) {
      const out = [];
      for (const r of records) {
        clock += 1;
        rows.set(`${collection}/${r.id}`, { collection, id: r.id, payload: r.deleted ? null : r.payload, deleted: Boolean(r.deleted), modified: clock, device });
        out.push({ id: r.id, modified: clock });
      }
      return { ok: true, records: out, cursor: clock };
    },
    async wipe() { rows.clear(); return { ok: true }; },
    async info() { return { ok: true, bytes: 0 }; },
  };
  return api;
}

const bm = (id, url, title = url) => ({ id, data: { title, url, folder: "" } });

test("the sync key encrypts each record for its place; the portal can't read or move it", () => {
  const key = newSyncKey();
  const payload = encryptRecord(key, "bookmarks", "b1", { data: { url: "https://secret.example/" } });
  assert.ok(!Buffer.from(payload, "base64url").toString("latin1").includes("secret.example"));
  assert.equal(decryptRecord(key, "bookmarks", "b1", payload).data.url, "https://secret.example/");
  assert.throws(() => decryptRecord(key, "bookmarks", "b2", payload), (e) => e.code === "SYNC_KEY_MISMATCH");
  assert.throws(() => decryptRecord(newSyncKey(), "bookmarks", "b1", payload), (e) => e.code === "SYNC_KEY_MISMATCH");
});

test("the sync code carries the key and catches typos", () => {
  const key = newSyncKey();
  const code = syncCodeOf(key);
  assert.match(code, /^([0-9A-Z]{4}-){13}[0-9A-Z]{4}$/u);
  assert.equal(keyIdOf(keyFromSyncCode(code.toLowerCase().replaceAll("-", " "))), keyIdOf(key));
  const typo = (code[0] === "A" ? "B" : "A") + code.slice(1);
  assert.throws(() => keyFromSyncCode(typo), (e) => e.code === "SYNC_CODE_INVALID");
  assert.throws(() => keyFromSyncCode("not a code"), (e) => e.code === "SYNC_CODE_INVALID");
});

/** The rule of a list that may miss records: only these were deleted. */
const held = (...ids) => ({ deletions: ids.map((id) => ({ id, at: Date.now() })) });

test("a bookmark added on one computer reaches the other; a delete follows; nothing waits after", async () => {
  const portal = fakePortal();
  const key = newSyncKey();
  const vm = new SyncEngine({ portal, key, device: "vm" });
  const aspen = new SyncEngine({ portal, key, device: "aspen" });
  let vmMirror = emptyMirror();
  let aspenMirror = emptyMirror();

  ({ mirror: vmMirror } = await vm.sync("bookmarks", vmMirror, [bm("b1", "https://a.example/")], held()));
  let r = await aspen.sync("bookmarks", aspenMirror, [], held());
  aspenMirror = r.mirror;
  assert.deepEqual(r.items.map((i) => i.data.url), ["https://a.example/"]);
  assert.equal(r.pushed, 0, "an empty computer joining must not delete what's synced");

  r = await aspen.sync("bookmarks", aspenMirror, [bm("b1", "https://a.example/"), bm("b2", "https://b.example/")], held());
  aspenMirror = r.mirror;
  r = await vm.sync("bookmarks", vmMirror, [bm("b1", "https://a.example/")], held());
  vmMirror = r.mirror;
  assert.deepEqual(r.items.map((i) => i.id).sort(), ["b1", "b2"]);

  // Delete on the VM: a test laptop drops it too.
  ({ mirror: vmMirror } = await vm.sync("bookmarks", vmMirror, [bm("b2", "https://b.example/")], held("b1")));
  r = await aspen.sync("bookmarks", aspenMirror, [bm("b1", "https://a.example/"), bm("b2", "https://b.example/")], held());
  aspenMirror = r.mirror;
  assert.deepEqual(r.items.map((i) => i.id), ["b2"]);
  // Both settled: nothing left to send.
  assert.equal((await aspen.sync("bookmarks", aspenMirror, [bm("b2", "https://b.example/")], held())).pushed, 0);
  for (const row of portal.rows.values()) assert.ok(row.deleted || !String(row.payload).includes("example"));
});

test("when one record changed on both computers, the newest edit wins on both", async () => {
  const portal = fakePortal();
  const key = newSyncKey();
  let t = 1000;
  const vm = new SyncEngine({ portal, key, device: "vm", now: () => t });
  const aspen = new SyncEngine({ portal, key, device: "aspen", now: () => t });
  let vmM = (await vm.sync("bookmarks", emptyMirror(), [bm("b1", "https://a.example/", "Old")], held())).mirror;
  let aspenM = (await aspen.sync("bookmarks", emptyMirror(), [], held())).mirror;
  // Offline edits: VM at t=2000, test laptop later at t=3000; the VM syncs first.
  t = 2000; vm.noteHeld(vmM, [bm("b1", "https://a.example/", "VM title")], []);
  t = 3000; aspen.noteHeld(aspenM, [bm("b1", "https://a.example/", "Aspen title")], []);
  vmM = (await vm.sync("bookmarks", vmM, null)).mirror;
  const a = await aspen.sync("bookmarks", aspenM, null);
  aspenM = a.mirror;
  assert.equal(a.items[0].data.title, "Aspen title", "the later edit stays");
  const v = await vm.sync("bookmarks", vmM, null);
  assert.equal(v.items[0].data.title, "Aspen title", "and reaches the computer with the older edit");
});

test("what a pull brought in before the app saw it is not read as the app deleting or reverting it", async () => {
  const portal = fakePortal();
  const key = newSyncKey();
  const vm = new SyncEngine({ portal, key, device: "vm" });
  const aspen = new SyncEngine({ portal, key, device: "aspen" });
  let vmM = (await vm.sync("bookmarks", emptyMirror(), [bm("b1", "https://a.example/"), bm("b3", "https://c.example/", "Old")], held())).mirror;
  let aspenM = (await aspen.sync("bookmarks", emptyMirror(), [], held())).mirror;
  // A test laptop adds b2, deletes b1 and renames b3.
  aspenM = (await aspen.sync("bookmarks", aspenM, [bm("b2", "https://b.example/"), bm("b3", "https://c.example/", "New")], held("b1"))).mirror;
  // The VM's background "sync now" pulls all that without the Browser (local = null)...
  vmM = (await vm.sync("bookmarks", vmM, null)).mirror;
  // ...then the Browser, still holding its old list, reconciles.
  const r = await vm.sync("bookmarks", vmM, [bm("b1", "https://a.example/"), bm("b3", "https://c.example/", "Old")], held());
  assert.deepEqual(r.items.map((i) => [i.id, i.data.title]).sort(), [["b2", "https://b.example/"], ["b3", "New"]]);
  assert.equal(r.pushed, 0, "nothing the Browser hadn't seen is sent back as its own change");
  const onAspen = await aspen.sync("bookmarks", aspenM, [bm("b2", "https://b.example/"), bm("b3", "https://c.example/", "New")], held());
  assert.deepEqual(onAspen.items.map((i) => i.id).sort(), ["b2", "b3"]);
  // Once delivered, a real delete here does go out.
  const after = await vm.sync("bookmarks", r.mirror, [bm("b3", "https://c.example/", "New")], held("b2"));
  assert.equal(after.pushed, 1);
});

test("a list that misses records deletes nothing: storage full, a restart, a second window with an older list", async () => {
  const portal = fakePortal(), key = newSyncKey();
  const here = new SyncEngine({ portal, key, device: "here" }), other = new SyncEngine({ portal, key, device: "other" });
  const all = Array.from({ length: 30 }, (_, i) => bm(`b${i}`, `https://s${i}.example/`));
  let mine = (await here.sync("bookmarks", emptyMirror(), all.slice(0, 2), held())).mirror;
  let theirs = (await other.sync("bookmarks", emptyMirror(), all, held())).mirror;
  // Everything arrives here, and nothing of it can be stored: the old list is handed over again, also after a restart.
  for (let i = 0; i < 3; i += 1) {
    const r = await here.sync("bookmarks", mine, all.slice(0, 2), held());
    mine = JSON.parse(JSON.stringify(r.mirror));
    assert.deepEqual([r.items.length, r.pushed, r.deleted], [30, 0, []]);
  }
  const r = await other.sync("bookmarks", theirs, all, held());
  theirs = r.mirror;
  assert.equal(r.items.length, 30, "all are there on the other computer");
  // An edit that could not be stored here is not sent back as if it were changed here.
  theirs = (await other.sync("bookmarks", theirs, [bm("b0", "https://s0.example/", "New name"), ...all.slice(1)], held())).mirror;
  for (let i = 0; i < 2; i += 1) {
    const again = await here.sync("bookmarks", mine, all.slice(0, 2), held());
    mine = again.mirror;
    assert.equal(again.items.find((item) => item.id === "b0").data.title, "New name");
  }
  // What the person deletes goes, on both, and an old copy does not bring it back.
  const gone = await here.sync("bookmarks", mine, all.slice(1, 2), held("b0"));
  assert.equal(gone.pushed, 1);
  for (let i = 0; i < 2; i += 1) {
    const after = await other.sync("bookmarks", theirs, [bm("b0", "https://s0.example/", "New name"), ...all.slice(1)], held());
    theirs = after.mirror;
    assert.deepEqual([after.items.length, after.deleted], [29, ["b0"]]);
  }
});

test("an app must name what was deleted", async () => {
  const engine = new SyncEngine({ portal: fakePortal(), key: newSyncKey(), device: "here" });
  await assert.rejects(engine.sync("bookmarks", emptyMirror(), []), /a missing record says nothing/u);
});

test("history: a shorter list deletes nothing; a page or a time that is deleted goes; what is too old leaves the account", () => withHomes(async (home) => {
  const svc = await service({ home: path.join(home, "a") });
  await svc.setSync({ on: true, kinds: { history: true } });
  const now = Date.now(), visit = (id, at) => ({ id, data: { url: `https://${id}.example/`, title: id, visitCount: 1, lastVisitTime: at } });
  const all = [visit("h1", now - 1000), visit("h2", now - 5000), visit("h3", now - 9_000_000), visit("h4", now - 9_500_000)];
  const names = async (...args) => (await svc.reconcile("history", ...args)).items.map((item) => item.id).sort();
  assert.deepEqual(await names(all), ["h1", "h2", "h3", "h4"]);
  assert.deepEqual(await names(all.slice(0, 1)), ["h1", "h2", "h3", "h4"], "the storage was full, the oldest visits went here");
  assert.deepEqual(await names(all.slice(0, 3), { deleted: [{ id: "h4", at: now }] }), ["h1", "h2", "h3"]);
  assert.deepEqual(await names([], { cleared: [{ from: now - 3_600_000, at: now }] }), ["h3"]);
  assert.deepEqual(await names([visit("h1", now - 1000)]), ["h3"], "an old copy brings nothing back");
  assert.deepEqual(await names([visit("h1", now + 1)]), ["h1", "h3"], "a new visit does");
  // Deleted, or the history cleared, and visited again before the account heard of it.
  assert.deepEqual(await names([visit("h1", now + 3)], { deleted: [{ id: "h1", at: now + 2 }] }), ["h1", "h3"]);
  assert.deepEqual(await names([visit("h1", now + 5)], { cleared: [{ from: 0, at: now + 4 }] }), ["h1"]);
  assert.deepEqual(await names([visit("h1", now + 5)]), ["h1"], "and it stays");
  const records = Object.fromEntries(Array.from({ length: 1002 }, (_, i) => [`v${i}`, { data: { lastVisitTime: now - i } }]));
  assert.deepEqual(expiredVisits({ ...records, old: { data: { lastVisitTime: now - 91 * 86_400_000 } } }, now), ["v1000", "v1001", "old"]);
}));

test("tabs: each computer writes only its own record and sees the others'", async () => {
  const portal = fakePortal();
  const key = newSyncKey();
  const vm = new SyncEngine({ portal, key, device: "vm" });
  const aspen = new SyncEngine({ portal, key, device: "aspen" });
  await vm.sync("tabs", emptyMirror(), [{ id: "vm", data: { name: "devvm", tabs: [{ url: "https://vm.example/" }] } }], { scope: "device" });
  const r = await aspen.sync("tabs", emptyMirror(), [{ id: "aspen", data: { name: "aspen", tabs: [{ url: "https://aspen.example/" }] } }], { scope: "device" });
  assert.deepEqual(r.items.map((i) => i.id).sort(), ["aspen", "vm"]);
  // A test laptop's own list never contains the VM's record, and that must not delete it.
  const again = await aspen.sync("tabs", r.mirror, [{ id: "aspen", data: { name: "aspen", tabs: [] } }], { scope: "device" });
  assert.ok(again.items.some((i) => i.id === "vm"));
  assert.ok(![...portal.rows.values()].some((row) => row.id === "vm" && row.deleted));
});

async function service({ scope = "account store ai sync", portal = fakePortal(), keyStore = memoryStore(), home, settings = null, clipboard = null, notes = null } = {}) {
  const svc = new AccountSyncService({ getService: async (name) => {
    if (name === "AppMageAccountService") return {
      accountSession: () => ({ current: async () => ({ token: "t", scope }) }),
      portalUrl: async () => "http://portal.test",
      status: async () => ({ signedIn: true, scope }),
    };
    throw new Error(`no ${name}`);
  } }, {});
  svc.homeOverride = home;
  // Each simulated computer keeps its own sync state. dir() honours XDG_DATA_HOME, which the
  // test environment (tests/test-env.js) and other suites set process-wide: with it, both
  // "computers" shared one state directory and the second already had the first's key.
  if (home) svc.dir = () => path.join(home, ".local", "share", "appmage", "sync");
  svc.keyStoreOverride = keyStore;
  if (settings) svc.settingsOverride = settings;
  if (clipboard) svc.clipboardOverride = clipboard;
  svc.notifyOverride = async (n) => { notes?.push(n); };
  svc.portalOverride = async () => {
    if (!scope.split(" ").includes("sync")) { const e = new Error("again"); e.code = "SYNC_SIGN_IN_AGAIN"; throw e; }
    return portal;
  };
  return svc;
}

test("the service: first computer makes the key; the second needs the sync code; then both sync", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
  try {
    const portal = fakePortal();
    const first = await service({ portal, home: path.join(home, "a") });
    await first.setSync({ on: true });
    const r1 = await first.reconcile("bookmarks", [bm("b1", "https://a.example/")]);
    assert.equal(r1.ok, true);
    const code = (await first.syncCode()).code;

    const second = await service({ portal, home: path.join(home, "b") });
    await second.setSync({ on: true });
    await assert.rejects(second.reconcile("bookmarks", []), (e) => e.code === "SYNC_NEEDS_CODE");
    assert.equal((await second.status()).lastError.code, "SYNC_NEEDS_CODE");
    await assert.rejects(second.useSyncCode(syncCodeOf(newSyncKey())), (e) => e.code === "SYNC_KEY_MISMATCH");
    await second.useSyncCode(code);
    const r2 = await second.reconcile("bookmarks", []);
    assert.deepEqual(r2.items.map((i) => i.data.url), ["https://a.example/"]);
    // History stays off unless the person turns it on.
    assert.equal((await second.reconcile("history", [])).off, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a sign-in made before sync existed is asked to sign in again, and nothing is sent", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
  try {
    const portal = fakePortal();
    const svc = await service({ scope: "account store ai machine:join", portal, home });
    await svc.setSync({ on: true });
    await assert.rejects(svc.reconcile("bookmarks", [bm("b1", "https://a.example/")]), (e) => e.code === "SYNC_SIGN_IN_AGAIN");
    assert.equal(portal.rows.size, 0);
    assert.equal((await svc.status()).allowed, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the real portal client refuses a token without the sync scope before any request", async () => {
  const svc = new AccountSyncService({ getService: async () => ({
    accountSession: () => ({ current: async () => ({ token: "t", scope: "account store" }) }),
    portalUrl: async () => "http://portal.test",
  }) }, {});
  let called = false;
  svc.fetchImpl = async () => { called = true; return { ok: true, json: async () => ({ ok: true }) }; };
  await assert.rejects(svc.portal(), (e) => e.code === "SYNC_SIGN_IN_AGAIN");
  assert.equal(called, false);
});

// ── slice 2: key hand-over, settings, copied text, own records ──
import { newKeyRequest, revealRequest, encodeRequest, decodeRequest, newKeyResponse, decodeResponse, handoverSession, sealKey, openKey } from "../src/server/sync/SyncHandover.js";
import { loadSettingsSchema, portableSettings } from "../src/server/helpers/os-config/SettingsSchema.js";

test("hand-over: both sides derive one code and the sealed key opens only on the new computer", async () => {
  const key = newSyncKey();
  const n = await newKeyRequest({ computer: "laptop" });
  const relayed = decodeRequest(encodeRequest(n.request));
  assert.equal(relayed.publicKey, undefined, "only the commitment goes out first");
  const e = await newKeyResponse(relayed, { responderId: "desk" });
  const answer = decodeResponse(encodeRequest(e.response));
  const revealed = decodeRequest(encodeRequest(revealRequest(n.request, n.publicKey)));
  const transcript = { requestId: n.request.requestId, commitment: n.request.commitment, newPublic: revealed.publicKey, existingPublic: answer.publicKey };
  const onExisting = await handoverSession({ privateKey: e.privateKey, peerPublic: revealed.publicKey, transcript: { ...transcript, commitment: e.commitment } });
  const onNew = await handoverSession({ privateKey: n.privateKey, peerPublic: answer.publicKey, transcript });
  assert.equal(onExisting.checkCode, onNew.checkCode);
  assert.match(onNew.checkCode, /^\d{3} \d{3}$/u);
  const sealed = sealKey(key, onExisting);
  assert.ok(!Buffer.from(sealed, "base64url").includes(key), "the portal never sees the key");
  assert.equal(openKey(sealed, onNew).toString("hex"), key.toString("hex"));
  const stranger = await newKeyRequest({ computer: "laptop" });
  const wrongSide = await handoverSession({ privateKey: stranger.privateKey, peerPublic: answer.publicKey,
    transcript: { requestId: stranger.request.requestId, commitment: stranger.request.commitment, newPublic: stranger.publicKey, existingPublic: answer.publicKey } });
  assert.throws(() => openKey(sealed, wrongSide), (err) => err.code === "SYNC_HANDOVER_INVALID");
});

async function withHomes(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
  try { return await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

test("a new computer gets the key when the person allows it on one that has it (no sync code)", () => withHomes(async (home) => {
  const portal = fakePortal();
  const notes = [];
  const first = await service({ portal, home: path.join(home, "a"), notes });
  await first.setSync({ on: true });
  await first.reconcile("bookmarks", [bm("b1", "https://a.example/")]);

  const second = await service({ portal, home: path.join(home, "b") });
  await second.setSync({ on: true });
  const status = await second.status();
  assert.equal(status.hasKey, false);
  assert.equal(status.waitingForKey.checkCode, null, "no code until the other computer has answered");
  assert.equal((await first.keyRequests()).requests.length, 0, "the first look only answers the request");
  const revealed = await second.checkKeyGrant();
  assert.equal(revealed.received, false, "nothing until the person allows it");
  const shown = (await second.status()).waitingForKey.checkCode;
  assert.match(shown, /^\d{3} \d{3}$/u);
  assert.equal(revealed.checkCode, shown);

  const { requests } = await first.keyRequests();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].checkCode, shown, "both computers show the same code");
  await first.fastTick();
  assert.match(notes[0].title, /Allow .* to sync\?/u);
  await assert.rejects(first.approveKeyRequest({ computerId: requests[0].computerId, requestId: "wrong" }), (e) => e.code === "SYNC_REQUEST_GONE");
  await first.approveKeyRequest(requests[0]);

  assert.equal((await second.checkKeyGrant()).received, true);
  assert.equal((await second.status()).hasKey, true);
  const r = await second.reconcile("bookmarks", []);
  assert.deepEqual(r.items.map((i) => i.data.url), ["https://a.example/"]);
  assert.equal((await first.keyRequests()).requests.length, 0, "the request is gone once used");
  for (const row of portal.rows.values()) if (["keygrant", "keyresp", "keyreq"].includes(row.collection) && !row.deleted) assert.fail(`the ${row.collection} record is removed after use`);
}));

test("a grant sealed with a different key than the account's is refused", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await service({ portal, home: path.join(home, "a") });
  await first.setSync({ on: true });
  await first.reconcile("bookmarks", []);
  const second = await service({ portal, home: path.join(home, "b") });
  await second.setSync({ on: true });
  await first.keyRequests();
  await second.checkKeyGrant();
  const secondId = (await second.loadState()).device.id;
  const answer = (await first.loadAnswers())[secondId];
  const request = decodeRequest([...portal.rows.values()].find((row) => row.collection === "keyreq" && row.id === secondId).payload);
  const session = await first.existingSideSession(request, answer);
  await portal.write("keygrant", [{ id: secondId, payload: sealKey(newSyncKey(), session) }], "intruder");
  await assert.rejects(second.checkKeyGrant(), (e) => e.code === "SYNC_KEY_MISMATCH");
  assert.equal((await second.status()).hasKey, false);
}));

test("a portal that swaps the new computer's key for its own gets no request shown and no grant", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await service({ portal, home: path.join(home, "a") });
  await first.setSync({ on: true });
  await first.reconcile("bookmarks", []);
  const second = await service({ portal, home: path.join(home, "b") });
  await second.setSync({ on: true });
  await first.keyRequests();
  await second.checkKeyGrant();
  const secondId = (await second.loadState()).device.id;
  const row = [...portal.rows.values()].find((r) => r.collection === "keyreq" && r.id === secondId);
  const honest = decodeRequest(row.payload);
  // The portal sees every relayed record and reveals a key of its own in place of the real one.
  const own = await newKeyRequest({ computer: honest.computer });
  await portal.write("keyreq", [{ id: secondId, payload: encodeRequest({ ...honest, publicKey: own.publicKey }) }], "portal");
  assert.equal((await first.keyRequests()).requests.length, 0, "a key that doesn't match the commitment is never offered to the person");
  await assert.rejects(first.approveKeyRequest({ computerId: secondId, requestId: honest.requestId }), (e) => e.code === "SYNC_HANDOVER_INVALID");
  for (const r of portal.rows.values()) if (r.collection === "keygrant" && !r.deleted) assert.fail("no grant is written");
}));

function fakeSettings(initial) {
  const groups = structuredClone(initial);
  return {
    groups,
    get: async (group) => structuredClone(groups[group] || {}),
    apply: async (group, changes) => {
      const next = { ...(groups[group] || {}) };
      for (const [k, v] of Object.entries(changes)) { if (v === undefined) delete next[k]; else next[k] = v; }
      groups[group] = next;
      return { skipped: [] };
    },
  };
}

const DEFAULTS = () => ({
  appearance: { accent: "#3b82f6", contrast: "normal", theme: "dark", uiFontSize: 14 },
  "desktop-behavior": { snapToEdges: true, keepAppsReady: true, notReadyApps: "" },
  keyboard: { launcher: "<super> KEY_R" },
  accessibility: { cursorSize: "normal" },
});

test("the schema declares what is portable; this computer's own settings never are", async () => {
  const groups = portableSettings(await loadSettingsSchema());
  const desktop = groups.find((g) => g.group === "desktop-behavior");
  assert.ok(desktop.keys.includes("snapToEdges"));
  assert.ok(!desktop.keys.includes("keepAppsReady") && !desktop.keys.includes("notReadyApps"));
  assert.ok(groups.find((g) => g.group === "appearance").keys.includes("themeId"));
  assert.equal(groups.find((g) => g.group === "keyboard").keys, null);
  for (const g of ["display", "file-index", "dock", "panel", "supernet", "greeter"]) assert.ok(!groups.some((x) => x.group === g), `${g} stays on this computer`);
});

test("settings follow the person: a new computer adopts them, then changes go both ways", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  a.groups.appearance.accent = "#22c55e";
  a.groups["desktop-behavior"].keepAppsReady = false;
  const first = await service({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  const code = (await first.syncCode()).code;

  const b = fakeSettings(DEFAULTS());
  const second = await service({ portal, home: path.join(home, "b"), settings: b });
  await second.useSyncCode(code);
  await second.setSync({ on: true });
  assert.equal(b.groups.appearance.accent, "#22c55e", "the new computer takes the account's accent, not its default");
  assert.equal(b.groups["desktop-behavior"].keepAppsReady, true, "a machine-specific setting is not synced");
  assert.equal(a.groups.appearance.accent, "#22c55e", "the first computer's settings were not overwritten by the new one's defaults");

  b.groups.keyboard.launcher = "<super> KEY_SPACE";
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.keyboard.launcher, "<super> KEY_SPACE");

  // Keyboard turned off on the first computer: its next change stays there.
  await first.setSync({ categories: { keyboard: false } });
  a.groups.keyboard.launcher = "<super> KEY_R";
  await first.syncSettings();
  await second.syncSettings();
  assert.equal(b.groups.keyboard.launcher, "<super> KEY_SPACE");
  for (const row of portal.rows.values()) assert.ok(row.deleted || !String(row.payload).includes("22c55e"), "settings are encrypted");
}));

function fakeClipboard() {
  const c = { now: { ok: true, kind: "empty", text: "" }, written: [] };
  c.read = async () => structuredClone(c.now);
  c.write = async (text) => { c.written.push(text); c.now = { ok: true, kind: "text", text }; return { ok: true }; };
  return c;
}

test("copied text reaches the other computer and says where it came from; secrets and old copies don't", () => withHomes(async (home) => {
  const portal = fakePortal();
  const notes = [];
  const clipA = fakeClipboard();
  const clipB = fakeClipboard();
  const first = await service({ portal, home: path.join(home, "a"), clipboard: clipA, settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true, kinds: { clipboard: true } });
  const second = await service({ portal, home: path.join(home, "b"), clipboard: clipB, notes, settings: fakeSettings(DEFAULTS()) });
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true, kinds: { clipboard: true } });

  clipA.now = { ok: false, code: "CLIPBOARD_SECRET", kind: "secret" };
  assert.equal((await first.clipboardCopied()).sent, false, "a password manager's copy is never sent");
  clipA.now = { ok: true, kind: "text", text: "meet at 5" };
  assert.equal((await first.clipboardCopied()).sent, true);
  const got = await second.pullClipboard();
  assert.equal(got.received, true);
  assert.deepEqual(clipB.written, ["meet at 5"]);
  assert.match(notes.at(-1).title, /^Copied on /u);
  assert.ok((await second.status()).clipboardFrom, "the clipboard says it came from another computer");
  assert.equal((await second.clipboardCopied()).sent, false, "what came in is not sent back");
  assert.equal((await second.pullClipboard()).received, false, "only once");

  // A copy older than a few minutes is not pasted anywhere.
  const realNow = Date.now;
  try {
    clipA.now = { ok: true, kind: "text", text: "old news" };
    await first.clipboardCopied();
    Date.now = () => realNow() + 4 * 60_000;
    assert.equal((await second.pullClipboard()).received, false);
    await first.pullClipboard();
    const own = [...portal.rows.values()].find((r) => r.collection === "clipboard" && r.id === (first.state.device.id));
    assert.equal(own.deleted, true, "this computer's old copy leaves the account");
  } finally {
    Date.now = realNow;
  }
}));

test("turning open tabs (or sync) off removes this computer's tabs from the others", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await service({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true });
  await first.reconcile("tabs", [{ url: "https://open.example/" }]);
  const id = (await first.loadState()).device.id;
  assert.equal(portal.rows.get(`tabs/${id}`).deleted, false);
  await first.setSync({ kinds: { tabs: false } });
  assert.equal(portal.rows.get(`tabs/${id}`).deleted, true);
}));

test("a synced value that does not work here stays as it was, isn't sent back, and the other groups still arrive", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  const first = await service({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  const b = fakeSettings(DEFAULTS());
  const second = await service({ portal, home: path.join(home, "b"), settings: b });
  // The steps the real settings access takes, over a store that refuses two groups: one with the earlier value back, one kept.
  const notApplied = (saved) => Object.assign(new Error("x"), { code: "SETTINGS_NOT_APPLIED", details: { saved } });
  const apply = (group, changes) => second.applySettingChanges({
    getSettings: async (name) => b.groups[name],
    setAppearanceTheme: async (mode) => { b.groups.appearance = { ...b.groups.appearance, theme: mode }; throw notApplied(true); },
    saveSettings: async (name, next) => { if (name === "keyboard") throw notApplied(false); b.groups[name] = next; },
  }, group, changes);
  b.apply = apply;
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  Object.assign(a.groups, { appearance: { ...a.groups.appearance, theme: "light" }, keyboard: { launcher: "<super> KEY_X" }, accessibility: { cursorSize: "large" } });
  await first.syncSettings();
  await second.syncSettings();
  assert.deepEqual([b.groups.keyboard.launcher, b.groups.accessibility.cursorSize, b.groups.appearance.theme], ["<super> KEY_R", "large", "light"]);
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.keyboard.launcher, "<super> KEY_X", "the other computer keeps its keys");

  // The same for one that failed after its save had answered.
  a.groups.accessibility = { cursorSize: "huge" };
  await first.syncSettings();
  await second.syncSettings();
  b.groups.accessibility = { cursorSize: "large" };
  second.settingsSaved("accessibility", "sync", { undone: { keys: ["cursorSize"], value: { cursorSize: "large" } } });
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.accessibility.cursorSize, "huge");
}));

test("a desktop style not installed here stays as it is, and isn't sent back over the other computer's", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  a.groups.appearance.themeId = "store-only";
  const first = await service({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  const b = fakeSettings(DEFAULTS());
  b.groups.appearance.themeId = "default";
  const apply = b.apply;
  b.apply = async (group, changes) => {
    const skipped = "themeId" in changes ? ["themeId"] : [];
    delete changes.themeId;
    await apply(group, changes);
    return { skipped };
  };
  const second = await service({ portal, home: path.join(home, "b"), settings: b });
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  assert.equal(b.groups.appearance.themeId, "default");
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.appearance.themeId, "store-only", "the first computer keeps its style");
  b.groups.appearance.themeId = "mac";
  await second.syncSettings();
  await first.syncSettings();
  assert.equal(a.groups.appearance.themeId, "mac", "a real change here still syncs");
}));

test("with no Browser window open, the background sync empties this computer's open tabs", () => withHomes(async (home) => {
  const portal = fakePortal();
  const first = await service({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  await first.setSync({ on: true });
  await first.reconcile("tabs", [{ url: "https://open.example/" }]);
  first.browserOpen = async () => true;
  await first.backgroundTick();
  const second = await service({ portal, home: path.join(home, "b"), settings: fakeSettings(DEFAULTS()) });
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  assert.equal((await second.otherTabs()).computers[0].tabs.length, 1);
  first.browserOpen = async () => false;
  await first.backgroundTick();
  assert.equal((await second.otherTabs()).computers[0]?.tabs.length || 0, 0);
}));

// s10b (2026-12-11): a test laptop turned light with a teal accent; the VM pulled settings only at the 5-minute background
// sync, so the hands-off take's 90 s wait for the light theme ran out. The quick tick pulls them too, at most every
// SETTINGS_PULL_MS.
test("another computer's setting change arrives at the quick tick, not only the 5-minute sync", () => withHomes(async (home) => {
  const portal = fakePortal();
  const a = fakeSettings(DEFAULTS());
  const first = await service({ portal, home: path.join(home, "a"), settings: a });
  await first.setSync({ on: true });
  const code = (await first.syncCode()).code;
  const b = fakeSettings(DEFAULTS());
  const second = await service({ portal, home: path.join(home, "b"), settings: b });
  await second.useSyncCode(code);
  await second.setSync({ on: true });
  await second.fastTick();
  await first.syncSettings(); // both computers have seen each other's state
  a.groups.appearance.theme = "light";
  a.groups.appearance.accent = "#14b8a6";
  await first.syncSettings();
  second.settingsPulledAt = 0; // the last quick pull is long ago
  await second.fastTick();
  assert.equal(b.groups.appearance.theme, "light");
  assert.equal(b.groups.appearance.accent, "#14b8a6");
  a.groups.appearance.theme = "dark";
  await first.syncSettings();
  await second.fastTick();
  assert.equal(b.groups.appearance.theme, "light", "not again before the next pull is due");
}));
