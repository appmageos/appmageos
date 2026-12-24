// A transient's result goes to the app that opened it, never to other apps. The file
// picker's result carries the picked paths; it used to be broadcast to every subscribed socket.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import DesktopWindowRpc from "../src/server/rpc/DesktopWindowRpc.js";
import { EventTransport } from "../../user-session-server/src/session/EventTransport.js";
import { SocketIoCompatibility } from "../../user-session-server/src/session/SocketIoCompatibility.js";

const TOPIC = "transient-surface-result";

function fakeWs() {
  return { bufferedAmount: 0, sent: [], send(payload) { this.sent.push(JSON.parse(payload)); return payload.length; }, close() {} };
}

function world() {
  const transport = new EventTransport();
  const io = new SocketIoCompatibility(transport);
  const service = Object.create(DesktopWindowService.prototype);
  service.transientGeneration = 0;
  service.activeTransientByLane = new Map();
  service.transientModalQueue = [];
  service.transientTarget = () => ({ emit() {} });
  service.resolveTransientAnchor = async () => ({ x: 0, y: 0, width: 0, height: 0 });
  service.appServer = { io, getService: async () => service };
  const connect = (identity) => {
    const ws = fakeWs();
    const state = transport.attach(ws, identity);
    transport.subscribe(state, TOPIC);
    return { ws, state, results: () => ws.sent.filter((f) => f.type === "event" && f.topic === TOPIC).map((f) => f.data) };
  };
  return { transport, service, connect };
}

const picker = (requestId) => ({ requestId, component: "resource_picker", lane: "modal", placement: "center",
  source: { coordinateSpace: "screen" }, anchor: {}, props: { kind: "file", mode: "open-file" } });

test("a picker result reaches the opening app only, not another app's socket", async () => {
  const w = world();
  const agent = w.connect({ userId: "unix:1000", appId: "org.appmage.Agent", session: {} });
  const agentOtherWindow = w.connect({ userId: "unix:1000", appId: "org.appmage.Agent", session: {} });
  const otherApp = w.connect({ userId: "unix:1000", appId: "local.me.Spy", trust: "side-loaded", session: {} });
  const otherPerson = w.connect({ userId: "unix:1001", appId: "org.appmage.Agent", session: {} });

  // Opened through the RPC, as an app does: the requester comes from the connection.
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = w.service.appServer;
  rpc.socket = w.transport.createSocketFacade(agent.state);
  const opened = await rpc.openTransientSurface(picker("pick-1"));
  assert.equal(opened.success, true);
  await w.service.triggerTransientAction({ requestId: "pick-1", generation: opened.generation, action: "confirm", payload: { paths: ["/home/someone/Documents/tax.pdf"] } });

  assert.deepEqual(agent.results().map((r) => r.payload?.paths), [["/home/someone/Documents/tax.pdf"]]);
  assert.equal(agentOtherWindow.results().length, 1, "the same app's other window may see it");
  assert.deepEqual(otherApp.results(), [], "another app must not see what was picked");
  assert.deepEqual(otherPerson.results(), [], "nor another person's session");
});

test("a request opened on the server ends in its waiter only (no socket sees it)", async () => {
  const w = world();
  const agent = w.connect({ userId: "unix:1000", appId: "org.appmage.Agent", session: {} });
  const otherApp = w.connect({ userId: "unix:1000", appId: "local.me.Spy", trust: "side-loaded", session: {} });
  const waiter = w.service.awaitTransientResult("server-pick");
  const opened = await w.service.openTransientSurface(picker("server-pick"));
  await w.service.triggerTransientAction({ requestId: "server-pick", generation: opened.generation, action: "confirm", payload: { paths: ["/home/someone/a.txt"] } });
  assert.deepEqual((await waiter).payload, { paths: ["/home/someone/a.txt"] });
  assert.deepEqual([agent.results(), otherApp.results()], [[], []]);
});

test("with the shared system id, only the exact opening connection gets the result (not os-cfg or other OS windows)", async () => {
  const w = world();
  const opener = w.connect({ userId: "unix:1000", appId: "user-session-server", session: {} });
  const listener = w.connect({ userId: "unix:1000", appId: "user-session-server", session: {} });
  const rpc = Object.create(DesktopWindowRpc.prototype);
  rpc.appServer = w.service.appServer;
  rpc.socket = w.transport.createSocketFacade(opener.state);
  const opened = await rpc.openTransientSurface(picker("pick-2"));
  await w.service.triggerTransientAction({ requestId: "pick-2", generation: opened.generation, action: "confirm", payload: { paths: ["/home/someone/b.txt"] } });
  assert.equal(opener.results().length, 1);
  assert.deepEqual(listener.results(), []);
});

// s10 on a test laptop (2026-12-11): Quick Settings closed with Escape; "transient-surface-close" went to the overlay host
// only, so the panel that opened it still held it as open and its next click toggled it "closed": nothing opened and
// the take timed out waiting for #quick-pro-account. The person's own surfaces hear that a surface ended, by its ids only.
// An installed app cannot open one itself (DesktopWindowRpc.openTransientSurface is system-only; its file picker answers
// through a waiter on the server), so it is not told what else opens and closes on the desktop.
test("the person's own surfaces hear a surface ended (ids and reason only), an installed app does not", async () => {
  const w = world();
  const panel = w.connect({ userId: "unix:1000", appId: "user-session-server", session: {} });
  const otherApp = w.connect({ userId: "unix:1000", appId: "local.me.Spy", trust: "side-loaded", session: {} });
  const otherWindow = w.connect({ userId: "unix:1000", appId: "org.appmage.Agent", session: {} });
  for (const c of [panel, otherWindow, otherApp]) w.transport.subscribe(c.state, "transient-surface-ended");
  const ended = (c) => c.ws.sent.filter((f) => f.type === "event" && f.topic === "transient-surface-ended").map((f) => f.data);
  const opened = await w.service.openTransientSurface({ requestId: "quick-1", component: "quick", lane: "interactive", placement: "center", source: { coordinateSpace: "screen" }, anchor: {} });
  await w.service.closeTransientSurface({ requestId: "quick-1", generation: opened.generation, reason: "dismissed" });
  assert.deepEqual(ended(panel), [{ requestId: "quick-1", generation: opened.generation, reason: "dismissed" }]);
  const picked = await w.service.openTransientSurface(picker("pick-3"));
  await w.service.triggerTransientAction({ requestId: "pick-3", generation: picked.generation, action: "confirm", payload: { paths: ["/home/someone/c.txt"] } });
  assert.deepEqual(ended(otherWindow).at(-1), { requestId: "pick-3", generation: picked.generation, reason: "action" }, "what was picked never goes with it");
  assert.equal(ended(otherWindow).length, 2);
  assert.deepEqual(ended(otherApp), []);
});
