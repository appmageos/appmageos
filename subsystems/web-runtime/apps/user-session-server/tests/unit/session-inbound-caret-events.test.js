// The magnifier follows the text caret. First-party surfaces send "a11y:caret-follow:query"
// and "a11y:caret" to the session server; the session only dispatches inbound topics it lists.
// Both were missing, so every report was rejected with EVENT_NOT_ALLOWED and the magnifier never
// moved (found live on the default VM, 2026-12-07). These tests read the topics from the client
// source, so a new topic there fails here until the session accepts it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SessionServer } from "../../src/session/SessionServer.js";
import * as main from "../../src/session/main.js";

const CLIENT = path.resolve(import.meta.dir, "../../../system-ui-server/src/client/core/CaretFollow.js");
const topics = [...readFileSync(CLIENT, "utf8").matchAll(/socket\.emit\("([^"]+)"/gu)].map((m) => m[1]);

function fakeWebSocket() {
  return {
    bufferedAmount: 0,
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); return payload.length; },
    close(code, reason) { this.closed = { code, reason }; },
  };
}

async function session() {
  const server = new SessionServer({
    authenticate: async () => ({ userId: "1000", appId: "org.appmage.Agent" }),
    inboundEvents: main.INBOUND_EVENTS || {},
    logger: { error() {}, info() {}, warn() {}, debug() {} },
  });
  const received = [];
  server.io.on("connection", (socket) => {
    for (const topic of topics) socket.on(topic, (payload) => received.push({ topic, payload }));
  });
  const ws = fakeWebSocket();
  ws.data = { identity: { userId: "1000", appId: "org.appmage.Agent", permissions: [] } };
  await server.websocket.open(ws);
  const send = (topic, data) => server.websocket.message(ws, JSON.stringify({ v: 1, type: "event", topic, ...(data === undefined ? {} : { data }) }));
  return { ws, received, send };
}

describe("caret following reaches the session server", () => {
  test("the client sends the query and the caret report", () => {
    expect(topics.sort()).toEqual(["a11y:caret", "a11y:caret-follow:query"]);
  });

  test("a first-party surface's query and caret report are dispatched, not rejected", async () => {
    const { ws, received, send } = await session();
    await send("a11y:caret-follow:query");
    await send("a11y:caret", { rect: { x: 324, y: 526, width: 1, height: 18 }, viewport: { width: 718, height: 678 } });
    const errors = ws.sent.filter((m) => m.error).map((m) => m.error.code);
    expect(errors).toEqual([]);
    expect(received.map((r) => r.topic)).toEqual(["a11y:caret-follow:query", "a11y:caret"]);
    expect(received[1].payload.rect.x).toBe(324);
  });

  test("a malformed caret report is refused", async () => {
    const { ws, received, send } = await session();
    await send("a11y:caret", { rect: { x: "1", y: 2, width: 1, height: 1 } });
    await send("a11y:caret", { rect: { x: Infinity, y: 2, width: 1, height: 1 } });
    await send("a11y:caret", { rect: { x: 1, y: 2, width: 1, height: 1 }, viewport: { width: -Infinity, height: 1 } });
    expect(received).toEqual([]);
    expect(ws.sent.filter((m) => m.error).length).toBe(3);
  });
});
