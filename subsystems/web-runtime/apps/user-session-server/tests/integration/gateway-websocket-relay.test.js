import { describe, expect, test } from "bun:test";
import { GatewayServer } from "../../src/gateway/GatewayServer.js";
import { RawFrameDecoder, encodeFrame } from "../../src/gateway/RawFrameCodec.js";
import { WebSocketRelay } from "../../src/gateway/WebSocketRelay.js";

function fakeSocket(data = {}) {
  return {
    data,
    sent: [],
    closed: null,
    send(message) { this.sent.push(message); return 1; },
    close(code, reason) { this.closed = { code, reason }; },
  };
}

describe("gateway WebSocket to raw Unix relay", () => {
  test("authenticates upgrade and sends trusted identity before client frames", async () => {
    let handlers;
    const writes = [];
    const upstream = {
      write(frame) { writes.push(Buffer.from(frame)); return true; },
      end() {},
    };
    const relay = new WebSocketRelay({ connector: async (path, callbacks) => {
      expect(path).toBe("/run/appmage/sessions/1000/transport.sock");
      handlers = callbacks;
      return upstream;
    }});
    const identity = {
      uid: "1000", user: "ada", userId: "u-1", appId: "core",
      transportSocket: "/run/appmage/sessions/1000/transport.sock",
    };
    const gateway = new GatewayServer({
      coreAssets: "/unused", loginAssets: "/unused", registry: { get() { return null; } }, relay,
      sessions: { async resolve() { return identity; } },
    });
    let upgradeData;
    const nativeServer = { upgrade(_request, options) { upgradeData = options.data; return true; } };
    const request = new Request("http://localhost:7070/runtime", { headers: { upgrade: "websocket" } });
    expect(await gateway.handle(request, nativeServer)).toBeUndefined();
    expect(upgradeData.identity).toBe(identity);

    const ws = fakeSocket(upgradeData);
    await relay.open(ws);
    relay.message(ws, JSON.stringify({ v: 1, type: "request", id: "1", method: "ping" }));

    const decoded = [];
    const decoder = new RawFrameDecoder(value => decoded.push(JSON.parse(value)));
    writes.forEach(frame => decoder.push(frame));
    expect(decoded[0]).toEqual({ v: 1, type: "gateway:open", identity: { uid: "1000", user: "ada", userId: "u-1", appId: "core" } });
    expect(decoded[1]).toEqual({ v: 1, type: "request", id: "1", method: "ping" });

    const response = encodeFrame({ v: 1, type: "result", id: "1", result: "pong" });
    handlers.data(response.subarray(0, 3));
    handlers.data(response.subarray(3));
    expect(JSON.parse(ws.sent[0])).toEqual({ v: 1, type: "result", id: "1", result: "pong" });
  });

  test("rejects browser attempts to inject identity", async () => {
    const relay = new WebSocketRelay({ connector: async () => ({ write() { return true; }, end() {} }) });
    const ws = fakeSocket({ identity: { uid: "1000", userId: "1000", appId: "core", transportSocket: "/tmp/transport.sock" } });
    await relay.open(ws);
    relay.message(ws, JSON.stringify({ v: 1, type: "request", identity: { uid: "0" } }));
    expect(ws.closed.code).toBe(1008);
  });

  test("preserves complete frames across partial Unix socket writes", async () => {
    let handlers;
    const chunks = [];
    const upstream = {
      write(frame) {
        const count = Math.min(5, frame.length);
        chunks.push(Buffer.from(frame.subarray(0, count)));
        return count;
      },
      end() {},
    };
    const relay = new WebSocketRelay({ connector: async (_path, callbacks) => {
      handlers = callbacks;
      return upstream;
    }});
    const ws = fakeSocket({ identity: {
      uid: "1000", user: "ada", userId: "u-1", appId: "core", transportSocket: "/tmp/transport.sock",
    }});
    await relay.open(ws);
    relay.message(ws, JSON.stringify({ v: 1, type: "ping", id: "partial" }));
    for (let index = 0; index < 100; index += 1) handlers.drain();

    const decoded = [];
    const decoder = new RawFrameDecoder(value => decoded.push(JSON.parse(value)));
    decoder.push(Buffer.concat(chunks));
    expect(decoded.map(frame => frame.type)).toEqual(["gateway:open", "ping"]);
  });

  test("tells the browser when the runtime is lost and when it is back", async () => {
    const connections = [];
    let refuse = false;
    const relay = new WebSocketRelay({ connector: async (_path, callbacks) => {
      if (refuse) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      connections.push(callbacks);
      return { write() { return true; }, end() {} };
    }});
    const ws = fakeSocket({ identity: { uid: "1000", user: "ada", userId: "u-1", appId: "core", transportSocket: "/tmp/transport.sock" } });
    await relay.open(ws);
    expect(connections.length).toBe(1);

    // user-session-server stops: Bun reports both error and close for the same socket.
    refuse = true;
    connections[0].error(new Error("reset"));
    connections[0].close();
    expect(ws.sent.map(m => JSON.parse(m).type)).toEqual(["gateway:upstream-lost"]);

    // The socket is back within the capped backoff (250 ms, 500 ms, ...), not after 64 s.
    await new Promise(resolve => setTimeout(resolve, 400));
    refuse = false;
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(connections.length).toBe(2);
    expect(ws.sent.map(m => JSON.parse(m).type)).toEqual(["gateway:upstream-lost", "gateway:upstream-reconnected"]);
    expect(ws.closed).toBeNull();
    relay.close(ws);
  });
});
