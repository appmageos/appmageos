// Changing the workspace grid saves it too, so it survives the next login whoever
// changed it (the Settings app saved it separately; an agent calling the RPC did not).
import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js.transpiled.mjs";

test("the grid is applied and saved, keeping names and naming new workspaces", async () => {
  const store = { workspaces: { mode: "static", columns: 2, rows: 1, wrap: true, names: ["Work", "Play"] } };
  const applied = [];
  const self = { appServer: { getService: async (name) => name === "AppMageCompositorService"
    ? { configureWorkspaces: async (...args) => { applied.push(args); return { ok: true }; } }
    : { getSettings: async (n) => store[n], saveSettings: async (n, v) => { store[n] = v; } } } };
  await DesktopWindowRpc.prototype.configureWorkspaceGrid.call(self, { width: 3, height: 1 });
  assert.deepEqual(applied, [[3, 1, undefined]]);
  assert.deepEqual(store.workspaces, { mode: "static", columns: 3, rows: 1, wrap: true, names: ["Work", "Play", "Workspace 3"] });
});

test("add counts from the grid there is now", async () => {
  const store = { workspaces: { columns: 2, rows: 1, names: ["A", "B"] } };
  const applied = [];
  const compositor = { state: {}, currentTarget: () => ({ gridWidth: 2, gridHeight: 1 }), configureWorkspaces: async (...a) => { applied.push(a); return { ok: true }; } };
  const self = { appServer: { getService: async (n) => n === "AppMageCompositorService" ? compositor
    : { getSettings: async (k) => store[k], saveSettings: async (k, v) => { store[k] = v; } } } };
  await DesktopWindowRpc.prototype.configureWorkspaceGrid.call(self, { add: 1 });
  assert.deepEqual(applied, [[3, 1, undefined]]);
  await assert.rejects(DesktopWindowRpc.prototype.configureWorkspaceGrid.call(self, {}), /width and height, or add/u);
});
