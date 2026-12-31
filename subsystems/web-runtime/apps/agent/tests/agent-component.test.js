import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";
import { AgentThreadSidebar, AGENT_THREAD_FILTERS } from "../src/client/components/AgentThreadSidebar.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { ServerVoiceClient } from "@appmage/app-sdk/voice";
import { ServerVoiceClient as SharedVoiceClient } from "../../system-ui-server/src/client/core/ServerVoiceClient.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

async function withAgent(run) {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const style = Object.getOwnPropertyDescriptor(OsAgentApp.prototype, "applyStyles");
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(OsAgentApp.prototype, "applyStyles", { configurable: true, value() {} });
  let component;
  try {
    component = new OsAgentApp({ appClient: null }); component._agentLoaded = true;
    const sidebar = component.sidebar = new AgentThreadSidebar(component);
    const options = Object.keys(AGENT_THREAD_FILTERS).map(filter => ({ dataset: { filter }, active: filter === "all", classList: { toggle(_name, selected) { options.find(row => row.dataset.filter === filter).active = selected; } } }));
    sidebar.container = { querySelector: () => options.find(row => row.active), remove() {} };
    sidebar._filterMenu = { querySelectorAll: () => options, style: {} };
    sidebar.listEl = { innerHTML: "", appendChild() {} };
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "agent-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
    component.uiController = controller; component.initializeCapabilities(); component.markCapabilitiesReady();
    await run(component, component.applicationContract);
  } finally {
    component?.destroy();
    if (style) Object.defineProperty(OsAgentApp.prototype, "applyStyles", style); else delete OsAgentApp.prototype.applyStyles;
    globalThis.window = oldWindow; globalThis.document = oldDocument;
  }
}

test("Assistant filter uses the actual sidebar and a content-free state summary", () => withAgent(async (component, contract) => {
  component.messages = [{ content: "private prompt" }]; component.threads = [{ title: "private title" }];
  assert.ok(!JSON.stringify(contract.read("agent.state", {}).value).includes("private"));
  const result = await component.selectSidebarFilter({ filter: "pinned" });
  assert.equal(result.verification.passed, true); assert.equal(result.result.historyChanged, false);
  assert.equal(contract.read("agent.state", {}).value.filter, "pinned");
  await assert.rejects(component.selectSidebarFilter({ filter: "invented" }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(component.sidebar._activeFilter, "pinned");
  component._agentLoaded = false;
  await assert.rejects(component.selectSidebarFilter({ filter: "all" }), { code: "CONTROL_NOT_ACTIONABLE" });
}));

test("Assistant schemas derive from the literal human filter table and disposed commands fail closed", () => withAgent(async (component, contract) => {
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsAgentApp.js", import.meta.url)), fileURLToPath(new URL("../../../../../", import.meta.url)), { packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url)) });
  assert.deepEqual(extracted.gaps, []); assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["agent.list.set", "agent.read-aloud.start", "agent.read-aloud.stop", "agent.reload", "agent.sidebar.filter.set", "agent.thread.mark", "agent.thread.new", "agent.thread.open", "agent.thread.rename"]); assert.equal(extracted.states.length, 1);
  const filterCmd = extracted.commands.find(c => c.id === "agent.sidebar.filter.set");
  assert.deepEqual(filterCmd.inputSchema, contract.describe().commands.find(c => c.id === "agent.sidebar.filter.set").inputSchema);
  assert.deepEqual(filterCmd.inputSchema.properties.filter.enum, Object.keys(AGENT_THREAD_FILTERS));
  const retained = component.selectSidebarFilter; component.destroy();
  assert.throws(() => retained.call(component, { filter: "all" }), { code: "CONTRACT_CLOSED" });
}));

test("New chat starts an empty conversation without touching history (STUDIO-capture recording prep)", () => withAgent(async (component, contract) => {
  globalThis.localStorage = { setItem() {}, getItem() { return null; }, removeItem() {} };
  component._renderAll = () => {}; component._focusComposer = () => {};
  component.threadId = "t-owner"; component.messages = [{ role: "user", content: "x" }];
  const result = await component.startNewChat({});
  assert.equal(result.verification.passed, true); assert.equal(result.result.historyChanged, false);
  assert.notEqual(component.threadId, "t-owner"); assert.equal(contract.read("agent.state", {}).value.messageCount, 0);
  delete globalThis.localStorage;
}));

/** A store with one conversation in the list's first page and one further down. */
function store(component) {
  const rows = [{ threadId: "t-1", title: "Shopping" }, { threadId: "t-old", title: "Trip" }], calls = [];
  component._renderAll = component._renderList = component._focusComposer = component._closeListDrawer = () => {};
  component.log = { error() {}, warn() {}, info() {}, debug() {} }; component.notify = (text) => calls.push(["notify", text]);
  component.rpc = async (method, p) => {
    if (method !== "AiAgentRpc.listThreadPage") calls.push([method, p]);
    if (component.lose === method) throw new Error("lost");
    if (method === "AiAgentRpc.listThreadPage") return { threads: rows.filter((r, i) => i === 0 || p.include?.includes(r.threadId)).map((r) => ({ ...r })), total: 2 };
    if (method === "AiAgentRpc.renameThread") rows.find((r) => r.threadId === p.threadId).title = p.title;
    if (method === "AiAgentRpc.setThreadFlag") rows.find((r) => r.threadId === p.threadId)[p.flag] = p.value;
    return { success: true };
  };
  component.threads = [{ ...rows[0] }];
  return { rows, calls };
}
const withStore = (run) => withAgent(async (component, contract) => {
  globalThis.localStorage = { setItem() {}, getItem() { return null; }, removeItem() {} };
  try { await run(component, store(component), contract); } finally { delete globalThis.localStorage; }
});

test("a conversation is renamed and marked by command, also one the list has not loaded; the store decides", () => withStore(async (component, { rows, calls }) => {
  assert.equal((await component.renameListedThread({ threadId: "t-old", title: " Holiday " })).verification.passed, true);
  assert.equal(rows[1].title, "Holiday");
  assert.equal((await component.markListedThread({ threadId: "t-1", mark: "pinned", on: true })).verification.passed, true);
  assert.equal(rows[0].pinned, true);
  assert.equal((await component.markListedThread({ threadId: "t-1", mark: "pinned", on: false })).verification.passed, true);
  await assert.rejects(component.renameListedThread({ threadId: "t-1", title: "  " }), { code: "INVALID_COMMAND_INPUT" });
  component.lose = "AiAgentRpc.renameThread";
  await assert.rejects(component.renameListedThread({ threadId: "t-1", title: "x" }), { code: "SAVE_FAILED" });
  component.lose = "AiAgentRpc.setThreadFlag";
  await assert.rejects(component.markListedThread({ threadId: "t-1", mark: "archived", on: true }), { code: "SAVE_FAILED" });
  await assert.rejects(component.markListedThread({ threadId: "t-1", mark: "noMemory", on: true }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(calls.filter(([name]) => name === "notify").length, 2, "the window says it too");
}));

test("a wrong id never opens an empty conversation, renames nothing, and a call's own conversation is not in the list", () => withStore(async (component, { calls }) => {
  const opened = [];
  component.switchThread = async (id) => { opened.push(id); component.threadId = id; };
  assert.equal((await component.openThread({ threadId: "t-old" })).verification.passed, true);
  for (const threadId of ["t-none", "subagent-1", "voip-1"]) {
    await assert.rejects(component.openThread({ threadId }), { code: "TARGET_NOT_FOUND" });
    await assert.rejects(component.renameListedThread({ threadId, title: "x" }), { code: "TARGET_NOT_FOUND" });
  }
  assert.deepEqual(opened, ["t-old"]);
  assert.deepEqual(calls, []);
}));

test("the newest finished reply is read aloud by command; without one, or when it fails, that is said", () => withStore(async (component, { calls }) => {
  component.messages = [{ role: "user", content: "hi" }];
  await assert.rejects(component.startReadingAloud({}), { code: "TARGET_NOT_FOUND" });
  component.messages.push({ id: "a1", role: "assistant", content: "Old" }, { id: "a2", role: "assistant", content: "**New**" }, { id: "a3", role: "assistant", content: "Not rea", pending: true });
  const answer = component.rpc;
  component.rpc = async (method, p) => { const out = await answer(method, p); return method === "AiAgentRpc.synthesizeAvatarSpeech" ? { audioBase64: "x" } : method === "AudioEngineRpc.playVoice" ? { sessionId: "s1" } : out; };
  assert.equal((await component.startReadingAloud({})).verification.passed, true);
  assert.deepEqual(calls[0], ["AiAgentRpc.synthesizeAvatarSpeech", { text: "New" }]);
  await component.startReadingAloud({});
  assert.equal(calls.filter(([name]) => name === "AudioEngineRpc.playVoice").length, 1, "asked twice, it goes on reading and does not stop");
  await component.stopReadingAloud({});
  component.lose = "AiAgentRpc.synthesizeAvatarSpeech";
  await assert.rejects(component.startReadingAloud({}));
}));

test("Optional SDK voice transport is the same shared implementation, not an app-private copy", () => {
  assert.equal(ServerVoiceClient, SharedVoiceClient);
});
