// AgentSubAgentsPanel -- the conversation's sub-agents (side panel).
//
// A button at the top left of the conversation shows only while the conversation has sub-agents.
// Its badge counts the running ones and turns amber when one waits on an approval or a question.
// It opens a side panel: one row per sub-agent (name, status, what it is doing now, model, time,
// steps) with Message / Stop / Resume / Close, and the approval requests the sub-agents raised
// with Approve / Deny. Clicking a row shows that sub-agent's own conversation (messages, steps and
// results), read-only, in the chat timeline, with older pages loading as you scroll up.
// Wide windows dock the panel beside the conversation; narrow ones slide it in over it.
//
// A sub-agent's approval requests bubble to this, its root conversation; Approve / Deny answer
// them through the approval router (AiAgentRpc.answerApproval), like the desktop notification
// does, and the sub-agent resumes on the server. A request shows where the person is looking: in
// the list, in that sub-agent's own view, and as a notice over the main conversation's message box
// (mountNotice) while the panel does not show it (2026-12-09 store proof: one waited 2.6 min unseen
// in the closed list). The voice card reads `agents` / `approvals` and answers through `answer()`.
// Live updates: agent:subagent-update, agent:approval-request and agent:approval-resolved.

import { AgentMessageTimeline } from "./AgentMessageTimeline.js";
import { approveText, denyText } from "./planApproval.js";

const STATUS_LABELS = {
  starting: "Starting", running: "Running", "waiting-approval": "Needs approval", "waiting-answer": "Has a question",
  idle: "Done", stopped: "Stopped", failed: "Failed", closed: "Closed",
};
const ACTIVE = new Set(["starting", "running", "waiting-approval"]);
const WAITING = new Set(["waiting-approval", "waiting-answer"]);
export const SUBAGENT_ACTIVE = ACTIVE;
const LOOP_PAGE = 40;
const LOOP_REFRESH_MS = 500;

/** Its sentence leaves something out: approving it needs the rest in view. */
const needsDetails = (request) => Boolean(request?.cut || request?.filesChanged || request?.descriptionUnchecked);

/** The badge: how many run, and whether one waits on the user. */
export function subAgentCounts(agents = [], approvals = []) {
  const visible = agents.filter((a) => a.status !== "closed");
  return {
    visible: visible.length,
    running: visible.filter((a) => ACTIVE.has(a.status)).length,
    waiting: approvals.length + visible.filter((a) => WAITING.has(a.status) && !approvals.some((r) => r.subAgentId === a.agentId)).length,
  };
}

/** Waiting first, then running, then finished; newest change first within each. */
export function orderSubAgents(agents = []) {
  const rank = (a) => (WAITING.has(a.status) ? 0 : ACTIVE.has(a.status) ? 1 : 2);
  return agents.filter((a) => a.status !== "closed")
    .sort((a, b) => rank(a) - rank(b) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

/** "42s", "3m", "1h 5m" since an ISO time (or ms). */
export function elapsed(since, now = Date.now()) {
  // ms (a number, or its string from a data attribute) or an ISO time.
  const start = typeof since === "number" || /^\d+$/u.test(String(since)) ? Number(since) : Date.parse(since || "");
  if (!Number.isFinite(start)) return "";
  const s = Math.max(0, Math.round((now - start) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** What it is doing now: its progress note, its question, or its task. */
export function currentActivity(agent) {
  if (agent.openQuestion) return typeof agent.openQuestion === "string" ? agent.openQuestion : agent.openQuestion.text || "";
  if (agent.progress?.text) return `${agent.progress.percent !== null && agent.progress.percent !== undefined ? `${agent.progress.percent}% · ` : ""}${agent.progress.text}`;
  return agent.task || "";
}

function icon(name) {
  const i = document.createElement("i");
  i.className = `bi ${name}`;
  i.setAttribute("aria-hidden", "true");
  return i;
}

export class AgentSubAgentsPanel {
  /** @param {object} host @param {{Timeline?: typeof AgentMessageTimeline}} [options] */
  constructor(host, { Timeline = AgentMessageTimeline } = {}) {
    this.Timeline = Timeline;
    this.host = host; // OsAgentApp instance (rpc, t, threadId, log, notify, _socket, _toDisplayMessages)
    this.button = null;
    this.container = null; // the side panel
    this.agents = [];
    this.approvals = [];
    this._details = new Map(); // approval id -> everything it does, once shown
    this.open = false;
    this.openAgentId = null;
    this._loadSeq = 0;
    this._loop = null; // { agentId, threadId, raw, oldestSeq, hasMore, timeline, seq }
    this._handlers = {};
    this.notice = null; // the main conversation's notice (mountNotice)
  }

  get log() {
    return this.host.log;
  }

  t(text) {
    return this.host.t(text);
  }

  /** @param {HTMLElement} topbar the button's place @param {{sideHost?: HTMLElement}} [options]
   * sideHost: the element the panel docks into (beside the conversation); defaults to topbar's parent. */
  mount(topbar, { sideHost } = {}) {
    this.button = document.createElement("button");
    this.button.type = "button";
    this.button.className = "aga-subagents-btn";
    this.button.hidden = true;
    this.button.setAttribute("aria-expanded", "false");
    this.button.setAttribute("aria-controls", "aga-subagents-panel");
    const badge = document.createElement("span");
    badge.className = "aga-subagents-badge";
    this.button.append(icon("bi-diagram-3"), badge);
    this.button.addEventListener("click", () => this.setOpen(!this.open));
    topbar.insertBefore(this.button, topbar.firstChild || null);

    this.sideHost = sideHost || topbar.parentNode;
    this.scrim = document.createElement("div");
    this.scrim.className = "aga-subagents-scrim";
    this.scrim.addEventListener("click", () => this.setOpen(false));
    this.container = document.createElement("aside");
    this.container.className = "aga-subagents-panel";
    this.container.id = "aga-subagents-panel";
    this.container.hidden = true;
    this.container.setAttribute("aria-label", this.t("Sub-agents"));
    this.container.addEventListener("click", (event) => this._onClick(event));
    this.container.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.target?.closest?.(".aga-subagent-compose")) return;
      event.stopPropagation();
      if (this.openAgentId) this.showAgent(null);
      else { this.setOpen(false); this.button?.focus?.(); }
    });
    this.sideHost.append(this.scrim, this.container);
  }

  /** The notice over the main conversation: its sub-agents' approval requests, answerable there.
   * @param {HTMLElement} dock where it sits (above the main approval card and the message box) */
  mountNotice(dock, { before = null } = {}) {
    this.notice = document.createElement("section");
    this.notice.className = "aga-subagent-notice";
    this.notice.hidden = true;
    this.notice.setAttribute("role", "region");
    this.notice.setAttribute("aria-live", "polite");
    this.notice.setAttribute("aria-label", this.t("Sub-agents waiting for you"));
    this.notice.addEventListener("click", (event) => this._onClick(event));
    if (before && before.parentNode === dock) dock.insertBefore(this.notice, before);
    else dock.append(this.notice);
    this._renderNotice();
  }

  /** Requests the open panel already shows are not repeated in the notice. */
  _renderNotice() {
    if (!this.notice) return;
    const shownInPanel = (request) => this.open && (!this.openAgentId || request.subAgentId === this.openAgentId);
    const waiting = this.approvals.filter((request) => !shownInPanel(request));
    this.notice.hidden = !waiting.length;
    if (!waiting.length) { this.notice.replaceChildren(); return; }
    const list = document.createElement("ul");
    list.className = "aga-subagent-notice-list";
    for (const request of waiting) {
      const row = this._approvalRow(request);
      if (request.subAgentId && this.agents.some((a) => a.agentId === request.subAgentId)) {
        row.dataset.agentId = request.subAgentId;
        row.append(this._iconButton("show", "bi-box-arrow-up-right", "Show sub-agent", this._requester(request)));
      }
      list.appendChild(row);
    }
    this.notice.replaceChildren(list);
  }

  /** Opens or closes the side panel. */
  setOpen(open) {
    const want = Boolean(open) && subAgentCounts(this.agents, this.approvals).visible + this.approvals.length > 0;
    if (want === this.open) return;
    this.open = want;
    if (!want) this._closeLoop();
    this.sideHost?.classList?.toggle("aga-subagents-open", want);
    this.button?.setAttribute("aria-expanded", want ? "true" : "false");
    this.render();
    if (want) this.container?.querySelector?.("button")?.focus?.();
  }

  /** Subscribes to live updates once the app's socket exists. */
  listen(socket) {
    this.destroy();
    this._socket = socket;
    this._handlers = {
      "agent:subagent-update": (summary) => this._apply(summary),
      "agent:approval-request": (request) => {
        if (request?.rootThreadId !== this.host.threadId || this.approvals.some((a) => a.id === request.id)) return;
        this.approvals.push(request);
        this.render();
      },
      "agent:approval-resolved": (request) => {
        if (!request?.rootThreadId) return;
        const before = this.approvals.length;
        this.approvals = this.approvals.filter((a) => a.id !== request.id);
        this._details.delete(request.id);
        if (before !== this.approvals.length) this.render();
      },
    };
    for (const [event, handler] of Object.entries(this._handlers)) socket?.on?.(event, handler);
  }

  destroy() {
    for (const [event, handler] of Object.entries(this._handlers)) this._socket?.off?.(event, handler);
    this._handlers = {};
    clearTimeout(this._loopTimer);
    clearInterval(this._tick);
    this._tick = null;
  }

  _apply(summary) {
    if (summary?.rootThreadId !== this.host.threadId) return;
    const index = this.agents.findIndex((a) => a.agentId === summary.agentId);
    if (index >= 0) this.agents[index] = summary;
    else this.agents.push(summary);
    if (this._loop?.agentId === summary.agentId) this._scheduleLoopRefresh();
    this.render();
  }

  /** Reloads for the current thread (thread switch, new thread, reconnect). */
  async refresh() {
    if (!this.button) return;
    const seq = ++this._loadSeq;
    const threadId = this.host.threadId;
    if (this._threadId !== threadId) {
      this._threadId = threadId;
      this.agents = [];
      this.approvals = [];
      this.openAgentId = null;
      this._closeLoop();
    }
    try {
      const [{ agents = [] } = {}, approvals = []] = await Promise.all([
        this.host.rpc("AiAgentRpc.listSubAgents", { threadId, includeClosed: false }),
        this.host.rpc("AiAgentRpc.listApprovalRequests", { status: "pending" }),
      ]);
      if (seq !== this._loadSeq) return;
      this.agents = agents;
      this.approvals = (Array.isArray(approvals) ? approvals : approvals?.requests || []).filter((r) => r.rootThreadId === threadId);
    } catch (error) {
      if (seq !== this._loadSeq) return;
      // What is shown stays: an emptied panel would take a waiting request away from the person.
      this.log?.warn?.("Could not load sub-agents", { error: error?.message });
    }
    this.render();
  }

  render() {
    // The voice card shows these requests too.
    this.host.voiceCard?.update?.();
    if (!this.button) return;
    try { this._renderPanel(); } finally { this._renderNotice(); }
  }

  _renderPanel() {
    const counts = subAgentCounts(this.agents, this.approvals);
    const any = counts.visible + this.approvals.length > 0;
    this.button.hidden = !any;
    const badge = this.button.querySelector(".aga-subagents-badge");
    badge.textContent = counts.running ? String(counts.running) : "";
    badge.hidden = !counts.running && !counts.waiting;
    this.button.classList.toggle("aga-subagents-waiting", counts.waiting > 0);
    this.button.classList.toggle("aga-subagents-active", counts.running > 0);
    const label = `${this.t("Sub-agents")}: ${counts.running} ${this.t("running")}${counts.waiting ? `, ${counts.waiting} ${this.t("waiting for you")}` : ""}`;
    this.button.title = label;
    this.button.setAttribute("aria-label", label);
    if (!any && this.open) { this.setOpen(false); return; }
    if (this.openAgentId && !this.agents.some((a) => a.agentId === this.openAgentId && a.status !== "closed")) {
      this.openAgentId = null;
      this._closeLoop();
    }
    this.container.hidden = !this.open;
    this._syncTick();
    if (!this.open) { this.container.replaceChildren(); return; }
    if (this.openAgentId) this._renderDetail();
    else this._renderList(counts);
  }

  /** Elapsed times stay current while the panel is open and something runs. */
  _syncTick() {
    const want = this.open && this.agents.some((a) => ACTIVE.has(a.status));
    if (want && !this._tick) this._tick = setInterval(() => this._updateTimes(), 1000);
    else if (!want && this._tick) { clearInterval(this._tick); this._tick = null; }
  }

  _updateTimes() {
    for (const el of this.container?.querySelectorAll?.("[data-since]") || []) el.textContent = elapsed(el.dataset.since);
  }

  _header(titleText, { back = false } = {}) {
    const header = document.createElement("header");
    header.className = "aga-subagents-header";
    if (back) header.append(this._iconButton("back", "bi-arrow-left", "Back to sub-agents"));
    const title = document.createElement("h2");
    title.className = "aga-subagents-title";
    title.textContent = titleText;
    header.append(title, this._iconButton("hide", "bi-x-lg", "Hide sub-agents"));
    return header;
  }

  _renderList(counts) {
    const header = this._header(this.t("Sub-agents"));
    const summary = document.createElement("p");
    summary.className = "aga-subagents-summary";
    summary.textContent = `${counts.running} ${this.t("running")} · ${counts.visible} ${this.t("in this conversation")}`;
    const list = document.createElement("ul");
    list.className = "aga-subagents-list";
    for (const request of this.approvals) list.appendChild(this._approvalRow(request));
    for (const agent of orderSubAgents(this.agents)) list.appendChild(this._row(agent));
    this.container.replaceChildren(header, summary, list);
  }

  _iconButton(action, iconName, label, agentName = "") {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.action = action;
    b.title = this.t(label);
    b.setAttribute("aria-label", agentName ? `${this.t(label)}: ${agentName}` : this.t(label));
    b.append(icon(iconName));
    return b;
  }

  _actions(agent) {
    const actions = document.createElement("div");
    actions.className = "aga-subagent-actions";
    // Write to it from its row; a running one gets it at its next step.
    actions.append(this._iconButton("compose", "bi-chat-dots", "Message", agent.name));
    if (ACTIVE.has(agent.status)) actions.append(this._iconButton("stop", "bi-stop-circle", "Stop", agent.name));
    else actions.append(this._iconButton("resume", "bi-play-circle", "Resume", agent.name));
    actions.append(this._iconButton("close", "bi-x-circle", "Close", agent.name));
    return actions;
  }

  _status(agent) {
    const status = document.createElement("span");
    status.className = "aga-subagent-status";
    status.textContent = this.t(STATUS_LABELS[agent.status] || agent.status);
    return status;
  }

  _meta(agent) {
    const meta = document.createElement("div");
    meta.className = "aga-subagent-meta";
    const model = document.createElement("span");
    model.textContent = agent.model || this.t("conversation model");
    // Running: time so far, kept current; finished: how long it took.
    const time = document.createElement("span");
    if (ACTIVE.has(agent.status)) {
      time.dataset.since = agent.createdAt || "";
      time.textContent = elapsed(agent.createdAt);
    } else {
      const end = typeof agent.updatedAt === "number" ? agent.updatedAt : Date.parse(agent.updatedAt || "");
      time.textContent = elapsed(agent.createdAt, Number.isFinite(end) ? end : Date.now());
    }
    meta.append(model, time);
    if (agent.lastEventSeq) {
      const steps = document.createElement("span");
      steps.textContent = `${agent.lastEventSeq} ${this.t("updates")}`;
      meta.append(steps);
    }
    return meta;
  }

  _row(agent) {
    const li = document.createElement("li");
    li.className = "aga-subagent";
    li.dataset.agentId = agent.agentId;
    li.dataset.status = agent.status;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "aga-subagent-open";
    open.dataset.action = "show";
    open.setAttribute("aria-label", `${this.t("Show its conversation")}: ${agent.name}`);
    const top = document.createElement("span");
    top.className = "aga-subagent-top";
    const name = document.createElement("span");
    name.className = "aga-subagent-name";
    name.textContent = agent.depth > 1 ? `↳ ${agent.name}` : agent.name;
    name.setAttribute("data-i18n-skip", "");
    top.append(name, this._status(agent));
    const doing = document.createElement("span");
    doing.className = "aga-subagent-progress";
    doing.textContent = currentActivity(agent);
    doing.title = agent.task || "";
    open.append(top, doing, this._meta(agent));
    li.append(open, this._actions(agent));
    return li;
  }

  /** The name of the sub-agent that asked. */
  _requester(request) {
    return this.agents.find((a) => a.agentId === request.subAgentId)?.name || (Array.isArray(request.subAgentPath) ? request.subAgentPath.at(-1) : "") || "";
  }

  _approvalRow(request) {
    const li = document.createElement("li");
    li.className = "aga-subagent-approval";
    li.setAttribute("data-human-only", ""); // a sub-agent's approval is the person's to give
    li.dataset.approvalId = request.id;
    const text = document.createElement("span");
    text.className = "aga-subagent-approval-text";
    const words = document.createElement("span");
    const who = this._requester(request);
    words.setAttribute("data-i18n-skip", ""); // what is approved is never reworded
    words.textContent = `${who ? `${who}: ` : ""}${request.description || request.toolName}`;
    text.append(icon("bi-shield-lock-fill"), words);
    // Not everything is in the sentence: Approve first shows the rest, then answers.
    const details = this._details.get(request.id);
    if (details !== undefined) {
      li.classList.add("is-open");
      const all = document.createElement("pre");
      all.className = "aga-approval-code aga-subagent-approval-all";
      all.tabIndex = 0;
      all.setAttribute("dir", "auto");
      all.textContent = details;
      text.append(all);
    }
    const approve = document.createElement("button");
    approve.type = "button";
    approve.dataset.answer = "approve";
    approve.textContent = this.t(needsDetails(request) && details === undefined ? "Show everything" : approveText(request));
    const deny = document.createElement("button");
    deny.type = "button";
    deny.dataset.answer = "deny";
    deny.textContent = this.t(denyText(request));
    li.append(text, approve, deny);
    return li;
  }

  // --- one sub-agent's conversation ------------------------------------------------------

  /** Shows a sub-agent's conversation in the panel (null: back to the list). */
  showAgent(agentId) {
    this.openAgentId = agentId || null;
    if (!agentId) this._closeLoop();
    if (agentId && !this.open) this.setOpen(true);
    else this.render();
    if (!agentId) this.container?.querySelector?.(`.aga-subagent[data-agent-id] .aga-subagent-open`)?.focus?.();
  }

  _renderDetail() {
    const agent = this.agents.find((a) => a.agentId === this.openAgentId);
    if (this._loop?.agentId === agent.agentId && this._detailEl?.parentNode === this.container) {
      this._fillDetailHead(agent);
      return;
    }
    const header = this._header(agent.name, { back: true });
    const head = document.createElement("div");
    head.className = "aga-subagent-detail";
    head.dataset.agentId = agent.agentId;
    this._detailHead = head;
    this._fillDetailHead(agent);
    const body = document.createElement("div");
    body.className = "aga-subagent-loop";
    this._detailEl = body;
    this.container.replaceChildren(header, head, body);
    this._openLoop(agent, body);
  }

  _fillDetailHead(agent) {
    const head = this._detailHead;
    head.dataset.status = agent.status;
    const title = this.container.querySelector(".aga-subagents-title");
    if (title) { title.textContent = agent.name; title.dataset.i18nSkip = ""; }
    const row = document.createElement("div");
    row.className = "aga-subagent-top";
    row.append(this._status(agent), this._meta(agent));
    const task = document.createElement("p");
    task.className = "aga-subagent-task";
    task.textContent = agent.task || "";
    task.setAttribute("data-i18n-skip", "");
    const children = [row, task];
    const doing = currentActivity(agent);
    if (doing && doing !== agent.task) {
      const now = document.createElement("p");
      now.className = "aga-subagent-progress";
      now.textContent = doing;
      children.push(now);
    }
    // Its approval requests, answerable here: the person is looking at this sub-agent.
    const mine = this.approvals.filter((request) => request.subAgentId === agent.agentId);
    if (mine.length) {
      const list = document.createElement("ul");
      list.className = "aga-subagent-detail-approvals";
      for (const request of mine) list.appendChild(this._approvalRow(request));
      children.push(list);
    }
    const compose = head.querySelector(".aga-subagent-compose");
    head.replaceChildren(...children, this._actions(agent), ...(compose ? [compose] : []));
  }

  _openLoop(agent, body) {
    this._closeLoop();
    const timeline = new this.Timeline(this.host, { onNeedOlder: () => this._loadOlderLoop() });
    timeline.mount(body);
    timeline.container.setAttribute?.("aria-label", `${this.t("Sub-agent conversation")}: ${agent.name}`);
    this._loop = { agentId: agent.agentId, threadId: agent.childThreadId, raw: [], oldestSeq: null, hasMore: false, timeline, seq: 0 };
    this._loadLoop();
  }

  _closeLoop() {
    clearTimeout(this._loopTimer);
    this._loopTimer = null;
    this._loop?.timeline?.destroy?.();
    this._loop = null;
    this._detailEl = null;
  }

  _scheduleLoopRefresh() {
    if (this._loopTimer) return;
    this._loopTimer = setTimeout(() => { this._loopTimer = null; this._loadLoop(); }, LOOP_REFRESH_MS);
  }

  /** The newest page, keeping older pages already loaded. */
  async _loadLoop() {
    const loop = this._loop;
    if (!loop?.threadId) return;
    const seq = ++loop.seq;
    try {
      const page = (await this.host.rpc("AiAgentRpc.getHistoryPage", { threadId: loop.threadId, limit: LOOP_PAGE })) || {};
      if (loop !== this._loop || seq !== loop.seq) return;
      const fresh = page.messages || [];
      const first = page.oldestSeq ?? null;
      const kept = first == null ? [] : loop.raw.filter((m) => m.seq != null && m.seq < first);
      loop.raw = [...kept, ...fresh];
      if (!kept.length) { loop.oldestSeq = first; loop.hasMore = Boolean(page.hasMore); }
      this._drawLoop();
    } catch (error) {
      this.log?.warn?.("Could not load the sub-agent's conversation", { error: error?.message });
    }
  }

  async _loadOlderLoop() {
    const loop = this._loop;
    if (!loop?.hasMore || loop.loadingOlder || loop.oldestSeq == null) return false;
    loop.loadingOlder = true;
    try {
      const page = (await this.host.rpc("AiAgentRpc.getHistoryPage", { threadId: loop.threadId, beforeSeq: loop.oldestSeq, limit: LOOP_PAGE })) || {};
      if (loop !== this._loop || !(page.messages || []).length) return false;
      loop.oldestSeq = page.oldestSeq ?? loop.oldestSeq;
      loop.hasMore = Boolean(page.hasMore);
      loop.raw = [...page.messages, ...loop.raw];
      const scroller = loop.timeline.container;
      const fromBottom = scroller.scrollHeight - scroller.scrollTop;
      this._drawLoop({ keepScroll: true });
      scroller.scrollTop = scroller.scrollHeight - fromBottom;
      return true;
    } catch (error) {
      this.log?.warn?.("Could not load older sub-agent messages", { error: error?.message });
      return false;
    } finally {
      loop.loadingOlder = false;
    }
  }

  /** Read-only: no approve/deny or regenerate in the timeline (its approvals are answered in the
   * head above it, the list and the main notice). */
  _drawLoop({ keepScroll = false } = {}) {
    const loop = this._loop;
    const shown = (this.host._toDisplayMessages?.(loop.raw) || loop.raw)
      .map((m, i) => ({ ...m, id: m.seq != null ? `sa-${loop.threadId}-${m.seq}` : `sa-${loop.threadId}-i${i}`, readOnly: true }))
      .filter((m) => m.role !== "approval");
    const agent = this.agents.find((a) => a.agentId === loop.agentId);
    loop.timeline.render({ messages: shown, agentName: agent?.name || this.t("Sub-agent"), historyHasMore: loop.hasMore, keepScroll });
  }

  // --- actions ----------------------------------------------------------------------------

  /** Answers one of its approval requests (its row, or the voice card on a call). False when
   * the system password dialog was cancelled. */
  async answer(approvalId, approved) {
    // A sub-agent's command as administrator takes the system password dialog.
    const request = this.approvals.find((a) => a.id === approvalId);
    const whole = needsDetails(request);
    if (approved && whole && !this._details.has(approvalId)) {
      const { details = "" } = (await this.host.rpc("AiAgentRpc.approvalDetails", { approvalId })) || {};
      this._details.set(approvalId, String(details));
      this.render();
      return false;
    }
    let context;
    if (approved && request?.elevation) {
      const need = typeof request.elevation === "object" ? request.elevation : { appId: "org.appmage.Agent", scopes: [request.elevation] };
      const elevationToken = await this.host.requestElevationForApp({ id: need.appId, name: this.t("Assistant") }, need.scopes, { reason: request.description, approvalId });
      if (!elevationToken) return false;
      context = { elevationToken };
    }
    await this.host.rpc("AiAgentRpc.answerApproval", { approvalId, approved, ...(approved && whole ? { shownWhole: true } : {}) }, context);
    this.approvals = this.approvals.filter((a) => a.id !== approvalId);
    this.render();
    return true;
  }

  async _onClick(event) {
    const button = event.target?.closest?.("button");
    if (!button || button.disabled || !(this.container?.contains?.(button) || this.notice?.contains?.(button))) return;
    const action = button.dataset.action;
    if (action === "hide") { this.setOpen(false); this.button?.focus?.(); return; }
    if (action === "back") { this.showAgent(null); return; }
    const row = button.closest("[data-agent-id], [data-approval-id]");
    if (action === "show") { this.showAgent(row.dataset.agentId); return; }
    if (action === "compose") { this._openComposer(row); return; }
    button.disabled = true;
    try {
      if (button.dataset.answer) {
        if (!(await this.answer(row.dataset.approvalId, button.dataset.answer === "approve"))) button.disabled = false;
      } else if (action) {
        const { agent } = await this.host.rpc("AiAgentRpc.controlSubAgent", { agentId: row.dataset.agentId, action });
        if (agent) this._apply(agent);
      }
    } catch (error) {
      this.log?.warn?.("Sub-agent action failed", { error: error?.message });
      this.host.notify?.(this.t("That didn't work."));
      button.disabled = false;
    }
  }

  /** An inline one-line box under the row; Enter sends, Escape closes. */
  _openComposer(row) {
    const existing = row.querySelector(".aga-subagent-compose");
    if (existing) { existing.querySelector("input").focus(); return; }
    const t = (text) => this.t(text);
    const form = document.createElement("form");
    form.className = "aga-subagent-compose";
    const input = document.createElement("input");
    input.type = "text";
    input.maxLength = 4000;
    input.placeholder = t("Message this sub-agent");
    input.setAttribute("aria-label", t("Message this sub-agent"));
    const send = document.createElement("button");
    send.type = "submit";
    send.title = t("Send");
    send.setAttribute("aria-label", t("Send"));
    send.append(icon("bi-send"));
    form.append(input, send);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); form.remove(); }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = input.disabled = true;
      try {
        const result = await this.host.rpc("AiAgentRpc.controlSubAgent", { agentId: row.dataset.agentId, action: "message", text });
        form.remove();
        if (result?.agent) this._apply(result.agent);
        this.host.notify?.(t(result?.delivered === "next-step" ? "Sent; it applies at its next step." : "Sent."));
      } catch (error) {
        this.log?.warn?.("Sub-agent message failed", { error: error?.message });
        this.host.notify?.(t("That didn't work."));
        send.disabled = input.disabled = false;
      }
    });
    row.append(form);
    input.focus();
  }
}
