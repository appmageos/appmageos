// Settings › Updates and Settings › Online Accounts behave honestly offline, behind a
// network sign-in page and when the service does not answer (First-Run spec §2, §4).
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });
const { default: UpdatesPanel, CHECK_PROBLEM_WORDS } = await import("../src/client/components/panels/UpdatesPanel.js");
const { accountHealthBadge, accountsNetworkNote, connectionTestWords } = await import("../src/client/components/panels/helpers/accountHealth.js");

const conn = (state) => ({ state, reason: state, captivePortalUrl: null, generation: 1 });
const offlineAnswer = { id: "network.internet", available: false, reason: "offline", words: "You're offline. This needs the internet.", action: { kind: "settings", label: "Open Wi-Fi settings", rpc: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "wifi" } } };

function updatesPanel({ status = { state: "IDLE", runningVersion: "0.3.0" }, connectivity = conn("available"), checkNow } = {}) {
  const calls = [];
  const shell = {
    elevationToken: null,
    t: (s) => s, escapeHtml: (s) => String(s), log: { warn() {} },
    connectivity: async () => connectivity,
    isOffline: (c) => c?.state === "unavailable" || c?.state === "blocked",
    async rpc(method, params) {
      calls.push([method, params]);
      if (method === "OSElevationRpc.getStatus") return { canAttemptElevation: true };
      if (method === "UpdateRpc.getStatus") return typeof status === "function" ? status() : status;
      if (method === "UpdateRpc.getPreferences") return { preferences: {} };
      if (method === "UpdateRpc.getHistory") return { history: [] };
      if (method === "AvailabilityRpc.check") return offlineAnswer;
      if (method === "UpdateRpc.checkNow") return checkNow ? checkNow() : { state: "IDLE" };
      return { ok: true };
    },
  };
  const buttons = [];
  const container = { innerHTML: "", querySelectorAll: (sel) => (sel === "[data-act]" ? buttons : []) };
  const panel = new UpdatesPanel();
  return { panel, shell, container, calls, buttons };
}

test("the update check always ends: a failing call never leaves 'Checking for updates…'", async () => {
  const { panel, shell, container, buttons } = updatesPanel({ checkNow: async () => { throw new Error("rootctl exited 1"); } });
  await panel.render(shell, container);
  clearInterval(panel._poll);
  const button = { dataset: { act: "check" }, disabled: false, addEventListener(_type, fn) { this.click = fn; } };
  buttons.push(button);
  panel._wire();
  await button.click();
  assert.equal(panel._checking, false, "the button comes back after a failure");
  assert.doesNotMatch(container.innerHTML, /Checking for updates…/u);
  panel.destroy();
});

test("each check problem has its own translated sentence and a way to try again", async () => {
  for (const [code, words] of Object.entries(CHECK_PROBLEM_WORDS)) {
    const { panel, shell, container } = updatesPanel({ status: { state: "IDLE", runningVersion: "0.3.0", checkProblem: code }, connectivity: conn("available") });
    await panel.render(shell, container); panel.destroy();
    assert.match(container.innerHTML, new RegExp(`data-problem="${code}"`, "u"));
    assert.ok(container.innerHTML.includes(words), code);
    assert.doesNotMatch(container.innerHTML, /AppMageOS is up to date/u, "never claims up to date after a failed check");
    assert.match(container.innerHTML, /data-act="check" data-requires="network\.internet">Try again</u);
  }
});

test("offline: Check declares network.internet, so the shell greys it with the resolver's words and next step", async () => {
  const { applyAvailability } = await import("../src/client/components/panels/helpers/settingAvailability.js");
  const { panel, shell, container, calls } = updatesPanel({ status: { state: "IDLE", runningVersion: "0.3.0", checkProblem: "offline" }, connectivity: conn("unavailable") });
  await panel.render(shell, container); panel.destroy();
  assert.match(container.innerHTML, /data-act="check" data-requires="network\.internet"/u);
  assert.ok(container.innerHTML.includes(CHECK_PROBLEM_WORDS.offline));
  assert.equal(calls.some(([m]) => m === "AvailabilityRpc.check"), false, "the panel never asks itself; the shell's one renderer does");
  // The shell's renderer, given the resolver's answer, disables the button and adds its words and action.
  const classes = new Set();
  const button = {
    dataset: { requires: "network.internet" }, disabled: false, attrs: {}, classList: { contains: (c) => classes.has(c), add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    hasAttribute(a) { return a === "data-requires" || a in this.attrs; }, setAttribute(a, v) { this.attrs[a] = v; }, removeAttribute(a) { delete this.attrs[a]; },
    matches: () => true, querySelectorAll: () => [], nextElementSibling: null,
    parentElement: { insertBefore() {}, append() {}, querySelector: () => null },
    insertAdjacentElement(_where, el) { this.added = el; this.nextElementSibling = el; },
    ownerDocument: { createElement: () => {
      const attrs = {};
      return { dataset: {}, innerHTML: "", setAttribute(a, v) { attrs[a] = v; }, getAttribute: (a) => attrs[a], hasAttribute: (a) => a in attrs, querySelector: () => null, remove() { button.nextElementSibling = null; } };
    } },
  };
  const root = { querySelectorAll: (sel) => (sel.includes("data-requires") ? [button] : []) };
  assert.equal(applyAvailability(root, { "network.internet": offlineAnswer }), 1);
  assert.equal(button.disabled, true);
  assert.match(button.added.innerHTML, /You&#39;re offline\. This needs the internet\..*Open Wi-Fi settings/su, "the resolver's words and next step");
  assert.equal(applyAvailability(root, { "network.internet": { id: "network.internet", available: true } }), 0);
  assert.equal(button.disabled, false, "back online the button is on again");
});

test("Online Accounts: action required only for a rejected account; offline and sign-in say so", () => {
  assert.equal(accountHealthBadge({ health: "connected" }, conn("unavailable")).label, "Offline (Cached)");
  assert.equal(accountHealthBadge({ health: "connected" }, conn("blocked")).label, "Waiting for network sign-in");
  assert.equal(accountHealthBadge({ health: "action_required" }, conn("unavailable")).label, "Action Required");
  assert.equal(accountHealthBadge({ health: "offline" }, conn("available")).label, "Connected & Synced", "back online: not stuck on offline");
  assert.equal(accountHealthBadge({ health: "offline" }, null).label, "Offline (Cached)");
  assert.equal(accountHealthBadge({ health: "weird" }, conn("available")).label, "Not checked yet", "an unknown health is not an account problem");
  const wa = (state, health = "connected") => accountHealthBadge({ health, connection: { state } }, conn("available"));
  assert.deepEqual([wa("connected").label, wa("disconnected").label, wa("logged_out").label], ["Connected & Synced", "Not connected", "Unlinked on the phone"]);
  assert.match(wa("disconnected").note, /by itself/u); assert.match(wa("logged_out").note, /Add WhatsApp again/u);
  assert.equal(accountHealthBadge({ health: "connected", connection: { state: "disconnected" } }, conn("unavailable")).label, "Offline (Cached)", "without internet that is the reason");
  assert.equal(accountHealthBadge({ paused: true, health: "action_required" }, conn("available")).label, "Paused");
  assert.match(accountsNetworkNote(conn("unavailable")), /reconnect by themselves/u);
  assert.match(accountsNetworkNote(conn("blocked")), /sign in first/u);
  assert.equal(accountsNetworkNote(conn("available")), null);
  assert.equal(accountsNetworkNote(conn("unknown")), null, "unknown is never offline");
});

test("Online Accounts: a connection test answer is worded by its status, never the raw error", () => {
  assert.deepEqual(connectionTestWords({ healthy: true }), { ok: true, words: "Connection verified successfully!" });
  assert.match(connectionTestWords({ healthy: false, status: "offline" }).words, /You're offline/u);
  assert.match(connectionTestWords({ healthy: false, status: "network-sign-in" }).words, /sign in first/u);
  assert.match(connectionTestWords({ healthy: false, status: "portal-unreachable" }).words, /account is unchanged/u);
  assert.match(connectionTestWords({ healthy: false, status: "action_required" }).words, /sign in again/u);
  assert.equal(connectionTestWords(null, true).words, "Couldn't test the connection. Try again later.");
});
