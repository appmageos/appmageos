// Spec: project/docs/architecture/design/subsystems/web-runtime/apps/settings-app.md, "Rendering names
// from devices, networks, accounts and apps": account labels, user names and provider display names are
// text, never markup. Found 2026-12-12 (SETTINGS-PASS): the account card and the account settings
// dialog put them raw into innerHTML, so a provider display name such as <img onerror> ran in Settings.
import test from "node:test";
import assert from "node:assert/strict";

const { default: OnlineAccountsPanel } = await import("../src/client/components/panels/OnlineAccountsPanel.js");

const evil = '<img src=x onerror="alert(1)">';
const account = {
  id: 'acc"><b>1', providerId: "sip-voip", providerName: `Provider ${evil}`, providerIcon: 'bi-x" onmouseover="alert(2)',
  label: `Work ${evil}`, displayName: evil, username: `me${evil}@example.com`, health: "connected",
  config: { callerIdDisplayName: `"><script>alert(3)</script>` }, services: { mail: { enabled: true } },
};

function panel() {
  const p = new OnlineAccountsPanel();
  p.shell = { t: (key) => key };
  return p;
}

test("the account card shows names as text", () => {
  const html = panel()._renderAccountCard(account);
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /onmouseover="/);
  assert.doesNotMatch(html, /<b>1/);
  assert.match(html, /Work &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

test("the account settings dialog shows names and caller ID as text", () => {
  const modal = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const p = panel();
  p.container = { querySelector: (sel) => (sel === "#oa-modal-container" ? modal : null) };
  try { p._openAccountConfigModal(account); } catch { /* binding needs a DOM; the markup is already set */ }
  assert.ok(modal.innerHTML.length > 0);
  assert.doesNotMatch(modal.innerHTML, /<img/);
  assert.doesNotMatch(modal.innerHTML, /<script>/);
  assert.match(modal.innerHTML, /value="Work &lt;img/);
});

test("CLI setup follows the admitted task through slow, unrelated and repeated updates", () => {
  const p = panel();
  const settled = [];
  const content = { isConnected: true };
  const wait = () => { p.cliInstall = { content, id: "ours", finish: task => settled.push(task.status) }; };
  for (const status of ["completed", "failed", "cancelled"]) {
    wait();
    p.onTasksUpdated([{ id: "other", status: "completed" }]);
    for (let i = 0; i < 60; i++) p.onTasksUpdated([{ id: "ours", status: "running" }]);
    p.onTasksUpdated([{ id: "ours", status: "paused" }]);
    p.onTasksUpdated([{ id: "ours", status }]);
    p.onTasksUpdated([{ id: "ours", status }]);
  }
  wait();
  content.isConnected = false;
  p.onTasksUpdated([{ id: "ours", status: "completed" }]);
  assert.deepEqual(settled, ["completed", "failed", "cancelled"]);
  assert.equal(p.cliInstall, null);
});

test("a service that can't be connected yet says so, and a click starts nothing", () => {
  const clicks = [];
  const item = { dataset: { providerId: "microsoft" }, addEventListener: (_event, run) => clicks.push(run) };
  const modal = { innerHTML: "", querySelector: () => ({ addEventListener() {} }), querySelectorAll: () => [item] };
  const p = panel();
  p.container = { querySelector: (sel) => (sel === "#oa-modal-container" ? modal : null) };
  const provider = { id: "microsoft", name: "Microsoft", icon: "bi", category: "mail", available: false, unavailableReason: { code: "app_not_registered", text: "Microsoft accounts can't be connected yet." } };
  p.catalog = { categories: [{ id: "mail", label: "Mail", icon: "bi" }], providers: [provider] };
  const opened = [];
  p._renderProviderSetupForm = (given) => opened.push(given.id);
  p._openAddAccountModal();
  assert.match(modal.innerHTML, /Microsoft accounts can&#39;t be connected yet\./);
  clicks[0]();
  assert.equal(p.finishSyncedSignIn({ providerId: "microsoft" }), false);
  assert.deepEqual(opened, []);
  Object.assign(provider, { available: true, unavailableReason: null });
  p._openAddAccountModal();
  assert.doesNotMatch(modal.innerHTML, /connected yet/);
  clicks.at(-1)();
  assert.deepEqual(opened, ["microsoft"]);
});
