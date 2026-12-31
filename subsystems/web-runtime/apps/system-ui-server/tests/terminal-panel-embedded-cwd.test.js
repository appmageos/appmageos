import test from "node:test";
import assert from "node:assert/strict";
import { TerminalPanel } from "../src/client/components/terminal/TerminalPanel.js";

// An embedded panel forwards its window's launch folder to its ONE own shell; nothing else about it changes.
function panelFor(config) {
  const calls = [];
  const panel = Object.create(TerminalPanel.prototype);
  Object.assign(panel, {
    config, sessions: [], activeId: null, settings: { closeBehavior: "keep-until-logout", defaultProfile: "default", restoreLastSession: true, tabsOrientation: "horizontal" },
    closingTabs: new Set(), emit() {}, refreshTabs() {}, getState: () => ({}),
    surfaceComponent: { prepare: async () => {}, connect: async () => {}, focus() {}, destroy() {} },
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "TerminalRpc.createSession") return { id: `new-${calls.length}`, title: "bash" };
      if (method === "TerminalRpc.attachSession") return { streamToken: "x" };
      if (method === "TerminalRpc.listSessions") return [{ id: "terminal-app-1", restoreKey: "k1" }];
      if (method === "TerminalRpc.getRestoreState") return { activeRestoreKey: "k1", sessions: [{ title: "saved" }] };
      return null;
    }
  });
  const created = () => calls.filter(([method]) => method === "TerminalRpc.createSession").map(([, params]) => params);
  return { panel, calls, created, methods: () => calls.map(([method]) => method) };
}

test("an embedded panel forwards an absolute config.cwd to its one terminate-on-close shell", async () => {
  const { panel, created, methods } = panelFor({ embedded: true, cwd: "/home/user/Documents" });
  await panel.restoreOrCreate();
  assert.equal(created().length, 1);
  assert.equal(created()[0].cwd, "/home/user/Documents");
  assert.equal(created()[0].closeBehavior, "terminate-on-close");
  assert.ok(!methods().includes("TerminalRpc.listSessions") && !methods().includes("TerminalRpc.getRestoreState"), "unrelated Terminal app sessions are never listed or adopted");
  assert.deepEqual(panel.sessions.map(item => item.id).filter(id => id === "terminal-app-1"), []);
});

test("an embedded panel without a usable cwd keeps the service default (the Text Editor)", async () => {
  for (const cwd of [undefined, "", "relative/path", "../up", 12, null, "/ok\0bad", `/${"x".repeat(4100)}`]) {
    const { panel, created } = panelFor({ embedded: true, cwd });
    await panel.restoreOrCreate();
    assert.equal(created().length, 1);
    assert.equal("cwd" in created()[0], false, `no cwd forwarded for ${JSON.stringify(cwd)?.slice(0, 20)}`);
  }
});

test("a normal panel never reads config.cwd: it adopts live sessions as before", async () => {
  globalThis.location ??= { search: "" };
  const { panel, created, methods } = panelFor({ embedded: false, cwd: "/home/user/Documents" });
  panel.selectTab = async id => { panel.activeId = id; };
  await panel.restoreOrCreate();
  assert.ok(methods().includes("TerminalRpc.listSessions"));
  assert.equal(panel.sessions[0].id, "terminal-app-1");
  assert.equal(created().length, 0, "restoration created no shell and so forwarded no cwd");
});

test("slow destroy: a shell created for an embedded panel destroyed meanwhile is retired by its exact id", async () => {
  const { panel, calls } = panelFor({ embedded: true, cwd: "/home/user" });
  const baseRpc = panel.rpc;
  panel.rpc = async (method, params) => {
    const result = await baseRpc(method, params);
    if (method === "TerminalRpc.createSession") panel._destroyed = true;   // the owner is destroyed while the create is pending
    if (method === "TerminalRpc.closeSession") return { success: true };
    return result;
  };
  await assert.rejects(panel.restoreOrCreate(), error => error.code === "PANEL_DESTROYED" && error.cleanup?.ok === true);
  assert.deepEqual(calls.filter(([method]) => method === "TerminalRpc.closeSession").map(([, params]) => params), [{ sessionId: "new-1", endProgram: true }]);
  assert.deepEqual(panel.sessions, []);
});

test("Terminal routes typed tab intents without interpreting malformed Box data as a local command", async () => {
  const { panel } = panelFor({});
  const tabs = [];
  panel.newTab = options => tabs.push(options);
  const box = { id: "dev", requestId: "one" };
  for (const invalid of ['{"box":', 'echo wrong', { box: null }, { box, command: "wrong" }, { cwd: "../" }]) {
    await assert.rejects(panel.openLaunchTab(typeof invalid === "string" ? invalid : JSON.stringify(invalid)));
  }
  const intents = [{ box }, { command: "pwd" }, { cwd: "/home/user" }];
  for (const intent of intents) await panel.openLaunchTab(JSON.stringify(intent));
  assert.deepEqual(tabs, intents);
});

test("an exited Box stays visible and never opens an implicit local shell", async () => {
  const { panel, created } = panelFor({});
  const session = { id: "guest", boxId: "dev" };
  panel.sessions.push(session);
  await panel.handleSessionExit({ sessionId: session.id, exitCode: 125 });
  assert.equal(session.exited, true);
  assert.equal(session.exitCode, 125);
  assert.deepEqual(panel.sessions, [session]);
  assert.equal(created().length, 0);
});
