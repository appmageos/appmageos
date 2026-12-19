// "if an AppMage account gets added after install or in live mode, will they be
// able to use the Assistant?" Yes, but the Assistant's setup card only offered "Connect an AI
// provider" and opened the provider list (no AppMage Account there), and an open Assistant window
// stayed on that card after the person signed in until it was focused again.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";

function el() {
  return { textContent: "", innerHTML: "", onclick: null, hidden: false };
}

function overlayHost({ enabled = true, backends = [] } = {}) {
  const parts = { ".aga-no-provider-title": el(), ".aga-no-provider-desc": el(), ".aga-no-provider-btn": el(), ".aga-no-provider-alt": el() };
  const launched = [];
  const c = Object.create(OsAgentApp.prototype);
  Object.assign(c, {
    t: (s) => s,
    agentConfig: { enabled },
    availableBackends: backends,
    noProviderOverlay: { querySelector: (s) => parts[s] || null },
    rpc: async (method, params) => { launched.push([method, params]); return {}; },
  });
  return { c, parts, launched };
}

test("setup card: the first step is signing in to the AppMage Account, a provider key is the other way", async () => {
  const { c, parts, launched } = overlayHost();
  c._updateNoProviderOverlay();
  assert.match(parts[".aga-no-provider-desc"].textContent, /AppMage Account/);
  assert.match(parts[".aga-no-provider-btn"].innerHTML, /Sign in to your AppMage Account/);
  parts[".aga-no-provider-btn"].onclick();
  parts[".aga-no-provider-alt"].onclick();
  await Promise.resolve();
  // Settings › AppMage Account has its own page (2026-12-18); own AI keys stay on Online Accounts.
  assert.deepEqual(launched[0], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "appmage-account" }]);
  assert.deepEqual(launched[1], ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "online-accounts", category: "ai_providers" }]);
});

test("setup card: an AppMage sign-in clears the card in an open window without a refocus", async () => {
  const handlers = new Map();
  const c = Object.create(OsAgentApp.prototype);
  c._socket = { on: (topic, fn) => handlers.set(topic, fn), off: (topic) => handlers.delete(topic) };
  c._refreshProviderGate = async () => { c.disabled = false; };
  c._updateNoProviderOverlay = () => { c.overlayUpdated = true; };
  c._renderAll = () => {};
  c._bindSetupRefresh();
  assert.ok(handlers.has("appmage-account-changed"), "listens for the AppMage Account signing in or out");
  await handlers.get("appmage-account-changed")({ at: 1 });
  assert.equal(c.overlayUpdated, true);
  c._unbindSetupRefresh();
  assert.equal(handlers.has("appmage-account-changed"), false);
});

// Signed out, the card says what the Assistant does and offers three real
// choices: the AppMage Account (primary), an AI account of one's own, and on-device AI with what
// it costs. On-device only opens Settings › AI Models: it never starts a download.
test("welcome card: three real choices, the account first; on-device only opens AI Models", async () => {
  const parts = {
    ".aga-no-provider-title": el(), ".aga-no-provider-desc": el(), ".aga-no-provider-btn": el(), ".aga-no-provider-alt": el(),
    ".aga-no-provider-local": el(), ".aga-no-provider-benefits": el(),
  };
  const notes = [el(), el()];
  const launched = [];
  const c = Object.create(OsAgentApp.prototype);
  Object.assign(c, {
    t: (s) => s, agentConfig: { enabled: true }, availableBackends: [],
    noProviderOverlay: { querySelector: (s) => parts[s] || null, querySelectorAll: (s) => (s === ".aga-no-provider-note" ? notes : []) },
    rpc: async (method, params) => { launched.push([method, params]); return {}; },
  });
  c._updateNoProviderOverlay();
  assert.equal(parts[".aga-no-provider-title"].textContent, "Meet your Assistant");
  assert.equal(parts[".aga-no-provider-desc"].textContent, "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.");
  assert.equal(parts[".aga-no-provider-alt"].textContent, "Use your own AI account");
  assert.match(parts[".aga-no-provider-local"].textContent, /^Or use on-device AI: private and works offline, but slower and less capable, and its voice isn't recommended yet\. It needs a large download first\.$/);
  assert.equal(parts[".aga-no-provider-local"].hidden, false);
  parts[".aga-no-provider-local"].onclick();
  await Promise.resolve();
  assert.deepEqual(launched, [["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "ai-models" }]]);
  assert.ok(!launched.some(([m]) => /LocalModels|download/i.test(m)), "no download is started");
});
