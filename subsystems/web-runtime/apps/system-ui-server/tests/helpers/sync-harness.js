// Shared fakes for personal sync tests (account-sync-*.test.js): one portal with the same
// change-number/cursor/tombstone rules as MageLink's SyncStore, simulated computers with their
// own state folders and keyrings, settings and clipboard fakes.
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AccountSyncService from "../../src/server/services/AccountSyncService.js";
import { memoryStore } from "../../src/server/creations/PublisherKeys.js";

export function fakePortal() {
  const rows = new Map();
  let clock = 0;
  const api = {
    rows,
    generation: 0, rotation: null,
    pageSize: Infinity, // set to page reads, as the real store does
    rejected: [], // writes refused as stale: [{collection, device, generation}]
    fail: null, // (collection) => Error | null
    async read(collection, since = 0) {
      const failure = api.fail?.(collection, "read");
      if (failure) throw failure;
      const all = [...rows.values()].filter((r) => r.collection === collection && r.modified > since).sort((a, b) => a.modified - b.modified)
        .map(({ id, modified, deleted, payload, device }) => ({ id, modified, deleted, payload: deleted ? null : payload, device }));
      const records = all.slice(0, api.pageSize);
      return { ok: true, records, cursor: records.length ? records.at(-1).modified : Number(since) || 0, more: all.length > records.length };
    },
    async collections() {
      return { ok: true, collections: [...new Set([...rows.values()].filter((r) => !r.deleted).map((r) => r.collection))].sort() };
    },
    /** Compare-and-set of the account's key generation (idempotent for the same rotation id). */
    async rotate({ from, to, rotation }) {
      const failure = api.fail?.("rotate", "write");
      if (failure) throw failure;
      if (api.generation === to && api.rotation === rotation) return { ok: true, generation: to };
      if (api.generation !== from) throw Object.assign(new Error("stale generation"), { code: "SYNC_STALE_GENERATION" });
      api.generation = to; api.rotation = rotation;
      return { ok: true, generation: to };
    },
    async write(collection, records, device, { generation = 0 } = {}) {
      const failure = api.fail?.(collection, "write");
      if (failure) throw failure;
      if (Number(generation) !== api.generation) {
        api.rejected.push({ collection, device, generation });
        throw Object.assign(new Error("A newer sync key is in use."), { code: "SYNC_STALE_GENERATION" });
      }
      const out = [];
      for (const r of records) {
        clock += 1;
        rows.set(`${collection}/${r.id}`, { collection, id: r.id, payload: r.deleted ? null : r.payload, deleted: Boolean(r.deleted), modified: clock, device });
        out.push({ id: r.id, modified: clock });
      }
      return { ok: true, records: out, cursor: clock };
    },
    async wipe() { rows.clear(); return { ok: true }; },
    async info() { return { ok: true, generation: api.generation, bytes: [...rows.values()].reduce((n, r) => n + (r.payload ? Buffer.byteLength(r.payload) : 0), 0) }; },
    live(collection) { return [...rows.values()].filter((r) => r.collection === collection && !r.deleted); },
  };
  return api;
}

export function fakeSettings(initial) {
  const groups = structuredClone(initial);
  const applied = [];
  return {
    groups, applied,
    get: async (group) => structuredClone(groups[group] || {}),
    apply: async (group, changes) => {
      applied.push({ group, changes: structuredClone(changes) });
      const next = { ...(groups[group] || {}) };
      for (const [k, v] of Object.entries(changes)) { if (v === undefined) delete next[k]; else next[k] = v; }
      groups[group] = next;
      return { skipped: [] };
    },
  };
}

export const DEFAULTS = () => ({
  appearance: { accent: "#3b82f6", contrast: "normal", theme: "dark", uiFontSize: 14 },
  "desktop-behavior": { snapToEdges: true, keepAppsReady: true, notReadyApps: "" },
  keyboard: { launcher: "<super> KEY_R" },
  accessibility: { cursorSize: "normal" },
});

export async function computer({ scope = "account store ai sync", portal, keyStore = memoryStore(), deviceKeyStore = memoryStore(), pendingKeyStore = memoryStore(), home, settings = null, clipboard = null, notes = null, services = {}, signedIn = null } = {}) {
  const svc = new AccountSyncService({ getService: async (name) => {
    if (name === "AppMageAccountService") return {
      accountSession: () => ({ current: async () => ({ token: "t", scope }) }),
      portalUrl: async () => signedIn?.()?.portalUrl || "http://portal.test",
      ...(signedIn ? { activeLogin: async () => signedIn()?.login || null } : {}), // who is signed in: { login: { attributes }, portalUrl }
      status: async () => ({ signedIn: true, scope }),
    };
    if (services[name]) return services[name];
    throw new Error(`no ${name}`);
  } }, {});
  svc.homeOverride = home;
  svc.dir = () => path.join(home, ".local", "share", "appmage", "sync");
  svc.keyStoreOverride = keyStore;
  svc.deviceKeyStoreOverride = deviceKeyStore;
  svc.pendingKeyStoreOverride = pendingKeyStore;
  if (settings) svc.settingsOverride = settings;
  if (clipboard) svc.clipboardOverride = clipboard;
  svc.notifyOverride = async (n) => { notes?.push(n); };
  svc.portalOverride = async () => portal;
  return svc;
}

export async function withHomes(fn) {
  const home = await mkdtemp(path.join(os.tmpdir(), "sync-p1-"));
  try { return await fn(home); } finally { await rm(home, { recursive: true, force: true }); }
}

/** Two computers sharing one key (the second took the sync code), both with sync on. */
export async function pair(home, { a = fakeSettings(DEFAULTS()), b = fakeSettings(DEFAULTS()), portal = fakePortal(), extraA = {}, extraB = {} } = {}) {
  const first = await computer({ portal, home: path.join(home, "a"), settings: a, ...extraA });
  await first.setSync({ on: true });
  const second = await computer({ portal, home: path.join(home, "b"), settings: b, ...extraB });
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  return { portal, first, second, a, b };
}
