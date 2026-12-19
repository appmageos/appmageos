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
  assert.deepEqual(extracted.gaps, []); assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["agent.list.set", "agent.sidebar.filter.set", "agent.thread.new"]); assert.equal(extracted.states.length, 1);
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

test("Optional SDK voice transport is the same shared implementation, not an app-private copy", () => {
  assert.equal(ServerVoiceClient, SharedVoiceClient);
});
