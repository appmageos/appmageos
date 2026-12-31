// Opening a long conversation draws only its newest rows before the first paint; the
// rest of the page follows right after, and what is on screen does not move.
import { test } from "node:test";
import assert from "node:assert/strict";

function fakeContainer() {
  const kids = [];
  const link = () => kids.forEach((n, i) => { n.previousElementSibling = kids[i - 1] || null; n.nextElementSibling = kids[i + 1] || null; });
  const c = {
    kids, scrollTop: 0, clientHeight: 400,
    get scrollHeight() { return kids.length * 50; },
    get firstElementChild() { return kids[0] || null; },
    insertBefore(node, ref) {
      const at = kids.indexOf(node); if (at >= 0) kids.splice(at, 1);
      const i = ref ? kids.indexOf(ref) : -1;
      kids.splice(i < 0 ? kids.length : i, 0, node); node.parentNode = c; link();
    },
    appendChild(node) { c.insertBefore(node, null); },
    remove(node) { const i = kids.indexOf(node); if (i >= 0) kids.splice(i, 1); link(); },
  };
  return c;
}

async function timeline() {
  globalThis.document ||= { createElement: () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {} } }) };
  const { AgentMessageTimeline, FIRST_PAINT_ROWS } = await import("../src/client/components/AgentMessageTimeline.js");
  const tl = Object.create(AgentMessageTimeline.prototype);
  tl.container = fakeContainer();
  tl._nodeById = new Map();
  tl._signatureById = new Map();
  tl._pinnedToBottom = true;
  tl.drawnRows = 0;
  tl._renderEmbeddedVoice = () => {};
  tl._renderMessage = (msg) => {
    tl.drawnRows += 1;
    const node = { id: msg.id, dataset: {}, classList: { add() {}, remove() {} }, scrollIntoView() {} };
    node.remove = () => tl.container.remove(node);
    return node;
  };
  return { tl, FIRST_PAINT_ROWS };
}

const page = (n, prefix = "m") => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}`, role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
const later = () => new Promise((r) => setTimeout(r, 5));

test("a conversation opened from scratch draws its newest rows first, then the rest in order", async () => {
  const { tl, FIRST_PAINT_ROWS } = await timeline();
  const messages = page(60);
  tl.render({ messages, agentName: "A" });
  assert.equal(tl.drawnRows, FIRST_PAINT_ROWS, "only the newest rows before the first paint");
  assert.deepEqual(tl.container.kids.map((n) => n.id), messages.slice(-FIRST_PAINT_ROWS).map((m) => m.id));
  await later();
  assert.equal(tl.drawnRows, 60, "the rest follow, each drawn once");
  assert.deepEqual(tl.container.kids.map((n) => n.id), messages.map((m) => m.id), "in order");
  assert.equal(tl.container.scrollTop, tl.container.scrollHeight, "still at the newest message");
});

test("a person who scrolled up keeps their place when the rest arrives", async () => {
  const { tl, FIRST_PAINT_ROWS } = await timeline();
  tl.render({ messages: page(60), agentName: "A" });
  tl._pinnedToBottom = false;
  tl.container.scrollTop = 100; // 100 px from the top of the first-paint rows
  const fromBottom = tl.container.scrollHeight - tl.container.scrollTop;
  await later();
  assert.equal(tl.container.scrollHeight - tl.container.scrollTop, fromBottom);
  assert.equal(tl.container.kids.length, 60);
  assert.ok(FIRST_PAINT_ROWS < 60);
});

test("streaming into an open conversation and loading older pages draw everything at once", async () => {
  const { tl } = await timeline();
  const messages = page(10);
  tl.render({ messages, agentName: "A" });
  assert.equal(tl.drawnRows, 10, "a short conversation is drawn whole");
  tl.render({ messages: [...page(40, "old"), ...messages], agentName: "A", keepScroll: true });
  assert.equal(tl.container.kids.length, 50, "an older page is drawn whole");
});

test("a new conversation replacing the old one drops the old rows, and a jump to a row not drawn yet draws it", async () => {
  const { tl } = await timeline();
  tl.render({ messages: page(60, "a"), agentName: "A" });
  await later();
  tl.render({ messages: page(60, "b"), agentName: "A" });
  assert.ok(tl.container.kids.every((n) => n.id.startsWith("b")), "no rows of the previous conversation");
  tl.highlightMessage("b3");
  assert.equal(tl.container.kids.length, 60, "the older rows were drawn for the jump");
  assert.ok(tl._nodeById.has("b3"));
});

test("opening a conversation asks for the settings and the newest page together", async () => {
  globalThis.localStorage ||= { getItem: () => null, setItem() {}, removeItem() {} };
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const app = Object.create(OsAgentApp.prototype);
  const asked = [];
  let releaseSettings;
  app.threadId = "t1";
  app.t = (k) => k;
  app.unsent = { open: async () => {}, bringBack() {}, of: () => ({ text: "", files: [] }) };
  app.setWindowTitle = () => {};
  app.log = { error() {}, warn() {}, info() {} };
  app._toDisplayMessages = (m) => m;
  app._rehydrateActiveTurn = async () => {};
  app.rpc = (method) => {
    asked.push(method);
    if (method === "AiAgentRpc.getAgentSettings") return new Promise((r) => { releaseSettings = () => r({ enabled: true, name: "A" }); });
    if (method === "AiAgentRpc.getHistoryPage") return Promise.resolve({ messages: [{ id: "m1" }], hasMore: false });
    return Promise.resolve({});
  };
  const loading = app.loadConversation();
  await later();
  assert.ok(asked.includes("AiAgentRpc.getHistoryPage"), "the page is asked for before the settings answer");
  releaseSettings();
  await loading;
  assert.deepEqual(app.messages, [{ id: "m1" }]);
});

test("the older rows wait for the first frame to be painted, not just for the current task", async () => {
  const { tl, FIRST_PAINT_ROWS } = await timeline();
  const frames = [];
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = (fn) => frames.push(fn);
  globalThis.cancelAnimationFrame = () => {};
  try {
    tl.render({ messages: page(60), agentName: "A" });
    await later();
    assert.equal(tl.drawnRows, FIRST_PAINT_ROWS, "no frame painted yet: only the newest rows");
    frames.splice(0).forEach((fn) => fn());
    await later();
    assert.equal(tl.drawnRows, 60, "after the frame, the rest");
  } finally {
    globalThis.requestAnimationFrame = saved.raf;
    globalThis.cancelAnimationFrame = saved.caf;
  }
});

test("switching conversations reuses the settings and asks for the history before the bars' reads", async () => {
  globalThis.localStorage ||= { setItem() {}, getItem() { return null; } };
  globalThis.requestAnimationFrame ||= (fn) => setTimeout(fn, 0);
  const { OsAgentApp } = await import("../src/client/components/OsAgentApp.js");
  const app = Object.create(OsAgentApp.prototype);
  const asked = [];
  app.threadId = "t1";
  app.threads = [];
  app.agentConfig = { enabled: true, name: "A" };
  app.t = (k) => k;
  app.unsent = { open: async () => {}, bringBack() {}, of: () => ({ text: "", files: [] }) };
  app.setWindowTitle = () => {};
  app.log = { error() {}, warn() {}, info() {} };
  app._toDisplayMessages = (m) => m;
  app._rehydrateActiveTurn = async () => {};
  app._renderAll = () => {};
  app._focusComposer = () => {};
  const bar = (name) => ({ refresh: () => asked.push(name) });
  app.modelBar = bar("modelBar"); app.subAgentsPanel = bar("subAgents"); app.permissionBar = bar("permissions");
  app.rpc = (method) => { asked.push(method); return Promise.resolve(method === "AiAgentRpc.getHistoryPage" ? { messages: [{ id: "m2" }] } : {}); };
  await app.switchThread("t2");
  assert.ok(!asked.includes("AiAgentRpc.getAgentSettings"), `settings not asked again: ${asked.join(", ")}`);
  assert.equal(asked[0], "AiAgentRpc.getHistoryPage", "the history first");
  assert.deepEqual(app.messages, [{ id: "m2" }]);
});

test("chat rows are not content-visibility: auto (it made scrolling lay out each row as it appeared)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/client/components/OsAgentApp.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\.aga-row[^{]*\{[^}]*content-visibility:\s*auto/u);
});
