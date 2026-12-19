// b3 on a test VM (2026-12-11): the Assistant answered "Harbourline Hall" from the "Launch venue" chat, then the turn that
// read its helpers' results searched memory for "venue", got an earlier take's background "Find venue" helper
// thread instead, and took the correct answer back. Memory searches conversations with the person only, and the
// sub-agent events note says an earlier answer stands unless the results contradict it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { ConversationMemory } from "../src/server/ai/memory/ConversationMemory.js";
import { SubAgentManager } from "../src/server/ai/subagents/SubAgentManager.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const stores = [];
after(async () => { for (const s of stores) await s.close(); });

test("memory search leaves out background helpers' threads", async () => {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-memhelper-")));
  stores.push(store);
  await store.append("subagent-sa-0e6c28e5", [
    { role: "user", content: "Find a venue under ₹50,000 from venues.localhost:8481. venue venue venue", timestamp: Date.UTC(2026, 11, 10, 22) },
    { role: "assistant", content: "I searched for candidate venues but web search found nothing for the venue.", timestamp: Date.UTC(2026, 11, 10, 22, 1) },
  ]);
  await store.append("t-venue", [
    { role: "user", content: "For the launch evening we're going with Harbourline Hall: ₹42,000 for the venue. That's decided.", timestamp: Date.UTC(2026, 11, 10, 21) },
    { role: "assistant", content: "Noted: Harbourline Hall.", timestamp: Date.UTC(2026, 11, 10, 21, 1) },
  ]);
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("venue", { excludeThreadId: "now" });
  assert.ok(hits.length >= 1);
  assert.ok(hits.every((h) => !h.threadId.startsWith("subagent-")), JSON.stringify(hits.map((h) => h.threadId)));
  assert.equal(hits[0].threadId, "t-venue");
});

test("the sub-agent events note keeps what the user was already told unless the results contradict it", () => {
  const note = SubAgentManager.frame([{ agent: { id: "sa-1", name: "Find venue", status: "done" }, events: [{ type: "result", seq: 1, text: "Three venues." }] }]);
  assert.match(note, /What you already told the user stands/u);
  assert.match(note, /a search that finds nothing is not a contradiction/u);
});

// b3 on a test VM (2026-12-11): fourteen "Find venue" helper threads filled the keyword search's top 40 for "venue" before
// they were left out, so the "Launch venue" chat the person had just written (not yet embedded) was never found
test("helper threads are left out before the keyword limit, not after it", async () => {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-memhelper-limit-")));
  stores.push(store);
  for (let i = 0; i < 45; i += 1) {
    await store.append(`subagent-sa-${i}`, [{ role: "user", content: "Find a venue. venue venue venue venue", timestamp: Date.UTC(2026, 11, 10, 20, i) }]);
  }
  await store.append("t-venue", [
    { role: "user", content: "For the launch evening we're going with Harbourline Hall in Indiranagar, which has parking and fits our 80 guests; ₹42,000 for the venue. That's decided.", timestamp: Date.UTC(2026, 11, 10, 21) },
    { role: "assistant", content: "Noted: Harbourline Hall.", timestamp: Date.UTC(2026, 11, 10, 21, 1) },
  ]);
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("venue", { excludeThreadId: "now" });
  assert.equal(hits[0]?.threadId, "t-venue", JSON.stringify(hits.map((h) => h.threadId)));
});

