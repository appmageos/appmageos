// One long RPC must not hold every later request on the same connection. The raw
// transport reads a connection's frames in order and awaits each (the chain below is the one
// RawTransportServer#data builds); a Stop or a steer sent during an Assistant turn waited for
// the whole turn before.
import { expect, test } from "bun:test";
import { SessionServer } from "../../src/session/SessionServer.js";
import { requestEnvelope } from "../../src/shared/protocol.js";

function setup(limits = {}) {
  const server = new SessionServer({ authenticate: () => ({}), logger: { info() {}, warn() {}, error() {}, debug() {} }, limits });
  const order = [];
  const release = new Map();
  server.rpcRouter = {
    handle: (state, message) => {
      order.push(`start:${message.method}`);
      if (message.method !== "Slow.call") { order.push(`end:${message.method}`); return Promise.resolve(); }
      return new Promise((resolve) => release.set(message.id, () => { order.push(`end:${message.method}`); resolve(); }));
    },
  };
  const state = { ws: { send() {}, close() {} } };
  let chain = Promise.resolve();
  const frame = (id, method) => { chain = chain.then(() => server.handleMessage(state, JSON.stringify(requestEnvelope(id, method)))); return chain; };
  return { server, state, order, release, frame };
}

test("a fast RPC behind a slow one on the same connection answers first", async () => {
  const { order, release, frame } = setup();
  frame("1", "Slow.call");
  await frame("2", "Fast.call");
  expect(order).toEqual(["start:Slow.call", "start:Fast.call", "end:Fast.call"]);
  release.get("1")();
  await new Promise((r) => setTimeout(r, 0));
  expect(order.at(-1)).toBe("end:Slow.call");
});

test("at most maxConcurrentRpc run at once per connection; the next waits for one to finish", async () => {
  const { order, release, frame, state } = setup({ maxConcurrentRpc: 2 });
  frame("1", "Slow.call");
  frame("2", "Slow.call");
  const third = frame("3", "Fast.call");
  await new Promise((r) => setTimeout(r, 5));
  expect(order.filter((x) => x === "start:Fast.call")).toHaveLength(0);
  release.get("1")();
  await third;
  expect(order).toContain("end:Fast.call");
  release.get("2")();
  await new Promise((r) => setTimeout(r, 0));
  expect(state.rpcInFlight.size).toBe(0);
});
