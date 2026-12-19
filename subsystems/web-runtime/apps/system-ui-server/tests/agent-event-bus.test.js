import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentEventBus } from "../src/server/ai/AgentEventBus.js";

test("emit with no listeners is a safe no-op", () => {
  const bus = new AgentEventBus();
  assert.doesNotThrow(() => bus.emit("nothing:listening", { a: 1 }));
});

test("on() delivers args to every listener in registration order", () => {
  const bus = new AgentEventBus();
  const seen = [];
  bus.on("x", (a, b) => seen.push(["one", a, b]));
  bus.on("x", (a, b) => seen.push(["two", a, b]));
  bus.emit("x", 1, 2);
  assert.deepEqual(seen, [["one", 1, 2], ["two", 1, 2]]);
});

test("once() fires exactly one time then auto-unsubscribes", () => {
  const bus = new AgentEventBus();
  let count = 0;
  bus.once("y", () => { count += 1; });
  bus.emit("y");
  bus.emit("y");
  bus.emit("y");
  assert.equal(count, 1);
});

test("off() removes only the matching listener, others still fire", () => {
  const bus = new AgentEventBus();
  const seen = [];
  const first = () => seen.push("first");
  const second = () => seen.push("second");
  bus.on("z", first);
  bus.on("z", second);
  bus.off("z", first);
  bus.emit("z");
  assert.deepEqual(seen, ["second"]);
});

test("a throwing listener does not stop other listeners or propagate to emit()", () => {
  const bus = new AgentEventBus({ warn: () => {} });
  const seen = [];
  bus.on("w", () => { throw new Error("boom"); });
  bus.on("w", () => seen.push("survived"));
  assert.doesNotThrow(() => bus.emit("w"));
  assert.deepEqual(seen, ["survived"]);
});

test("the unsubscribe handle returned by on() works", () => {
  const bus = new AgentEventBus();
  let count = 0;
  const unsubscribe = bus.on("v", () => { count += 1; });
  bus.emit("v");
  unsubscribe();
  bus.emit("v");
  assert.equal(count, 1);
});

test("listenerCount reflects current registrations, including after once() fires", () => {
  const bus = new AgentEventBus();
  assert.equal(bus.listenerCount("q"), 0);
  bus.on("q", () => {});
  bus.once("q", () => {});
  assert.equal(bus.listenerCount("q"), 2);
  bus.emit("q");
  assert.equal(bus.listenerCount("q"), 1);
});

test("a listener that unsubscribes itself mid-emit does not affect the current emit pass", () => {
  const bus = new AgentEventBus();
  const seen = [];
  const self = () => {
    seen.push("self");
    bus.off("s", self);
  };
  bus.on("s", self);
  bus.on("s", () => seen.push("other"));
  bus.emit("s");
  assert.deepEqual(seen, ["self", "other"]);
  assert.equal(bus.listenerCount("s"), 1);
});
