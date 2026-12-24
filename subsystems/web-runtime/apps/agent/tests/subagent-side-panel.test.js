// The conversation's sub-agents live in a side panel. A top-left button shows only while
// there are sub-agents, its badge counts the running ones and turns amber when one waits on the
// user; the panel lists each one with its actions; a click shows that sub-agent's own
// conversation, read-only.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

// --- a small DOM, enough for the panel ------------------------------------------------------
function matches(el, sel) {
  return sel.split(",").some((part) => {
    const chain = part.trim().split(/\s+/);
    if (!one(el, chain[chain.length - 1])) return false;
    let at = el.parentNode;
    for (let i = chain.length - 2; i >= 0; i -= 1) {
      while (at && !one(at, chain[i])) at = at.parentNode;
      if (!at) return false;
      at = at.parentNode;
    }
    return true;
  });
}
function one(el, simple) {
  if (!el?.tagName) return false;
  const re = /([a-z]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/gi;
  let m;
  while ((m = re.exec(simple))) {
    if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
    if (m[2] && !el.classList.contains(m[2])) return false;
    if (m[3]) {
      const v = el.getAttribute(m[3]);
      if (v == null || (m[4] !== undefined && v !== m[4])) return false;
    }
  }
  return true;
}
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null; this.attrs = {}; this.dataset = {};
    this.style = {}; this._text = ""; this.hidden = false; this.listeners = {};
    const self = this;
    this.classList = {
      set: new Set(),
      add(...c) { c.forEach((x) => this.set.add(x)); },
      remove(...c) { c.forEach((x) => this.set.delete(x)); },
      contains(c) { return this.set.has(c); },
      toggle(c, on) { const want = on === undefined ? !this.set.has(c) : Boolean(on); if (want) this.set.add(c); else this.set.delete(c); return want; },
    };
    Object.defineProperty(this, "className", { get: () => [...self.classList.set].join(" "), set: (v) => { self.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); } });
  }
  getAttribute(n) {
    if (n === "class") return this.className;
    if (n.startsWith("data-")) { const k = n.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()); return this.dataset[k] ?? null; }
    if (n === "id") return this.id ?? null;
    return this.attrs[n] ?? null;
  }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.children = []; this._text = String(v); }
  set innerHTML(v) { this.children = []; this._text = ""; this._html = v; }
  _adopt(c) { c.parentNode?.children && c.remove(); c.parentNode = this; return c; }
  append(...cs) { for (const c of cs) this.children.push(this._adopt(c)); }
  appendChild(c) { this.append(c); return c; }
  insertBefore(c, ref) { this._adopt(c); const i = ref ? this.children.indexOf(ref) : -1; this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; }
  replaceChildren(...cs) { for (const c of this.children) c.parentNode = null; this.children = []; this._text = ""; this.append(...cs); }
  remove() { const p = this.parentNode; if (p) { p.children = p.children.filter((c) => c !== this); this.parentNode = null; } }
  contains(n) { for (let at = n; at; at = at.parentNode) if (at === this) return true; return false; }
  closest(sel) { for (let at = this; at?.tagName; at = at.parentNode) if (matches(at, sel)) return at; return null; }
  querySelectorAll(sel) { const out = []; const walk = (n) => { for (const c of n.children) { if (matches(c, sel)) out.push(c); walk(c); } }; walk(this); return out; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  focus() {}
  click() { for (let at = this; at; at = at.parentNode) for (const fn of at.listeners.click || []) fn({ target: this, preventDefault() {}, stopPropagation() {} }); }
}
// Other test files in this process bring their own document; this one swaps its own in per test.
const realDocument = globalThis.document;
beforeEach(() => { globalThis.document = { createElement: (t) => new El(t), head: new El("head"), querySelector: () => null }; });
afterEach(() => { globalThis.document = realDocument; });

const { AgentSubAgentsPanel, subAgentCounts, orderSubAgents, elapsed } = await import("../src/client/components/AgentSubAgentsPanel.js");
const rendered = [];
// The real timeline (marked, highlight.js, its own rows) is covered by its own tests.
class FakeTimeline {
  constructor(host, callbacks = {}) { this.host = host; this.callbacks = callbacks; }
  mount(parent) { this.container = new El("div"); parent.append(this.container); }
  render(state) { rendered.push({ timeline: this, state }); }
  destroy() { this.container?.remove(); }
}

const agent = (id, status, extra = {}) => ({ agentId: id, name: `Agent ${id}`, status, rootThreadId: "t1", childThreadId: `child-${id}`, task: `task ${id}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra });

function setup() {
  const calls = [];
  const host = {
    threadId: "t1", t: (s) => s, log: { warn() {} }, notify() {},
    _toDisplayMessages: (raw) => raw.map((m) => ({ ...m, id: Math.random() })),
    rpc: async (method, params) => {
      calls.push([method, params]);
      if (method === "AiAgentRpc.listSubAgents") return { agents: [] };
      if (method === "AiAgentRpc.listApprovalRequests") return [];
      if (method === "AiAgentRpc.getHistoryPage") return { messages: [
        { seq: 1, role: "user", content: "do the task" },
        { seq: 2, role: "approval", toolName: "delete_file" },
        { seq: 3, role: "assistant", content: "done", toolActivity: [{ toolName: "files" }] },
      ], oldestSeq: 1, hasMore: false };
      return {};
    },
  };
  const appHost = new El("div");
  const main = new El("div");
  const topbar = new El("div");
  appHost.append(main); main.append(topbar);
  const panel = new AgentSubAgentsPanel(host, { Timeline: FakeTimeline });
  panel.mount(topbar, { sideHost: appHost });
  return { panel, host, calls, appHost, topbar };
}

test("the top-left button shows only with sub-agents and badges running and waiting ones", () => {
  const { panel, topbar } = setup();
  const button = topbar.querySelector(".aga-subagents-btn");
  assert.ok(button, "a sub-agents button sits in the top bar");
  assert.equal(topbar.firstChild, button, "it is the first thing at the top left");
  assert.equal(button.hidden, true, "hidden while the conversation has no sub-agents");

  panel._apply(agent("a", "running"));
  panel._apply(agent("b", "running"));
  panel._apply(agent("c", "idle"));
  const badge = button.querySelector(".aga-subagents-badge");
  assert.equal(button.hidden, false);
  assert.equal(badge.textContent, "2", "the badge counts the running ones");
  assert.equal(button.classList.contains("aga-subagents-waiting"), false);

  panel.approvals.push({ id: "r1", rootThreadId: "t1", subAgentId: "a", description: "Delete a file" });
  panel.render();
  assert.equal(button.classList.contains("aga-subagents-waiting"), true, "one waiting on an approval marks the badge");
  assert.match(button.getAttribute("aria-label"), /2 running, 1 waiting/);

  panel._apply(agent("z", "running", { rootThreadId: "other" }));
  assert.equal(badge.textContent, "2", "another conversation's sub-agents are not counted");
});

test("the button opens a side panel beside the conversation with each sub-agent and its actions", () => {
  const { panel, topbar, appHost } = setup();
  panel._apply(agent("done1", "idle"));
  panel._apply(agent("run1", "running", { progress: { text: "Reading files", percent: 40 }, model: "gemini-4-hydrogen" }));
  panel._apply(agent("ask1", "waiting-answer", { openQuestion: "Which folder?" }));
  const button = topbar.querySelector(".aga-subagents-btn");
  const side = appHost.querySelector(".aga-subagents-panel");
  assert.ok(side, "the panel docks in the app host, not in the top bar");
  assert.equal(topbar.querySelector(".aga-subagents-panel"), null);
  assert.equal(side.hidden, true, "closed until asked for");

  button.click();
  assert.equal(side.hidden, false);
  assert.equal(appHost.classList.contains("aga-subagents-open"), true);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  const rows = side.querySelectorAll(".aga-subagent");
  assert.deepEqual(rows.map((r) => r.dataset.agentId), ["ask1", "run1", "done1"], "waiting, then running, then finished");
  const running = rows[1];
  assert.match(running.querySelector(".aga-subagent-progress").textContent, /40% · Reading files/);
  assert.match(running.querySelector(".aga-subagent-meta").textContent, /gemini-4-hydrogen/);
  assert.ok(running.querySelector('button[data-action="stop"]'));
  assert.ok(running.querySelector('button[data-action="compose"]'));
  assert.ok(rows[2].querySelector('button[data-action="resume"]'), "a finished one can be resumed");
  assert.equal(rows[0].querySelector(".aga-subagent-progress").textContent, "Which folder?", "a question shows as what it is doing");

  side.querySelector('button[data-action="hide"]').click();
  assert.equal(side.hidden, true);
  assert.equal(appHost.classList.contains("aga-subagents-open"), false);
  panel.destroy();
});

test("clicking a sub-agent shows its own conversation, read-only, and Back returns to the list", async () => {
  const { panel, topbar, appHost, calls } = setup();
  panel._apply(agent("a", "running"));
  topbar.querySelector(".aga-subagents-btn").click();
  const side = appHost.querySelector(".aga-subagents-panel");
  rendered.length = 0;
  side.querySelector('.aga-subagent[data-agent-id="a"] .aga-subagent-open').click();
  await new Promise((r) => setTimeout(r, 0));
  const history = calls.find(([m]) => m === "AiAgentRpc.getHistoryPage");
  assert.deepEqual(history?.[1], { threadId: "child-a", limit: 40 }, "its child thread is read");
  const last = rendered.at(-1);
  assert.ok(last, "the conversation is drawn in a timeline");
  assert.deepEqual(last.state.messages.map((m) => m.role), ["user", "assistant"], "approval cards are not drawn (answered from the list)");
  assert.equal(last.timeline.callbacks.onRegenerate, undefined, "no regenerate, approve or speak in the read-only view");
  assert.equal(last.timeline.callbacks.onApprove, undefined);
  assert.equal(side.querySelector(".aga-subagents-title").textContent, "Agent a");
  assert.ok(side.querySelector('.aga-subagent-detail button[data-action="stop"]'), "its actions stay at hand");

  // A live update for it refreshes its conversation, keeping the view.
  const before = calls.filter(([m]) => m === "AiAgentRpc.getHistoryPage").length;
  panel._apply(agent("a", "idle"));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(calls.filter(([m]) => m === "AiAgentRpc.getHistoryPage").length, before + 1);
  assert.equal(side.querySelector(".aga-subagent-detail").dataset.status, "idle");

  side.querySelector('button[data-action="back"]').click();
  assert.ok(side.querySelector(".aga-subagents-list"), "back to the list");
  panel.destroy();
});

test("a sub-agent's own view carries its approval requests with Approve and Deny", async () => {
  const { panel, topbar, appHost } = setup();
  panel._apply(agent("a", "waiting-approval"));
  panel.approvals.push({ id: "r9", rootThreadId: "t1", subAgentId: "a", description: "Run a command of Habit Tracker" });
  topbar.querySelector(".aga-subagents-btn").click();
  const side = appHost.querySelector(".aga-subagents-panel");
  side.querySelector('.aga-subagent[data-agent-id="a"] .aga-subagent-open').click();
  await new Promise((r) => setTimeout(r, 0));
  const row = side.querySelector('.aga-subagent-detail .aga-subagent-approval[data-approval-id="r9"]');
  assert.ok(row, "the request is in its detail view, not only in the list");
  assert.ok(row.querySelector('button[data-answer="approve"]') && row.querySelector('button[data-answer="deny"]'));
  panel.destroy();
});

// 2026-12-09 store proof: a sub-agent's approval showed only in the panel's list, so with the panel
// closed (or on that sub-agent's own view) it waited 2.6 min unseen.
test("a sub-agent's approval shows in its own view and as a notice over the main conversation", async () => {
  const { panel, topbar, appHost, calls } = setup();
  const dock = new El("div");
  const mainCard = new El("div");
  dock.append(mainCard);
  panel.mountNotice(dock, { before: mainCard });
  const notice = dock.querySelector(".aga-subagent-notice");
  assert.ok(notice, "a notice sits in the main conversation's dock");
  assert.equal(dock.children[0], notice, "above the main approval card");
  assert.equal(notice.hidden, true, "hidden while nothing waits");

  panel._apply(agent("a", "waiting-approval"));
  panel._handlers = {};
  const socket = { handlers: {}, on(e, fn) { this.handlers[e] = fn; }, off() {} };
  panel.listen(socket);
  socket.handlers["agent:approval-request"]({ id: "r1", rootThreadId: "t1", subAgentId: "a", description: "Run a command of Habit Tracker" });
  assert.equal(notice.hidden, false, "the panel is closed: the notice shows the request");
  const row = notice.querySelector('.aga-subagent-approval[data-approval-id="r1"]');
  assert.match(row.textContent, /Agent a: Run a command of Habit Tracker/);
  assert.equal(row.attrs["data-human-only"], "", "the person's own decision");

  // Show opens that sub-agent's own view, which carries the request with Approve / Deny.
  row.querySelector('button[data-action="show"]').click();
  await new Promise((r) => setTimeout(r, 0));
  const side = appHost.querySelector(".aga-subagents-panel");
  assert.equal(side.hidden, false);
  const inDetail = side.querySelector('.aga-subagent-detail .aga-subagent-approval[data-approval-id="r1"]');
  assert.ok(inDetail, "the request is in the sub-agent's detail view");
  assert.equal(notice.hidden, true, "not repeated in the notice while its view shows it");

  // Another sub-agent's request: not in this one's view, so the notice shows it.
  panel._apply(agent("b", "waiting-approval"));
  socket.handlers["agent:approval-request"]({ id: "r2", rootThreadId: "t1", subAgentId: "b", description: "Delete a file" });
  assert.equal(side.querySelector('.aga-subagent-detail .aga-subagent-approval[data-approval-id="r2"]'), null);
  assert.ok(notice.querySelector('[data-approval-id="r2"]'));

  // Approve from the detail view answers through the approval router.
  side.querySelector('.aga-subagent-detail [data-approval-id="r1"] button[data-answer="approve"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.find(([m]) => m === "AiAgentRpc.answerApproval")?.[1], { approvalId: "r1", approved: true });
  assert.equal(side.querySelector('[data-approval-id="r1"]'), null);

  // Deny from the notice.
  notice.querySelector('[data-approval-id="r2"] button[data-answer="deny"]').click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.filter(([m]) => m === "AiAgentRpc.answerApproval").at(-1)[1], { approvalId: "r2", approved: false });
  assert.equal(notice.hidden, true);
  assert.ok(topbar);
  panel.destroy();
});

test("counts and order helpers", () => {
  const agents = [agent("1", "idle"), agent("2", "running"), agent("3", "waiting-approval"), agent("4", "closed")];
  assert.deepEqual(subAgentCounts(agents, []), { visible: 3, running: 2, waiting: 1 });
  assert.deepEqual(subAgentCounts(agents, [{ subAgentId: "3" }]), { visible: 3, running: 2, waiting: 1 }, "its approval is not counted twice");
  assert.deepEqual(orderSubAgents(agents).map((a) => a.agentId), ["3", "2", "1"]);
});

test("elapsed reads ms, ms strings from a data attribute, and ISO times", () => {
  const now = 1_000_000_000_000;
  assert.equal(elapsed(now - 42_000, now), "42s");
  assert.equal(elapsed(String(now - 180_000), now), "3m");
  assert.equal(elapsed(new Date(now - 3_900_000).toISOString(), now), "1h 5m");
  assert.equal(elapsed("", now), "");
});

test("a request whose sentence leaves something out shows everything before it can be approved", async () => {
  const { panel, topbar, appHost } = setup();
  const calls = [];
  panel.host.rpc = async (method, params) => { calls.push([method, params]); return method === "AiAgentRpc.approvalDetails" ? { details: "echo one\nrm -r ~/old" } : {}; };
  panel._apply(agent("a", "waiting-approval"));
  panel.approvals.push({ id: "r1", rootThreadId: "t1", subAgentId: "a", description: "Run shell command: echo…", cut: true });
  topbar.querySelector(".aga-subagents-btn").click();
  const approve = () => appHost.querySelector('.aga-subagents-panel .aga-subagent-approval[data-approval-id="r1"]').querySelector('button[data-answer="approve"]');
  assert.equal(approve().textContent, "Show everything");
  assert.equal(await panel.answer("r1", true), false, "nothing is approved yet");
  assert.deepEqual(calls, [["AiAgentRpc.approvalDetails", { approvalId: "r1" }]]);
  assert.match(appHost.querySelector('.aga-subagents-panel .aga-subagent-approval[data-approval-id="r1"]').textContent, /rm -r ~\/old/u);
  assert.notEqual(approve().textContent, "Show everything");
  assert.equal(await panel.answer("r1", true), true);
  assert.deepEqual(calls.at(-1), ["AiAgentRpc.answerApproval", { approvalId: "r1", approved: true, shownWhole: true }]);
  panel.destroy();
});
