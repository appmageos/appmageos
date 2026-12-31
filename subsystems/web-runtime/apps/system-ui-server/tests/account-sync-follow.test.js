// sync-p1: your apps, online accounts and Wi-Fi follow you (account-sync.md "What follows the
// person"). Everything is encrypted with the person's sync key; OAuth tokens never travel.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fakeSettings, DEFAULTS, computer, withHomes, fakePortal } from "./helpers/sync-harness.js";
import { appsAdapter, accountsAdapter, wifiAdapter, accountRule, wifiId } from "../src/server/sync/PersonalSync.js";
import { decryptRecord } from "../src/server/sync/SyncCrypto.js";
import { memoryStore } from "../src/server/creations/PublisherKeys.js";

function fakeStore(installed = {}) {
  const s = { installed: structuredClone(installed), installs: [], refuse: new Set() };
  s.api = {
    installed: async () => structuredClone(s.installed),
    install: async ({ appId, acceptPermissions }) => {
      if (s.refuse.has(appId)) throw Object.assign(new Error("needs permissions"), { code: "PERMISSIONS_REQUIRED" });
      s.installs.push({ appId, acceptPermissions });
      s.installed[appId] = { kind: "app", name: appId, keyId: "k" };
      return { ok: true };
    },
  };
  return s;
}

const PROVIDERS = { google: { authMode: "oauth2", authType: "oauth2" }, microsoft: { authMode: "oauth2", authType: "oauth2" }, "imap-smtp": { authMode: "credentials", authType: "credentials", supportedServices: ["mail"], getAuthSpec: () => ({ fields: [{ name: "email", type: "email" }, { name: "password", type: "password" }] }) },
  whatsapp: { authMode: "credentials", authType: "qr_pairing" }, "codex-cli": { authMode: "cli_session" }, openai: { authMode: "api_key" } };

function fakeAccounts(list = [], creds = {}) {
  const a = { list: structuredClone(list), creds: structuredClone(creds), added: [] };
  a.api = {
    listAccounts: async () => structuredClone(a.list),
    getCredentials: async (id) => structuredClone(a.creds[id] || null),
    addAccount: async (payload) => { a.added.push(structuredClone(payload)); a.list.push({ id: payload.id, providerId: payload.providerId, label: payload.label, username: payload.username, authMode: PROVIDERS[payload.providerId]?.authMode }); a.creds[payload.id] = payload.credentials; return payload; },
  };
  return a;
}

function fakeNetwork({ known = [], visible = [], connected = false } = {}) {
  const n = { known: structuredClone(known), joins: [] };
  n.api = {
    getKnownNetworks: async () => structuredClone(n.known),
    getOrderedNetworks: async () => visible.map((n) => typeof n === "string" ? { ssid: n, type: "psk" } : n),
    getWifiStatus: async () => ({ enabled: true, connected }),
    connectWifi: async ({ ssid, password }) => { n.joins.push({ ssid, password, hidden: false }); n.known.push({ ssid, type: password ? "psk" : "open" }); return { success: true }; },
    connectHiddenWifi: async ({ ssid, password }) => { n.joins.push({ ssid, password, hidden: true }); return { success: true }; },
  };
  return n;
}

async function linked(home, { a, b }) {
  const portal = fakePortal();
  const first = await computer({ portal, home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  first.personalOverride = a;
  await first.setSync({ on: true });
  const second = await computer({ portal, home: path.join(home, "b"), settings: fakeSettings(DEFAULTS()) });
  second.personalOverride = b;
  await second.useSyncCode((await first.syncCode()).code);
  await second.setSync({ on: true });
  return { portal, first, second, key: first.key };
}

const plaintextOf = (portal, key, collection) => portal.live(collection).map((r) => decryptRecord(key, collection, r.id, r.payload));

test("apps follow you: a new computer offers the person's Store apps; ids only; install uses the Store path", () => withHomes(async (home) => {
  const storeA = fakeStore({ "org.example.Notes": { kind: "app", name: "Notes" }, "org.example.Theme": { kind: "theme", name: "T" } });
  const storeB = fakeStore();
  const { portal, first, second, key } = await linked(home, { a: { apps: appsAdapter({ store: storeA.api }) }, b: { apps: appsAdapter({ store: storeB.api }) } });
  await second.syncPersonal("apps");
  assert.deepEqual((await second.status()).offered.apps.map((o) => o.appId), ["org.example.Notes"], "only apps, not extensions");
  assert.equal(storeB.installs.length, 0, "offered, not installed, by default");
  assert.deepEqual(Object.keys(plaintextOf(portal, key, "apps")[0].data).sort(), ["appId", "kind", "name"], "an app id and name, never app data");
  // Declining (not installing) is not a delete: the app stays on the person's list.
  await second.syncPersonal("apps");
  await first.syncPersonal("apps");
  assert.equal(portal.live("apps").length, 1);
  // The person installs it from Settings.
  second.appServer.getService = async (name) => (name === "AppStoreService" ? storeB.api : null);
  const out = await second.installSyncedApps({});
  assert.deepEqual(out.installed, ["org.example.Notes"]);
  assert.deepEqual(storeB.installs[0].acceptPermissions, [], "permissions still wait for the person");
  // Uninstalling on one computer takes it off the list; it never uninstalls elsewhere.
  delete storeB.installed["org.example.Notes"];
  await second.noteDeleted("apps", ["org.example.Notes"]);
  await second.syncPersonal("apps");
  await first.syncPersonal("apps");
  assert.equal(portal.live("apps").length, 0);
  assert.ok(storeA.installed["org.example.Notes"], "still installed on the first computer");
}));

test("apps follow you automatically when the person chose it; an app needing permissions is offered instead", () => withHomes(async (home) => {
  const storeA = fakeStore({ "org.example.Notes": { kind: "app", name: "Notes" }, "org.example.Cam": { kind: "app", name: "Cam" } });
  const storeB = fakeStore();
  storeB.refuse.add("org.example.Cam");
  const { second } = await linked(home, { a: { apps: appsAdapter({ store: storeA.api }) }, b: { apps: appsAdapter({ store: storeB.api }) } });
  await second.setSync({ auto: { apps: true } });
  await second.syncPersonal("apps");
  assert.deepEqual(storeB.installs.map((i) => i.appId), ["org.example.Notes"]);
  assert.deepEqual((await second.status()).offered.apps.map((o) => [o.appId, o.reason]), [["org.example.Cam", "PERMISSIONS_REQUIRED"]]);
}));

test("online accounts follow you: password accounts work at once; OAuth ones wait for one tap, with no token sent", () => withHomes(async (home) => {
  const accA = fakeAccounts([
    { id: "acc_imap", providerId: "imap-smtp", label: "Work mail", username: "me@work.example", authMode: "credentials" },
    { id: "acc_g", providerId: "google", label: "Google", username: "me@gmail.example", authMode: "oauth2" },
    { id: "acc_wa", providerId: "whatsapp", label: "WhatsApp", authMode: "credentials" },
    { id: "acc_cli", providerId: "codex-cli", label: "Codex", authMode: "cli_session" },
  ], { acc_imap: { password: "app-pass-123" }, acc_g: { accessToken: "AT-secret", refreshToken: "RT-secret" }, acc_wa: { session: "S" } });
  const accB = fakeAccounts();
  const providerOf = (id) => PROVIDERS[id];
  const { portal, second, key } = await linked(home, { a: { accounts: accountsAdapter({ accounts: accA.api, providerOf }) }, b: { accounts: accountsAdapter({ accounts: accB.api, providerOf }) } });
  await second.syncPersonal("accounts");
  assert.deepEqual(accB.added.map((x) => [x.id, x.credentials]), [["acc_imap", { password: "app-pass-123" }]]);
  const st = await second.status();
  assert.deepEqual(st.offered.accounts.signIn.map((x) => [x.providerId, x.username]), [["google", "me@gmail.example"]], "Tap to finish signing in");
  const plain = JSON.stringify(plaintextOf(portal, key, "accounts"));
  assert.doesNotMatch(plain, /RT-secret|AT-secret|refreshToken|accessToken/, "no OAuth token is ever synced");
  assert.doesNotMatch(plain, /acc_wa|acc_cli/, "device-linked and CLI sign-ins stay on their computer");
  for (const row of portal.rows.values()) assert.doesNotMatch(String(row.payload), /app-pass-123/, "secrets are encrypted");
  assert.equal(accountRule({ authMode: "api_key" }), "secret");
}));

test("Wi-Fi follows you: a saved network's passphrase is encrypted, kept, and joined only when the person allows it", () => withHomes(async (home) => {
  const netA = fakeNetwork({ known: [{ ssid: "Home", type: "psk" }, { ssid: "Office", type: "8021x" }, { ssid: "Cafe", type: "open" }, { ssid: "Hidden", type: "psk", hidden: true }] });
  const secretsA = memoryStore();
  const netB = fakeNetwork({ visible: ["Home", "Hidden"] });
  const secretsB = memoryStore();
  const { portal, first, second, key } = await linked(home, {
    a: { wifiSecrets: secretsA }, b: { wifiSecrets: secretsB } });
  first.personalOverride.wifi = wifiAdapter({ network: netA.api, secrets: await first.wifiSecrets() });
  second.personalOverride.wifi = wifiAdapter({ network: netB.api, secrets: await second.wifiSecrets() });
  await first.rememberWifi({ ssid: "Home", password: "hunter2-home" });
  await first.rememberWifi({ ssid: "Hidden", password: "hidden-pass", hidden: true });
  await first.syncPersonal("wifi");
  const plain = plaintextOf(portal, key, "wifi");
  assert.deepEqual(plain.map((r) => r.data.ssid).sort(), ["Cafe", "Hidden", "Home"], "enterprise (802.1X) stays here");
  assert.ok(portal.live("wifi").every((r) => r.id.startsWith("wifi-") && !r.id.includes("Home")), "the network name is inside the encrypted record");
  for (const row of portal.rows.values()) assert.doesNotMatch(String(row.payload), /hunter2/);
  await second.syncPersonal("wifi");
  assert.equal(netB.joins.length, 0, "nothing joined without the person");
  assert.deepEqual((await second.status()).offered.wifi.map((o) => o.ssid).sort(), ["Cafe", "Hidden", "Home"]);
  await second.joinSyncedWifi({ ssid: "Home" });
  assert.deepEqual(netB.joins[0], { ssid: "Home", password: "hunter2-home", hidden: false });
  assert.equal(wifiId("Home"), wifiId("Home"));
}));

test("Wi-Fi join automatically (the category consent) joins a visible network, never a hidden one", () => withHomes(async (home) => {
  const netA = fakeNetwork({ known: [{ ssid: "Hidden", type: "psk", hidden: true }, { ssid: "Home", type: "psk" }] });
  const netB = fakeNetwork({ visible: ["Hidden", "Home"], connected: false });
  const { first, second } = await linked(home, { a: { wifiSecrets: memoryStore() }, b: { wifiSecrets: memoryStore() } });
  first.personalOverride.wifi = wifiAdapter({ network: netA.api, secrets: await first.wifiSecrets() });
  second.personalOverride.wifi = wifiAdapter({ network: netB.api, secrets: await second.wifiSecrets() });
  await first.rememberWifi({ ssid: "Hidden", password: "h", hidden: true });
  await first.rememberWifi({ ssid: "Home", password: "p" });
  await first.syncPersonal("wifi");
  await second.setWifiAutoJoin({ on: true });
  await second.syncPersonal("wifi");
  assert.deepEqual(netB.joins.map((j) => j.ssid), ["Home"]);
}));

test("the person picks what syncs: sensible defaults, per login", () => withHomes(async (home) => {
  const svc = await computer({ portal: fakePortal(), home: path.join(home, "a"), settings: fakeSettings(DEFAULTS()) });
  const st = await svc.status();
  assert.equal(st.chosen, false, "not chosen yet: Settings shows the category screen after sign-in");
  assert.deepEqual(st.kinds, { bookmarks: true, tabs: true, history: false, settings: true, clipboard: false, apps: true, accounts: true, wifi: true });
  await svc.setSync({ on: true, chosen: true, kinds: { wifi: false, history: true }, categories: { keyboard: false } });
  const after = await svc.status();
  assert.equal(after.chosen, true);
  assert.equal(after.kinds.wifi, false);
  assert.equal(after.kinds.history, true);
  assert.equal(after.categories.keyboard, false);
}));

test("joining a network with a typed passphrase keeps it for sync; a failed join keeps nothing", async () => {
  const { default: NetworkService } = await import("../src/server/services/NetworkService.js");
  const kept = [];
  const svc = new NetworkService({ getService: async (name) => (name === "AccountSyncService" ? { rememberWifi: async (n) => kept.push(n) } : null) }, {});
  let fail = false;
  svc._findNetwork = async (ssid) => ({ path: `/net/${ssid}`, type: "psk", secured: true, known: false });
  svc.wifiStationPath = "/net/station";
  svc.bus = { getProxyObject: async () => ({ getInterface: () => ({ Connect: async () => { if (fail) throw new Error("wrong password"); } }) }) };
  await svc.connectWifi({ ssid: "Home", password: "hunter22" });
  fail = true;
  await assert.rejects(svc.connectWifi({ ssid: "Other", password: "nope-nope" }));
  assert.deepEqual(kept, [{ ssid: "Home", password: "hunter22", hidden: false }]);
  svc.reconnect.stop();
});

test("a synced network is joined by its name and its kind of security, never an open one with the same name", async () => {
  const net = fakeNetwork({ visible: [{ ssid: "Home", type: "open" }] });
  const adapter = wifiAdapter({ network: net.api, secrets: { load: async () => ({ Home: { type: "psk", secret: "hunter2-home", hidden: false } }), save: async () => {} } });
  assert.equal(await adapter.joinVisible([{ ssid: "Home", type: "psk", hidden: false }]), null);
  assert.equal(net.joins.length, 0);
});
