import test from "node:test";
import assert from "node:assert/strict";
import { TerminalPanel } from "../src/client/components/terminal/TerminalPanel.js";

// A cold Terminal open must not wait in series. Settings load while the surface mounts, and the
// saved restore state and the live sessions are asked for together.

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

const node = () => ({ append() {}, appendChild() {}, setAttribute() {} });
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("settings and profiles are requested while the terminal surface is still mounting", async () => {
  globalThis.location ??= { search: "" };
  const surfaceGate = deferred();
  const asked = [];
  const panel = Object.create(TerminalPanel.prototype);
  Object.assign(panel, {
    config: { instanceId: "t", embedded: true }, sessions: [], closingTabs: new Set(),
    el: node, createSearchBar: node, appClient: null,
    createManagedComponent: async () => { await surfaceGate.promise; return { on() {}, prepare: async () => {}, connect: async () => {}, focus() {} }; },
    rpc: async method => {
      asked.push(method);
      if (method === "TerminalRpc.getSettings") return { tabsOrientation: "horizontal" };
      if (method === "TerminalRpc.listProfiles") return [];
      if (method === "TerminalRpc.createSession") return { id: "s1", title: "bash" };
      if (method === "TerminalRpc.attachSession") return { streamToken: "x" };
      return null;
    },
    emit() {}, refreshTabs() {}, getState: () => ({})
  });
  const initializing = panel.initialize().catch(() => {});
  await flush();
  assert.ok(asked.includes("TerminalRpc.getSettings"), "settings were asked for before the surface finished mounting");
  assert.ok(asked.includes("TerminalRpc.listProfiles"), "profiles were asked for before the surface finished mounting");
  surfaceGate.resolve();
  await initializing;
  assert.deepEqual(panel.settings, { tabsOrientation: "horizontal" });
});

test("the saved restore state and the live sessions are asked for together", async () => {
  globalThis.location ??= { search: "" };
  const restoreGate = deferred();
  const asked = [];
  const panel = Object.create(TerminalPanel.prototype);
  Object.assign(panel, {
    config: { embedded: false }, sessions: [], activeId: null, closingTabs: new Set(),
    settings: { restoreLastSession: true }, emit() {}, refreshTabs() {}, getState: () => ({}),
    surfaceComponent: { prepare: async () => {} },
    selectTab: async id => { panel.activeId = id; },
    rpc: async method => {
      asked.push(method);
      if (method === "TerminalRpc.getRestoreState") { await restoreGate.promise; return { activeRestoreKey: "k2" }; }
      if (method === "TerminalRpc.listSessions") return [{ id: "a", restoreKey: "k1" }, { id: "b", restoreKey: "k2" }];
      return null;
    }
  });
  const restoring = panel.restoreOrCreate();
  await flush();
  assert.ok(asked.includes("TerminalRpc.listSessions"), "live sessions were asked for while the restore state was pending");
  restoreGate.resolve();
  await restoring;
  assert.equal(panel.activeId, "b", "the saved selection still picks the active tab");
});
