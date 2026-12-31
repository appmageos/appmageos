// Settings that could not be read are not "no account": the window never asks a signed-in person to set up the AI then.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";
import { seen } from "../../studio/tests/fixtures/mini-dom.js";

async function withWindow(failing, run) {
  const down = new Set(failing);
  const w = await openAgent({ server: (method, params) => {
    if (down.has(method)) throw new Error("ECONNREFUSED 127.0.0.1");
    return method === "AiAgentRpc.chat" ? { type: "message", message: { role: "assistant", content: `Answer to ${params.message}` } } : undefined;
  } });
  try { await run(w, down); } finally { w.close(); }
}
const setupCard = (w) => w.app.noProviderOverlay.style.display !== "none";
const note = (w) => seen(w.app.composer.container);

test("settings that can't be read at the start: no sign-in card, a plain line, and it works again by itself", async () => {
  for (const method of ["AiAgentRpc.getAgentSettings", "AiAgentRpc.listBackends"]) {
    await withWindow([method], async (w, down) => {
      assert.equal(setupCard(w), false, method);
      assert.match(note(w), /settings couldn't be read/);
      assert.doesNotMatch(note(w), /ECONNREFUSED/);
      await w.app.send("Hello");
      assert.match(seen(w.conversation()), /Answer to Hello/);
      down.clear();
      await w.emit("connect");
      assert.doesNotMatch(note(w), /settings couldn't be read/);
      assert.equal(w.app.agentConfig.name, "Assistant");
    });
  }
});

test("a read that fails later changes nothing on screen but the line", async () => {
  await withWindow([], async (w, down) => {
    await w.app.send("Hello");
    down.add("AiAgentRpc.getAgentSettings");
    await w.emit("agent:settings-changed");
    assert.equal(setupCard(w), false);
    assert.match(seen(w.conversation()), /Answer to Hello/);
    assert.match(note(w), /settings couldn't be read/);
  });
});

test("not signed in and nothing set up still shows the setup card", async () => {
  const w = await openAgent({ server: (method) => (method === "AiAgentRpc.getAgentSettings" ? { enabled: true, readiness: { chat: false, voice: false, reason: "needs-account" } } : undefined) });
  try { await settle(); assert.equal(setupCard(w), true); } finally { w.close(); }
});
