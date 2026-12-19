// The avatar's double-click opens the Assistant's voice (RealtimeAiRpc.openVoiceCard) from its own
// taps, not only from the browser's dblclick: clicks over a remote session or a touch screen did
// not always make WebKitGTK fire dblclick, and then the avatar could not start voice (2026-12-08).
import test from "node:test";
import assert from "node:assert/strict";
import { AgentAvatarLayer } from "../src/client/components/avatar/AgentAvatarLayer.js";
import { DoubleTap, DOUBLE_TAP_MS } from "../src/client/components/avatar/avatarDoubleTap.js";

const winHandlers = {};
globalThis.window ??= { innerWidth: 1536, innerHeight: 864 };
window.addEventListener = (type, fn) => { winHandlers[type] = fn; };
window.removeEventListener = (type) => { delete winHandlers[type]; };

function boundLayer() {
  const calls = [];
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc: async (method, params) => { calls.push([method, params]); return {}; } });
  const cycled = [];
  layer.controller = { getState: () => ({ visible: true, position: { x: 0, y: 0 }, facing: 0 }), cycleAnimation: () => cycled.push(1), lifecycle: {} };
  const handlers = {};
  layer._dom = { canvas: { style: {}, addEventListener: (type, fn) => { handlers[type] = fn; } } };
  layer._bindPointerInteraction();
  const ev = (x, y) => ({ button: 0, clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} });
  const tap = (x = 100, y = 100) => { handlers.pointerdown(ev(x, y)); winHandlers.pointerup(ev(x, y)); };
  return { calls, cycled, tap, handlers, ev };
}

test("two taps on the avatar open the voice without a browser dblclick", () => {
  const { calls, cycled, tap } = boundLayer();
  tap();
  assert.deepEqual(calls, [], "one tap only cycles the animation");
  assert.equal(cycled.length, 1);
  tap(104, 98);
  assert.deepEqual(calls, [["RealtimeAiRpc.openVoiceCard", { source: "avatar" }]]);
  assert.equal(cycled.length, 1, "the second tap opens voice instead of cycling again");
});

test("the browser's dblclick for the same gesture does not open it twice", () => {
  const { calls, tap, handlers, ev } = boundLayer();
  tap(); tap();
  handlers.dblclick(ev(100, 100));
  assert.equal(calls.length, 1);
});

test("a dblclick alone still opens the voice", () => {
  const { calls, handlers, ev } = boundLayer();
  handlers.dblclick(ev(100, 100));
  assert.deepEqual(calls, [["RealtimeAiRpc.openVoiceCard", { source: "avatar" }]]);
});

test("DoubleTap: taps too far apart in time or space are not a double tap", () => {
  const taps = new DoubleTap();
  assert.equal(taps.tap({ x: 0, y: 0, time: 0 }), false);
  assert.equal(taps.tap({ x: 0, y: 0, time: DOUBLE_TAP_MS + 1 }), false, "too slow");
  assert.equal(taps.tap({ x: 40, y: 0, time: DOUBLE_TAP_MS + 50 }), false, "too far");
  assert.equal(taps.tap({ x: 42, y: 2, time: DOUBLE_TAP_MS + 200 }), true);
  assert.equal(taps.tap({ x: 42, y: 2, time: DOUBLE_TAP_MS + 300 }), false, "a third tap starts a new pair");
});
