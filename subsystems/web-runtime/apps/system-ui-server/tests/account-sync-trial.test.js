// The live trial between test computers (scripts/test/sync-trial) rehearsed here: its portal and all its steps, with
// the real sync service as the two 0.4 computers. The old computer is a stand-in that deletes what is missing.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { boardAt, runTrial, STEPS } from "../../../../../scripts/test/sync-trial/trial.mjs";
import { startPortal } from "../../../../../scripts/test/sync-trial/portal.mjs";
import { computer, fakeSettings, withHomes, DEFAULTS } from "./helpers/sync-harness.js";
import { decryptRecord, encryptRecord, keyFromSyncCode } from "../src/server/sync/SyncCrypto.js";

async function signedIn(portal) {
  const post = async (where, form) => (await fetch(`${portal}/public/oauth/${where}`, { method: "POST", body: new URLSearchParams(form).toString() })).json();
  const { device_code, user_code } = await post("device_authorization", { client_id: "test" });
  const { access_token, refresh_token } = await post("token", { grant_type: "device", device_code });
  const again = await post("token", { grant_type: "refresh_token", refresh_token });
  return { computer: user_code, token: again.access_token, first: access_token };
}

class Simulated {
  constructor({ portal, board, home, broken = false }) { Object.assign(this, { portal, board, home, broken, list: [], marks: [], notes: [], settings: fakeSettings(DEFAULTS()), stored: "kept" }); }
  async signIn() {
    const { computer: name, token } = await signedIn(this.portal);
    this.computer = name;
    this.svc = await computer({ home: this.home, notes: this.notes, settings: Object.assign(this.settings, { stored: async (group) => (group === "desktop-behavior" ? this.stored : "kept") }) });
    this.svc.portalOverride = null;
    this.svc.account = async () => ({ accountSession: () => ({ current: async () => ({ token, scope: "account store sync" }) }), portalUrl: async () => this.portal, status: async () => ({ signedIn: true, scope: "sync" }) });
  }
  turnOn() { return this.svc.setSync({ on: true, kinds: { bookmarks: true, settings: true, tabs: false } }); }
  code() { return this.svc.syncCode().then(({ code }) => code); }
  join(code) { return this.svc.useSyncCode(code); }
  cut(cut) { return this.board.ask("cut", { computer: this.computer, cut }); }
  async bookmarks() { return this.list.map(({ data }) => data.url); }
  async add(urls) { for (const url of urls) this.list.push({ id: `bm_${crypto.randomUUID()}`, data: { url } }); }
  async remove(url) { const { id } = this.list.find(({ data }) => data.url === url); this.marks.push({ id, at: Date.now() }); this.list = this.list.filter((item) => item.id !== id); }
  async title(url) { return this.list.find(({ data }) => data.url === url).data.title; }
  async rename(url, title) { this.list = this.list.map((item) => (item.data.url === url ? { id: item.id, data: { ...item.data, title }, ...(this.ahead ? { modified: Date.now() + this.ahead } : {}) } : item)); }
  async clockAhead(hours) { this.ahead = hours * 3_600_000; } // the time of the edit; the engine's own clock: account-sync-named-deletions.test.js
  async toldOfLoss() { return this.notes.filter(({ id }) => id.startsWith("sync-gave-back-bookmarks-")).length; }
  async loseBookmarks() { if (this.broken) for (const { data } of [...this.list]) await this.remove(data.url); this.list = []; }
  async sync() { const { items } = await this.svc.reconcile("bookmarks", this.list, { deleted: this.marks }); this.marks = []; this.list = items.map(({ id, data }) => ({ id, data })); }
  syncSettings() { return this.svc.syncNow(); }
  async snap() { return this.settings.groups["desktop-behavior"].snapToEdges; }
  async setSnap(value) { this.settings.groups["desktop-behavior"].snapToEdges = value; }
  async damageSettings() { this.settings.groups["desktop-behavior"] = structuredClone(DEFAULTS()["desktop-behavior"]); this.stored = "unreadable"; return "text"; }
  async damagedCopy() { this.stored = "kept"; return true; } // OSConfigurationService's part: account-sync-named-deletions.test.js
}

class Old extends Simulated {
  given = new Map();
  async signIn() { this.token = (await signedIn(this.portal)).token; }
  async turnOn() {}
  async join(code) { this.key = keyFromSyncCode(code); }
  async ask(body) { return (await fetch(`${this.portal}/public/sync/v1/collections/bookmarks`, { ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), headers: { authorization: `Bearer ${this.token}` } })).json(); }
  async remove(url) { this.list = this.list.filter(({ data }) => data.url !== url); }
  async sync() {
    const gone = [...this.given.keys()].filter((id) => !this.list.some((item) => item.id === id));
    if (gone.length) await this.ask({ device: "old-pc", records: gone.map((id) => ({ id, deleted: true })) });
    const { records } = await this.ask();
    this.list = records.filter((row) => !row.deleted).map((row) => ({ id: row.id, data: decryptRecord(this.key, "bookmarks", row.id, row.payload).data }));
    this.given = new Map(this.list.map((item) => [item.id, item]));
  }
  async deletedByMe() { return (await this.board.ask("records/bookmarks")).records.filter((row) => row.deleted && row.device === "old-pc").length; }
}

async function rehearse(home, { broken = false, withOld = true, waitMs = 20_000 } = {}) {
  const portal = await startPortal(), board = boardAt(portal.url);
  try {
    const roles = ["a", "b", ...(withOld ? ["old"] : [])];
    const all = await Promise.all(roles.map((role) => runTrial({ role, board, withOld, waitMs, me: new (role === "old" ? Old : Simulated)({ portal: portal.url, board, home: path.join(home, role), broken: broken && role === "b" }) })));
    return all.flat();
  } finally { await portal.close(); }
}
const failed = (results) => results.filter(({ status }) => status !== "PASS").map(({ what, status, reason }) => `${status} ${what}: ${reason}`);

test("every step of the trial passes with the real sync service", { timeout: 120_000 }, () => withHomes(async (home) => {
  const results = await rehearse(home);
  assert.deepEqual(failed(results), []);
  assert.equal(results.length, STEPS.length);
}));

test("a computer that reports its lost list as deleted is noticed", { timeout: 120_000 }, () => withHomes(async (home) => {
  const seen = failed(await rehearse(home, { broken: true, withOld: false }));
  assert.ok(seen.some((line) => /^FAIL B loses its list/u.test(line)) && seen.some((line) => /^FAIL B's lost list deleted nothing on A/u.test(line)), seen.join("\n"));
}));

test("without a first sign-in nothing else is tried, and nobody waits for ever", async () => {
  const notes = new Map(), board = { note: async (key, value) => notes.set(key, value), wait: async (key) => { if (!notes.has(key)) throw new Error("no answer"); return notes.get(key); } };
  const results = await runTrial({ role: "a", board, me: { signIn: async () => { throw new Error("refused"); } } });
  assert.deepEqual([results[0].status, new Set(results.slice(1).map(({ status }) => status))], ["FAIL", new Set(["NOT RUN"])]);
  assert.ok((await runTrial({ role: "b", board, me: {} })).every(({ status }) => status === "NOT RUN"));
});

test("no other portal is ever asked", async () => {
  const real = globalThis.fetch, asked = [];
  globalThis.fetch = async (url) => { asked.push(url); throw new Error("no"); };
  try {
    for (const portal of ["https://portal.example", "http://10.0.2.2:80/x", "http://192.168.1.2:4998"]) assert.throws(() => boardAt(portal), /trial's own/u);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked, []);
});

test("the portal: only its own names, a token for sync, the key generation, and a cut computer gets no answer", async () => {
  const portal = await startPortal(), board = boardAt(portal.url);
  try {
    const sync = (token, where = "info", init = {}) => fetch(`${portal.url}/public/sync/v1/${where}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
    const { token, computer: name } = await signedIn(portal.url);
    assert.deepEqual([(await sync("wrong")).status, (await sync(token)).status], [401, 200]);
    const { request } = await import("node:http");
    const other = await new Promise((resolve, reject) => request(`${portal.url}/public/portal/identity`, { headers: { host: "elsewhere.example" } }, (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject).end());
    assert.equal(other, 403);
    const key = keyFromSyncCode(await withHomes(async (home) => { const me = new Simulated({ portal: portal.url, board, home }); await me.signIn(); await me.turnOn(); await me.svc.syncNow(); return me.code(); }));
    const write = (generation) => sync(token, "collections/bookmarks", { method: "POST", body: JSON.stringify({ device: "d", generation, records: [{ id: "x", payload: encryptRecord(key, "bookmarks", "x", { data: {}, modified: 1 }) }] }) });
    assert.deepEqual([(await write(0)).status, (await write(1)).status], [200, 409]);
    await board.ask("cut", { computer: name, cut: true });
    await assert.rejects(sync(token));
    await board.ask("cut", { computer: name, cut: false });
    assert.equal((await sync(token)).status, 200);
  } finally { await portal.close(); }
});
