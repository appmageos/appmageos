// Memory across conversations. Exchanges are embedded on the device into
// threads.db; recall is hybrid, strong matches only, stored with the user message (cache-safe),
// never repeated, never from a conversation marked "don't remember", deleted with the thread,
// and switchable by setting, profile and conversation.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { SqliteThreadStore } from "../src/server/ai/memory/SqliteThreadStore.js";
import { ConversationMemory, memoryEnabled, RECALL_HEADER } from "../src/server/ai/memory/ConversationMemory.js";
import { userMessageText } from "../src/server/ai/tools/AgentToolLoop.js";
import { normalizeProfile, BUILT_IN_PROFILES } from "../src/server/ai/permissions/PermissionProfiles.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const stores = [];
after(async () => { for (const s of stores) await s.close(); });
function newStore() {
  const s = new SqliteThreadStore(fs.mkdtempSync(path.join(os.tmpdir(), "appmage-memory-")));
  stores.push(s);
  return s;
}
// Concepts stand in for meaning: texts about the same thing get the same direction.
const CONCEPTS = [/wi-?fi|wireless|regulatory|drops/u, /pasta|recipe|cook/u, /invoice|tax|accountant/u, /wallpaper|background/u];
const embedder = (calls = []) => ({ modelId: "fake", embed: async (texts) => { calls.push(texts.length); return texts.map((t) => CONCEPTS.map((re) => (re.test(t.toLowerCase()) ? 1 : 0)).concat(0.05)); } });
const ex = (user, answer, extra = {}) => [{ role: "user", content: user, timestamp: Date.UTC(2026, 11, 2, 10), ...extra }, { role: "assistant", content: answer }];

async function seeded() {
  const store = newStore();
  await store.append("wifi", ex("My wifi keeps dropping on the Aspen", "We set the regulatory domain to IN; that fixed the drops."));
  await store.setTitle("wifi", "Wi-Fi drops on the Aspen");
  await store.append("pasta", ex("Give me a pasta recipe", "Boil the pasta, then add the sauce."));
  await store.append("pasta", [{ role: "user", content: "[Background job finished] ok", wakeKind: "job" }, { role: "assistant", content: "Noted." }]);
  await store.append("secret", ex("My accountant needs the tax invoice", "Sent the invoice."));
  await store.setFlag("secret", "noMemory", true);
  return store;
}

test("indexing: exchanges only (no wake-ups), never a 'don't remember' conversation, once per model", async () => {
  const store = await seeded();
  const calls = [];
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(calls), log: quiet });
  assert.equal(await memory.indexPending(), 2);
  assert.equal(await memory.indexPending(), 0, "nothing twice");
  const rows = await store.memoryVectors("fake");
  assert.deepEqual(rows.map((r) => r.threadId).sort(), ["pasta", "wifi"]);
  assert.match(rows.find((r) => r.threadId === "wifi").text, /^User: My wifi[\s\S]*Assistant: We set the regulatory/u);
  assert.equal(rows[0].vector.length, 5);
});

test("recall: strong matches from other conversations, cited, never repeated, never the current one", async () => {
  const store = await seeded();
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await memory.indexPending();
  const r = await memory.recall("new", "the wireless keeps disconnecting again, like last time");
  assert.ok(r, "found by meaning, without shared words");
  assert.deepEqual(r.ids, ["wifi#0"]);
  assert.ok(r.block.startsWith(RECALL_HEADER));
  assert.match(r.block, /"Wi-Fi drops on the Aspen" \(2 Dec 2026; conversation wifi, message 0\): User: My wifi .*regulatory domain to IN/u);
  assert.equal(await memory.recall("new", "the wireless keeps disconnecting again", { exclude: new Set(r.ids) }), null, "already recalled here");
  assert.equal(await memory.recall("wifi", "the wireless keeps disconnecting again"), null, "not its own conversation");
  assert.equal(await memory.recall("new", "what about my tax invoice for the accountant"), null, "a 'don't remember' conversation is never found");
  assert.equal(await memory.recall("new", "ok thanks"), null);
  assert.equal(await memory.recall("new", "tell me something about penguins please"), null, "nothing strong");
});

test("search_memory's search is hybrid: words alone find an exchange too", async () => {
  const store = await seeded();
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => null, log: quiet });
  const hits = await memory.search("regulatory domain", { excludeThreadId: "new" });
  assert.equal(hits[0].threadId, "wifi");
  assert.deepEqual(hits[0].via, ["keyword"]);
  assert.equal((await memory.search("invoice accountant")).length, 0);
});

test("deleting a conversation, or marking it 'don't remember', removes its vectors", async () => {
  const store = await seeded();
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await memory.indexPending();
  await store.setFlag("pasta", "noMemory", true);
  await store.deleteThread("wifi");
  const left = await store.sqlite.all("SELECT thread_id FROM memory_vectors");
  assert.deepEqual(left, []);
  assert.equal((await store.getThread("pasta")).noMemory, true);
  assert.equal((await store.listThreads()).find((t) => t.threadId === "pasta").noMemory, true);
});

test("switches: conversation opt-out > profile > Agent setting", () => {
  assert.equal(memoryEnabled({}), true, "on by default");
  assert.equal(memoryEnabled({ config: { crossConversationMemory: false } }), false);
  assert.equal(memoryEnabled({ config: { crossConversationMemory: false }, profile: { memory: { crossConversation: "on" } } }), true);
  assert.equal(memoryEnabled({ profile: { memory: { crossConversation: "off" } } }), false);
  assert.equal(memoryEnabled({ profile: { memory: { crossConversation: "on" } }, thread: { noMemory: true } }), false);
  const base = BUILT_IN_PROFILES.find((p) => p.id === "default");
  assert.deepEqual(normalizeProfile(base).memory, { crossConversation: "inherit" });
  assert.throws(() => normalizeProfile({ ...base, memory: { crossConversation: "maybe" } }), /inherit, on or off/u);
});

test("the recall block is stored with the message and comes back byte-identically, after the lookup", () => {
  const m = { content: "fix the wifi", timestamp: Date.UTC(2026, 11, 3), turnContext: "[OS operations]", recall: `${RECALL_HEADER}\n- x` };
  const text = userMessageText(m);
  assert.ok(text.endsWith(`fix the wifi\n\n[OS operations]\n\n${RECALL_HEADER}\n- x`));
  assert.equal(userMessageText({ ...m }), text);
});

test("the service: no recall for wake-ups, sub-agents, or when memory is off; tools refuse when off", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const store = await seeded();
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  svc._storeForCurrentUser = () => store;
  svc.conversationMemory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await svc.conversationMemory.indexPending();
  const ask = "the wireless keeps disconnecting again";
  assert.ok(await svc._storedRecall(store, "new", [], ask, {}));
  assert.equal(await svc._storedRecall(store, "new", [], ask, { wakeKind: "job" }), null);
  assert.equal(await svc._storedRecall(store, "new", [], ask, { untrustedSource: "sub-agent" }), null);
  assert.equal(await svc._storedRecall(store, "new", [], ask, { config: { crossConversationMemory: false } }), null);
  assert.equal(await svc._storedRecall(store, "secret", [], ask, {}), null, "a 'don't remember' conversation does not recall either");
  svc._threadTurnConfig = async () => ({});
  svc.resolvePermissionPolicy = async () => ({ profile: { memory: { crossConversation: "inherit" } } });
  const found = await svc.memoryTool("search_memory", { query: "regulatory domain" }, { threadId: "new" });
  assert.equal(found.results[0].conversation, "wifi");
  const read = await svc.memoryTool("read_conversation", { conversation: "wifi", message: 0 }, { threadId: "new" });
  assert.deepEqual(read.messages.map((m) => m.role), ["user", "assistant"]);
  assert.equal((await svc.memoryTool("read_conversation", { conversation: "secret", message: 0 }, { threadId: "new" })).code, "NOT_FOUND");
  svc.resolvePermissionPolicy = async () => ({ profile: { memory: { crossConversation: "off" } } });
  assert.equal((await svc.memoryTool("search_memory", { query: "wifi" }, { threadId: "new" })).code, "MEMORY_OFF");
});

test("what was said in a phone call comes along only when it was asked for, or before anybody else's text", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const { AddressTrail } = await import("../src/server/ai/permissions/Destinations.js");
  const store = await seeded();
  await store.append("voip-c1", ex("The wifi regulatory domain is set by the shop", "Thank you, noted."));
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await memory.indexPending();
  assert.deepEqual((await memory.recall("new", "the wireless keeps disconnecting again")).ids, ["wifi#0"]);
  assert.ok((await memory.recall("new", "what was said about the wireless in my last call")).ids.includes("voip-c1#0"));
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  Object.assign(svc, { log: quiet, _storeForCurrentUser: () => store, conversationMemory: memory, _threadTurnConfig: async () => ({}), resolvePermissionPolicy: async () => ({ profile: { memory: { crossConversation: "inherit" } } }) });
  const trail = new AddressTrail();
  svc.toolLoop = { _trails: new Map([["new", trail]]) };
  const search = async () => { const { results, leftOut = 0 } = await svc.memoryTool("search_memory", { query: "regulatory domain" }, { threadId: "new" }); return [results.map((r) => r.conversation).sort(), leftOut]; };
  assert.deepEqual(await search(), [["voip-c1", "wifi"], 0]);
  trail.heardFrom("example.com");
  assert.deepEqual(await search(), [["wifi"], 1]);
  trail.person("look in my calls from last week");
  assert.deepEqual(await search(), [["voip-c1", "wifi"], 0]);
});

test("the same question from several conversations is recalled once", async () => {
  const store = await seeded();
  await store.append("wifi2", ex("My wifi keeps dropping on the Aspen", "Same fix: regulatory domain IN."));
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await memory.indexPending();
  const r = await memory.recall("new", "the wireless keeps disconnecting again");
  assert.equal(r.ids.length, 1);
});

test("everything added to one message stays within 700 tokens", async () => {
  const { MESSAGE_HARNESS_TOKENS, harnessTokens } = await import("../src/server/services/AIAgentService.js");
  const { permissionNote } = await import("../src/server/ai/permissions/PermissionNote.js");
  const store = await seeded();
  for (let i = 0; i < 6; i += 1) await store.append(`w${i}`, ex(`wifi drops ${i} ${"x".repeat(i)}`, `regulatory domain fix number ${i} ${"y".repeat(300)}`));
  const memory = new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet });
  await memory.indexPending();
  const full = await memory.recall("new", "the wireless keeps disconnecting again");
  assert.ok(harnessTokens(full.block) <= 350, "recall alone is capped");
  const small = await memory.recall("new", "the wireless keeps disconnecting again", { tokenBudget: 120 });
  assert.ok(harnessTokens(small.block) <= 120 && small.ids.length < full.ids.length, "and gives way to the lookup");
  const note = permissionNote({ mode: "locked", profile: normalizeProfile(BUILT_IN_PROFILES.find((p) => p.id === "default")) });
  assert.ok(harnessTokens(note) <= 150, "the permission note's budget");
  assert.equal(MESSAGE_HARNESS_TOKENS, 700);
});

test("a remembered conversation says whether it holds only the person's words and the Assistant's own", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const ask = "the wireless keeps disconnecting again";
  for (const [question, reply, own] of [[{}, { readNothing: true }, true], [{}, { outsideFrom: [] }, true], [{}, { outsideFrom: ["example.com"] }, false], [{}, {}, false], [{ source: "sub-agent" }, { readNothing: true }, false]]) {
    const store = newStore();
    await store.append("wifi", [{ role: "user", content: "My wifi keeps dropping", ...question }, { role: "assistant", content: "We set the regulatory domain.", ...reply }]);
    const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
    Object.assign(svc, { log: quiet, _storeForCurrentUser: () => store, _threadTurnConfig: async () => ({}), resolvePermissionPolicy: async () => null,
      conversationMemory: new ConversationMemory({ store: async () => store, embedder: async () => embedder(), log: quiet }) });
    await svc.conversationMemory.indexPending();
    const what = JSON.stringify([question, reply]);
    assert.equal((await svc._storedRecall(store, "new", [], ask, {})).own, own, what);
    assert.equal((await svc.memoryTool("search_memory", { query: "regulatory domain" }, { threadId: "new" })).own, own, what);
    assert.equal((await svc.memoryTool("read_conversation", { conversation: "wifi", message: 0 }, { threadId: "new" })).own, own, what);
  }
});

test("another search model: the earlier index answers until the new one is complete, and battery saver stops the work", async () => {
  const store = newStore();
  for (let i = 0; i < 20; i += 1) await store.append(`t${i}`, ex(`pasta recipe number ${i}`, "Boil it."));
  await store.append("wifi", ex("My wifi keeps dropping", "We set the regulatory domain."));
  const asked = { old: 0, new: 0 };
  const model = (id) => ({ modelId: id, embed: async (texts) => { asked[id] += texts.length; return embedder().embed(texts); } });
  const log = [];
  const make = (chosen, over = {}) => new ConversationMemory({ store: async () => store, embedder: async () => chosen, pause: async (ms) => { log.push(ms); }, log: quiet, ...over });
  await make(model("old")).indexPending();
  assert.equal((await store.memoryCounts()).get("old"), 21);

  const chosen = { ...model("new"), others: [model("old")] };
  const saving = make(chosen, { mayRebuild: async () => false });
  await store.append("later", ex("Send the invoice to the accountant", "Sent."));
  assert.equal(await saving.indexPending(), 1, "the new exchange is found at once");
  await saving._rebuilding;
  assert.equal(asked.new, 0, "nothing is made while battery saver is on");
  const find = async (memory) => (await memory.search("the wireless is unstable", { limit: 1 }))[0];
  assert.equal((await find(saving)).threadId, "wifi");
  assert.equal(asked.new, 0, "the earlier index answered");

  let steps = 0;
  const memory = make(chosen, { mayRebuild: async () => { steps += 1; return steps <= 2; } });
  await memory.indexPending();
  await memory._rebuilding;
  assert.equal((await store.memoryCounts()).get("new"), 16, "in small steps");
  assert.ok(log.every((ms) => ms >= 1000), "with pauses");
  const before = asked.new;
  assert.equal((await find(memory)).threadId, "wifi");
  assert.equal(asked.new, before, "still the earlier index");

  steps = -100;
  await memory.indexPending();
  await memory._rebuilding;
  assert.equal((await store.memoryCounts()).get("new"), 22);
  const oldAsked = asked.old;
  assert.equal((await find(memory)).threadId, "wifi");
  assert.equal(asked.old, oldAsked, "now the new index answers");
  await store.append("last", ex("One more pasta recipe", "Yes."));
  await memory.indexPending();
  assert.deepEqual([(await store.memoryCounts()).get("old"), (await store.memoryCounts()).get("new")], [22, 23]);
});

test("recall uses the model's own scale", async () => {
  const store = await seeded();
  const make = (recall) => new ConversationMemory({ store: async () => store, embedder: async () => ({ ...embedder(), recall }), log: quiet });
  await make().indexPending();
  assert.ok(await make().recall("new", "the wireless keeps disconnecting again"));
  assert.equal(await make({ alone: 1.01, withKeyword: 1.01 }).recall("new", "the wireless keeps disconnecting again"), null);
});
