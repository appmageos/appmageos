// Awaited avatar actions: a shot list (or the Assistant) can wait until Spark has finished speaking or moving,
// instead of guessing how long synthesis and playback take.
import test from "node:test";
import assert from "node:assert/strict";
import AiAgentRpc from "../src/server/rpc/AiAgentRpc.js.transpiled.mjs";

function rpcWith(emitted) {
  const rpc = Object.create(AiAgentRpc.prototype);
  rpc.appServer = { io: { emit: (name, payload) => emitted.push([name, payload]) } };
  return rpc;
}

test("controlAvatar wait: true returns only when the avatar reports the action done", async () => {
  const emitted = [];
  const rpc = rpcWith(emitted);
  let settled = false;
  const pending = rpc.controlAvatar({ action: "speak", text: "Hello", wait: true }).then(r => { settled = true; return r; });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(settled, false, "still speaking");
  const [name, payload] = emitted[0];
  assert.equal(name, "agent:avatar-control");
  assert.ok(payload.requestId);
  assert.deepEqual(await rpc.avatarActionDone({ requestId: payload.requestId }), { ok: true });
  const result = await pending;
  assert.equal(result.done, true);
  assert.deepEqual(await rpc.avatarActionDone({ requestId: payload.requestId }), { ok: false }, "a request is resolved once");
});

test("an awaited action that never reports back times out; without wait nothing is awaited", async () => {
  const emitted = [];
  const rpc = rpcWith(emitted);
  const r = await rpc.controlAvatar({ action: "gesture", gesture: "wave", wait: true, timeoutMs: 500 });
  assert.equal(r.done, false);
  assert.deepEqual(await rpc.controlAvatar({ action: "show" }), { ok: true });
  assert.equal(emitted[1][1].requestId, undefined);
});

test("a point gesture carries its side or target to the desktop avatar; other gestures carry neither", async () => {
  const emitted = [];
  const rpc = rpcWith(emitted);
  await rpc.controlAvatar({ action: "gesture", gesture: "point", side: "left" });
  await rpc.controlAvatar({ action: "gesture", gesture: "point", x: 0.42, y: 0.3 });
  await rpc.controlAvatar({ action: "gesture", gesture: "wave" });
  assert.equal(emitted[0][1].side, "left");
  assert.deepEqual([emitted[1][1].x, emitted[1][1].y], [0.42, 0.3]);
  assert.equal("side" in emitted[2][1] || "x" in emitted[2][1], false);
});
