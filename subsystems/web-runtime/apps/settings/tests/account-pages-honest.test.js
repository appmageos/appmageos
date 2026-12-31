// Updates, Printers, Paired devices, Portal, Mesh, Store name and Sync: what couldn't be read is not shown as a fact, a
// refusal is not "Saved", and other programs' messages never reach the person.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";
import { countingShell, fakeContainer } from "./helpers/panel-harness.js";

ownGlobals({ window: {} });
const panel = async (name) => (await import(`../src/client/components/panels/${name}.js`)).default;
const t = (key, values = {}) => String(key).replace(/\{(\w+)\}/gu, (_all, name) => values?.[name] ?? "");
const RAW = "org.freedesktop.DBus.Error.NoReply: 0x7f";
const down = new Error(RAW);
const shellWith = (answers, extra = {}) => countingShell({ t, elevationToken: "approved", ...extra,
  rpc: async (method) => { const answer = typeof answers[method] === "function" ? answers[method]() : answers[method]; if (answer instanceof Error) throw answer; return answer ?? {}; } });

test("Updates: an unread status is the page's error, never 'up to date'; later the page stays as it was", async () => {
  const Panel = await panel("UpdatesPanel"), it = new Panel();
  await assert.rejects(it.render(shellWith({ "UpdateRpc.getStatus": down }), fakeContainer()));
  it.destroy();
  const answers = { "UpdateRpc.getStatus": { state: "IDLE", runningVersion: "0.3.1" }, "UpdateRpc.getPreferences": down, "UpdateRpc.getHistory": down };
  const next = new Panel(), container = fakeContainer();
  await next.render(shellWith(answers), container);
  assert.match(container.innerHTML, /These settings couldn't be read/u);
  assert.match(container.innerHTML, /The update history couldn't be read/u);
  assert.doesNotMatch(container.innerHTML, /data-pref|No updates yet/u);
  answers["UpdateRpc.getStatus"] = down;
  const before = container.innerHTML;
  await next._refresh();
  assert.equal(container.innerHTML, before);
  next.destroy();
});

test("Printers: the page doesn't wait for the search, and a failed search is not 'none found'", async () => {
  const Panel = await panel("PrintersPanel");
  let found;
  const answers = { "SystemRpc.getPrinters": [], "SystemRpc.discoverPrinters": () => new Promise((resolve) => { found = resolve; }) };
  const it = new Panel(), container = fakeContainer(), shell = shellWith(answers);
  await Promise.race([it.render(shell, container).then(() => it.bindEvents(shell, container)), new Promise((_, reject) => setTimeout(() => reject(new Error("the page waits for the search")), 500))]);
  assert.match(container.innerHTML, /Searching for printers…/u);
  found([{ uri: "ipp://office.local/ipp" }]);
  await it.searched;
  assert.match(container.querySelector('[name="discovered"]').innerHTML, /office\.local/u);
  answers["SystemRpc.discoverPrinters"] = down;
  await it.findPrinters(shell, container);
  assert.match(container.querySelector("[data-printer-search]").textContent, /couldn't be searched/u);
});

test("Paired devices: a refused change is told in our words", async () => {
  const it = new (await panel("ConnectedDevicesPanel"))();
  it.shell = shellWith({ "DeviceTrustRpc.rename": { ok: false, code: "DEVICE_TRUST_FAILED", error: RAW } });
  await assert.rejects(it.call("rename"), { message: "That didn't work. Try again." });
});

test("Mesh: a problem is told without the daemon's words", async () => {
  const it = new (await panel("MeshPanel"))();
  it.shell = shellWith({ "MeshRpc.status": down });
  const unread = it._detailsHtml(await it._read(it.shell, "MeshRpc.status"));
  assert.match(unread, /can&#39;t be read right now/u);
  const degraded = it._detailsHtml({ ok: true, state: "degraded", error: RAW });
  assert.match(degraded, /Part of the mesh/u);
  assert.doesNotMatch(unread + degraded, /DBus|MESH_/u);
});

const cardOf = async (name, answers) => {
  const shell = shellWith(answers), it = new (await panel(name))({ t, shell, log: shell.log });
  it.host = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  return it;
};

test("Private network: an unread membership doesn't make the row vanish as if not joined", async () => {
  const it = await cardOf("NetworkCard", { "SupernetRpc.getStatus": down, "MeshRpc.status": down });
  await it.refresh();
  assert.match(it.host.innerHTML, /couldn&#39;t be read.*retry-card/su);
  it.destroy();
});

test("Store name: a refused name is not 'Saved', and an unread one is told", async () => {
  const signedIn = { ok: true, signedIn: true, publisher: { publisherId: "p", displayName: "Alex" } };
  const it = await cardOf("StorePublisherNameCard", { "AppStoreRpc.status": signedIn, "AppStoreRpc.setPublisherName": { ok: false, code: "STORE_FAILED", error: RAW } });
  await it.load();
  assert.equal(await it.save("Alex B"), false);
  assert.match(it.host.innerHTML, /The name could not be saved\./u);
  assert.doesNotMatch(it.host.innerHTML, /Saved\. The Store|DBus/u);
  const unread = await cardOf("StorePublisherNameCard", { "AppStoreRpc.status": { ok: false, code: "STORE_FAILED", error: RAW } });
  await unread.load(); unread.paint();
  assert.match(unread.host.innerHTML, /retry-card/u);
});

test("Sync: a failed sync and a refused action are told by their code", async () => {
  const on = { ok: true, signedIn: true, allowed: true, on: true, hasKey: true, recoverySaved: true, kinds: {}, categories: {}, lastSync: {} };
  const it = await cardOf("AccountSyncCard", { "AccountSyncRpc.status": { ...on, lastError: { code: "SYNC_PORTAL_REFUSED", message: RAW } }, "AccountSyncRpc.syncNow": { ok: false, code: "SYNC_QUOTA", error: RAW } });
  await it.refresh();
  assert.match(it.host.innerHTML, /The last sync didn(?:'|&#39;)t work/u);
  assert.doesNotMatch(it.host.innerHTML, /DBus/u);
  await it.act("now", null);
  assert.match(it.error, /cloud storage is full/u);
  it.destroy();
  const unread = await cardOf("AccountSyncCard", { "AccountSyncRpc.status": { ok: false, code: "SYNC_FAILED", error: RAW } });
  await unread.refresh();
  assert.match(unread.host.innerHTML, /retry-card/u);
});
