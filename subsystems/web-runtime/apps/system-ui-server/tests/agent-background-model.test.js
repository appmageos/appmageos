// Background agents run on the background-work model (default Gemini 4 Hydrogen) when
// its provider has an account, not on the conversation's cheap chat or voice model.
import test from "node:test";
import assert from "node:assert/strict";

const backends = [
  { id: "cloud:openai:acc_o", providerId: "openai", capabilities: ["chat"], health: "healthy" },
  { id: "cloud:gemini:acc_g", providerId: "gemini", capabilities: ["chat"], health: "healthy" },
];

async function serviceWith({ settings = {}, list = backends } = {}) {
  const { default: AIAgentService } = await import("../src/server/services/AIAgentService.js");
  const set = {};
  const store = {
    setTitle: async () => {},
    getThread: async (id) => (id === "parent" ? { backendId: "cloud:gemini:acc_g", model: "gemini-3.5-flash-lite", thinkingLevel: "low" } : null),
    setThreadModel: async (id, change) => { set[id] = change; },
  };
  const service = Object.create(AIAgentService.prototype);
  service._storeForCurrentUser = () => store;
  service.getAgentConfig = async () => settings;
  service.backendManager = { listBackends: async () => list };
  return { service, set };
}

test("a sub-agent of a cheap chat runs on Gemini 4 Hydrogen with medium thinking by default", async () => {
  const { service, set } = await serviceWith();
  await service._prepareSubAgentThread({ childThreadId: "c1", parentThreadId: "parent", name: "build a theme" });
  assert.deepEqual(set.c1, { backendId: "cloud:gemini:acc_g", model: "gemini-4-hydrogen", thinkingLevel: "medium" });
});

test("a model the caller gave the agent still wins", async () => {
  const { service, set } = await serviceWith();
  await service._prepareSubAgentThread({ childThreadId: "c2", parentThreadId: "parent", name: "b", backendId: "cloud:openai:acc_o", model: "gpt-6.1-terra", thinkingLevel: "high" });
  assert.deepEqual(set.c2, { backendId: "cloud:openai:acc_o", model: "gpt-6.1-terra", thinkingLevel: "high" });
});

test("no account for the background provider, or the setting off: the parent's model", async () => {
  const none = await serviceWith({ list: [backends[0]] });
  await none.service._prepareSubAgentThread({ childThreadId: "c3", parentThreadId: "parent", name: "c" });
  assert.equal(none.set.c3.model, "gemini-3.5-flash-lite");
  const off = await serviceWith({ settings: { backgroundModel: null } });
  await off.service._prepareSubAgentThread({ childThreadId: "c4", parentThreadId: "parent", name: "d" });
  assert.equal(off.set.c4.model, "gemini-3.5-flash-lite");
});

test("the setting picks another model and thinking level", async () => {
  const { service, set } = await serviceWith({ settings: { backgroundModel: { provider: "openai", model: "gpt-6.1-terra", thinkingLevel: "high" } } });
  await service._prepareSubAgentThread({ childThreadId: "c5", parentThreadId: "parent", name: "e" });
  assert.deepEqual(set.c5, { backendId: "cloud:openai:acc_o", model: "gpt-6.1-terra", thinkingLevel: "high" });
});

test("\"use high thinking for background work\" changes only the thinking; the model stays", async () => {
  const { default: AiAgentRpc } = await import("../src/server/rpc/AiAgentRpc.js");
  const rpc = Object.create(AiAgentRpc.prototype);
  let stored;
  const service = {
    getAgentConfig: async () => (stored === undefined ? {} : { backgroundModel: stored }),
    saveAgentSettings: async ({ backgroundModel }) => { stored = backgroundModel; return { backgroundModel }; },
    backgroundModelFor: async () => stored,
  };
  rpc.appServer = { getService: async () => service };
  const first = await rpc.setBackgroundModel({ thinkingLevel: "high" });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(stored, { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "high" });
  stored = { provider: "gemini", model: "gemini-3.8-flash", thinkingLevel: "medium" };
  await rpc.setBackgroundModel({ thinkingLevel: "low" });
  assert.deepEqual(stored, { provider: "gemini", model: "gemini-3.8-flash", thinkingLevel: "low" });
  stored = null;
  assert.equal((await rpc.setBackgroundModel({ thinkingLevel: "high" })).ok, false, "the conversation's own model has no separate thinking here");
});
