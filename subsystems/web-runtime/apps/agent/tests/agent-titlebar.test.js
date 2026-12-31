// Assistant: Chats leads, the open conversation's title is the title, New chat trails; the
// profile/model/mode box stays in the composer. Each bar item is an Assistant command (no bar-only
// path), the in-page Chats/New chat duplicates are gone, and the real declaration fits at 1200 and
// 400 px in both directions.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsAgentApp } from "../src/client/components/OsAgentApp.js";
import { AgentThreadSidebar } from "../src/client/components/AgentThreadSidebar.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";
import { clickEveryTitlebarItem } from "../../system-ui-server/tests/helpers/titlebar-clicks.js";
import { findChrome, measureTitlebar, layoutProblems } from "../../system-ui-server/tests/helpers/titlebar-layout.js";

function hostElement(width) {
  const classes = new Set(["aga-host"]);
  return {
    clientWidth: width,
    classList: {
      contains: (name) => classes.has(name),
      remove: (name) => classes.delete(name),
      toggle: (name, on) => { const want = on === undefined ? !classes.has(name) : Boolean(on); if (want) classes.add(name); else classes.delete(name); return want; }
    }
  };
}

async function withAgent(run) {
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  const style = Object.getOwnPropertyDescriptor(OsAgentApp.prototype, "applyStyles");
  globalThis.window = new EventTarget(); globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  Object.defineProperty(OsAgentApp.prototype, "applyStyles", { configurable: true, value() {} });
  let component;
  try {
    component = new OsAgentApp({ appClient: null }); component._agentLoaded = true;
    component.sidebar = new AgentThreadSidebar(component);
    component.sidebar.container = { querySelector: () => null, remove() {} };
    const controller = Object.create(UiController.prototype);
    Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "agent-controller", generation: 1, register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
    component.uiController = controller; component.initializeCapabilities(); component.markCapabilitiesReady();
    await run(component);
  } finally {
    component?.destroy();
    if (style) Object.defineProperty(OsAgentApp.prototype, "applyStyles", style); else delete OsAgentApp.prototype.applyStyles;
    globalThis.window = oldWindow; globalThis.document = oldDocument;
  }
}

test("every Assistant title bar item runs its own command, with input the command accepts", () => withAgent(async (component) => {
  component.host = hostElement(1200);
  const clicks = await clickEveryTitlebarItem(component);
  assert.deepEqual(clicks.map(c => [c.item, c.ran]), [
    ["agent.list.set", ["agent.list.set", { open: false }]],
    ["agent.thread.new", ["agent.thread.new", {}]]
  ], "a wide window shows the list, so Chats hides it");
  assert.ok(clicks.every(c => c.count === 1));
  component.host = hostElement(400);
  const narrow = await clickEveryTitlebarItem(component);
  assert.deepEqual(narrow[0].ran, ["agent.list.set", { open: true }], "a narrow window hides the list, so Chats opens it");
}));

test("Chats shows and hides the list: beside the chat when wide, a drawer when narrow", () => withAgent(async (component) => {
  component.host = hostElement(1200);
  const spec = component.titlebarSpec();
  assert.equal(spec.leading[0].pressed(), true);
  let done = await component.setConversationListShown({ open: false });
  assert.equal(done.verification.passed, true); assert.equal(done.result.historyChanged, false);
  assert.ok(component.host.classList.contains("aga-list-collapsed")); assert.equal(spec.leading[0].pressed(), false);
  done = await component.setConversationListShown({ open: true });
  assert.equal(done.verification.passed, true); assert.ok(!component.host.classList.contains("aga-list-collapsed"));

  component.host = hostElement(400);
  assert.equal(spec.leading[0].pressed(), false);
  done = await component.setConversationListShown({ open: true });
  assert.equal(done.verification.passed, true); assert.ok(component.host.classList.contains("aga-list-open"));
  component._closeListDrawer();
  assert.equal(spec.leading[0].pressed(), false, "choosing a conversation, the scrim or Escape closes the drawer");
}));

test("the title is the open conversation's title, or New chat before it is saved", () => withAgent(async (component) => {
  const spec = component.titlebarSpec();
  component.threads = [{ threadId: "t-a", title: "Plan the trip" }];
  component.threadId = "t-a";
  assert.deepEqual(spec.title.text(), { name: "Plan the trip" }, "a conversation's own title isn't translated");
  component.threadId = "t-new";
  assert.equal(spec.title.text(), "New chat");
}));

test("the in-page Chats and New chat duplicates are gone; the control box stays in the composer", async () => {
  const app = await readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  const sidebar = await readFile(new URL("../src/client/components/AgentThreadSidebar.js", import.meta.url), "utf8");
  for (const gone of ["aga-chatnav", "AgentChatsButton", "AgentNewChatButton"]) assert.ok(!app.includes(gone), `${gone} is not in the app`);
  for (const gone of ["aga-sidebar-title", "AgentNewChatButton"]) assert.ok(!sidebar.includes(gone), `${gone} is not in the list`);
  assert.match(app, /this\.controlBox\.mount\(toolSlot\)/u, "the one control box is still mounted in the composer row");
});

const chrome = await findChrome();
test("the Assistant's title bar fits at 1200 and 400 px, in both directions", { skip: !chrome && "no headless Chrome", timeout: 60_000 }, () => withAgent(async (component) => {
  component.host = hostElement(1200);
  component.threads = [{ threadId: "t-a", title: "Compare the three laptop offers and draft a reply to the seller" }];
  component.threadId = "t-a";
  const stills = process.env.TITLEBAR_STILLS || null;
  const ltr = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Assistant", stills, name: "assistant" });
  const rtl = await measureTitlebar(chrome, component.titlebarSpec(), { appName: "Assistant", widths: [400], dir: "rtl", stills, name: "assistant" });
  for (const [width, result] of [...Object.entries(ltr), ["400-rtl", rtl[400]]]) assert.deepEqual(layoutProblems(result, parseInt(width, 10)), [], `${width}: ${JSON.stringify(result)}`);
  assert.deepEqual(ltr[1200].steps, [], "nothing collapses at 1200 px");
  assert.ok(ltr[400].shown.includes("Chats") && ltr[400].shown.includes("New chat"), `Chats and New chat stay on a phone: ${ltr[400].shown}`);
}));
