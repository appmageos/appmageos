import { test } from "node:test";
import assert from "node:assert/strict";
import { turnRpcTimedOut } from "../src/client/components/turnRpc.js";

test("a turn RPC that ran out of client time is not an error: the turn goes on on the server", () => {
  assert.equal(turnRpcTimedOut({ name: "RpcTimeoutError", message: "x" }), true);
  assert.equal(turnRpcTimedOut(new Error("AiAgentRpc.resumeToolApproval timed out after 60000 ms")), true);
  assert.equal(turnRpcTimedOut(new Error("The model refused")), false);
  assert.equal(turnRpcTimedOut(null), false);
});

test("a resolved approval closes the card that holds it, whichever conversation is open", async () => {
  const { closesHeldApproval } = await import("../src/client/components/turnRpc.js");
  const held = { id: "ap-1", threadId: "avatar-live" };
  assert.equal(closesHeldApproval(held, { id: "ap-1", threadId: "avatar-live", status: "interrupted" }), true);
  assert.equal(closesHeldApproval(held, { id: "ap-2", threadId: "avatar-live" }), false);
  assert.equal(closesHeldApproval(null, { id: "ap-1" }), false);
  assert.equal(closesHeldApproval(held, { id: "ap-1" }, { sending: true }), false, "an answer being sent from here wins");
});

// s09d on a test VM (2026-12-11): the chat RPC ran out of client time at 60 s while the render turn went on; the first
// progress text then cleared the pending bubble, the Stop button was already gone, and the window looked finished
test("a turn whose RPC timed out still counts as running while its reply is open, and the composer shows it", async () => {
  const { turnRunning } = await import("../src/client/components/turnRpc.js");
  assert.equal(turnRunning({ sending: true, streaming: null }), true);
  assert.equal(turnRunning({ sending: false, streaming: { id: "m1", content: "All 11 clips are imported." } }), true);
  assert.equal(turnRunning({ sending: false, streaming: null }), false);
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  const composerState = src.slice(src.indexOf("const state = {"), src.indexOf("this.composer?.render(state)"));
  assert.match(composerState, /sending: turnRunning\(\{ sending: this\.sending, streaming: this\._streamingMsg \}\)/);
});
