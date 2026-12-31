// Writing with an input method: its Enter belongs to the word, not to the message.
import test from "node:test";
import assert from "node:assert/strict";
import { key, openAgent, settle, type } from "./fixtures/agent-window.js";

async function window(run) { const w = await openAgent(); try { await run(w); } finally { w.close(); } }

test("Enter that finishes a composed word (Tamil, Hindi, Japanese input) doesn't send the message", () => window(async (w) => {
  type(w.app, "வணக்கம்");
  key(w.app.composer.textarea, "Enter", { isComposing: true });
  await settle();
  assert.equal(w.calls.filter(([m]) => m === "AiAgentRpc.chat").length, 0);
  key(w.app.composer.textarea, "Enter");
  await settle();
  assert.equal(w.calls.filter(([m]) => m === "AiAgentRpc.chat").length, 1);
}));
