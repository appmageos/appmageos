import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

test("window actions forward the native lock and retain typed native failures", async () => {
  const prior = globalThis.fetch;
  const service = Object.create(DesktopWindowService.prototype);
  let sent;
  try {
    globalThis.fetch = async (_url, options) => {
      sent = JSON.parse(options.body);
      return { ok: false, status: 409, json: async () => ({ ok: false, code: "STALE_TARGET" }) };
    };
    await assert.rejects(service.performWindowAction({ id: "native", action: "close", expectedIncarnation: "prior" }), { code: "STALE_TARGET" });
    assert.deepEqual(sent, { id: "native", action: "close", expectedIncarnation: "prior" });
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, phase: "dispatched", verified: false }) });
    assert.deepEqual(await service.performWindowAction({ id: "native", action: "maximize" }), { ok: true, phase: "dispatched", verified: false });
  } finally { globalThis.fetch = prior; }
});

test("only compositor-observed Browser focus survives a switch to Assistant and expires on replacement", async () => {
  const service = Object.create(DesktopWindowService.prototype);
  service.getRegisteredApps = async () => [];
  service.appHostWindowMap = new Map();
  const raw = { id: "a", app_id: "org.appmage.Browser", incarnation: "same", active: true, title: "Site | win" };
  const [win] = await service.normalizeToplevelSnapshot([raw]);
  const at = service.browserFocusTime(win);
  assert.ok(Number.isFinite(at));
  await service.normalizeToplevelSnapshot([{ ...raw, active: false, lastActivatedAt: Number.MAX_VALUE }]);
  assert.equal(service.browserFocusTime(win), at);
  await service.normalizeToplevelSnapshot([{ ...raw, active: false, incarnation: "new" }]);
  assert.equal(service.browserFocusTime(win), null);
  await service.normalizeToplevelSnapshot([]);
  assert.equal(service.browserFocusTime(win), null);
});

test("only human shell calls can patch or answer transient prompts", async () => {
  const { default: DesktopWindowRpc } = await import("../src/server/rpc/DesktopWindowRpc.js");
  const { ServiceRegistry } = await import("../../user-session-server/src/session/ServiceRegistry.js");
  const { EventTransport } = await import("../../user-session-server/src/session/EventTransport.js");
  const { RequestContext } = await import("../../user-session-server/src/session/RequestContext.js");
  const { RpcRouter } = await import("../../user-session-server/src/session/RpcRouter.js");
  const { requestEnvelope } = await import("../../user-session-server/src/shared/protocol.js");
  const registry = new ServiceRegistry(), context = new RequestContext(), transport = new EventTransport();
  new DesktopWindowRpc({}, {});
  registry.registerRpc(DesktopWindowRpc);
  const calls = [], replies = [];
  const state = transport.attach({ bufferedAmount: 0, send(data) { replies.push(JSON.parse(data)); return data.length; } },
    { userId: "unix:1000", appId: "user-session-server", permissions: ["*"] });
  const appServer = { getContextManager: () => context, getService: async () => ({
    updateTransientSurface: () => calls.push("updateTransientSurface"),
    triggerTransientAction: () => calls.push("triggerTransientAction")
  }) };
  const router = new RpcRouter({ registry, context, transport, appServer, logger: { error() {} } });
  for (const name of ["updateTransientSurface", "triggerTransientAction"]) {
    for (const actor of ["assistant", "automation", null]) {
      const request = requestEnvelope(replies.length + 1, "DesktopWindowRpc." + name,
        { requestId: "fixture", generation: 1, action: "confirm", patch: {} });
      if (actor) request.context = { actor };
      await router.handle(state, request);
      assert.equal(replies.at(-1).error?.code, actor ? "NOT_FOR_AGENTS" : undefined);
    }
  }
  assert.deepEqual(calls, ["updateTransientSurface", "triggerTransientAction"]);
});
