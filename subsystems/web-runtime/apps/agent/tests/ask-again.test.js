// Retry and Regenerate in the window: the question stays one message, and an answer that was there is not lost.
import test from "node:test";
import assert from "node:assert/strict";
import { openAgent, settle } from "./fixtures/agent-window.js";
import { press, seen } from "../../studio/tests/fixtures/mini-dom.js";

const count = (text, words) => text.split(words).length - 1;
const chats = (w) => w.calls.filter(([method]) => method === "AiAgentRpc.chat").map(([, params]) => params);

async function withWindow(replies, run) {
  const w = await openAgent({ server: async (method) => {
    if (method !== "AiAgentRpc.chat") return undefined;
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return next;
  } });
  try { await run(w); } finally { w.close(); }
}
const answer = (content, extra = {}) => ({ type: "message", message: { role: "assistant", content, ...extra } });

test("Retry names the question instead of sending it again", async () => {
  await withWindow([answer("It didn't work.", { error: true }), answer("It is Paris.")], async (w) => {
    await w.app.send("What is the capital of France?");
    press(w.conversation(), "Retry");
    await settle();
    const [first, second] = chats(w);
    assert.match(first.messageId, /^[\w-]{8,64}$/);
    assert.equal(first.retry, undefined);
    assert.deepEqual(second.retry, { messageId: first.messageId });
    const text = seen(w.conversation());
    assert.equal(count(text, "What is the capital of France?"), 1);
    assert.match(text, /It is Paris\./);
    assert.doesNotMatch(text, /It didn't work/);
  });
});

test("a message that did not reach the server can be retried", async () => {
  await withWindow([new Error("socket closed"), answer("Here.")], async (w) => {
    await w.app.send("Are you there?");
    press(w.conversation(), "Retry");
    await settle();
    assert.equal(chats(w)[1].retry.messageId, chats(w)[0].messageId);
    assert.match(seen(w.conversation()), /Here\./);
  });
});

const regenerate = (w) => { const b = w.conversation().querySelectorAll("button").find((x) => x.getAttribute("title") === "Regenerate response"); assert.ok(b, "there is a Regenerate button"); b.click(); };

test("Regenerate that fails brings the earlier answer back and says why", async () => {
  for (const failing of [{ type: "notReplaced", reason: "failed", message: { content: "You're offline.", error: true } }, new Error("socket closed: ECONNRESET")]) {
    await withWindow([answer("A good answer."), failing], async (w) => {
      await w.app.send("Tell me something");
      regenerate(w);
      await settle();
      assert.equal(chats(w)[1].retry.regenerate, true);
      assert.match(seen(w.conversation()), /A good answer\./);
      assert.equal(w.notices.length, 1);
      assert.match(w.notices[0], /There is no new answer, so the earlier one stays\./);
      assert.doesNotMatch(w.notices[0], /ECONNRESET/);
    });
  }
});

test("a retry of a question that is still being worked on waits for its answer", async () => {
  await withWindow([new Error("socket closed"), { type: "running" }], async (w) => {
    await w.app.send("Long work");
    press(w.conversation(), "Retry");
    await settle();
    assert.equal(w.app.agentStateValue?.sending ?? Boolean(w.app._streamingMsg), true);
    await w.emit("agent:turn-outcome", { threadId: w.app.threadId, outcome: answer("Finished.") });
    assert.match(seen(w.conversation()), /Finished\./);
  });
});

test("a reply to a wake-up has nothing to ask again", async () => {
  const w = await openAgent({ launch: "t1", server: (method) => (method === "AiAgentRpc.getHistoryPage"
    ? { messages: [{ role: "user", content: "[TRIGGER FIRED] water the plants", wakeKind: "trigger", seq: 0 }, { role: "assistant", content: "Time to water the plants.", seq: 1 }], oldestSeq: 0, hasMore: false } : undefined) });
  try {
    assert.match(seen(w.conversation()), /Time to water the plants/);
    assert.equal(w.conversation().querySelectorAll("button").some((b) => b.getAttribute("title") === "Regenerate response"), false);
  } finally { w.close(); }
});
