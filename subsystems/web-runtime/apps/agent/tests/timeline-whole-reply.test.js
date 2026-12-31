// The conversation shows the whole reply, in the person's language, and says when a press in it didn't work.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";

const TABLE = "Before the table\n\n| Name | Size |\n| --- | --- |\n| photo.jpg | 2 MB |\n\nAfter the table";
const STEPS = [{ callId: "c1", toolName: "list_directory", outcome: "executed" }, { callId: "c2", toolName: "web_fetch", outcome: "refused" }];

async function withMessages(messages, run, options = {}) {
  const w = await openAgent(options);
  try { w.app.messages = messages; w.app._renderAll(); await settle(); await run(w); } finally { w.close(); }
}

test("a reply with a table stays whole, with its steps, when the renderer finishes loading after it was drawn", () => withMessages([{ id: "m1", role: "assistant", content: TABLE, toolActivity: STEPS }], async (w) => {
  const timeline = w.app.timeline;
  timeline._rendererReady = true;
  timeline._rerenderMarkdownAssistantBubbles();
  const bubble = timeline._nodeById.get("m1").querySelector(".aga-bubble");
  assert.match(bubble.textContent, /photo\.jpg/);
  assert.match(bubble.textContent, /After the table/);
  assert.ok(bubble.querySelector(".aga-tool-group"), "its steps are still there");
}));

test("how a step ended is said in words that are translated", () => withMessages([], async (w) => {
  w.app.t = (text) => `«${text}»`;
  const html = w.app.timeline._renderToolGroup([...STEPS, { callId: "c3", toolName: "x" }], "g");
  for (const word of ["Done", "Refused", "Running"]) assert.ok(html.includes(`>«${word}»</span>`), word);
  assert.doesNotMatch(html, /EXECUTED|REFUSED|RUNNING/);
}));

test("a file in the conversation that doesn't open, and Settings that don't, are told in plain words", () => withMessages([{ id: "u1", role: "user", content: "[File: /home/a/gone.txt]" }], async (w) => {
  w.conversation().querySelector(".aga-shown-open").dispatchEvent(new Event("click", { bubbles: true }));
  await settle();
  w.app._openAiSetup("local");
  await settle();
  assert.deepEqual(w.notices, ["That didn't work.", "That didn't work."]);
}, { server: (method) => { if (/openFile|launchApp/u.test(method)) throw new Error("ENOENT: gone.txt"); } }));
