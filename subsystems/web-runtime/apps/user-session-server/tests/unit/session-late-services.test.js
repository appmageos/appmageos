// After a user-session-server restart every page reconnects within a
// second or two and re-registers at once (UiController, transient hosts), but
// services start in phases: UiControllerService attached its per-socket
// handlers only later, so those pages were never introduced to it and their
// registration was dropped ("os-cfg ui surfaces" stayed empty until the 30 s
// lease renewal). A late connection handler now meets existing sockets, and
// the latest unhandled fire-and-forget event is replayed to it.
import { describe, expect, test } from "bun:test";
import { SessionServer } from "../../src/session/SessionServer.js";
import * as main from "../../src/session/main.js";

function fakeWebSocket() {
  return {
    bufferedAmount: 0,
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); return payload.length; },
    close(code, reason) { this.closed = { code, reason }; },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

async function connectedPage(server) {
  const ws = fakeWebSocket();
  ws.data = { identity: { userId: "1000", appId: "os-core", permissions: [] } };
  await server.websocket.open(ws);
  const send = (topic, data) => server.websocket.message(ws, JSON.stringify({ v: 1, type: "event", topic, data }));
  return { ws, send };
}

describe("services that start after pages reconnected", () => {
  test("meet the open sockets and receive the registration sent before they existed", async () => {
    const server = new SessionServer({
      authenticate: async () => ({ userId: "1000", appId: "os-core" }),
      inboundEvents: main.INBOUND_EVENTS || {},
      logger: { error() {}, info() {}, warn() {}, debug() {} },
    });
    const page = await connectedPage(server);
    await page.send("ui-controller:register", { surface: "desktop", instanceId: "c-1" });

    // UiControllerService loads in a later phase.
    const registered = [];
    const introduced = [];
    server.io.on("connection", (socket) => {
      introduced.push(socket.id);
      socket.on("ui-controller:register", (payload) => registered.push(payload));
    });
    await settle();
    expect(introduced.length).toBe(1);
    expect(registered).toEqual([{ surface: "desktop", instanceId: "c-1" }]);

    // A page that connects afterwards is introduced once, as before.
    await connectedPage(server);
    await settle();
    expect(introduced.length).toBe(2);
    expect(new Set(introduced).size).toBe(2);
  });
});
