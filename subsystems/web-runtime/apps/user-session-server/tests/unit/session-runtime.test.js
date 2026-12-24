import { describe, expect, test } from "bun:test";
import { BaseRpc } from "../../src/runtime-kit/BaseRpc.js";
import { RequestContext } from "../../src/session/RequestContext.js";
import { ServiceRegistry } from "../../src/session/ServiceRegistry.js";
import { EventTransport } from "../../src/session/EventTransport.js";
import { RpcRouter } from "../../src/session/RpcRouter.js";
import { SessionServer } from "../../src/session/SessionServer.js";
import { parseSessionArgs } from "../../src/session/main.js";
import { grantGatewayAccess } from "../../src/session/AccessControl.js";
import { requestEnvelope } from "../../src/shared/protocol.js";

function fakeWebSocket() {
  return {
    bufferedAmount: 0,
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); return payload.length; },
    close(code, reason) { this.closed = { code, reason }; },
  };
}

class DemoRpc extends BaseRpc {
  async echo(params, context) {
    return { ...params, userId: context.identity.userId, socketId: this.socket.id };
  }
  async fail() { throw Object.assign(new Error("expected failure"), { code: "EXPECTED", expose: true }); }
  async wait(_params, context) {
    if (context.signal.aborted) return "cancelled";
    return new Promise((resolve) => context.signal.addEventListener("abort", () => resolve("cancelled"), { once: true }));
  }
}

class AdminOnlyRpc extends BaseRpc {
  async secret() { return "secret"; }
}

class DelegatingRpc extends BaseRpc {
  async callValidated(params) {
    return this.appServer.invokeRpc("DemoRpc.echo", params);
  }
}

function runtime() {
  const registry = new ServiceRegistry();
  registry.registerRpc(DemoRpc, {
    echo: { permission: "demo:use", schema: (value) => typeof value?.text === "string" },
    fail: { permission: "demo:use" },
    wait: { permission: "demo:use" },
  });
  const transport = new EventTransport({ logger: { error() {} } });
  const context = new RequestContext();
  const appServer = { getContextManager: () => context };
  const router = new RpcRouter({ registry, context, transport, appServer, logger: { error() {} } });
  return { registry, transport, context, router, appServer };
}

describe("per-user session runtime", () => {
  test("grants gateway and local agent explicit socket ACLs without directory read access", async () => {
    const commands = [];
    const spawn = options => {
      commands.push(options.cmd);
      return { exited: Promise.resolve(0), stderr: null };
    };
    await grantGatewayAccess({
      directory: "/run/appmage/sessions/1000",
      sockets: ["/run/appmage/sessions/1000/runtime.sock", "/run/appmage/sessions/1000/transport.sock"],
      gatewayUser: "appmage-gateway",
      spawn,
    });
    // The folder last: whoever can see a socket can also open it.
    expect(commands).toEqual([
      ["/usr/bin/setfacl", "-m", "u:appmage-gateway:rw-", "/run/appmage/sessions/1000/runtime.sock"],
      ["/usr/bin/setfacl", "-m", "u:appmage-gateway:rw-", "/run/appmage/sessions/1000/transport.sock"],
      ["/usr/bin/setfacl", "-m", "u:appmage-gateway:--x", "/run/appmage/sessions/1000"],
      ["/usr/bin/setfacl", "-m", "u:appmage-agent:rw-", "/run/appmage/sessions/1000/runtime.sock"],
      ["/usr/bin/setfacl", "-m", "u:appmage-agent:rw-", "/run/appmage/sessions/1000/transport.sock"],
      ["/usr/bin/setfacl", "-m", "u:appmage-agent:--x", "/run/appmage/sessions/1000"],
    ]);
  });

  test("parses the systemd-provided Unix socket path", () => {
    expect(parseSessionArgs(["--unix=/run/appmage/sessions/1000/runtime.sock"], {}).socketPath)
      .toBe("/run/appmage/sessions/1000/runtime.sock");
  });
  test("eagerly initializes services registered with config.eager", async () => {
    const registry = new ServiceRegistry();
    const lifecycle = [];
    registry.registerService("Example", class {
      async initialize() { lifecycle.push("start"); }
      async destroy() { lifecycle.push("stop"); }
    }, { eager: true });
    await registry.initialize({});
    expect(await registry.getService("Example")).toBeDefined();
    await registry.destroy();
    expect(lifecycle).toEqual(["start", "stop"]);
  });

  test("lazily loads a non-eager service only on first getService()", async () => {
    const registry = new ServiceRegistry();
    let initCount = 0;
    registry.registerService("Lazy", class {
      async initialize() { initCount++; }
    });
    await registry.initialize({});
    expect(initCount).toBe(0); // not eager -- untouched by initialize()
    const a = await registry.getService("Lazy");
    const b = await registry.getService("Lazy");
    expect(initCount).toBe(1); // loaded once, memoized
    expect(a).toBe(b);
  });

  test("single-flights concurrent getService() calls for the same service", async () => {
    const registry = new ServiceRegistry();
    let initCount = 0;
    registry.registerService("Slow", class {
      async initialize() { initCount++; await new Promise(r => setTimeout(r, 10)); }
    });
    const [a, b] = await Promise.all([registry.getService("Slow"), registry.getService("Slow")]);
    expect(initCount).toBe(1);
    expect(a).toBe(b);
  });

  test("resolves an interservice dependency via a plain await getService() in initialize()", async () => {
    const registry = new ServiceRegistry();
    let dependency;
    registry.registerService("First", class {
      constructor(appServer) { this.appServer = appServer; }
      async initialize() { dependency = await this.appServer.getService("Second"); }
    });
    registry.registerService("Second", class {});
    const appServer = { getService: (name) => registry.getService(name) };
    await registry.initialize(appServer); // wires appServer into the registry; First/Second are non-eager, so neither loads here
    await registry.getService("First");
    expect(dependency).toBe(await registry.getService("Second"));
  });

  test("rejects a circular service dependency instead of hanging", async () => {
    const registry = new ServiceRegistry();
    const appServer = { getContextManager: () => context, getService: (name) => registry.getService(name) };
    const context = new RequestContext();
    registry.registerService("A", class {
      constructor(appServer) { this.appServer = appServer; }
      async initialize() { await this.appServer.getService("B"); }
    });
    registry.registerService("B", class {
      constructor(appServer) { this.appServer = appServer; }
      async initialize() { await this.appServer.getService("A"); }
    });
    await registry.initialize(appServer);
    await expect(registry.getService("A")).rejects.toThrow(/[Cc]ircular/);
  });

  test("dispatches compatible Component.method RPC calls", async () => {
    const { transport, router } = runtime();
    const ws = fakeWebSocket();
    const state = transport.attach(ws, { userId: "1000", appId: "org.appmage.TextEditor", permissions: ["demo:use"], session: {} });
    await router.handle(state, requestEnvelope("a", "DemoRpc.echo", { text: "hello" }));
    expect(ws.sent[0].type).toBe("result");
    expect(ws.sent[0].result.text).toBe("hello");
    expect(ws.sent[0].result.userId).toBe("1000");
  });

  test("nested Assistant-style RPC delegation retains auth, schema and live request context", async () => {
    const registry = new ServiceRegistry();
    registry.registerRpc(DemoRpc, { echo: { permission: "demo:use", schema: value => typeof value?.text === "string" } });
    registry.registerRpc(DelegatingRpc, { callValidated: { permission: null } });
    const server = new SessionServer({ registry, authenticate: async () => ({}), logger: { error() {} } });
    const ws = fakeWebSocket();
    const state = server.transport.attach(ws, { userId: "1000", appId: "org.appmage.Agent", permissions: ["demo:use"], session: {} });
    await server.rpcRouter.handle(state, requestEnvelope("parent", "DelegatingRpc.callValidated", { text: "nested" }));
    expect(ws.sent[0].type).toBe("result");
    expect(ws.sent[0].result).toEqual({ text: "nested", userId: "1000", socketId: state.id });

    const deniedWs = fakeWebSocket();
    const denied = server.transport.attach(deniedWs, { userId: "1000", appId: "org.appmage.Agent", permissions: [], session: {} });
    await server.rpcRouter.handle(denied, requestEnvelope("denied", "DelegatingRpc.callValidated", { text: "nested" }));
    expect(deniedWs.sent[0].error.code).toBe("PERMISSION_DENIED");

    const invalidWs = fakeWebSocket();
    const invalid = server.transport.attach(invalidWs, { userId: "1000", appId: "org.appmage.Agent", permissions: ["demo:use"], session: {} });
    await server.rpcRouter.handle(invalid, requestEnvelope("invalid", "DelegatingRpc.callValidated", { invalid: true }));
    expect(invalidWs.sent[0].error.code).toBe("INVALID_PARAMS");
    await expect(Promise.resolve().then(() => server.appServer.invokeRpc("DemoRpc.echo", { text: "outside" })))
      .rejects.toMatchObject({ code: "RPC_CONTEXT_UNAVAILABLE" });
  });

  // A background job started from a window keeps acting after the window closes.
  test("a job grant carries a background job's RPCs after the requesting connection closes", async () => {
    const registry = new ServiceRegistry();
    registry.registerRpc(DemoRpc, { echo: { permission: "demo:use", schema: value => typeof value?.text === "string" }, wait: { permission: "demo:use" } });
    registry.registerRpc(AdminOnlyRpc, { secret: { permission: "admin:use" } });
    let release, background;
    const gate = new Promise((resolve) => { release = resolve; });
    class StartJobRpc extends BaseRpc {
      async start(params) {
        const run = (fn) => this.appServer.jobGrants?.run ? this.appServer.jobGrants.run(params.jobId, fn) : fn();
        background = run(async () => {
          await gate;
          const echo = await this.appServer.invokeRpc("DemoRpc.echo", { text: "later" });
          const denied = await Promise.resolve().then(() => this.appServer.invokeRpc("AdminOnlyRpc.secret", {})).catch((error) => error.code);
          return { echo, denied };
        });
        return { started: true };
      }
    }
    registry.registerRpc(StartJobRpc, { start: { permission: null } });
    const server = new SessionServer({ registry, authenticate: async () => ({}), logger: { error() {} } });
    const ws = fakeWebSocket();
    const state = server.transport.attach(ws, { userId: "1000", appId: "org.appmage.Agent", permissions: ["demo:use"], session: {} });
    await server.rpcRouter.handle(state, requestEnvelope("s", "StartJobRpc.start", { jobId: "turn:t1" }));
    expect(ws.sent[0].result).toEqual({ started: true });
    server.transport.detach(state); // the window closes
    release();
    const outcome = await background;
    expect(outcome.echo).toMatchObject({ text: "later", userId: "1000", socketId: "job:turn:t1" });
    // Never wider than the requester: the window had no admin:use, the job has none either.
    expect(outcome.denied).toBe("PERMISSION_DENIED");
    expect(server.appServer.jobGrants.list().map((job) => job.jobId)).toEqual(["turn:t1"]);
  });

  test("closing a job grant cancels its in-flight call and refuses later ones", async () => {
    const registry = new ServiceRegistry();
    registry.registerRpc(DemoRpc, { echo: { permission: "demo:use", schema: value => typeof value?.text === "string" }, wait: { permission: "demo:use" } });
    const owner = { userId: "unix:1000", appId: "user-session-server", permissions: ["*"], osUser: { roles: ["os:user"] }, session: {} };
    const server = new SessionServer({ registry, authenticate: async () => ({}), logger: { error() {} }, ownerIdentity: () => owner });
    const grants = server.appServer.jobGrants;
    // No window at all (a timer firing): the job runs as the session owner.
    const waiting = grants.run("workflow:r1", () => server.appServer.invokeRpc("DemoRpc.wait", {}));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(grants.close("workflow:r1", "stopped by the person")).toBe(true);
    expect(await waiting).toBe("cancelled");
    await expect(grants.run("workflow:r1", async () => {
      grants.close("workflow:r1", "stopped by the person");
      return server.appServer.invokeRpc("DemoRpc.echo", { text: "x" });
    })).rejects.toMatchObject({ code: "JOB_STOPPED" });
    // A finished job's late continuation is not refused as stopped: it falls back to its
    // connection (none here), exactly as before grants existed.
    await expect(grants.run("workflow:r2", async () => {
      grants.close("workflow:r2");
      return server.appServer.invokeRpc("DemoRpc.echo", { text: "x" });
    })).rejects.toMatchObject({ code: "RPC_CONTEXT_UNAVAILABLE" });
    const scoped = await grants.scoped("turn:t2", () => server.appServer.invokeRpc("DemoRpc.echo", { text: "y" }));
    expect(scoped).toMatchObject({ text: "y", userId: "unix:1000" });
    expect(grants.active("turn:t2")).toBe(false);

    const greeter = new SessionServer({ registry, authenticate: async () => ({}), logger: { error() {} },
      ownerIdentity: () => ({ ...owner, osUser: { roles: ["os:greeter"] } }) });
    expect(() => greeter.appServer.jobGrants.open("turn:g")).toThrow(/login screen/);
  });

  test("returns structured errors for permission, validation, and RPC failures", async () => {
    const { transport, router } = runtime();
    const deniedWs = fakeWebSocket();
    const denied = transport.attach(deniedWs, { userId: "1000", appId: "org.appmage.TextEditor", permissions: [] });
    await router.handle(denied, requestEnvelope("p", "DemoRpc.echo", { text: "hello" }));
    expect(deniedWs.sent[0].error.code).toBe("PERMISSION_DENIED");

    const ws = fakeWebSocket();
    const state = transport.attach(ws, { userId: "1000", appId: "org.appmage.TextEditor", permissions: ["demo:use"] });
    await router.handle(state, requestEnvelope("v", "DemoRpc.echo", { invalid: true }));
    await router.handle(state, requestEnvelope("f", "DemoRpc.fail", {}));
    expect(ws.sent.map((entry) => entry.error.code)).toEqual(["INVALID_PARAMS", "EXPECTED"]);
  });

  test("propagates client cancellation through AbortSignal", async () => {
    const { transport, router } = runtime();
    const ws = fakeWebSocket();
    const state = transport.attach(ws, { userId: "1000", appId: "org.appmage.TextEditor", permissions: ["demo:use"] });
    const pending = router.handle(state, requestEnvelope("slow", "DemoRpc.wait", {}));
    await Promise.resolve();
    router.cancel(state, "slow");
    await pending;
    expect(ws.sent[0].result).toBe("cancelled");
  });

  test("publishes only to subscribed connections with monotonic sequences", () => {
    const transport = new EventTransport();
    const firstWs = fakeWebSocket();
    const secondWs = fakeWebSocket();
    const first = transport.attach(firstWs, { userId: "1" });
    transport.attach(secondWs, { userId: "2" });
    transport.subscribe(first, "terminal:data");
    expect(transport.emit("terminal:data", "a")).toBe(1);
    expect(transport.emit("terminal:data", "b")).toBe(2);
    expect(firstWs.sent.map((event) => event.sequence)).toEqual([1, 2]);
    expect(secondWs.sent).toHaveLength(0);
  });

  test("supports Socket.IO-compatible rooms without broadcasting across users", () => {
    const transport = new EventTransport();
    const firstWs = fakeWebSocket();
    const secondWs = fakeWebSocket();
    const first = transport.attach(firstWs, {});
    transport.attach(secondWs, {});
    transport.createSocketFacade(first).join("user:1000");
    transport.emitToRoom("user:1000", "settings:changed", { theme: "dark" });
    expect(firstWs.sent[0].topic).toBe("settings:changed");
    expect(secondWs.sent).toHaveLength(0);
  });

  test("enforces outbound backpressure", () => {
    const transport = new EventTransport({ limits: { maxBufferedBytes: 4 } });
    const ws = fakeWebSocket();
    ws.bufferedAmount = 5;
    const state = transport.attach(ws, {});
    expect(transport.send(state, { value: true })).toBeFalse();
    expect(ws.closed.code).toBe(1013);
    expect(transport.connectionCount).toBe(0);
  });

  test("exposes unauthenticated health and authenticated websocket upgrade", async () => {
    const server = new SessionServer({ authenticate: async () => ({ userId: "1000", appId: "org.appmage.DesktopShell", permissions: [] }) });
    const health = await server.fetch(new Request("http://localhost/healthz"));
    expect(health.status).toBe(200);
    const noUpgrade = await server.fetch(new Request("http://localhost/runtime"));
    expect(noUpgrade.status).toBe(426);
    const upgradeServer = { upgrade(_request, options) { this.data = options.data; return true; } };
    const request = new Request("http://localhost/runtime", { headers: { upgrade: "websocket" } });
    expect(await server.fetch(request, upgradeServer)).toBeUndefined();
    expect(upgradeServer.data.identity.appId).toBe("org.appmage.DesktopShell");
  });

  test("supports authenticated HTTP RPC fallback", async () => {
    const { registry } = runtime();
    const server = new SessionServer({
      authenticate: async () => ({ userId: "1000", appId: "org.appmage.TextEditor", permissions: ["demo:use"] }),
      registry,
      logger: { error() {} },
    });
    const response = await server.fetch(new Request("http://localhost/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(requestEnvelope("http", "DemoRpc.echo", { text: "fallback" })),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).result.text).toBe("fallback");
  });

  test("dispatches only allowlisted and permitted inbound events", async () => {
    const server = new SessionServer({
      authenticate: async () => ({ userId: "1000", appId: "org.appmage.Terminal" }),
      inboundEvents: { "terminal:input": { permission: "terminal:stream", schema: value => typeof value?.data === "string" } },
    });
    let input;
    server.io.on("connection", socket => socket.on("terminal:input", payload => { input = payload.data; }));
    const ws = fakeWebSocket();
    ws.data = { identity: { userId: "1000", appId: "org.appmage.Terminal", permissions: ["terminal:stream"] } };
    await server.websocket.open(ws);
    await server.websocket.message(ws, JSON.stringify({ v: 1, type: "event", topic: "terminal:input", data: { data: "ls\n" } }));
    expect(input).toBe("ls\n");

    await server.websocket.message(ws, JSON.stringify({ v: 1, type: "event", topic: "terminal:unknown", data: {} }));
    expect(ws.sent.at(-1).error.code).toBe("EVENT_NOT_ALLOWED");
  });

  test("res.sendFile supports HTTP Range requests", async () => {
    const server = new SessionServer({
      authenticate: async () => ({ userId: "1000", appId: "org.appmage.DesktopShell" }),
    });
    server.httpHandlers.push({
      pattern: "/test-stream",
      record: { access: "session", bytes: "system" },
      handler: async (req, res) => {
        res.sendFile("package.json");
      }
    });

    const response200 = await server.fetch(new Request("http://localhost/test-stream"));
    expect(response200.status).toBe(200);
    const size = Bun.file("package.json").size;
    expect(response200.headers.get("Content-Length")).toBe(String(size));
    const fullText = await response200.text();
    expect(fullText.length).toBe(size);

    const response206 = await server.fetch(new Request("http://localhost/test-stream", {
      headers: { "Range": "bytes=0-9" }
    }));
    expect(response206.status).toBe(206);
    expect(response206.headers.get("Content-Length")).toBe("10");
    expect(response206.headers.get("Content-Range")).toBe(`bytes 0-9/${size}`);
    const partialText = await response206.text();
    expect(partialText).toBe(fullText.substring(0, 10));

    const response416 = await server.fetch(new Request("http://localhost/test-stream", {
      headers: { "Range": `bytes=${size}-${size + 10}` }
    }));
    expect(response416.status).toBe(416);
    expect(response416.headers.get("Content-Range")).toBe(`bytes */${size}`);
  });
});
