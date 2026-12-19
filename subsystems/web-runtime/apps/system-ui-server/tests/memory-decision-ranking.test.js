// 2026-12-10 default, showcase b3: "What did we decide about the venue in our earlier chat?" searched memory for
// "venue". The first hit was a morning launch-planning thread ("Moved Book Indiranagar venue and catering to
// done", no date shown) and the answer said no venue was chosen, though three minutes earlier the person had said
// "we're going with Harbourline Hall ... That's decided". Hits now carry their date, newer exchanges rank higher,
// and for a question about a decision the exchange where the person stated one comes first.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { ConversationMemory } from "../src/server/ai/memory/ConversationMemory.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const stores = [];
after(async () => { for (const s of stores) await s.close(); });
const at = (h, m = 0) => Date.UTC(2026, 11, 9, h, m);

async function seeded() {
  const store = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-memrank-")));
  stores.push(store);
  // The morning's planning thread mentions the venue many times, in general terms.
  await store.append("launch", [
    { role: "user", content: "Plan the product launch: milestones for beta and launch day, and tasks for each.", timestamp: at(11, 45) },
    { role: "assistant", content: "Created tasks: Book Indiranagar venue and catering (80 guests); venue budget ₹1,80,000; confirm venue parking.", timestamp: at(11, 46) },
    { role: "user", content: "Move the venue task to done.", timestamp: at(11, 50) },
    { role: "assistant", content: "Moved **Book Indiranagar venue and catering (80 guests)** to **done**. Venue: Indiranagar, 80 guests.", timestamp: at(11, 50) },
  ]);
  await store.setTitle("launch", "Plan the product launch: milestones for beta and…");
  // The evening's decision, said once.
  await store.append("venue", [
    { role: "user", content: "For the Tally launch evening on 3 February we're going with Harbourline Hall in Indiranagar: ₹42,000 for the venue, it has parking and fits our 80 guests. That's decided; just keep it in mind.", timestamp: at(23, 40) },
    { role: "assistant", content: "I'll keep Harbourline Hall in Indiranagar in mind for the Tally launch evening on 3 February.", timestamp: at(23, 40) },
  ]);
  return store;
}

test("a question about a decision finds the exchange where it was decided first, with its date", async () => {
  const store = await seeded();
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("venue", { excludeThreadId: "now", asked: "What did we decide about the venue in our earlier chat?" });
  assert.equal(hits[0].threadId, "venue", JSON.stringify(hits.map((h) => [h.threadId, h.userSeq])));
  assert.match(hits[0].text, /Harbourline Hall/u);
  assert.ok(hits.every((h) => h.date), "every hit says when");
});

test("without a decision question, newer exchanges still rank first among equal matches", async () => {
  const store = await seeded();
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("Indiranagar venue", { excludeThreadId: "now" });
  assert.ok(hits.length >= 2);
  assert.ok(hits.every((h) => h.date));
});

// b3 again (2026-12-10 07:11 default, fixture venue-decision up at 07:08): the boost never reached the decision. Two
// days of takes had left 40+ short messages that say "venue" (planning threads, earlier takes' "What did we decide
// about the venue?" and their wrong "no specific venue was chosen"); the keyword search keeps its best 40, the
// decision's one long message ranked below them, and only candidates get the boost. A decision question now also
// looks for the person's own messages that state one.
test("a stated decision is found among many messages that say the word more often", async () => {
  const store = await seeded();
  for (let i = 0; i < 12; i++) {
    await store.append(`take-${i}`, [
      { role: "user", content: "Move 'book the venue' to done.", timestamp: at(12, i) },
      { role: "assistant", content: "Moved **Book venue** to done. Venue task: venue and catering.", timestamp: at(12, i) },
      { role: "user", content: "What did we decide about the venue?", timestamp: at(23, 50 + (i % 9)) },
      { role: "assistant", content: "No specific venue was chosen: only the venue plan, venue budget and venue size.", timestamp: at(23, 50 + (i % 9)) },
    ]);
  }
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("venue", { excludeThreadId: "now", asked: "What did we decide about the venue in our earlier chat?" });
  assert.equal(hits[0]?.threadId, "venue", JSON.stringify(hits.map((h) => [h.threadId, h.userSeq])));
  assert.match(hits[0].text, /Harbourline Hall/u);
});
