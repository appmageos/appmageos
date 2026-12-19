// What App Center says about the network and when it refreshes by itself (First-Run
// Experience and Connectivity spec §2 rules 1-4, §4).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { CATALOG_NOTICE_WORDS, CatalogRefreshSchedule, catalogNotice, networkActionBlock, problemFromError, retryDelayMs } from "../src/client/CatalogNetworkNotice.js";
import { appCenterComponent } from "./helpers/app-center-component-fixture.js";

const conn = (state, extra = {}) => ({ state, reason: state, captivePortalUrl: null, generation: 1, ...extra });
const offlineAnswer = { id: "network.internet", available: false, reason: "offline", words: "You're offline. This needs the internet.", action: { kind: "settings", label: "Open Wi-Fi settings", rpc: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "wifi" } } };
const signInAnswer = { id: "network.internet", available: false, reason: "network-sign-in", words: "This network needs you to sign in first.", action: { kind: "network-sign-in", label: "Sign in to this network", rpc: "PlatformRpc.openNetworkSignIn", params: {} } };

test("each network problem has its own sentence and next step; a saved copy is marked", () => {
  const offline = catalogNotice({ connectivity: conn("unavailable"), problem: "offline", savedCopy: true, networkAnswer: offlineAnswer });
  assert.equal(offline.kind, "offline");
  assert.equal(offline.words, "You're offline. App Center will refresh when you're back online.");
  assert.equal(offline.note, CATALOG_NOTICE_WORDS.savedCopy);
  assert.equal(offline.action.label, "Open Wi-Fi settings", "the resolver's next step");

  const captive = catalogNotice({ connectivity: conn("blocked", { captivePortalUrl: "http://login.example/" }), networkAnswer: signInAnswer });
  assert.equal(captive.kind, "network-sign-in");
  assert.equal(captive.action.rpc, "PlatformRpc.openNetworkSignIn");

  const portal = catalogNotice({ connectivity: conn("degraded"), problem: "portal-unreachable" });
  assert.equal(portal.kind, "portal-unreachable");
  assert.equal(portal.action.kind, "retry");
  for (const notice of [offline, captive, portal]) assert.doesNotMatch(notice.words, /Couldn't reach your AppMage Account/u);

  assert.equal(catalogNotice({ connectivity: conn("available") }), null);
  assert.equal(catalogNotice({ connectivity: conn("available"), savedCopy: true }).kind, "saved-copy");
  assert.equal(catalogNotice({ connectivity: conn("available"), problem: "offline" }), null, "an old offline answer once the signal is back");
  assert.equal(catalogNotice({ connectivity: conn("unknown"), problem: "offline" }).kind, "offline", "the server knew before the client did");
});

test("install and update are off with the resolver's words only while it says so", () => {
  assert.equal(networkActionBlock(offlineAnswer), offlineAnswer.words);
  assert.equal(networkActionBlock(signInAnswer), signInAnswer.words);
  assert.equal(networkActionBlock({ available: true }), null);
  assert.equal(networkActionBlock(null), null, "no answer yet is never a refusal");
});

test("a CATALOG_UNREACHABLE error maps back to its problem; anything else is not a network problem", () => {
  assert.equal(problemFromError({ code: "CATALOG_UNREACHABLE", message: CATALOG_NOTICE_WORDS["network-sign-in"] }), "network-sign-in");
  assert.equal(problemFromError({ code: "CATALOG_UNREACHABLE", message: "something else" }), "portal-unreachable");
  assert.equal(problemFromError({ code: "RPC_ERROR", message: CATALOG_NOTICE_WORDS.offline }), null);
});

function schedule() {
  const timers = [];
  let refreshes = 0;
  const plan = new CatalogRefreshSchedule({
    refresh: () => { refreshes += 1; },
    setTimer: (fn, ms) => { const timer = { ms, cleared: false }; timer.fn = () => { timer.cleared = true; fn(); }; timers.push(timer); return timers.length - 1; },
    clearTimer: (id) => { timers[id].cleared = true; },
  });
  return { plan, timers, refreshes: () => refreshes, live: () => timers.filter((t) => !t.cleared) };
}

test("offline: no retries at all; back online: one refresh, at once", () => {
  const { plan, refreshes, live } = schedule();
  plan.connectivityChanged(conn("available"));
  plan.catalogRead({ problem: null });
  plan.connectivityChanged(conn("unavailable"));
  plan.catalogRead({ problem: "offline" });
  assert.equal(live().length, 0, "nothing is scheduled while offline");
  plan.connectivityChanged(conn("unavailable"));
  assert.equal(refreshes(), 0);
  plan.connectivityChanged(conn("available"));
  assert.equal(refreshes(), 1, "refreshed once on reconnect");
  plan.connectivityChanged(conn("degraded"));
  assert.equal(refreshes(), 2, "the failed read is retried once more while it still stands");
  plan.catalogRead({ problem: null });
  plan.connectivityChanged(conn("available"));
  assert.equal(refreshes(), 2, "a good read: flips between reachable states do nothing");
});

test("behind a network sign-in page: nothing until the signal says signed in", () => {
  const { plan, refreshes, live } = schedule();
  plan.connectivityChanged(conn("blocked"));
  plan.catalogRead({ problem: "network-sign-in" });
  assert.equal(live().length, 0);
  plan.connectivityChanged(conn("unknown"));
  assert.equal(refreshes(), 0, "unknown is not a reconnect");
  plan.connectivityChanged(conn("available"));
  assert.equal(refreshes(), 1);
});

test("portal unreachable while online: retried with backoff, never a tight loop; a good read stops it", () => {
  const { plan, timers, refreshes, live } = schedule();
  plan.connectivityChanged(conn("available"));
  for (let i = 0; i < 6; i++) plan.catalogRead({ problem: "portal-unreachable" });
  assert.deepEqual(timers.map((t) => t.ms), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
  assert.equal(live().length, 1, "one timer at a time");
  live()[0].fn();
  assert.equal(refreshes(), 1);
  plan.catalogRead({ problem: null });
  assert.equal(live().length, 0);
  plan.catalogRead({ problem: "portal-unreachable" });
  assert.equal(timers.at(-1).ms, 30_000, "a good read resets the backoff");
  plan.connectivityChanged(conn("unavailable"));
  assert.equal(live().length, 0, "going offline cancels the retry");
  plan.stop();
  plan.connectivityChanged(conn("available"));
  assert.equal(refreshes(), 1, "stopped with the window");
  assert.equal(retryDelayMs(50), 300_000);
});

test("the Install and Update buttons carry the reason while offline and come back after", () => {
  const app = appCenterComponent();
  app.t = (value) => value;
  app.escape = (value) => String(value);
  const record = { provider: "flatpak", id: "org.example.Notes", name: "Notes", installed: false, contentType: "app", capabilities: { install: true } };
  app.networkAnswer = offlineAnswer;
  const offline = app.installAction(record);
  assert.match(offline, / disabled data-network-blocked="true" title="You're offline\. This needs the internet\."/u);
  const installed = app.installAction({ ...record, installed: true, capabilities: { remove: true } });
  assert.doesNotMatch(installed, /data-network-blocked/u, "Remove stays available offline");
  const update = app.catalogActions({ ...record, installed: true, updateAvailable: true, capabilities: { remove: true } }, true);
  assert.match(update, /class="ac-action ac-update"[^>]* disabled data-network-blocked="true"/u);
  app.networkAnswer = { available: true };
  assert.doesNotMatch(app.installAction(record), /disabled/u);
  app.destroy?.();
});

test("App Center never shows the raw catalog error or 'Couldn't reach your AppMage Account' for the network", () => {
  const source = fs.readFileSync(fileURLToPath(new URL("../src/client/components/OsAppCenterApp.js", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /Couldn't reach your AppMage Account/u);
  assert.doesNotMatch(source, /renderConnectionError\(new Error\(providerErrors/u);
  assert.match(source, /this\.onConnectivity\(/u, "reads the one connectivity signal");
});
