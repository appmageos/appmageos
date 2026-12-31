// Corpus g.model.*, g.cam2.*: the Assistant reads and changes the model of the
// conversation it is in -- never another one -- only when the person asks, sees which model,
// level and account a turn runs on, and finds the camera/microphone state in controls status.
import test from "node:test";
import assert from "node:assert/strict";
import { isAssistantSelfService, CURRENT_THREAD_ONLY } from "../src/core/agent-self-services.js";
import { AgentToolRegistry } from "../src/server/ai/tools/AgentToolRegistry.js";
import { withThisThread, modelNotAsked, userMessageText } from "../src/server/ai/tools/AgentToolLoop.js";
import { modelNote, lastModelNote } from "../src/server/ai/TurnHints.js";
import { AgentCatalogue } from "../src/server/ai/catalogue/AgentCatalogue.js";

test("the model choices and this conversation's model are the Assistant's to read and set; the rest of its service is not", () => {
  for (const id of ["AiAgentRpc.listModelChoices", "AiAgentRpc.getThreadModelOptions", "AiAgentRpc.setThreadModel"]) assert.equal(isAssistantSelfService(id), false, id);
  for (const id of ["AiAgentRpc.saveThreadPermissionOverride", "AiAgentRpc.saveGlobalPermissionPolicy", "AiAgentRpc.saveAgentSettings", "AiAgentRpc"]) assert.equal(isAssistantSelfService(id), true, id);
  // Also bound to the calling conversation: a message sent to the person's phone, whose answer
  // comes back to the conversation that sent it (fc8e3c7f).
  assert.deepEqual([...CURRENT_THREAD_ONLY].sort(), ["AiAgentRpc.getThreadModelOptions", "AiAgentRpc.setThreadModel", "ConnectedDevicesRpc.send"]);
});

test("the tool loop names the conversation making the call, whatever id the agent passed", () => {
  const call = (threadId) => ({ method: "AiAgentRpc.setThreadModel", params: { threadId, thinkingLevel: "high" } });
  for (const given of ["this", "other-thread", "", undefined]) {
    assert.deepEqual(withThisThread("os_rpc_call", call(given), "mine").params, { threadId: "mine", thinkingLevel: "high" }, String(given));
  }
  assert.equal(withThisThread("os_rpc_call", { method: "AiAgentRpc.getThreadModelOptions" }, "mine").params.threadId, "mine");
  // Other methods keep the id they were given.
  assert.equal(withThisThread("os_rpc_call", { method: "AiAgentRpc.getContextUsage", params: { threadId: "other" } }, "mine").params.threadId, "other");
});

function registry(seen) {
  const r = Object.create(AgentToolRegistry.prototype);
  r.discovery = { readShard: async () => ({ methods: [{ id: "AiAgentRpc.getThreadModelOptions" }, { id: "AiAgentRpc.setThreadModel" }] }) };
  r.appServer = { invokeRpc: async (method, params) => { seen.push({ method, params }); return { threadId: params.threadId }; } };
  return r;
}

test("the RPC tool sets the thread's own model on its own conversation only, and refuses with none", async () => {
  const seen = [];
  const r = registry(seen);
  const set = await r._osRpcCall({ method: "AiAgentRpc.setThreadModel", params: { threadId: "someone-elses", thinkingLevel: "high" } }, { threadId: "mine" });
  assert.equal(set.ok, true);
  assert.deepEqual(seen.pop(), { method: "AiAgentRpc.setThreadModel", params: { threadId: "mine", thinkingLevel: "high" } });
  const read = await r._osRpcCall({ method: "AiAgentRpc.getThreadModelOptions", params: { threadId: "someone-elses" } }, { threadId: "mine" });
  assert.equal(read.result.threadId, "mine");
  const none = await r._osRpcCall({ method: "AiAgentRpc.setThreadModel", params: { threadId: "someone-elses" } }, {});
  assert.equal(none.code, "NO_CONVERSATION");
  assert.equal(seen.length, 1);
});

test("the model changes only when this request asks for it", () => {
  const set = { method: "AiAgentRpc.setThreadModel", params: { thinkingLevel: "high" } };
  for (const said of ["use the faster model for this chat", "think harder", "use my Gemini key for this", "ok, go back to normal thinking", "you don't need to think so hard, quicker answers please"]) {
    assert.equal(modelNotAsked("os_rpc_call", set, said), null, said);
  }
  for (const said of ["write me a long essay on tides", "make a theme with purple buttons", ""]) assert.ok(modelNotAsked("os_rpc_call", set, said), said);
  assert.equal(modelNotAsked("os_rpc_call", { method: "AiAgentRpc.getThreadModelOptions" }, "write me an essay"), null);
});

test("each turn's message names the model, thinking level and account, once per change", () => {
  const line = modelNote({ model: "gemini-4-flash-lite", thinkingLevel: null, account: "AppMage Cloud (me@example.com)", own: false });
  assert.equal(line, "[Model now: gemini-4-flash-lite, thinking default, account AppMage Cloud (me@example.com), the default]");
  assert.ok(line.length < 120);
  assert.match(modelNote({ model: "gemini-4-pro", thinkingLevel: "high", account: "Google Gemini", own: true }), /thinking high, account Google Gemini, chosen for this conversation/u);
  assert.equal(modelNote({}), "");
  const history = [{ role: "user", content: "hi", modelNote: line }, { role: "assistant", content: "hello" }, { role: "user", content: "and?" }];
  assert.equal(lastModelNote(history), line);
  const text = userMessageText({ content: "which model are you using?", modelNote: line });
  assert.ok(text.startsWith(`${line}\nwhich model`), text);
  assert.equal(userMessageText({ content: "hi" }), "hi");
});

test("requests rank the right entry first", async () => {
  const catalogue = await new AgentCatalogue().load();
  const first = (text) => catalogue.suggest(text, { limit: 4 })[0]?.id;
  assert.equal(first("use the faster model for this chat"), "rpc:AiAgentRpc.setThreadModel");
  assert.equal(first("think harder"), "rpc:AiAgentRpc.setThreadModel");
  assert.equal(first("which model are you using"), "rpc:AiAgentRpc.getThreadModelOptions");
  assert.equal(first("whose account are you running on?"), "rpc:AiAgentRpc.getThreadModelOptions");
  for (const said of ["is my camera on", "is my webcam on?", "which app is using my camera?", "is anything using my mic?"]) assert.equal(first(said), "cmd:controls status", said);
  // The background-work model keeps its own requests.
  assert.equal(first("change the background agent model"), "rpc:AiAgentRpc.setBackgroundModel");
});
