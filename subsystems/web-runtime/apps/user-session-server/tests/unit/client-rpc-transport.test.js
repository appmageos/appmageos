import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

import {
  RpcCancelledError,
  RpcClient,
  RpcError,
  RpcTimeoutError,
} from "../../../system-ui-server/src/client/core/RpcClient.js";
import { NativeTransport } from "../../../system-ui-server/src/client/core/NativeTransport.js";
import { HttpRpcTransport } from "../../../system-ui-server/src/client/core/HttpRpcTransport.js";

class EventSocket {
  constructor() {
    this.listeners = new Map();
    this.sent = [];
  }
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  off(name, fn) {
    this.listeners.get(name)?.delete(fn);
  }
  emit(name, payload) {
    if (name === "rpc") this.sent.push(payload);
    else for (const fn of this.listeners.get(name) || []) fn(payload);
  }
}

class FakeWebSocket {
  static instances = [];
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.listeners = new Map();
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  addEventListener(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set());
    this.listeners.get(name).add(fn);
  }
  dispatch(name, payload = {}) {
    for (const fn of this.listeners.get(name) || []) fn(payload);
  }
  open() {
    this.readyState = 1;
    this.dispatch("open");
  }
  message(frame) {
    this.dispatch("message", { data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
  send(payload) {
    this.sent.push(JSON.parse(payload));
  }
  close(code = 1000, reason = "closed") {
    this.readyState = 3;
    this.dispatch("close", { code, reason });
  }
}

function appClient() {
  return {
    config: { rpc: { autoContextKeys: ["windowId"] } },
    getSharedData: (key) => (key === "windowId" ? "window-7" : undefined),
    sessionTokenHandler: {
      getToken: () => "token-1",
      getClientConfig: () => ({ rpc: { autoContextKeys: ["windowId"] } }),
    },
  };
}

test("copied ApplicationClient selects the native transport by default", async () => {
  const source = await readFile(new URL("../../../system-ui-server/src/client/core/ApplicationClient.js", import.meta.url), "utf8");
  assert.match(source, /transport:\s*\{ type: "native" \}/);
  assert.match(source, /new NativeTransport\(transport\.options\)/);
});

test("RpcClient preserves legacy ergonomics and enriches context", async () => {
  const socket = new EventSocket();
  const client = new RpcClient(socket, appClient(), { requestTimeoutMs: 0 });
  const resultPromise = client.call("TerminalRpc.createSession", { profile: "default" });

  assert.deepEqual(socket.sent[0], {
    id: 1,
    sessionToken: "token-1",
    method: "TerminalRpc.createSession",
    params: { profile: "default" },
    context: { windowId: "window-7" },
  });
  socket.emit("rpcResponse", { id: 1, result: { id: "pty-1" } });
  assert.deepEqual(await resultPromise, { id: "pty-1" });
});

test("RpcClient normalizes server errors without leaking callbacks", async () => {
  const socket = new EventSocket();
  const errors = [];
  const client = new RpcClient(socket, appClient(), {
    requestTimeoutMs: 0,
    errorHandler: { default: (error) => errors.push(error) },
  });
  const promise = client.call("FilesRpc.stat");
  socket.emit("rpcResponse", {
    id: 1,
    error: { code: "ACCESS_DENIED", message: "Denied", data: { resource: "r1" } },
  });
  await assert.rejects(promise, (error) => error instanceof RpcError && error.code === "ACCESS_DENIED");
  assert.equal(errors.length, 1);
  assert.equal(Object.keys(client.callbacks).length, 0);
});

test("RpcClient supports cancellation and timeout", async () => {
  const sent = [];
  const transport = {
    on() {}, off() {}, sendRequest: (frame) => sent.push(frame), cancelRequest: (id) => sent.push({ cancel: id }),
  };
  const client = new RpcClient(transport, appClient(), { requestTimeoutMs: 5 });
  await assert.rejects(client.call("SlowRpc.wait"), RpcTimeoutError);
  assert.deepEqual(sent.at(-1), { cancel: 1 });

  const controller = new AbortController();
  const cancelled = client.call("SlowRpc.wait", {}, {}, { signal: controller.signal, timeoutMs: 0 });
  controller.abort();
  await assert.rejects(cancelled, RpcCancelledError);
  assert.deepEqual(sent.at(-1), { cancel: 2 });
});

test("NativeTransport correlates RPC frames and queues until connected", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: false,
  });
  const socket = FakeWebSocket.instances[0];
  const client = new RpcClient(transport, appClient(), { requestTimeoutMs: 0 });
  const pending = client.call("TerminalRpc.listProfiles");
  assert.equal(socket.sent.length, 0);
  socket.open();
  assert.equal(socket.sent[0].type, "request");
  socket.message({ v: 1, type: "result", id: 1, result: ["default"] });
  assert.deepEqual(await pending, ["default"]);
});

test("NativeTransport restores subscriptions and detects event sequence gaps", () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({ WebSocketImpl: FakeWebSocket, reconnect: false });
  const socket = FakeWebSocket.instances[0];
  const values = [];
  const gaps = [];
  const resync = [];
  // Existing framework components use Socket.IO-style `on`, so the native
  // adapter must turn the first listener into a scoped server subscription.
  transport.on("terminal:data", (value) => values.push(value));
  transport.on("transport:sequence-gap", (gap) => gaps.push(gap));
  transport.on("transport:resync-required", (gap) => resync.push(gap));
  socket.open();

  assert.equal(socket.sent.filter((frame) => frame.type === "subscribe").length, 1);
  socket.message({ v: 1, type: "event", topic: "terminal:data", sequence: 1, data: "a" });
  socket.message({ v: 1, type: "event", topic: "terminal:data", sequence: 1, data: "duplicate" });
  socket.message({ v: 1, type: "event", topic: "terminal:data", sequence: 3, data: "c" });
  assert.deepEqual(values, ["a", "c"]);
  assert.deepEqual(gaps, [{ topic: "terminal:data", expected: 2, received: 3 }]);
  assert.deepEqual(resync, gaps);
});

test("NativeTransport fails in-flight RPCs on disconnect", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({ WebSocketImpl: FakeWebSocket, reconnect: false });
  const socket = FakeWebSocket.instances[0];
  socket.open();
  const client = new RpcClient(transport, appClient(), { requestTimeoutMs: 0, errorHandler: { default() {} } });
  const pending = client.call("FilesRpc.list");
  socket.close(1006, "network lost");
  await assert.rejects(pending, (error) => error.code === "TRANSPORT_DISCONNECTED" && error.retryable);
});

test("NativeTransport renews the OS session before opening its WebSocket", async () => {
  FakeWebSocket.instances.length = 0;
  let refreshRequest;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: false,
    refreshIntervalMs: 0,
    refreshSession: true,
    fetchImpl: async (url, options) => {
      refreshRequest = { url, options };
      return new Response(JSON.stringify({ success: true, expiresIn: 7200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  assert.equal(FakeWebSocket.instances.length, 0);
  await transport.refreshInFlight;
  assert.equal(refreshRequest.url, "/api/session/refresh");
  // The cookie the page cannot read is the proof; the page itself sends no token.
  assert.equal(refreshRequest.options.credentials, "same-origin");
  assert.equal(refreshRequest.options.headers, undefined);
  assert.equal(FakeWebSocket.instances.length, 1);
  transport.disconnect();
});

test("NativeTransport stops reconnecting when session renewal is rejected", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: true,
    refreshIntervalMs: 0,
    refreshSession: true,
    restoreSession: () => false,
    fetchImpl: async () => new Response("Unauthorized", { status: 401 }),
  });
  await transport.refreshInFlight;
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(transport.timer, null);
  transport.disconnect();
});

test("NativeTransport opens its socket while the runtime is only restarting (503)", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: true,
    refreshIntervalMs: 0,
    refreshSession: true,
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "RUNTIME_UNAVAILABLE" } }), { status: 503 }),
  });
  await transport.refreshInFlight;
  // The gateway relay waits for the restarted runtime; the page must not stay socketless.
  assert.equal(FakeWebSocket.instances.length, 1);
  transport.disconnect();
});

test("NativeTransport starts a new event epoch when the relay reaches a restarted runtime", () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({ WebSocketImpl: FakeWebSocket, reconnect: false });
  const socket = FakeWebSocket.instances[0];
  const values = [];
  let connects = 0;
  transport.on("desktop-window-state-changed", (value) => values.push(value));
  transport.on("connect", () => { connects += 1; });
  socket.open();
  for (let sequence = 1; sequence <= 5; sequence += 1) {
    socket.message({ v: 1, type: "event", topic: "desktop-window-state-changed", sequence, data: `old-${sequence}` });
  }
  socket.sent.length = 0;

  // user-session-server restarted behind the gateway; the browser WebSocket stayed open.
  socket.message({ v: 1, type: "gateway:upstream-lost" });
  socket.message({ v: 1, type: "gateway:upstream-reconnected" });

  // The new runtime knows no subscriptions: they are sent again, from sequence 0.
  assert.deepEqual(socket.sent, [{ v: 1, type: "subscribe", topic: "desktop-window-state-changed", sequence: 0 }]);
  // Its counters restart at 1; those events are new, not duplicates.
  socket.message({ v: 1, type: "event", topic: "desktop-window-state-changed", sequence: 1, data: "new-1" });
  socket.message({ v: 1, type: "event", topic: "desktop-window-state-changed", sequence: 2, data: "new-2" });
  assert.deepEqual(values.slice(5), ["new-1", "new-2"]);
  assert.equal(connects, 2);
});

test("NativeTransport fails RPCs the lost runtime held and keeps those sent after", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({ WebSocketImpl: FakeWebSocket, reconnect: false });
  const socket = FakeWebSocket.instances[0];
  socket.open();
  const client = new RpcClient(transport, appClient(), { requestTimeoutMs: 0, errorHandler: { default() {} } });
  const lost = client.call("AuthRpc.getClientConfig");
  socket.message({ v: 1, type: "gateway:upstream-lost" });
  await assert.rejects(lost, (error) => error.code === "TRANSPORT_DISCONNECTED" && error.retryable);

  // Sent while the relay reconnects: it is queued there and answered by the new runtime.
  const queued = client.call("AuthRpc.getClientConfig");
  socket.message({ v: 1, type: "gateway:upstream-reconnected" });
  const request = socket.sent.filter((frame) => frame.type === "request").at(-1);
  socket.message({ v: 1, type: "result", id: request.id, result: { ok: true } });
  assert.deepEqual(await queued, { ok: true });
});

test("NativeTransport dynamically computes refresh interval from expiresIn and binds fetch", async () => {
  FakeWebSocket.instances.length = 0;
  let refreshCalls = 0;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: false,
    refreshSession: true,
    fetchImpl: async function() {
      // Ensure receiver is preserved
      refreshCalls++;
      return new Response(JSON.stringify({ success: true, expiresIn: 10 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await transport.refreshInFlight;
  assert.equal(refreshCalls, 1);
  // expiresIn 10s should compute refresh interval at 5000ms (10 / 2 * 1000)
  assert.equal(transport._computeRefreshInterval(10), 5000);
  // Short expiresIn 1s should clamp to 1000ms minimum
  assert.equal(transport._computeRefreshInterval(1), 1000);
  transport.disconnect();
});

test("NativeTransport asks the shell for its session cookie once when the gateway has none, then renews", async () => {
  FakeWebSocket.instances.length = 0;
  const answers = [401, 200];
  let restored = 0;
  const transport = new NativeTransport({
    url: "ws://runtime/runtime",
    WebSocketImpl: FakeWebSocket,
    reconnect: false,
    refreshIntervalMs: 0,
    refreshSession: true,
    restoreSession: () => { restored += 1; return true; },
    fetchImpl: async () => new Response(JSON.stringify({ success: true, expiresIn: 7200 }), { status: answers.shift() }),
  });
  await transport.refreshInFlight;
  assert.equal(restored, 1);
  assert.deepEqual(answers, []);
  assert.equal(FakeWebSocket.instances.length, 1);
  transport.disconnect();
});

test("NativeTransport applies bounded WebSocket backpressure", async () => {
  FakeWebSocket.instances.length = 0;
  const transport = new NativeTransport({
    WebSocketImpl: FakeWebSocket,
    reconnect: false,
    maxBufferedAmount: 10,
  });
  const socket = FakeWebSocket.instances[0];
  socket.open();
  socket.bufferedAmount = 11;
  transport.emit("progress", { value: 1 });
  assert.equal(socket.sent.some((frame) => frame.topic === "progress"), false);
  socket.bufferedAmount = 0;
  await new Promise((resolve) => setTimeout(resolve, 8));
  assert.equal(socket.sent.some((frame) => frame.topic === "progress"), true);
});

test("HttpRpcTransport preserves the RPC contract and authentication", async () => {
  let request;
  const transport = new HttpRpcTransport({
    url: "/rpc",
    tokenProvider: () => "signed-session",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify({ v: 1, type: "result", id: 1, result: 42 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const client = new RpcClient(transport, appClient(), { requestTimeoutMs: 0 });
  assert.equal(await client.call("AnswerRpc.get"), 42);
  assert.equal(request.url, "/rpc");
  assert.equal(request.options.headers.authorization, "Bearer signed-session");
  assert.equal(JSON.parse(request.options.body).method, "AnswerRpc.get");
});
