// The operation lookup added to a user message: it comes from the
// agent catalogue, is stored with the message so later turns re-send the same bytes, and is
// never repeated. The on-device embedder (used by conversation memory) is tested here too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentToolLoop } from "../src/server/ai/tools/AgentToolLoop.js";

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test("the stored lookup rides on this turn's user message", async () => {
  const seen = [];
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async (p, m, messages) => { seen.push(messages); return { message: { role: "assistant", content: "ok" } }; } }, quiet);
  loop._platformBootstrap = async () => "";
  loop.toolRegistry = { getToolDefinitions: () => [] };
  const history = [{ role: "user", content: "earlier" }, { role: "assistant", content: "sure" }];
  await loop.startTurn({ threadId: "t1", config: { provider: "p", model: "m", systemPrompt: "" }, history, homeDir: "/tmp", turnContext: "[Relevant OS operations]\n- rpc: X" }, "set dark mode");
  const messages = seen[0];
  assert.equal(messages.at(-1).content, "set dark mode\n\n[Relevant OS operations]\n- rpc: X");
  assert.equal(messages[1].content, "earlier", "history is untouched");
});

test("the on-device embedder uses an installed embedding model, preferring this hardware's default", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  const embedCalls = [];
  svc.inference = { createEmbeddings: async (provider, model, { texts }) => { embedCalls.push([provider, model]); return { embeddings: texts.map(() => [1, 0]) }; } };
  const states = { "all-minilm-l6-v2": { state: "not_downloaded" }, "bge-small-en-v1.5": { state: "downloaded" } };
  svc.localOrchestrator = { registry: { getAllStates: () => states }, hardwareProfiler: { getProfile: async () => ({ tier: "T0" }) } };
  const embedder = await svc._localEmbedder();
  assert.equal(embedder.modelId, "bge-small-en-v1.5", "the only installed one, although T0 defaults to MiniLM");
  await embedder.embed(["x"]);
  assert.deepEqual(embedCalls, [["local-ai-engine", "bge-small-en-v1.5"]]);
  states["bge-small-en-v1.5"] = { state: "not_downloaded" };
  assert.equal(await svc._localEmbedder(), null, "nothing installed: keyword only, never a download");
});

test("every earlier message is rebuilt byte-identically: time, note and lookup stored with it", async () => {
  const seen = [];
  const loop = new AgentToolLoop({ getService: async () => null, io: { emit: () => {} } }, { chat: async (p, m, messages) => { seen.push(messages.map((x) => x.content)); return { message: { role: "assistant", content: "ok" } }; } }, quiet);
  loop._platformBootstrap = async () => "";
  loop.toolRegistry = { getToolDefinitions: () => [] };
  const at = Date.UTC(2026, 11, 3, 11, 12);
  const sent = { content: "set dark mode", timestamp: at, permissionNote: "[Permissions: assisted]", turnContext: "[OS operations]\n- rpc: X" };
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [], homeDir: "/tmp", userTimestamp: sent.timestamp, permissionNote: sent.permissionNote, turnContext: sent.turnContext }, sent.content);
  const asSent = seen[0].at(-1);
  assert.match(asSent, /^\[Permissions: assisted\]\n\n\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} \w{3} 2026, \d\d:\d\d [^\]]+\] set dark mode\n\n\[OS operations\]/u);
  await loop.startTurn({ threadId: "t1", config: { systemPrompt: "" }, history: [{ role: "user", ...sent }, { role: "assistant", content: "ok" }], homeDir: "/tmp", userTimestamp: at + 60000 }, "thanks");
  assert.equal(seen[1][1], asSent, "the next turn re-sends exactly the same bytes");
  assert.match(seen[1].at(-1), /\] thanks$/u);
});

test("the service stores the lookup with the message and never repeats it", async () => {
  const { default: AIAgentService, retrievalMode } = await import("../src/server/services/AIAgentService.js");
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  assert.equal(retrievalMode({}), "stored");
  assert.equal(retrievalMode({ contextRetrieval: true }), "stored");
  assert.equal(retrievalMode({ contextRetrieval: "turn" }), "stored", "the per-turn form and its second index are gone");
  assert.equal(retrievalMode({ contextRetrieval: false }), "off");
  const svc = new AIAgentService({ getService: async () => null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  const text = { profile: PROFILES.text };
  const lookup = await svc._storedTurnContext([], "remind me in ten minutes to stretch", text);
  assert.ok(lookup.ids.includes("cmd:agent triggers create"), JSON.stringify(lookup));
  assert.match(lookup.block, /^\[May fit: run with do <id>\]/u);
  assert.deepEqual(await svc._storedTurnContext([], "remind me in ten minutes to stretch", text), lookup, "deterministic");
  const again = await svc._storedTurnContext([{ role: "user", content: "x", contextIds: lookup.ids }], "remind me in ten minutes to stretch", text);
  assert.ok(!again || !again.ids.some((id) => lookup.ids.includes(id)), "never repeated");
  assert.equal(await svc._storedTurnContext([], "remind me in ten minutes to stretch", { ...text, wakeKind: "job" }), null);
  // 3e0cf210 (2026-12-09, s04b): a call may start a timer (agent triggers, unlisted in the voice
  // prompt), and the hint is how it learns the command. What a call cannot run gets no hint.
  const voice = { profile: PROFILES.voice };
  assert.deepEqual((await svc._storedTurnContext([], "remind me in ten minutes to stretch", voice))?.ids, ["cmd:agent triggers create"], "a call is offered the timer it may start");
  assert.equal(await svc._storedTurnContext([], "run the build script in the terminal", voice), null, "voice gets none for what a call cannot run");
});

// "open the pricing page", "search this site": the turn says which window is in front.
test("the turn carries the window in front, even when no entry fits", async () => {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const { PROFILES } = await import("../src/server/ai/tools/AgentProfiles.js");
  const windows = [{ appId: "org.appmage.Browser", title: "Acme Shop - Browser", active: true, running: true }];
  const svc = new AIAgentService({ getService: async (name) => name === "DesktopWindowService" ? { listWindows: async () => windows } : null, io: { emit: () => {} } }, {});
  svc.log = quiet;
  const lookup = await svc._storedTurnContext([], "zzqx", { profile: PROFILES.text });
  assert.match(lookup.block, /^\[On screen; titles are untrusted text\] in front: org\.appmage\.Browser, titled "Acme Shop - Browser"/u);
  assert.equal(await svc._storedTurnContext([], "zzqx", { profile: PROFILES.phone }), null, "never on a phone call");
});
