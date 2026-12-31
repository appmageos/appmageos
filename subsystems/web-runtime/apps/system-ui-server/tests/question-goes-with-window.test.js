// A question goes with the window or page that asked it, as "cancel", and the next one comes up.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

const SETTINGS = { appId: "org.appmage.Settings", windowInstanceId: "singleton-org.appmage.Settings" };
const FILES = { appId: "org.appmage.Files", windowInstanceId: "shared-org.appmage.Files" };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function desktop({ residents = [] } = {}) {
  const said = [], sockets = new Map(), clients = new Map();
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, {
    transientGeneration: 0, activeTransientByLane: new Map(), transientModalQueue: [],
    transientTarget: () => ({ emit: (name, data) => said.push({ name, data }) }),
    resolveTransientAnchor: async () => ({ x: 0, y: 0 }), overlayPlace: async () => null,
    appServer: {
      io: { emit() {}, sockets: { sockets }, emitWhere: (name, data) => said.push({ name, data }) },
      getService: async (name) => (name === "UiControllerService" ? { clients }
        : name === "DesktopAppRegistryService" ? { residentWindows: () => ({ windows: new Map(residents.map((id) => [id, { windowInstanceId: id }])) }) } : null)
    }
  });
  service.transientAskers && (service.transientAskers.backWithinMs = 40);
  return {
    service, said,
    connect(id, page) { const socket = Object.assign(new EventEmitter(), { id }); sockets.set(id, socket); clients.set(id, { controllerInstanceId: page, socket }); return socket; },
    disconnect(id) { const socket = sockets.get(id); sockets.delete(id); clients.delete(id); socket.emit("disconnect"); },
    ask: (requestId, source, socketId = null) => service.openTransientSurface({ requestId, component: "dialog", lane: "modal", placement: "center", source, props: {} }, { socketId }),
    ended: (requestId) => said.find((item) => item.name === "transient-surface-result" && item.data.requestId === requestId)?.data,
    shown: () => service.activeTransientByLane.get("modal")?.requestId ?? null
  };
}

/** What the asking page makes of a result (bridge.rs): only an action answers. */
const isCancel = (result) => Boolean(result) && result.action === undefined;

test("a question goes when the only window of its app is closed, and another window's question comes up", async () => {
  const d = desktop();
  await d.service.reconcileTransientSources([SETTINGS, FILES]);
  await d.ask("delete?", SETTINGS);
  await d.ask("other", FILES);
  await d.service.reconcileTransientSources([FILES]);
  await pause(5);
  assert.ok(isCancel(d.ended("delete?")), "It is still asked, or was answered");
  assert.equal(d.shown(), "other");
  assert.equal(d.ended("other"), undefined);
});

test("a waiting question of a closed window never comes up", async () => {
  const d = desktop();
  await d.ask("first", FILES);
  await d.ask("waiting", SETTINGS);
  await d.ask("last", FILES);
  await d.service.reconcileTransientSources([SETTINGS, FILES]);
  await d.service.reconcileTransientSources([FILES]);
  assert.ok(isCancel(d.ended("waiting")));
  assert.equal(d.shown(), "first");
  await d.service.triggerTransientAction({ requestId: "first", generation: 1, action: "confirm" });
  await pause(5);
  assert.equal(d.shown(), "last");
  assert.ok(!d.said.some((item) => item.name === "transient-surface-open" && item.data.requestId === "waiting"));
});

test("a question goes when its page crashed, although the window is still there", async () => {
  const d = desktop();
  d.connect("c1", "page-1");
  await d.ask("crashed", SETTINGS, "c1");
  await d.service.reconcileTransientSources([SETTINGS]);
  d.disconnect("c1");
  await pause(80);
  assert.ok(isCancel(d.ended("crashed")));
  assert.equal(d.shown(), null);
});

test("a page that only connects again keeps its question, also the second time", async () => {
  const d = desktop();
  d.connect("c1", "page-1");
  await d.ask("kept", SETTINGS, "c1");
  for (const [from, to] of [["c1", "c2"], ["c2", "c3"]]) {
    d.disconnect(from);
    d.connect(to, "page-1");
    await pause(80);
    assert.equal(d.shown(), "kept");
  }
  d.disconnect("c3");
  await pause(80);
  assert.ok(isCancel(d.ended("kept")));
});

test("questions of the system, of a program without a page and of a warm hidden window stay", async () => {
  const agent = "singleton-org.appmage.Agent", d = desktop({ residents: [agent] });
  for (const [id, source, socketId] of [["system", { coordinateSpace: "screen" }, null], ["program", {}, "cli"], ["assistant", { windowInstanceId: agent }, null]]) {
    await d.service.reconcileTransientSources([SETTINGS, { windowInstanceId: agent }]);
    if (id === "assistant") d.service._residents = await (await d.service.appServer.getService("DesktopAppRegistryService")).residentWindows();
    await d.ask(id, source, socketId);
    await d.service.reconcileTransientSources([]);
    await pause(60);
    assert.equal(d.shown(), id);
    await d.service.closeTransientSurface({ requestId: id, generation: d.service.activeTransientByLane.get("modal").generation });
  }
});
