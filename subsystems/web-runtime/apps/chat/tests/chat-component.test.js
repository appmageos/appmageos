import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { OsChatApp } from "../src/client/components/OsChatApp.js";
import { ChatStateStore } from "../src/client/ChatStateStore.js";
import { ChatConversationList } from "../src/client/components/ChatConversationList.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";
import { extractComponentCapabilities } from "../../../../../scripts/lib/extract-component-capabilities.mjs";

async function withChat(run) {
  const previousDocument = globalThis.document, previousWindow = globalThis.window;
  globalThis.document = { removeEventListener() {} }; globalThis.window = new EventTarget();
  let component;
  try {
    component = new OsChatApp({ appClient: null });
    component.store = new ChatStateStore({ rpc: async () => [] }); component._chatLoaded = true;
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "chat-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
    component.uiController = controller;
    component.initializeCapabilities(); component.markCapabilitiesReady();
    await run(component, component.applicationContract);
  } finally { component?.destroy(); globalThis.document = previousDocument; globalThis.window = previousWindow; }
}

test("Chat filter helper and real human status callback use the existing model without private content", () => withChat(async (component, contract) => {
  component.store.state.conversations = [{ id: "conversation-1", title: "private title" }];
  component.store.state.activeMessages = [{ text: "private text" }];
  assert.ok(!JSON.stringify(contract.read("chat.state", {}).value).includes("private"));
  const outcome = await component.selectChatFilter({ filter: "unread" });
  assert.equal(outcome.verification.passed, true); assert.equal(component.store.state.activeFilter, "unread");
  const menu = new EventTarget(); menu.closest = () => ({ dataset: { status: "blocked" } });
  const list = Object.create(ChatConversationList.prototype);
  Object.assign(list, { store: component.store, callbacks: { onFilter: value => component.selectChatFilterFromHuman(value) }, container: {
    querySelector: selector => selector === "#menu-dropdown-status" ? menu : null, querySelectorAll: () => []
  } });
  list._bindStaticEvents(); menu.dispatchEvent(new Event("click"));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(contract.read("chat.state", {}).value.filter, "blocked");
  await assert.rejects(component.selectChatFilter({ filter: "invented" }), { code: "INVALID_COMMAND_INPUT" });
  assert.equal(component.store.state.activeFilter, "blocked");
}));

test("Chat capability schemas derive without executing callbacks and obey readiness/disposal", () => withChat(async (component, contract) => {
  component._chatLoaded = false;
  await assert.rejects(component.selectChatFilter({ filter: "all" }), { code: "CONTROL_NOT_ACTIONABLE" });
  component._chatLoaded = true;
  const extracted = await extractComponentCapabilities(fileURLToPath(new URL("../src/client/components/OsChatApp.js", import.meta.url)), fileURLToPath(new URL("../../../../../", import.meta.url)), {
    packageRoot: fileURLToPath(new URL("../src/client/", import.meta.url))
  });
  assert.deepEqual(extracted.gaps, []); assert.equal(extracted.states.length, 1);
  assert.deepEqual(extracted.commands.map(c => c.id).sort(), ["chat.compose.open", "chat.conversation.open", "chat.filter.set", "chat.list.arrange", "chat.message.forward", "chat.message.open", "chat.search.set", "chat.sync.now", "chat.voice.discard", "chat.voice.record", "chat.voice.stop"]);
  const described = Object.fromEntries(contract.describe().commands.map(c => [c.id, c.inputSchema]));
  for (const c of extracted.commands) assert.deepEqual(c.inputSchema, described[c.id], c.id);
  const retained = component.selectChatFilter; component.destroy();
  assert.throws(() => retained.call(component, { filter: "all" }), { code: "CONTRACT_CLOSED" });
}));

test("Chat owns its original stylesheet without loading it in the shared OS theme", async () => {
  const css = await readFile(new URL("../assets/chat.css", import.meta.url), "utf8");
  const shared = await readFile(new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url), "utf8");
  const layout = await readFile(new URL("../src/client/chat-layout.js", import.meta.url), "utf8");
  assert.match(css, /\.chat-app-root\s*\{/); assert.match(css, /@media \(max-width: 768px\)/);
  assert.doesNotMatch(shared, /\.chat-app-root\s*\{/);
  for (const name of ["contact-suggestion-item", "unread-badge", "hover-action-btn"]) {
    assert.match(shared, new RegExp(`\\.${name} \\{`));
    assert.doesNotMatch(css, new RegExp(`^\\.${name} \\{`, "m"));
  }
  assert.match(layout, /<main[^>]*><link rel="stylesheet"/);
});

// Chat's title bar is search, Sync and New Message, each one a command.
test("every title bar item runs its own Chat command, with input the command accepts", () => withChat(async component => {
  const clicks = await clickEveryTitlebarItem(component, { query: "ana" });
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
    ["chat.search.set", ["chat.search.set", { query: "ana" }]],
    ["chat.sync.now", ["chat.sync.now", {}]],
    ["chat.compose.open", ["chat.compose.open", {}]]
  ]);
  assert.ok(clicks.every(c => c.count === 1));
  component.store.state.searchQuery = "x";
  assert.equal(component.titlebarSpec().center.value(), "x", "the bar shows the store's query");
}));

test("chat.search.set searches through the store and verifies the shown query", () => withChat(async component => {
  const done = await component.searchChat({ query: "invoice" });
  assert.equal(done.verification.passed, true);
  assert.equal(component.store.state.isSearching, true);
  await component.searchChat({ query: "" });
  assert.equal(component.store.state.isSearching, false);
}));

const chrome = await findChrome();
test("Chat's title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, () => withChat(async component => {
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Chat", stills, name: "chat" });
  const rtl = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Chat", widths: [400], dir: "rtl", stills, name: "chat" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  assert.deepEqual(ltr[1200].steps, []);
  assert.ok(ltr[400].searchIcon > 0 && !ltr[400].search, `at 400 px the search is an icon (${ltr[400].steps})`);
}));

test("the Assistant opens a chat unread, arranges the list and hears when the list could not be loaded", () => withChat(async (component) => {
  let down = false; const read = [];
  component.store.rpc = async (method, params) => {
    if (down && method === "ChatRpc.getConversations") throw new Error("gone");
    if (method === "ChatRpc.markConversationRead") read.push(params);
    return method === "ChatRpc.getConversation" ? (params.conversationId === "ann" ? { id: "ann", title: "Ann" } : null) : [];
  };
  component.store.state.sources = [{ id: "wa_1", providerType: "whatsapp" }];
  await component.openChat({ conversationId: "ann", details: true });
  assert.deepEqual([component.store.state.activeConversationId, component.store.state.rightPanelMode, component.store.state.isRightPanelOpen, read.length], ["ann", "info", true, 0]);
  assert.equal((await component.openChat({ conversationId: "nobody" })).result.success, false);
  assert.equal(component.store.state.activeConversationId, "ann");
  await component.arrangeChatList({ sort: "alphabetical", sourceId: "wa_1" });
  assert.deepEqual([component.store.state.activeSort, component.store.state.activeSourceId], ["alphabetical", "wa_1"]);
  await component.arrangeChatList({ reset: true });
  assert.deepEqual([component.store.state.activeSort, component.store.state.activeSourceId], ["recent", null]);
  down = true;
  await assert.rejects(component.selectChatFilter({ filter: "unread" }));
}));

test("the Assistant hears when a chat could not be opened at a message", () => withChat(async (component) => {
  let down = false;
  component.store.rpc = async (method, params) => {
    if (down && method === "ChatRpc.getMessages") throw new Error("gone");
    return method === "ChatRpc.getConversation" && params.conversationId === "ann" ? { id: "ann", title: "Ann" } : method === "ChatRpc.getConversation" ? null : [];
  };
  const open = async (conversationId) => (await component.openChatMessage({ conversationId, messageId: "m1" })).result;
  assert.equal((await open("nobody")).success, false);
  assert.equal(component.store.state.activeConversationId, null);
  down = true;
  assert.equal((await open("ann")).success, false);
}));

test("a chat whose messages could not be loaded is loaded again when the Assistant opens it again", () => withChat(async (component) => {
  let down = true;
  component.store.rpc = async (method) => {
    if (down && method === "ChatRpc.getMessages") throw new Error("gone");
    return method === "ChatRpc.getConversation" ? { id: "ann", title: "Ann" } : [];
  };
  const open = async () => (await component.openChat({ conversationId: "ann" })).result;
  assert.equal((await open()).success, false);
  down = false;
  assert.equal((await open()).success, true);
  assert.equal(component.store.state.messagesError, null);
}));

test("every job has a host check; it has a live check whose script knows it, or says why it was not tried live", async () => {
  const text = async (name) => readFile(new URL(name, import.meta.url), "utf8");
  const plan = JSON.parse(await text("./qualification.json")), { jobs } = plan.operationInventory;
  const of = (kind) => [...new Set(plan.qualification.checks.filter((check) => check.kind === kind).flatMap((check) => check.jobs))].sort();
  assert.deepEqual(of("host"), jobs.map((job) => job.id).sort());
  const untried = jobs.filter((job) => job.limitations?.some((why) => why.startsWith("Not tried live"))).map((job) => job.id);
  assert.deepEqual([...of("live"), ...untried].sort(), jobs.map((job) => job.id).sort());
  // A live script runs when it is read, so its jobs are taken from its text.
  for (const { jobs: checked, files, gates } of plan.qualification.checks.filter((check) => check.kind === "live")) {
    // A try that says it was not run is none.
    const script = (await text(`./live/${files[0].split("/").at(-1)}`)).replace(/^.*\.notRun\(.*$/gmu, ""), ways = new Map();
    for (const [, job, way] of script.matchAll(/\bjob: (\[[^\]]+\]|"[a-z-]+"), way: "(\w+)"/gu)) for (const id of [JSON.parse(job)].flat()) ways.set(id, (ways.get(id) || new Set()).add(way));
    assert.deepEqual([...ways].filter(([, tried]) => tried.size === 4 || !gates.includes("lifecycle")).map(([id]) => id).sort(), [...checked].sort(), files[0]);
  }
});
