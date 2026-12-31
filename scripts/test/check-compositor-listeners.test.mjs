import test from "node:test";
import assert from "node:assert/strict";
import { rawListeners } from "../check-compositor-listeners.mjs";

test("a listener that nobody lets go is found", () => {
  assert.deepEqual(rawListeners("struct a {\n  wl_listener request{};\n};\nwl_signal_add(&manager->events.new_request, &request);"), [2, 4]);
});

test("the wrapper, an argument and a comment are fine", () => {
  assert.deepEqual(rawListeners("wf::wl_listener_wrapper on_request;\nvoid handle(wl_listener *listener, void *data);\n// wl_signal_add(x)\n/* wl_listener y;\n */"), []);
});
