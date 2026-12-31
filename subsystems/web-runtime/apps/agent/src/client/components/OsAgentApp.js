// The AI Agent app: a normal windowed AppMageOS application (org.appmage.Agent),
// registered the same way as every other app via OsAppShellBase + a
// DesktopAppRegistryService entry + agent-layout.js. This is the ONLY place chat UI
// (message list, input box) lives -- the quick-settings trigger applet
// (AgentTriggerController.js) contains none, it only opens/focuses this window.
//
// One configured assistant, with dynamic conversation threads in the sidebar.
// Shared AI services, tools, approvals and native voice remain OS infrastructure.
//
// UI/structure follows the same decomposition pattern as OsChatApp.js/OsMailApp.js:
// this shell owns RPC + state and mounts focused sub-components (AgentMessageTimeline,
// AgentComposer) that only know render(state)/mount(parentEl), rather than cramming
// rendering into one file.
import { approvalWords } from "./privateReadWords.js";
import { NORMAL_SIZE, VOICE_THREAD_ID } from "./voiceCard.js";
import { approveText, CHECKED_WHEN_RUN, denyText, FILES_CHANGED, plainPlan, shortHomePaths, UNCHECKED_DESCRIPTION } from "./planApproval.js";
import { AssistantVoiceSession, voiceUnavailableMessage, voiceUnavailableAction, sayVoiceNotice, readinessActionTarget, READINESS_ACTION_LABELS } from "./voiceSession.js";

// Conversations loaded per request (the sidebar draws 80 at a time of those).
const THREAD_PAGE = 200;
import { OsAppShellBase, command, state, escapeHtml } from "@appmage/app-sdk";
import { AgentMessageTimeline, passwordApproval, passwordApprovalHint } from "./AgentMessageTimeline.js";
import { AgentComposer } from "./AgentComposer.js";
import { AgentDrafts } from "./AgentDrafts.js";
import { atWork, holdConversationViews } from "./ConversationViews.js";
import { AgentRunningStep } from "./AgentRunningStep.js";
import { AgentPresence } from "./AgentPresence.js";
import { AgentModelBar } from "./AgentModelBar.js";
import { AgentControlBox } from "./AgentControlBox.js";
import { AgentSubAgentsPanel } from "./AgentSubAgentsPanel.js";
import { ReadAloud } from "./ReadAloud.js";
import { turnRpcTimedOut, closesHeldApproval, turnRunning } from "./turnRpc.js";
import { AgentThreadSidebar, AGENT_THREAD_FILTERS } from "./AgentThreadSidebar.js";
import { flushStreamingText, resumeTarget } from "./toolTrace.js";

const HISTORY_PAGE = 60; // messages per history page


// The `since` conversation filter outlives the window (a take closes and reopens the Assistant), until another
// filter is chosen. Local to this machine's Assistant page; nothing in the history changes.
const SINCE_FILTER_KEY = "appmage:agent:sinceFilter";
function rememberSinceFilter(at) {
  try { if (Number.isFinite(at)) localStorage.setItem(SINCE_FILTER_KEY, String(at)); else localStorage.removeItem(SINCE_FILTER_KEY); } catch { /* storage unavailable: this window only */ }
}
function rememberedSinceFilter() {
  try { const at = Number(localStorage.getItem(SINCE_FILTER_KEY)); return localStorage.getItem(SINCE_FILTER_KEY) !== null && Number.isFinite(at) ? at : null; } catch { return null; }
}

/**
 * The conversation a plain launch opens (no thread asked for): the last one only while it is busy (a turn running or
 * an approval waiting), otherwise a new chat. Showcase a0b (2026-12-10): opening the Assistant landed on an earlier
 * take's finished chat ("Is Meera's home folder encrypted?"); a person opening the Assistant expects a fresh chat.
 */
/** Events after which the Assistant re-checks whether it can work (setup card). */
// And AssistantReadiness changing (offline, signed out, AppMage Cloud unreachable).
const SETUP_REFRESH_TOPICS = ["agent:settings-changed", "SETTINGS_CHANGED", "appmage-account-changed", "assistant-readiness-changed"];

const SETTINGS_RETRY_MS = 5000;

export function launchThread({ lastThreadId = null, last = null, lastStatus = null } = {}, newId = () => `t${Date.now()}_${Math.random().toString(36).slice(2, 8)}`) {
  if (lastThreadId && last && !last.archived && lastThreadId !== VOICE_THREAD_ID && (last.draft || ["generating", "pendingApproval"].includes(lastStatus?.status))) return lastThreadId;
  return newId();
}

export class OsAgentApp extends OsAppShellBase {
  static { holdConversationViews(this.prototype); }

  agentState = state({
    id: "agent.state", description: "Read the Assistant's actual window, thread/filter, turn and voice status, what could not be loaded (problems) and why it can't answer now (notReady), without history, prompts, tool arguments or credentials.",
    subscribe(notify) { this._agentObservers.add(notify); return () => this._agentObservers.delete(notify); }
  }, function () {
    return { phase: this._agentLoaded ? "ready" : "loading", threadId: this.threadId || null,
      threadCount: this.threads.length, messageCount: this.messages.length, filter: this.sidebar?._activeFilter || null,
      listShown: this.conversationListShown(), readingAloud: Boolean(this.readAloud?.now),
      problems: [this._threadsProblem && "conversation-list", this._historyProblem && (this._historyProblem === "older" ? "older-messages" : "conversation"), this._settingsProblem && "settings"].filter(Boolean),
      notReady: this.readiness && !this.readiness.chat ? this.readiness.reason || "unknown" : null,
      ...(this.sidebar?._activeFilter === "since" && Number.isFinite(this.sidebar._since) ? { since: new Date(this.sidebar._since).toISOString() } : {}),
      sending: turnRunning({ sending: this.sending, streaming: this._streamingMsg }), providerBlocked: Boolean(this.disabled),
      pendingApprovalId: this.pendingApproval?.approvalId || this.pendingApproval?.id || null,
      voice: { enabled: Boolean(this.voiceModeEnabled), status: this.voiceStatus || "idle", muted: Boolean(this.voiceMuted), threadId: this._voiceThreadId || null },
      dataVerification: "view-state-only" };
  });

  selectSidebarFilter = command({
    id: "agent.sidebar.filter.set", risk: "local-write", everyday: true, description: "Choose the same local conversation-list filter as the human sidebar menu, or `since` (only conversations started after `since`, an ISO time; kept for new windows until another filter is chosen: a screen recording without earlier chats). No history/flag/provider writes.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: Object.keys(AGENT_THREAD_FILTERS) }, since: { type: "string", maxLength: 40 } }, required: ["filter"], additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded && this.sidebar?.container); },
    verify(input) { return { passed: this.sidebar._activeFilter === input.filter
      && (input.filter === "since" || this.sidebar.container.querySelector(".aga-sidebar-filter-opt.active")?.dataset.filter === input.filter), scope: "local-sidebar-rendered" }; }
  }, function ({ filter, since }) {
    const at = filter === "since" ? Date.parse(since ?? "") : null;
    if (filter === "since" && !Number.isFinite(at)) throw Object.assign(new Error("since needs an ISO time"), { code: "INVALID_COMMAND_INPUT" });
    this.sidebar.setFilter(filter, { since: at });
    rememberSinceFilter(at);
    for (const notify of this._agentObservers) notify();
    return { filter, ...(filter === "since" ? { since: new Date(at).toISOString() } : {}), historyChanged: false };
  });

  startNewChat = command({
    id: "agent.thread.new", risk: "local-write", description: "Start a new empty chat, the same as the New chat button: the open conversation stays saved and listed. No history/provider writes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify(_input, result) { return { passed: this.threadId === result?.threadId && this.messages.length === 0, scope: "local-thread-view" }; }
  }, async function () {
    await this.newThread();
    for (const notify of this._agentObservers) notify();
    return { threadId: this.threadId, historyChanged: false };
  });

  openThread = command({
    id: "agent.thread.open", risk: "local-write", description: "Open a conversation of the list in the Assistant window, the same as a click on it. threadId is the id that find gives for a conversation.",
    intents: ["open that conversation with the assistant", "go back to our earlier chat"],
    inputSchema: { type: "object", properties: { threadId: { type: "string", maxLength: 128 } }, required: ["threadId"], additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify(input) { return { passed: this.threadId === input.threadId && this._historyProblem !== true, scope: "local-thread-view" }; }
  }, async function ({ threadId }) {
    await this._listedThread(threadId);
    await this.switchThread(threadId);
    this._closeListDrawer();
    for (const notify of this._agentObservers) notify();
    return { threadId: this.threadId };
  });

  renameListedThread = command({
    id: "agent.thread.rename", risk: "local-write", description: "Give a conversation in the Assistant's list another name, the same as Rename in its menu.",
    intents: ["rename this conversation with the assistant", "call this chat Holiday"],
    inputSchema: { type: "object", properties: { threadId: { type: "string", maxLength: 128 }, title: { type: "string", maxLength: 200 } }, required: ["threadId", "title"], additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify(input) { return { passed: this.threads.find((t) => t.threadId === input.threadId)?.title === input.title.trim(), scope: "listed-title" }; }
  }, async function ({ threadId, title }) {
    if (!title.trim()) throw Object.assign(new Error("A name needs at least one letter"), { code: "INVALID_COMMAND_INPUT" });
    await this._listedThread(threadId);
    if (!await this.renameThread(threadId, title.trim())) throw Object.assign(new Error("The conversation couldn't be renamed"), { code: "SAVE_FAILED" });
    await this._listedThread(threadId); // read again from the store, also when it is further down than the list has loaded
    return { threadId, title: title.trim() };
  });

  markListedThread = command({
    id: "agent.thread.mark", risk: "local-write", description: "Pin, star or archive a conversation in the Assistant's list, or undo it, the same as in its menu. An archived one stays readable under the Archived filter.",
    intents: ["pin this conversation with the assistant", "archive this conversation with the assistant"],
    inputSchema: { type: "object", properties: { threadId: { type: "string", maxLength: 128 }, mark: { type: "string", enum: ["pinned", "starred", "archived"] }, on: { type: "boolean" } }, required: ["threadId", "mark", "on"], additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify(input) { return { passed: Boolean(this.threads.find((t) => t.threadId === input.threadId)?.[input.mark]) === input.on, scope: "listed-mark" }; }
  }, async function ({ threadId, mark, on }) {
    await this._listedThread(threadId);
    if (!await this.setThreadFlag(threadId, mark, on)) throw Object.assign(new Error("The conversation couldn't be changed"), { code: "SAVE_FAILED" });
    await this.loadThreads();
    await this._listedThread(threadId); // read again from the store, not what the window assumed
    this._renderAll();
    return { threadId, mark, on };
  });

  startReadingAloud = command({
    id: "agent.read-aloud.start", risk: "local-write", timeoutMs: 30_000, description: "Read the Assistant's newest reply in the open conversation aloud, the same as Read aloud under it. The voice service makes the sound.",
    intents: ["read your last reply aloud", "read that answer to me"],
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded && !this.voiceModeEnabled); },
    verify(_input, result) { return { passed: result?.reading === true, scope: "local-playback" }; }
  }, async function () {
    const reply = this.messages.findLast((m) => m.role === "assistant" && m.content && !m.pending);
    if (!reply) throw Object.assign(new Error("There is no reply to read"), { code: "TARGET_NOT_FOUND" });
    if (!this.readAloud?.reading(reply.id)) await this.speakMessage(reply);
    return { reading: Boolean(this.readAloud?.reading(reply.id)) };
  });

  stopReadingAloud = command({
    id: "agent.read-aloud.stop", risk: "local-write", everyday: true, description: "Stop reading a reply aloud, the same as Stop reading aloud under it. A voice call goes on (agent.voice.interrupt stops the Assistant speaking there).",
    intents: ["stop reading aloud", "stop reading the reply"],
    sameAction: { "AudioEngineRpc.stopPlay": "Stops only the reply that this window reads aloud; the method stops any sound by its id." },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify() { return { passed: !this.readAloud?.now, scope: "local-playback" }; }
  }, async function () {
    const wasReading = Boolean(this.readAloud?.now);
    if (this.readAloud) await this.readAloud.stop();
    return { wasReading, historyChanged: false };
  });

  // "Try again" in the list and in the conversation is this command.
  reloadConversations = command({
    id: "agent.reload", risk: "read", description: "Load the conversation list and the open conversation again, the same as Try again after a failed load. What is on screen stays when it fails again.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded); },
    verify(_input, result) { return { passed: result?.loaded === !(this._threadsProblem || this._historyProblem), scope: "local-view" }; }
  }, async function () {
    await this.retryLoading();
    return { loaded: !this._threadsProblem && !this._historyProblem, historyChanged: false };
  });

  /** Loads again what could not be loaded: the list, the open conversation, or its older messages. Also run when the
   * window is shown or the connection returns, so nobody has to press anything. */
  async retryLoading() {
    if (this._agentDisposed) return;
    this._retryingLoad ||= (async () => {
      if (this._threadsProblem) {
        await this.loadThreads();
        if (!this._threadsProblem) await this.findThreads({ filter: this.sidebar?._activeFilter || "all", query: this.sidebar?._searchQuery || "" });
      }
      if (this._historyProblem === "older") await this.loadOlderHistory();
      else if (this._historyProblem) await this._reloadMissingHistory();
    })().finally(() => { this._retryingLoad = null; this._renderAll(); });
    await this._retryingLoad;
  }

  /** The newest page of a conversation that could not be opened. What was written here meanwhile stays under it. */
  async _reloadMissingHistory() {
    const threadId = this.threadId;
    let page;
    try {
      page = (await this.rpc("AiAgentRpc.getHistoryPage", { threadId, limit: HISTORY_PAGE })) || {};
    } catch (err) {
      this.log.warn("The conversation still could not be loaded", { threadId, error: err?.message });
      return;
    }
    if (threadId !== this.threadId || !this._historyProblem || this.sending) return;
    const since = this.messages[0]?.timestamp ?? Infinity;
    this._historyProblem = null;
    this._historyOldestSeq = page.oldestSeq ?? null;
    this._historyHasMore = Boolean(page.hasMore);
    this.messages = [...this._toDisplayMessages((page.messages || []).filter((m) => !(m.timestamp >= since))), ...this.messages];
    if (since === Infinity) await this._rehydrateActiveTurn();
  }

  // The title bar's Chats button is this command (no bar-only path).
  setConversationListShown = command({
    id: "agent.list.set", risk: "local-write", description: "Show or hide the conversation list (Chats), the same as the title bar's Chats button: beside the conversation in a wide window, over it in a narrow one. No history writes.",
    inputSchema: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"], additionalProperties: false },
    enabled() { return Boolean(this._agentLoaded && this.host && this.sidebar?.container); },
    verify(input) { return { passed: this.conversationListShown() === input.open, scope: "local-view" }; }
  }, function ({ open }) {
    this.setConversationList(open);
    return { open: this.conversationListShown(), historyChanged: false };
  });

  /** Under 680 px the list is a drawer over the conversation; wider it sits beside it. */
  _narrowList() { return Boolean(this.host) && (this.host.clientWidth || 0) > 0 && this.host.clientWidth < 680; }

  /** Whether the conversation list is on screen now. */
  conversationListShown() {
    if (!this.host) return false;
    return this._narrowList() ? this.host.classList.contains("aga-list-open") : !this.host.classList.contains("aga-list-collapsed");
  }

  /** Show or hide the conversation list: the drawer in a narrow window, the side list in a wide one. */
  setConversationList(open) {
    if (!this.host) return;
    if (this._narrowList()) this.host.classList.toggle("aga-list-open", Boolean(open));
    else { this.host.classList.toggle("aga-list-collapsed", !open); this.host.classList.remove("aga-list-open"); }
    this.titlebar?.sync();
    if (open && this._narrowList()) this.sidebar?.container?.querySelector(".aga-sidebar-search, button")?.focus?.();
  }

  /** Closes the narrow window's list drawer (a chosen or new conversation, the scrim, Escape); a wide window's side list stays. */
  _closeListDrawer() {
    if (!this.host?.classList.contains("aga-list-open")) return;
    this.host.classList.remove("aga-list-open");
    this.titlebar?.sync();
  }

  /** The open conversation's title, or "New chat" for one not saved yet. */
  conversationTitle() {
    const thread = this.threads.find((t) => t.threadId === this.threadId);
    return thread?.title || "New chat";
  }

  /**
   * Chats leads, the conversation's title is the title, New chat trails. Each item is a
   * command above; the profile/model/mode box stays in the composer.
   */
  titlebarSpec() {
    return {
      title: { text: () => { const title = this.conversationTitle(); return title === "New chat" ? title : { name: title }; } },
      leading: [
        { id: "agent.list.set", kind: "toggle", command: "agent.list.set", param: "open", icon: "chat-left-text", label: "Chats", priority: 95,
          pressed: () => this.conversationListShown() }
      ],
      trailing: [
        { id: "agent.thread.new", kind: "button", command: "agent.thread.new", icon: "pencil-square", label: "New chat", showLabel: true, priority: 92 }
      ]
    };
  }

  _tryAgain() {
    return this.reloadConversations({}).catch((error) => this.log.warn("Loading again failed", { code: error.code, error: error.message }));
  }

  selectSidebarFilterFromHuman(filter) {
    return this.selectSidebarFilter({ filter }).catch(error => this.log.warn("Assistant filter failed", { code: error.code, message: error.message }));
  }

  static styles = `${OsAppShellBase.styles}
    .aga-host { display: flex; flex-direction: row; inline-size: 100%; block-size: 100%; background: var(--bs-body-bg); font-family: var(--app-font-content, system-ui, sans-serif); overflow: hidden; position: relative; container-type: inline-size; container-name: aga; }
    .aga-shown { margin: 10px 0 4px; padding: 10px 12px; border-radius: var(--os-radius-md); border: 1px solid var(--bs-border-color-translucent); background: color-mix(in srgb, var(--bs-primary) 6%, var(--bs-body-bg)); font-size: var(--os-text-sm); }
    .aga-shown figcaption { font-weight: 650; font-size: calc(var(--os-text-base) * 0.893); margin-block-end: 6px; color: var(--bs-secondary-color); display: flex; align-items: center; gap: 6px; }
    .aga-shown ul { margin: 0; padding-inline-start: 18px; }
    .aga-shown table { border-collapse: collapse; width: 100%; }
    .aga-shown th, .aga-shown td { border-block-end: 1px solid var(--bs-border-color-translucent); padding: 4px 6px; text-align: start; }
    .aga-shown pre { margin: 0; white-space: pre-wrap; font-size: var(--os-text-xs); }
    .aga-shown p { margin: 0 0 6px; }
    .aga-shown img { max-inline-size: 100%; border-radius: var(--os-radius-sm); display: block; }
    .aga-shown-target { word-break: break-all; color: var(--bs-secondary-color); }
    .aga-call-outcome { margin: 6px 0 4px; padding: 10px 12px; border-radius: var(--os-radius-md); border: 1px solid var(--bs-border-color-translucent); background: var(--bs-tertiary-bg); font-size: var(--os-text-sm); }
    .aga-call-outcome figcaption { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-weight: 650; margin-block-end: 6px; }
    .aga-call-status { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; font-size: var(--os-text-xs); font-weight: 600; }
    .aga-call-meta { color: var(--bs-secondary-color); font-weight: 400; font-size: var(--os-text-xs); }
    .aga-call-outcome p { margin: 0 0 6px; }
    .aga-call-outcome dl { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0 0 6px; }
    .aga-call-outcome dt { color: var(--bs-secondary-color); font-weight: 500; }
    .aga-call-outcome dd { margin: 0; }
    .aga-call-kept { color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
    .aga-call-followups { display: flex; flex-wrap: wrap; gap: 6px; }
    .aga-call-followup { border: 1px solid var(--bs-border-color); background: var(--bs-body-bg); color: var(--bs-body-color); border-radius: 999px; padding: 3px 10px; font-size: var(--os-text-xs); transition: background-color .15s ease, transform .1s ease; }
    .aga-call-followup:hover { background: color-mix(in srgb, var(--bs-primary) 10%, var(--bs-body-bg)); }
    .aga-call-followup:active { transform: scale(0.97); }
    .aga-shown-open { border: 1px solid var(--bs-border-color); background: transparent; color: var(--bs-body-color); border-radius: var(--os-radius-sm); padding: 4px 12px; font-size: calc(var(--os-text-base) * 0.893); cursor: pointer; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-shown-open:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .aga-shown-open:active { transform: scale(.97); }
    .aga-shown-open:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-list-scrim { display: none; }
    @container aga (max-width: 679px) {
      .aga-host > .aga-sidebar { position: absolute; inset-block: 0; inset-inline-start: 0; z-index: 40; inline-size: min(320px, 88cqi); translate: -104% 0; visibility: hidden; transition: translate var(--os-motion-duration-base) cubic-bezier(.2,.8,.2,1), visibility 0s linear .22s; box-shadow: 0 0 40px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); }
      .aga-host > .aga-sidebar:dir(rtl) { translate: 104% 0; }
      .aga-host.aga-list-open > .aga-sidebar { translate: 0 0; visibility: visible; transition: translate var(--os-motion-duration-base) cubic-bezier(.2,.8,.2,1); }
      .aga-host > .aga-list-scrim { display: block; position: absolute; inset: 0; z-index: 39; background: color-mix(in srgb, var(--os-scrim-color) 32%, transparent); opacity: 0; pointer-events: none; transition: opacity var(--os-motion-duration-base); }
      .aga-host.aga-list-open > .aga-list-scrim { opacity: 1; pointer-events: auto; }
      .aga-host .aga-messages, .aga-host .aga-composer { padding-inline: 12px; }
    }
    @media (prefers-reduced-motion: reduce) { .aga-sidebar, .aga-list-scrim { transition: none !important; } }
    .aga-main { display: flex; flex-direction: column; flex: 1; min-width: 0; block-size: 100%; background: radial-gradient(circle at 50% 0%, color-mix(in srgb, var(--os-accent) 4%, transparent) 0%, transparent 60%), var(--bs-body-bg); position: relative; }

    .aga-no-provider-overlay { position: absolute; inset: 0; z-index: 100; background: rgba(15, 17, 26, 0.94); backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); display: none; align-items: center; justify-content: center; padding: 24px; }
    .aga-no-provider-card { max-width: 440px; width: 100%; background: var(--os-surface-1, #1c1c24); border: 1px solid var(--os-border-color, rgba(255,255,255,0.12)); border-radius: var(--os-card-radius); box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 60%, transparent), 0 0 0 1px color-mix(in srgb, var(--os-text-primary) 5%, transparent); padding: 32px 28px; display: flex; flex-direction: column; align-items: center; text-align: center; gap: 14px; }
    .aga-no-provider-icon { width: 64px; height: 64px; border-radius: var(--os-radius-md); background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); display: flex; align-items: center; justify-content: center; color: var(--os-on-color); font-size: calc(var(--os-text-base) * 2); box-shadow: 0 12px 28px color-mix(in srgb, var(--os-accent) 40%, transparent); margin-bottom: 4px; }
    .aga-no-provider-title { font-size: calc(var(--os-text-base) * 1.429); font-weight: 700; color: var(--os-text-primary, #fff); margin: 0; }
    .aga-no-provider-desc { font-size: calc(var(--os-text-base) * 0.964); color: var(--os-text-secondary, #94a3b8); line-height: 1.55; margin: 0; }
    .aga-no-provider-btn { margin-top: 6px; display: flex; align-items: center; justify-content: center; gap: 8px; padding: 11px 22px; border-radius: var(--os-button-radius); font-size: var(--os-button-size); font-weight: var(--os-button-weight); cursor: pointer; border: none; background: linear-gradient(135deg, var(--os-accent) 0%, color-mix(in srgb, var(--os-accent) 72%, var(--os-scrim-color)) 100%); color: var(--os-on-color); box-shadow: 0 4px 14px color-mix(in srgb, var(--os-accent) 40%, transparent); transition: filter var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-no-provider-btn:hover { filter: brightness(1.15); transform: translateY(-1px); }
    .aga-no-provider-alt { background: none; border: none; padding: 6px 10px; border-radius: var(--os-button-radius); color: var(--os-accent); font-size: var(--os-text-sm); cursor: pointer; transition: background var(--os-motion-duration-fast); }
    .aga-no-provider-alt:hover { background: color-mix(in srgb, var(--os-accent) 12%, transparent); }
    .aga-no-provider-alt:active { transform: translateY(1px); }
    .aga-no-provider-benefits { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; text-align: start; font-size: var(--os-text-sm); color: var(--os-text-secondary, #94a3b8); line-height: 1.45; }
    .aga-no-provider-benefits li { display: flex; gap: 8px; align-items: flex-start; }
    .aga-no-provider-benefits i { color: var(--os-accent); flex-shrink: 0; }
    .aga-no-provider-benefits[hidden] { display: none; }
    .aga-no-provider-note { margin: -8px 0 0; font-size: var(--os-text-xs); color: var(--os-text-secondary, #94a3b8); line-height: 1.45; }
    .aga-no-provider-note[hidden] { display: none; }
    .aga-no-provider-local { background: none; border: none; padding: 4px 10px; border-radius: var(--os-button-radius); color: var(--os-text-tertiary, var(--os-text-secondary)); font-size: var(--os-text-xs); line-height: 1.45; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast); }
    .aga-no-provider-local:hover { background: color-mix(in srgb, var(--os-accent) 8%, transparent); color: var(--os-text-secondary); }
    .aga-no-provider-local:active { transform: translateY(1px); }

    .aga-sidebar { display: flex; flex-direction: column; inline-size: var(--os-sidebar-width); flex-shrink: 0; border-inline-end: 1px solid var(--bs-border-color-translucent); background: var(--os-sidebar-bg); font-family: var(--os-sidebar-item-font); backdrop-filter: blur(20px); position: relative; }
    /* themes.css forces every select to 40px with !important; this compact row opts out. */
    .aga-context-meter { display: inline-flex; align-items: center; gap: 6px; font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); font-variant-numeric: tabular-nums; margin-inline-end: auto; cursor: default; }
    .aga-context-meter[hidden], .aga-compact-btn[hidden] { display: none; }
    .aga-context-track { inline-size: 64px; block-size: 5px; border-radius: 3px; background: color-mix(in srgb, var(--bs-body-color) 12%, transparent); overflow: hidden; }
    .aga-context-fill { display: block; block-size: 100%; inline-size: 2%; border-radius: 3px; background: var(--bs-success); transition: inline-size var(--os-motion-duration-slow) var(--os-motion-easing-standard), background var(--os-motion-duration-slow); }
    .aga-context-meter[data-level="medium"] .aga-context-fill { background: var(--bs-warning); }
    .aga-context-meter[data-level="high"] .aga-context-fill { background: var(--bs-danger); }
    .aga-compact-btn { display: inline-flex; align-items: center; gap: 5px; font: inherit; font-size: var(--os-text-xs); color: var(--bs-body-color); background: transparent; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-button-radius); padding: 3px 9px; cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-compact-btn:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); border-color: var(--bs-border-color); }
    .aga-compact-btn:active { transform: translateY(1px); }
    .aga-compact-btn:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-compact-btn:disabled { opacity: .6; cursor: progress; }
    .aga-compact-btn.busy i { animation: aga-compact-pulse 1s ease-in-out infinite; }
    @keyframes aga-compact-pulse { 50% { opacity: .35; } }
    .aga-auto-fallback { display: inline-flex; align-items: center; gap: 4px; font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-warning-text-emphasis, var(--bs-warning)); cursor: help; animation: aga-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    @keyframes aga-fade-in { from { opacity: 0; transform: translateY(-2px); } }
    /* --- Sub-agents: top-left button with a badge, side panel, each one's conversation --- */
    .aga-topbar { display: flex; align-items: flex-start; }
    @container aga (min-width: 680px) { .aga-host.aga-list-collapsed > .aga-sidebar { display: none; } }
    .aga-composer-controls { display: flex; align-items: center; gap: 4px; flex: 1 1 auto; min-inline-size: 0; }
    .aga-composer-controls .aga-context-meter { margin-inline: auto 0; }
    .aga-subagents-btn { position: relative; margin: 8px 10px 0; inline-size: 36px; block-size: 36px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-body-bg) 80%, transparent); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); color: var(--bs-body-color); font-size: var(--os-text-base); cursor: pointer; box-shadow: 0 2px 10px color-mix(in srgb, var(--os-shadow-color) 12%, transparent); animation: aga-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard); transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast); }
    .aga-subagents-btn[hidden] { display: none; }
    .aga-subagents-btn:hover { background: color-mix(in srgb, var(--bs-body-color) 9%, var(--bs-body-bg)); border-color: var(--bs-border-color); }
    .aga-subagents-btn:active { transform: scale(.94); }
    .aga-subagents-btn:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
    .aga-subagents-btn[aria-expanded="true"] { background: color-mix(in srgb, var(--bs-primary) 14%, var(--bs-body-bg)); color: var(--bs-primary); border-color: color-mix(in srgb, var(--bs-primary) 40%, transparent); }
    .aga-subagents-btn.aga-subagents-active > i { animation: aga-compact-pulse 1.8s ease-in-out infinite; }
    .aga-subagents-badge { position: absolute; inset-block-start: -5px; inset-inline-end: -6px; min-inline-size: 18px; block-size: 18px; padding: 0 5px; border-radius: var(--os-radius-pill); background: var(--bs-primary); color: var(--os-on-color); font-size: var(--os-text-2xs); font-weight: 700; line-height: 18px; text-align: center; box-shadow: 0 0 0 2px var(--bs-body-bg); }
    .aga-subagents-badge[hidden] { display: none; }
    .aga-subagents-waiting .aga-subagents-badge { background: var(--bs-warning); color: var(--os-on-warning, #1a1a1a); }
    .aga-subagents-waiting .aga-subagents-badge:empty { min-inline-size: 10px; block-size: 10px; padding: 0; inset-block-start: -3px; inset-inline-end: -3px; }
    .aga-subagents-panel { flex: 0 0 auto; inline-size: clamp(300px, 32cqi, 400px); block-size: 100%; display: flex; flex-direction: column; min-block-size: 0; border-inline-start: 1px solid var(--bs-border-color-translucent); background: color-mix(in srgb, var(--bs-secondary-bg) 55%, var(--bs-body-bg)); font-size: var(--os-text-sm); animation: aga-subagents-in var(--os-motion-duration-base) cubic-bezier(.2,.8,.2,1); }
    .aga-subagents-panel[hidden] { display: none; }
    @keyframes aga-subagents-in { from { opacity: 0; translate: 16px 0; } to { opacity: 1; translate: 0 0; } }
    .aga-subagents-scrim { display: none; }
    .aga-subagents-header { display: flex; align-items: center; gap: 6px; padding: 10px 10px 6px 14px; }
    .aga-subagents-title { flex: 1; min-inline-size: 0; margin: 0; font-size: var(--os-text-base); font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .aga-subagents-summary { margin: 0 14px 8px; color: var(--bs-secondary-color); font-size: var(--os-text-xs); }
    .aga-subagents-list { list-style: none; margin: 0; padding: 0 8px 12px; display: flex; flex-direction: column; gap: 6px; overflow-y: auto; min-block-size: 0; }
    .aga-subagent { display: flex; flex-direction: column; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); background: var(--bs-body-bg); transition: border-color var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast); }
    .aga-subagent:hover { border-color: var(--bs-border-color); box-shadow: 0 3px 12px color-mix(in srgb, var(--os-shadow-color) 10%, transparent); }
    .aga-subagent-open { display: flex; flex-direction: column; gap: 4px; padding: 9px 10px 4px; border: 0; background: transparent; color: inherit; font: inherit; text-align: start; cursor: pointer; border-radius: var(--os-radius-md) var(--os-radius-md) 0 0; }
    .aga-subagent-open:active { background: color-mix(in srgb, var(--bs-body-color) 5%, transparent); }
    .aga-subagent-open:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: -2px; }
    .aga-subagent-top { display: flex; align-items: center; gap: 8px; min-inline-size: 0; flex-wrap: wrap; }
    .aga-subagent-name { flex: 1; min-inline-size: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .aga-subagent-status { padding: 1px 8px; border-radius: var(--os-radius-pill); font-size: var(--os-text-2xs); background: color-mix(in srgb, var(--bs-secondary-color) 14%, transparent); white-space: nowrap; }
    :is(.aga-subagent, .aga-subagent-detail)[data-status="running"] .aga-subagent-status, :is(.aga-subagent, .aga-subagent-detail)[data-status="starting"] .aga-subagent-status { background: color-mix(in srgb, var(--bs-primary) 16%, transparent); color: var(--bs-primary); animation: aga-compact-pulse 1.6s ease-in-out infinite; }
    :is(.aga-subagent, .aga-subagent-detail):is([data-status="waiting-approval"], [data-status="waiting-answer"]) .aga-subagent-status { background: color-mix(in srgb, var(--bs-warning) 18%, transparent); color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    :is(.aga-subagent, .aga-subagent-detail)[data-status="failed"] .aga-subagent-status { background: color-mix(in srgb, var(--bs-danger) 16%, transparent); color: var(--bs-danger); }
    :is(.aga-subagent, .aga-subagent-detail)[data-status="idle"] .aga-subagent-status { background: color-mix(in srgb, var(--bs-success) 16%, transparent); color: var(--bs-success); }
    .aga-subagent-progress { color: var(--bs-body-color); opacity: .82; font-size: var(--os-text-xs); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin: 0; }
    .aga-subagent-meta { display: inline-flex; flex-wrap: wrap; gap: 4px 10px; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); }
    .aga-subagent-actions { display: flex; gap: 2px; justify-content: flex-end; padding: 0 6px 6px; }
    .aga-subagent-detail .aga-subagent-actions { justify-content: flex-start; padding: 0; }
    .aga-subagents-panel button[data-action]:not(.aga-subagent-open), .aga-subagent-approval button { font: inherit; font-size: var(--os-text-sm); color: var(--bs-body-color); background: transparent; border: 1px solid transparent; border-radius: var(--os-radius-sm); padding: 3px 8px; cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-subagents-panel button[data-action]:not(.aga-subagent-open):hover, .aga-subagent-approval button:hover { background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); border-color: var(--bs-border-color); }
    .aga-subagents-panel button:active { transform: translateY(1px); }
    .aga-subagents-panel button:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-subagents-panel button:disabled { opacity: .5; cursor: progress; }
    .aga-subagent-compose { display: flex; gap: 6px; padding: 0 8px 8px; animation: aga-fade-in var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .aga-subagent-detail .aga-subagent-compose { padding: 4px 0 0; }
    .aga-subagent-compose input { flex: 1; min-width: 0; font: inherit; font-size: var(--os-text-xs); padding: 5px 8px; border-radius: var(--os-radius-sm); border: 1px solid var(--bs-border-color); background: var(--bs-body-bg); color: var(--bs-body-color); }
    .aga-subagent-compose input:focus { outline: 2px solid color-mix(in srgb, var(--bs-primary) 50%, transparent); outline-offset: 1px; }
    .aga-subagent-compose button { border: 1px solid var(--bs-border-color); background: transparent; color: var(--bs-primary); border-radius: var(--os-radius-sm); padding: 2px 10px; cursor: pointer; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-subagent-compose button:hover { background: color-mix(in srgb, var(--bs-primary) 12%, transparent); }
    .aga-subagent-approval { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-radius: var(--os-radius-md); border: 1px solid color-mix(in srgb, var(--bs-warning) 45%, transparent); background: color-mix(in srgb, var(--bs-warning) 8%, transparent); }
    .aga-subagent-approval-text { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; font-size: var(--os-text-xs); }
    .aga-subagent-approval.is-open { flex-wrap: wrap; }
    .aga-subagent-approval.is-open .aga-subagent-approval-text { display: block; flex-basis: 100%; -webkit-line-clamp: none; }
    .aga-subagent-approval-all { max-block-size: 40vh; overflow: auto; margin-block: 6px 0; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; }
    .aga-subagent-approval-text i { color: var(--bs-warning); margin-inline-end: 4px; }
    .aga-subagent-approval button[data-answer="approve"] { border-color: color-mix(in srgb, var(--bs-success) 50%, transparent); color: var(--bs-success); }
    .aga-subagent-notice { width: 100%; max-width: 860px; margin: 0 auto; box-sizing: border-box; padding: 6px 20px 0; animation: aga-rise var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .aga-subagent-notice[hidden] { display: none; }
    .aga-subagent-notice-list, .aga-subagent-detail-approvals { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
    .aga-subagent-notice .aga-subagent-approval { background: color-mix(in srgb, var(--bs-warning) 10%, var(--bs-secondary-bg)); box-shadow: 0 6px 22px color-mix(in srgb, var(--os-shadow-color) 18%, transparent); }
    .aga-subagent-notice .aga-subagent-approval-text { font-size: var(--os-text-sm); }
    .aga-subagent-notice button[data-action] { font: inherit; font-size: var(--os-text-sm); color: var(--bs-body-color); background: transparent; border: 1px solid transparent; border-radius: var(--os-radius-sm); padding: 3px 8px; cursor: pointer; }
    .aga-subagent-notice button:hover { background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); border-color: var(--bs-border-color); }
    .aga-subagent-notice button:active { transform: translateY(1px); }
    .aga-subagent-notice button:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-subagent-detail { display: flex; flex-direction: column; gap: 6px; padding: 0 14px 10px; border-block-end: 1px solid var(--bs-border-color-translucent); }
    .aga-subagent-task { margin: 0; font-size: var(--os-text-xs); color: var(--bs-secondary-color); max-block-size: 6em; overflow-y: auto; white-space: pre-wrap; }
    .aga-subagent-loop { position: relative; flex: 1; min-block-size: 0; display: flex; flex-direction: column; }
    .aga-subagent-loop .aga-messages { flex: 1; min-block-size: 0; padding: 12px 10px !important; font-size: var(--os-text-sm); }
    .aga-subagent-loop .aga-scroll-bottom { inset-block-end: 10px; }
    @container aga (max-width: 899px) {
      .aga-host > .aga-subagents-panel { position: absolute; inset-block: 0; inset-inline-end: 0; z-index: 42; inline-size: min(400px, 92cqi); box-shadow: 0 0 40px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); }
      .aga-host.aga-subagents-open > .aga-subagents-scrim { display: block; position: absolute; inset: 0; z-index: 41; background: color-mix(in srgb, var(--os-scrim-color) 28%, transparent); animation: aga-fade-in var(--os-motion-duration-base); }
    }
    @media (prefers-reduced-motion: reduce) { .aga-subagents-panel, .aga-subagents-btn, .aga-subagents-btn > i, .aga-subagent-status, .aga-subagents-scrim { animation: none !important; transition: none !important; } }
    .aga-starters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 8px; width: 100%; max-width: 520px; margin-top: 18px; }
    .aga-starter { display: flex; align-items: center; gap: 10px; min-inline-size: 0; min-block-size: 44px; box-sizing: border-box; text-align: start; font: inherit; font-size: var(--os-text-sm); padding: 10px 12px; border-radius: var(--os-radius-md); border: 1px solid var(--bs-border-color-translucent); background: var(--bs-secondary-bg); color: var(--bs-body-color); cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-starter i { color: var(--bs-primary); font-size: var(--os-text-md); flex: none; }
    .aga-starter > span { min-inline-size: 0; overflow-wrap: anywhere; }
    .aga-starter:hover { border-color: color-mix(in srgb, var(--bs-primary) 45%, transparent); background: color-mix(in srgb, var(--bs-primary) 8%, var(--bs-secondary-bg)); }
    .aga-starter:active { transform: scale(.98); }
    .aga-starter:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 2px; }
    .aga-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; }
    .aga-sources-label { font-size: var(--os-text-2xs); font-weight: 600; color: var(--bs-secondary-color); margin-inline-end: 2px; }
    .aga-source { display: inline-flex; align-items: center; gap: 5px; max-width: 260px; font: inherit; font-size: var(--os-text-xs); padding: 2px 9px 2px 3px; border-radius: var(--os-radius-pill); border: 1px solid var(--bs-border-color); background: color-mix(in srgb, var(--bs-body-color) 4%, transparent); color: var(--bs-body-color); cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-source:hover { background: color-mix(in srgb, var(--bs-primary) 10%, transparent); border-color: color-mix(in srgb, var(--bs-primary) 40%, transparent); }
    .aga-source:active { transform: scale(.97); }
    .aga-source:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-source-n { display: inline-grid; place-items: center; min-width: 18px; height: 18px; border-radius: 50%; font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; background: color-mix(in srgb, var(--bs-primary) 18%, transparent); color: var(--bs-primary); }
    .aga-source-host { font-weight: 600; white-space: nowrap; }
    .aga-source-path { color: var(--bs-secondary-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .aga-tool-risk { flex: none; font-size: calc(var(--os-text-base) * 0.714); font-weight: 600; letter-spacing: .02em; padding: 1px 6px; border-radius: var(--os-radius-pill); border: 1px solid currentColor; opacity: .85; }
    .aga-tool-risk.local-write { color: var(--bs-info-text-emphasis, var(--bs-info)); }
    .aga-tool-risk.outward { color: var(--bs-primary); }
    .aga-tool-risk.destructive { color: var(--bs-danger); }
    .aga-tool-risk.privileged { color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    .aga-tool-status-badge.interrupted { background: color-mix(in srgb, var(--bs-warning) 16%, transparent); color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    .aga-tool-status-badge.withdrawn { background: color-mix(in srgb, var(--bs-secondary-color) 16%, transparent); color: var(--bs-secondary-color); }
    .aga-tool-status-badge.skipped { background: color-mix(in srgb, var(--bs-secondary-color) 16%, transparent); color: var(--bs-secondary-color); }
    .aga-skipped { margin-top: 10px; border: 1px dashed color-mix(in srgb, var(--bs-warning) 50%, var(--bs-border-color)); border-radius: var(--os-radius-md); padding: 10px 12px; background: color-mix(in srgb, var(--bs-warning) 6%, transparent); font-size: var(--os-text-sm); }
    .aga-skipped-title { font-weight: 600; display: flex; align-items: center; gap: 6px; }
    .aga-skipped ul { margin: 6px 0 8px; padding-inline-start: 20px; }
    .aga-skipped-do-now { border: none; border-radius: var(--os-radius-sm); padding: 6px 14px; background: var(--bs-primary); color: var(--os-on-color); font-weight: 600; cursor: pointer; display: inline-flex; gap: 6px; align-items: center; transition: transform var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast), opacity var(--os-motion-duration-fast); }
    .aga-skipped-do-now:hover { transform: translateY(-1px); box-shadow: 0 4px 12px color-mix(in srgb, var(--bs-primary) 30%, transparent); }
    .aga-skipped-do-now:active { transform: translateY(0); }
    .aga-skipped-do-now:disabled { opacity: .55; cursor: default; transform: none; box-shadow: none; }
    .aga-approval-countdown { display: inline-flex; align-items: center; gap: 6px; font-size: var(--os-text-xs); font-weight: 600; color: var(--bs-secondary-color); }
    .aga-approval-countdown .aga-countdown-bar { width: 80px; height: 4px; border-radius: 2px; background: var(--bs-border-color); overflow: hidden; }
    .aga-approval-countdown .aga-countdown-fill { height: 100%; background: var(--bs-warning); transition: width 1s linear; }
    .aga-tool-status-badge.blocked { background: color-mix(in srgb, var(--bs-warning) 18%, transparent); color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    .aga-tool-why { display: flex; gap: 8px; align-items: baseline; font-size: var(--os-text-xs); color: var(--bs-secondary-color); }
    .aga-compaction-marker { display: flex; align-items: center; gap: 10px; margin: 10px 0; font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); }
    .aga-compaction-marker::before, .aga-compaction-marker::after { content: ""; flex: 1; border-block-start: 1px dashed var(--bs-border-color); }
    .aga-sidebar-header { padding: 12px 12px 10px; display: flex; flex-direction: column; gap: 10px; }
    .aga-sidebar-search-wrap { position: relative; display: flex; align-items: center; }
    .aga-sidebar-search { width: 100%; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); padding: 7px 28px 7px 12px; font-size: calc(var(--os-text-base) * 0.893); background: color-mix(in srgb, var(--bs-body-bg) 80%, transparent); color: var(--bs-body-color); transition: border-color var(--os-motion-duration-fast); }
    .aga-sidebar-search:focus { outline: none; border-color: var(--bs-primary); }
    .aga-sidebar-search-clear { position: absolute; inset-inline-end: 8px; border: none; background: transparent; color: var(--bs-secondary-color); display: none; align-items: center; justify-content: center; cursor: pointer; padding: 2px; font-size: var(--os-text-xs); }
    .aga-sidebar-search-clear:hover { color: var(--bs-body-color); }
    .aga-sidebar-filter-bar { position: relative; width: 100%; }
    .aga-sidebar-filter-btn { width: 100%; display: flex; align-items: center; gap: 8px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-button-radius); padding: 6px 10px; font-size: var(--os-text-xs); font-weight: var(--os-button-weight); background: color-mix(in srgb, var(--bs-body-bg) 80%, transparent); color: var(--bs-body-color); cursor: pointer; transition: all var(--os-motion-duration-fast); }
    .aga-sidebar-filter-btn:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); border-color: var(--bs-border-color); }
    .aga-sidebar-filter-current { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: var(--os-text-xs); }
    .aga-sidebar-filter-menu { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 30; background: var(--bs-body-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); padding: 5px; display: flex; flex-direction: column; gap: 2px; backdrop-filter: blur(20px); }
    .aga-sidebar-filter-opt { display: flex; align-items: center; gap: 8px; border: none; background: transparent; padding: 7px 10px; border-radius: var(--os-radius-sm); font-size: var(--os-text-xs); color: var(--bs-body-color); cursor: pointer; text-align: start; width: 100%; transition: background var(--os-motion-duration-fast); }
    .aga-sidebar-filter-opt:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .aga-sidebar-filter-opt.active { background: color-mix(in srgb, var(--bs-primary) 14%, transparent); color: var(--bs-primary); font-weight: 600; }
    .aga-sidebar-list { flex: 1; overflow-y: auto; padding: 0 8px 8px; display: flex; flex-direction: column; gap: 3px; position: relative; }
    .aga-sidebar-empty { padding: 20px 16px; text-align: center; font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-secondary-color); }
    .aga-sidebar-group { font-family: var(--os-sidebar-heading-font); font-size: var(--os-sidebar-heading-size); font-weight: var(--os-sidebar-heading-weight); text-transform: var(--os-sidebar-heading-transform); letter-spacing: var(--os-sidebar-heading-spacing); color: var(--os-sidebar-heading-color); padding: 10px var(--os-sidebar-item-pad-x) 4px; }
    .aga-sidebar-item { display: flex; flex-wrap: wrap; align-content: center; align-items: center; column-gap: 8px; row-gap: 1px; margin-block-end: var(--os-sidebar-gap); border-radius: var(--os-sidebar-item-radius); padding: 6px var(--os-sidebar-item-pad-x); cursor: pointer; transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast); border: 1px solid transparent; user-select: none; min-height: var(--os-sidebar-item-height); box-sizing: border-box; } /* UI kit tokens: same font, size and states as every sidebar */
    .aga-sidebar-item:hover { background: var(--os-sidebar-item-hover-bg); }
    .aga-sidebar-item.active { background: var(--os-sidebar-item-active-bg); border-color: color-mix(in srgb, var(--os-sidebar-item-active-color) 28%, transparent); }
    .aga-sidebar-item.active .aga-sidebar-item-title { color: var(--os-sidebar-item-active-color); font-weight: var(--os-sidebar-item-weight-active); }
    .aga-sidebar-item-title { flex: 1; min-width: 0; font-size: var(--os-sidebar-item-size); font-weight: var(--os-sidebar-item-weight); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--os-sidebar-item-color); }
    .aga-sidebar-item-badges { flex-shrink: 0; display: flex; align-items: center; gap: 4px; font-size: var(--os-text-2xs); }
    .aga-sidebar-unread-badge { background: var(--bs-primary); color: var(--os-on-color); border-radius: var(--os-radius-pill); padding: 0 5px; font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; line-height: 1.4; }
    .aga-sidebar-wake { color: var(--bs-warning); font-size: var(--os-text-2xs); }
    .aga-sidebar-item-meta { flex-shrink: 0; font-size: var(--os-text-2xs); color: var(--bs-secondary-color); opacity: .75; white-space: nowrap; }
    .aga-sidebar-item-menu-btn { flex-shrink: 0; border: none; background: transparent; color: var(--bs-secondary-color); padding: 2px 4px; border-radius: var(--os-button-radius); cursor: pointer; font-size: var(--os-text-xs); opacity: 0; transition: opacity var(--os-motion-duration-fast); }
    .aga-sidebar-item:hover .aga-sidebar-item-menu-btn { opacity: 1; }
    .aga-sidebar-item-menu-btn:hover { background: color-mix(in srgb, var(--bs-body-color) 12%, transparent); color: var(--bs-body-color); }
    .aga-sidebar-item-menu { position: absolute; z-index: 20; min-width: 150px; background: var(--bs-body-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); box-shadow: 0 10px 30px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); padding: 5px; display: flex; flex-direction: column; backdrop-filter: blur(16px); }
    .aga-sidebar-menu-item { display: flex; align-items: center; gap: 8px; border: none; background: transparent; padding: 8px 10px; border-radius: var(--os-radius-sm); font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-body-color); cursor: pointer; text-align: start; transition: background var(--os-motion-duration-fast); }
    .aga-sidebar-menu-item:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .aga-sidebar-menu-item.danger { color: var(--bs-danger); }
    .aga-sidebar-rename-input { width: 100%; font: inherit; font-size: var(--os-field-size); font-weight: 600; border: 1px solid var(--bs-primary); border-radius: var(--os-field-radius); padding: 2px 6px; background: var(--bs-body-bg); color: var(--bs-body-color); }
    .aga-sidebar-item:has(.aga-openable:focus-visible), .aga-sidebar-search-result:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: -2px; }
    .aga-sidebar-item .aga-openable { outline: none; }
    .aga-sidebar-item:focus-within .aga-sidebar-item-menu-btn { opacity: 1; }
    .aga-sidebar-search-result { display: flex; gap: 8px; padding: 8px; border-radius: var(--os-radius-sm); cursor: pointer; }
    .aga-sidebar-search-result:hover { background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); }
    .aga-sidebar-search-result i { flex-shrink: 0; margin-top: 2px; color: var(--bs-secondary-color); }
    .aga-sidebar-sr-body { min-width: 0; }
    .aga-sidebar-sr-title { font-size: calc(var(--os-text-base) * 0.893); font-weight: 600; }
    .aga-sidebar-sr-snippet { font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }

    .aga-messages { flex: 1; overflow-y: auto; padding: 24px 20px 20px; display: flex; flex-direction: column; gap: 20px; position: relative; }

    .aga-files { display: flex; flex-wrap: wrap; gap: 6px; min-inline-size: 0; }
    .aga-files[hidden] { display: none; }
    .aga-bubble > div + .aga-files { margin-block-start: 6px; }
    .aga-file, .aga-file.aga-shown-open { display: inline-flex; align-items: center; gap: 6px; max-inline-size: 100%; min-inline-size: 0; padding: 3px 10px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); color: inherit; font-size: var(--os-text-sm); }
    .aga-file > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .aga-file > button { display: inline-flex; align-items: center; justify-content: center; inline-size: 24px; block-size: 24px; margin-inline-end: -6px; border: 0; border-radius: 50%; background: transparent; color: inherit; font-size: var(--os-text-xs); }
    .aga-file > button:hover { background: color-mix(in srgb, var(--bs-body-color) 14%, transparent); }
    .aga-file > button:active { transform: scale(.94); }
    .aga-file > button:focus-visible { outline: 2px solid var(--bs-primary); }
    .aga-composer-note { color: var(--bs-secondary-color); font-size: var(--os-text-sm); }
    .aga-composer-note[hidden] { display: none; }
    .aga-sidebar-working { display: inline-block; inline-size: 8px; block-size: 8px; border-radius: 50%; background: var(--bs-primary); animation: aga-working 1.4s ease-in-out infinite; }
    @keyframes aga-working { 50% { opacity: .3; } }
    @media (prefers-reduced-motion: reduce) { .aga-sidebar-working { animation: none; } }
    .aga-sidebar-draft { color: var(--bs-secondary-color); font-style: italic; }
    .aga-load-problem { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 8px 12px; padding: 10px 14px; color: var(--bs-secondary-color); font-size: var(--os-text-sm); text-align: center; overflow-wrap: anywhere; }
    .aga-load-problem.whole { flex-direction: column; margin: auto; max-inline-size: 420px; padding-block: 32px; font-size: var(--os-text-base); }
    .aga-load-problem > i { color: var(--bs-warning); }
    .aga-load-problem.whole > i { font-size: calc(var(--os-text-base) * 2); }
    .aga-load-problem button { min-block-size: var(--os-field-height); padding-inline: 14px; border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-sm); background: var(--bs-secondary-bg); color: var(--bs-body-color); font: inherit; font-weight: var(--os-button-weight); }
    .aga-load-problem button:hover { background: color-mix(in srgb, var(--bs-body-color) 12%, var(--bs-secondary-bg)); }
    .aga-load-problem button:active { transform: translateY(1px); }
    .aga-empty { margin: auto; padding: 32px clamp(4px, 4cqi, 20px); box-sizing: border-box; inline-size: 100%; min-inline-size: 0; text-align: center; color: var(--bs-secondary-color); max-width: 420px; display: flex; flex-direction: column; align-items: center; gap: 12px; }
    .aga-empty-icon-wrap { width: 56px; height: 56px; border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-primary) 15%, transparent); border: 1px solid color-mix(in srgb, var(--bs-primary) 30%, transparent); display: flex; align-items: center; justify-content: center; font-size: calc(var(--os-text-base) * 1.857); color: var(--bs-primary); box-shadow: 0 8px 24px color-mix(in srgb, var(--bs-primary) 18%, transparent); }
    .aga-empty-title { font-size: var(--os-text-md); font-weight: 700; color: var(--bs-body-color); }
    .aga-empty-sub { font-size: calc(var(--os-text-base) * 0.964); line-height: 1.5; }
    /* The welcome shrinks with the window: it fills the width up to 420 px and its text wraps. */
    .aga-empty-title, .aga-empty-sub { max-inline-size: 100%; overflow-wrap: anywhere; }

    .aga-row { display: flex; gap: 12px; width: 100%; max-width: 860px; margin: 0 auto; box-sizing: border-box; }
    /* No content-visibility on rows. In WebKitGTK it laid out each row as it scrolled
       into view: a 146-row chat scrolled at 35 ms a frame (p95 50), 17 ms (60 fps) without it. */
    .aga-row.user { justify-content: flex-end; }
    .aga-row.assistant { justify-content: flex-start; }


    .aga-col { display: flex; flex-direction: column; gap: 5px; min-width: 0; max-width: 88%; }
    .aga-row.user .aga-col { align-items: flex-end; }
    .aga-row.user .aga-bubble { max-inline-size: 100%; min-inline-size: 0; } /* a long file name is shortened, the message stays in the window */

    .aga-bubble { padding: 13px 18px; border-radius: var(--os-radius-md); font-family: var(--app-font-content); font-size: var(--app-font-content-size); line-height: 1.55; word-break: break-word; }
    .aga-bubble.user { background: var(--bs-primary); color: var(--os-on-color); border-end-end-radius: 4px; white-space: pre-wrap; box-shadow: 0 4px 16px color-mix(in srgb, var(--bs-primary) 30%, transparent); }
    .aga-bubble.assistant { background: color-mix(in srgb, var(--bs-secondary-bg) 80%, transparent); color: var(--bs-body-color); border: 1px solid var(--bs-border-color-translucent); backdrop-filter: blur(12px); border-end-start-radius: 4px; box-shadow: 0 4px 16px color-mix(in srgb, var(--os-shadow-color) 12%, transparent); }
    .aga-bubble.system { background: transparent; border: 1px dashed var(--bs-border-color); color: var(--bs-secondary-color); font-size: calc(var(--app-font-content-size) * 0.893); }
    .aga-bubble.pending { padding: 14px 18px; }
    /* Calmer type -- the user's words in a soft tinted bubble, the Assistant's
       answer as plain readable text (no box), at 15/1.6. */
    .aga-bubble.user { background: color-mix(in srgb, var(--bs-primary) 20%, var(--bs-secondary-bg)); color: var(--bs-body-color); border: 1px solid color-mix(in srgb, var(--bs-primary) 28%, transparent); box-shadow: none; }
    .aga-bubble.assistant { background: transparent; border: 0; box-shadow: none; backdrop-filter: none; padding: 4px 2px; font-size: calc(var(--app-font-content-size) * 1.071); line-height: 1.6; }
    .aga-bubble.assistant.pending { padding: 8px 2px; }
    .aga-row.assistant .aga-col { max-width: min(100%, 760px); flex: 1; }
    .aga-bubble.assistant :is(p, ul, ol, pre, blockquote, table) { margin-block: 0 .7em; }
    .aga-bubble.assistant :is(h1, h2, h3, h4) { font-size: 1.05em; font-weight: 700; margin-block: 1em .4em; }
    .aga-bubble.assistant :not(pre) > code { font-size: .88em; padding: .1em .35em; border-radius: var(--os-radius-xs); background: color-mix(in srgb, var(--bs-body-color) 9%, transparent); }
    .aga-bubble.assistant pre { border-radius: var(--os-radius-sm); padding: 10px 12px; overflow: auto; font-size: var(--os-text-sm); line-height: 1.5; background: color-mix(in srgb, var(--bs-body-color) 6%, var(--bs-body-bg)); border: 1px solid var(--bs-border-color-translucent); }
    .aga-bubble.assistant a { color: var(--bs-link-color, var(--bs-primary)); text-underline-offset: 2px; }

    /* Queued Follow-Up Message Card */
    .aga-row.queued-row { opacity: 0.92; }
    .aga-running-step { display: flex; align-items: center; gap: 8px; margin: 0 16px 6px; padding: 6px 10px; border-radius: var(--os-radius-sm); font-size: var(--os-text-xs); color: var(--bs-secondary-color); background: color-mix(in srgb, var(--bs-primary) 8%, transparent); border: 1px solid color-mix(in srgb, var(--bs-primary) 20%, transparent); animation: aga-fade-in var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .aga-running-step[hidden] { display: none; }
    .aga-running-step-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .aga-running-step-interrupt { border: 1px solid color-mix(in srgb, var(--bs-primary) 40%, transparent); background: transparent; color: var(--bs-primary); border-radius: var(--os-radius-sm); padding: 2px 10px; font-size: var(--os-text-xs); cursor: pointer; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-running-step-interrupt:hover { background: color-mix(in srgb, var(--bs-primary) 14%, transparent); }
    .aga-running-step-interrupt:active { transform: scale(.95); }
    .aga-running-step-interrupt[hidden] { display: none; }
    @media (prefers-reduced-motion: reduce) { .aga-running-step { animation: none; } }
    .aga-stop-all-btn { border: none; background: transparent; color: var(--bs-danger); width: 34px; height: 34px; border-radius: var(--os-radius-sm); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: background var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-stop-all-btn:hover { background: color-mix(in srgb, var(--bs-danger) 14%, transparent); }
    .aga-stop-all-btn:active { transform: scale(.92); }
    .aga-stop-all-btn[hidden] { display: none; }
    .aga-bubble.user.queued { background: color-mix(in srgb, var(--bs-primary) 12%, var(--bs-secondary-bg)) !important; color: var(--bs-body-color) !important; border: 1.5px dashed color-mix(in srgb, var(--bs-primary) 55%, var(--bs-border-color)) !important; box-shadow: 0 2px 12px color-mix(in srgb, var(--os-shadow-color) 8%, transparent) !important; padding: 10px 14px !important; min-width: 220px; border-end-end-radius: 16px !important; }
    .aga-queued-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; padding-bottom: 5px; border-bottom: 1px dashed color-mix(in srgb, var(--bs-primary) 30%, transparent); font-size: calc(var(--os-text-base) * 0.821); font-weight: 600; color: var(--bs-primary); }
    .aga-queued-title { display: inline-flex; align-items: center; gap: 5px; }
    .aga-queued-cancel-btn { border: none; background: transparent; color: var(--bs-secondary-color); cursor: pointer; padding: 2px 6px; border-radius: var(--os-button-radius); font-size: var(--os-text-2xs); transition: all var(--os-motion-duration-fast); display: inline-flex; align-items: center; justify-content: center; }
    .aga-queued-cancel-btn:hover { background: color-mix(in srgb, var(--bs-danger) 15%, transparent); color: var(--bs-danger); }
    .aga-queued-content { font-size: calc(var(--os-text-base) * 0.964); line-height: 1.45; white-space: pre-wrap; word-break: break-word; color: var(--bs-body-color); }


    /* Richer markdown styling */
    .aga-bubble > :first-child, .aga-bubble > .aga-said:first-child > :first-child { margin-block-start: 0; }
    .aga-bubble > :last-child, .aga-bubble > .aga-said:last-child > :last-child { margin-block-end: 0; }
    .aga-bubble p { margin-block: 0.5em; line-height: 1.55; }
    .aga-bubble h1, .aga-bubble h2, .aga-bubble h3, .aga-bubble h4 { margin-block: 0.7em 0.35em; line-height: 1.3; font-weight: 700; color: var(--bs-emphasis-color, var(--bs-body-color)); }
    .aga-bubble h1 { font-size: 1.25em; } .aga-bubble h2 { font-size: 1.15em; } .aga-bubble h3 { font-size: 1.05em; } .aga-bubble h4 { font-size: 1em; }
    .aga-bubble h1, .aga-bubble h2 { border-block-end: 1px solid var(--bs-border-color-translucent); padding-block-end: 0.25em; }
    .aga-bubble strong { color: var(--bs-primary); font-weight: 700; }
    .aga-bubble em { color: color-mix(in srgb, var(--bs-body-color) 85%, var(--bs-primary)); }
    .aga-bubble a { color: var(--bs-primary); text-decoration: underline; text-underline-offset: 2px; }
    .aga-bubble a:hover { color: color-mix(in srgb, var(--bs-primary) 80%, var(--os-on-color)); }
    .aga-bubble pre { background: var(--bs-body-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); padding: 10px 12px; overflow-x: auto; font-size: var(--os-text-sm); margin-block: 0.6em; }
    .aga-bubble code { font-family: var(--bs-font-monospace, monospace); }
    .aga-bubble :not(pre) > code { background: color-mix(in srgb, var(--bs-primary) 14%, transparent); color: color-mix(in srgb, var(--bs-primary) 70%, var(--bs-body-color)); border-radius: var(--os-radius-xs); padding: 1px 5px; }
    .aga-bubble ul, .aga-bubble ol { padding-inline-start: 22px; margin-block: 0.5em; }
    .aga-bubble li { margin-block: 0.2em; line-height: 1.5; }
    .aga-bubble li::marker { color: var(--bs-primary); }
    .aga-bubble blockquote { border-inline-start: 3px solid var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 6%, transparent); margin-inline: 0; margin-block: 0.6em; padding: 0.4em 0.8em; border-radius: 0 6px 6px 0; color: var(--bs-secondary-color); }
    .aga-bubble blockquote > :first-child { margin-block-start: 0; }
    .aga-bubble blockquote > :last-child { margin-block-end: 0; }
    .aga-bubble table { border-collapse: collapse; font-size: var(--os-text-sm); margin-block: 0.6em; display: block; max-inline-size: 100%; overflow-x: auto; }
    .aga-bubble :is(th, td) { word-break: normal; overflow-wrap: normal; min-inline-size: 6em; }
    .aga-bubble th { background: color-mix(in srgb, var(--bs-primary) 10%, transparent); font-weight: 700; }
    .aga-bubble th, .aga-bubble td { border: 1px solid var(--bs-border-color-translucent); padding: 6px 10px; text-align: start; }
    .aga-bubble hr { border: none; border-block-start: 1px solid var(--bs-border-color-translucent); margin-block: 0.8em; }

    @keyframes aga-highlight-pulse { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--bs-primary) 0%, transparent); } 30% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--bs-primary) 45%, transparent); } }
    .aga-row-highlight .aga-bubble { animation: aga-highlight-pulse 2s var(--os-motion-easing-standard); }

    .aga-typing { display: inline-flex; gap: 4px; align-items: center; }
    .aga-typing span { inline-size: 6px; block-size: 6px; border-radius: 50%; background: var(--bs-secondary-color); animation: aga-bounce 1.1s infinite ease-in-out; }
    .aga-typing span:nth-child(2) { animation-delay: .15s; }
    .aga-typing span:nth-child(3) { animation-delay: .3s; }
    .aga-still-working { margin-block-start: 8px; opacity: .7; }
    .aga-model-status { font-size: var(--os-text-xs); color: var(--bs-secondary-color); margin-block-end: 6px; }
    .aga-quality-note-text { margin-block-end: 6px; }
    .aga-quality-note-dismiss-btn { font-size: calc(var(--os-text-base) * 0.821); padding: 2px 8px; border-radius: var(--os-button-radius); border: 1px solid var(--bs-border-color); background: transparent; color: var(--bs-secondary-color); cursor: pointer; }
    .aga-quality-note-dismiss-btn:hover:not(:disabled) { background: var(--bs-tertiary-bg); }
    .aga-quality-note-dismiss-btn:disabled { opacity: .55; cursor: default; }
    @keyframes aga-bounce { 0%, 60%, 100% { transform: translateY(0); opacity: .5; } 30% { transform: translateY(-4px); opacity: 1; } }

    .aga-meta { display: flex; align-items: center; gap: 4px; font-size: var(--os-text-2xs); color: var(--bs-secondary-color); min-height: 18px; }
    .aga-time { opacity: .8; }
    .aga-meta-queued { display: inline-flex; align-items: center; gap: 4px; font-size: var(--os-text-2xs); font-weight: 600; color: var(--bs-warning, #f59e0b); background: color-mix(in srgb, var(--bs-warning, #f59e0b) 12%, transparent); padding: 1px 6px; border-radius: var(--os-radius-sm); }
    .aga-queued-cancel-btn { color: var(--bs-danger, #ef4444) !important; padding: 2px 4px !important; margin-inline-start: 2px; }
    .aga-queued-cancel-btn:hover { background: color-mix(in srgb, var(--bs-danger, #ef4444) 15%, transparent) !important; }
    .aga-meta-btn { border: none; background: transparent; color: var(--bs-secondary-color); cursor: pointer; padding: 2px 4px; border-radius: var(--os-button-radius); font-size: var(--os-text-xs); display: inline-flex; }
    .aga-meta-btn:hover { background: var(--bs-secondary-bg); color: var(--bs-body-color); }

    .aga-scroll-bottom { position: absolute; inset-block-end: 88px; inset-inline-end: 22px; border: 1px solid var(--bs-border-color-translucent); background: var(--bs-body-bg); color: var(--bs-body-color); border-radius: 50%; inline-size: 36px; block-size: 36px; display: flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: 0 4px 12px color-mix(in srgb, var(--os-shadow-color) 20%, transparent); z-index: 5; transition: transform var(--os-motion-duration-fast); }
    .aga-scroll-bottom:hover { transform: scale(1.08); }

    /* --- Docked approval: one line + Approve/Deny; details and Remember fold --- */
    /* An approval is never see-through: its entry only slides (aga-rise, no fade). A fade begun while the
       window was hidden (a resident window kept ready) stayed at opacity 0 on screen: the card was there,
       clickable and answered, and no frame showed it (2026-12-10 s12; reproduced on a test VM). */
    .aga-approval-container { width: 100%; max-width: 860px; margin: 0 auto; box-sizing: border-box; padding: 6px 20px; animation: aga-rise var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .aga-approval-banner { border: 1px solid color-mix(in srgb, var(--bs-warning) 40%, var(--bs-border-color)); border-radius: var(--os-radius-md); padding: 10px 12px; background: color-mix(in srgb, var(--bs-warning) 8%, var(--bs-secondary-bg)); box-shadow: 0 6px 22px color-mix(in srgb, var(--os-shadow-color) 22%, transparent); display: flex; flex-direction: column; gap: 8px; font-size: var(--os-text-sm); }
    .aga-approval-line { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .aga-approval-icon { color: var(--bs-warning); font-size: calc(var(--os-text-base) * 1.071); flex-shrink: 0; }
    /* Shown whole: the question stays, what the call does scrolls, and the buttons below never leave the window. */
    .aga-approval-line:has(.is-whole) { flex-wrap: wrap; }
    .aga-approval-line .aga-approval-what.is-whole { flex-basis: calc(100% - 3em); overflow: visible; white-space: normal; overflow-wrap: anywhere; }
    .aga-approval-question { display: block; margin-block-end: 4px; }
    .aga-approval-does { display: block; max-block-size: min(24vh, 14em); overflow-y: auto; overscroll-behavior: contain; }
    .aga-approval-does:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-approval-what { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .aga-risk-tag { flex-shrink: 0; font-size: var(--os-text-2xs); font-weight: 600; border-radius: var(--os-radius-sm); padding: 1px 7px; background: color-mix(in srgb, var(--bs-warning) 22%, transparent); color: var(--bs-warning-text-emphasis, var(--bs-warning)); }
    .aga-risk-tag[data-risk="read"] { background: color-mix(in srgb, var(--bs-success) 20%, transparent); color: var(--bs-success-text-emphasis, var(--bs-success)); }
    .aga-risk-tag[data-risk="outward"] { background: color-mix(in srgb, var(--bs-info) 20%, transparent); color: var(--bs-info-text-emphasis, var(--bs-info)); }
    .aga-risk-tag[data-risk="destructive"], .aga-risk-tag[data-risk="privileged"] { background: color-mix(in srgb, var(--bs-danger) 20%, transparent); color: var(--bs-danger-text-emphasis, var(--bs-danger)); }
    .aga-approval-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .aga-approval-spacer { flex: 1; }
    .aga-approval-banner button { font: inherit; font-size: var(--os-text-sm); border-radius: var(--os-radius-sm); padding: 6px 14px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--bs-border-color-translucent); background: transparent; color: var(--bs-body-color); transition: background var(--os-motion-duration-fast), filter var(--os-motion-duration-fast), transform var(--os-motion-duration-fast); }
    .aga-approval-banner button:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
    .aga-approval-banner button:active { transform: translateY(1px); }
    .aga-approval-banner button:focus-visible, .aga-remember-pattern:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: 1px; }
    .aga-approval-banner .aga-approve-once, .aga-approval-banner .aga-approve-remember { background: var(--bs-primary); border-color: transparent; color: var(--os-on-color); font-weight: 600; }
    .aga-approval-banner .aga-approve-once:hover, .aga-approval-banner .aga-approve-remember:hover { background: var(--bs-primary); filter: brightness(1.1); }
    .aga-approval-banner .aga-approval-note.is-unchecked { color: var(--bs-body-color); font-weight: 600; border-inline-start: 3px solid var(--os-warning); padding-inline-start: 8px; }
    .aga-approval-banner .aga-approval-note { flex: none; font-size: 0.8rem; color: var(--bs-secondary-color); }
    .aga-approval-banner .aga-approval-toggle { border-color: transparent; color: var(--bs-secondary-color); padding-inline: 8px; }
    .aga-approval-toggle[aria-expanded="true"] { color: var(--bs-body-color); }
    .aga-approval-toggle[aria-expanded="true"] i { transform: rotate(180deg); }
    .aga-approval-toggle i { font-size: var(--os-text-2xs); transition: transform var(--os-motion-duration-fast); }
    .aga-approval-panel { border-top: 1px solid var(--bs-border-color-translucent); padding-top: 8px; animation: aga-fade-in var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .aga-approval-panel[hidden] { display: none; }
    .aga-approval-meta { font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); margin-bottom: 4px; font-family: var(--bs-font-monospace, monospace); }
    .aga-approval-code { margin: 0; max-block-size: 220px; overflow: auto; background: var(--bs-body-bg); border-radius: var(--os-radius-sm); padding: 8px 10px; font-family: var(--bs-font-monospace, monospace); font-size: var(--os-text-xs); line-height: 1.5; white-space: pre; }
    ol.aga-approval-code { padding-inline-start: 3.2em; }
    .aga-approval-plan { margin-block-start: 8px; }
    .aga-approval-plan-summary { margin: 0 0 6px; font-weight: 500; }
    .aga-approval-plan-items { margin: 0; padding-inline-start: 1.2em; max-block-size: 180px; overflow: auto; line-height: 1.5; }
    .aga-approval-plan-subject { color: var(--bs-secondary-color); overflow-wrap: anywhere; }
    ol.aga-approval-code li::marker { color: var(--bs-secondary-color); }
    .aga-remember-body { display: flex; flex-direction: column; gap: 8px; }
    .aga-remember-label { font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-secondary-color); }
    .aga-remember-pattern { font-family: var(--bs-font-monospace, monospace); font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-body-color); background: var(--bs-body-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); padding: 6px 9px; }
    .aga-remember-exact { margin: 0; color: var(--bs-secondary-color); font-size: calc(var(--os-text-base) * 0.893); }
    .aga-remember-where { display: flex; align-items: center; gap: 6px; font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-secondary-color); }
    .aga-remember-actions { display: flex; gap: 8px; flex-wrap: wrap; }

    /* --- Turn trace: text and steers between rebuilt tool groups --- */
    .aga-wake-row { justify-content: center; }
    .aga-wake-marker { display: flex; gap: 10px; align-items: flex-start; max-inline-size: 640px; inline-size: 100%; padding: 8px 12px; border-radius: var(--os-radius-md); border: 1px dashed color-mix(in srgb, var(--bs-warning) 45%, transparent); background: color-mix(in srgb, var(--bs-warning) 6%, transparent); font-size: calc(var(--os-text-base) * 0.893); }
    .aga-wake-marker > i { color: var(--bs-warning); margin-block-start: 2px; }
    .aga-wake-body { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .aga-wake-head { display: flex; gap: 8px; flex-wrap: wrap; align-items: baseline; font-weight: 600; }
    .aga-wake-reason { font-weight: 400; color: var(--bs-secondary-color); }
    .aga-wake-time { font-weight: 400; color: var(--bs-secondary-color); margin-inline-start: auto; font-size: var(--os-text-2xs); }
    .aga-wake-instruction { color: var(--bs-body-color); white-space: pre-wrap; overflow-wrap: anywhere; }
    .aga-trace-text { margin-block: 4px 8px; }
    .aga-trace-text > :last-child, .aga-trace-text > .aga-said:last-child > :last-child { margin-block-end: 0; }
    .aga-steer-inline { display: flex; align-items: baseline; gap: 8px; margin-block: 6px 10px; padding: 6px 10px; border-inline-start: 2px solid var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 7%, transparent); border-radius: 0 8px 8px 0; font-size: var(--os-text-sm); }
    .aga-steer-inline i { color: var(--bs-primary); }
    .aga-steer-inline-label { color: var(--bs-secondary-color); font-size: var(--os-text-xs); white-space: nowrap; }
    .aga-steer-inline-text { white-space: pre-wrap; }
    .aga-tool-group-detail { font-weight: 400; color: var(--bs-secondary-color); margin-inline-start: 8px; }

    /* --- Floating header + scrollbars --- */
    .aga-topbar { position: absolute; inset-block-start: 0; inset-inline: 0; z-index: 6; background: color-mix(in srgb, var(--bs-body-bg) 72%, transparent); backdrop-filter: blur(18px) saturate(1.4); -webkit-backdrop-filter: blur(18px) saturate(1.4); }
    .aga-main .aga-messages { padding-block-start: calc(var(--aga-top-h, 44px) + 16px); scroll-padding-block-start: calc(var(--aga-top-h, 44px) + 8px); }
    .aga-host * { scrollbar-width: thin; scrollbar-color: color-mix(in srgb, var(--bs-body-color) 22%, transparent) transparent; }
    .aga-host *::-webkit-scrollbar { inline-size: 8px; block-size: 8px; }
    .aga-host *::-webkit-scrollbar-track { background: transparent; }
    .aga-host *::-webkit-scrollbar-thumb { background: color-mix(in srgb, var(--bs-body-color) 22%, transparent); border-radius: var(--os-radius-sm); border: 2px solid transparent; background-clip: padding-box; }
    .aga-host *::-webkit-scrollbar-thumb:hover { background-color: color-mix(in srgb, var(--bs-body-color) 36%, transparent); }
    .aga-messages { scrollbar-color: transparent transparent; outline: none; }
    .aga-messages::-webkit-scrollbar-thumb { background-color: transparent; }
    .aga-messages:hover, .aga-messages:focus-within, .aga-messages:focus-visible { scrollbar-color: color-mix(in srgb, var(--bs-body-color) 22%, transparent) transparent; }
    .aga-messages:hover::-webkit-scrollbar-thumb, .aga-messages:focus-within::-webkit-scrollbar-thumb, .aga-messages:focus-visible::-webkit-scrollbar-thumb { background-color: color-mix(in srgb, var(--bs-body-color) 22%, transparent); }
    .aga-history-loader { align-self: center; font-size: var(--os-text-xs); color: var(--bs-secondary-color); padding: 4px 10px; }

    /* --- Composer Section --- */
    .aga-composer { display: flex; flex-direction: column; gap: 6px; align-items: center; justify-content: center; width: 100%; padding: 10px 20px 14px; border-block-start: 1px solid var(--bs-border-color-translucent); background: color-mix(in srgb, var(--bs-body-bg) 95%, transparent); backdrop-filter: blur(20px); position: relative; box-sizing: border-box; }
    .aga-composer-container { width: 100%; max-width: 860px; margin: 0 auto; display: flex; align-items: flex-end; gap: 8px; background: color-mix(in srgb, var(--bs-secondary-bg) 85%, transparent); border: 1px solid var(--bs-border-color); border-radius: var(--os-radius-lg); padding: 6px 12px; box-shadow: 0 6px 24px color-mix(in srgb, var(--os-shadow-color) 18%, transparent); backdrop-filter: blur(16px); transition: border-color var(--os-motion-duration-base), box-shadow var(--os-motion-duration-base); }
    .aga-composer-container:focus-within { border-color: var(--bs-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--bs-primary) 22%, transparent), 0 8px 30px color-mix(in srgb, var(--os-shadow-color) 28%, transparent); }
    .aga-composer-container.drag-over { border-color: var(--bs-primary); background: color-mix(in srgb, var(--bs-primary) 12%, var(--bs-secondary-bg)); }
    .aga-input { flex: 1; resize: none; box-sizing: border-box; overflow: hidden; scrollbar-width: thin; max-block-size: 160px; min-block-size: var(--os-field-height); border: 0 !important; outline: 0 !important; box-shadow: none !important; padding: 8px 10px; background: transparent !important; color: var(--bs-body-color); font: inherit; line-height: 1.45; }
    .aga-input:focus, .aga-input:focus-visible, .aga-input:active { outline: 0 !important; border: 0 !important; box-shadow: none !important; background: transparent !important; }
    .aga-input:disabled { opacity: .6; }
    .aga-send-btn, .aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn { border: none; border-radius: 50%; inline-size: 38px; block-size: 38px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; cursor: pointer; font-size: calc(var(--os-text-base) * 1.071); transition: transform var(--os-motion-duration-fast), background var(--os-motion-duration-fast); }
    .aga-send-btn { background: var(--bs-primary); color: var(--os-on-color); box-shadow: 0 3px 10px color-mix(in srgb, var(--bs-primary) 40%, transparent); }
    .aga-send-btn:hover { transform: scale(1.06); }
    .aga-send-btn:disabled, .aga-mic-btn:disabled, .aga-voicemode-btn:disabled, .aga-attach-btn:disabled { opacity: .45; cursor: not-allowed; box-shadow: none; pointer-events: auto; }
    .aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); color: var(--bs-body-color); }
    .aga-mic-btn:hover, .aga-voicemode-btn:hover, .aga-attach-btn:hover { background: color-mix(in srgb, var(--bs-body-color) 14%, transparent); transform: scale(1.05); }
    .aga-mic-btn.recording { background: var(--bs-danger); color: var(--os-on-color); animation: aga-pulse 1.2s infinite; }
    .aga-voicemode-btn.active { background: linear-gradient(135deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 70%, var(--bs-info))); color: var(--os-on-color); box-shadow: 0 0 14px color-mix(in srgb, var(--bs-primary) 50%, transparent); }
    @keyframes aga-pulse { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--os-danger) 50%, transparent); } 50% { box-shadow: 0 0 0 6px transparent; } }
    /* --- Chat view without a header; the conversation runs to the window's bottom --- */
    .aga-sidebar { inline-size: clamp(250px, 30cqi, 340px); }
    .aga-topbar { background: none; backdrop-filter: none; -webkit-backdrop-filter: none; pointer-events: none; }
    .aga-topbar > * { pointer-events: auto; }
    .aga-main .aga-messages { padding-block: calc(var(--aga-top-h, 0px) + 20px) calc(var(--aga-dock-h, 140px) + 16px); scroll-padding-block: calc(var(--aga-top-h, 0px) + 8px) calc(var(--aga-dock-h, 140px) + 8px); }
    .aga-dock { position: absolute; inset-inline: 0; inset-block-end: 0; z-index: 6; display: flex; flex-direction: column; pointer-events: none; background: linear-gradient(to top, var(--bs-body-bg) 55%, color-mix(in srgb, var(--bs-body-bg) 0%, transparent)); padding-block-start: 22px; }
    .aga-dock > * { pointer-events: auto; }
    .aga-scroll-bottom { inset-block-end: calc(var(--aga-dock-h, 140px) + 10px); inset-inline: 0; margin-inline: auto; }
    .aga-composer { border-block-start: 0; background: transparent; backdrop-filter: none; padding: 0 20px 12px; gap: 4px; }
    .aga-composer-container { flex-direction: column; align-items: stretch; gap: 2px; padding: 8px 8px 6px 14px; border-radius: calc(var(--os-radius-lg) * 1.25); background: color-mix(in srgb, var(--bs-secondary-bg) 92%, var(--bs-body-bg)); border-color: var(--bs-border-color-translucent); box-shadow: 0 8px 28px color-mix(in srgb, var(--os-shadow-color) 16%, transparent); }
    /* The container is a column: flex: 1 (basis 0%) would pin the box at its one-row content height
     and ignore _autoGrow's inline height, clipping every wrapped line. It sizes to its own height;
     six lines (padding comes from the theme's textarea rule) before it scrolls. */
    .aga-composer-container .aga-input { flex: 0 0 auto; inline-size: 100%; min-block-size: 44px; max-block-size: calc(6lh + 2 * var(--os-space-2, 8px)); font-size: calc(var(--app-font-content-size, var(--os-text-base)) * 1.0); }
    .aga-composer-actions { display: flex; align-items: center; gap: 4px; }
    .aga-composer-actions :is(.aga-mic-btn, .aga-voicemode-btn).not-ready { opacity: .6; }
    .aga-composer-actions-end { display: flex; align-items: center; gap: 4px; margin-inline-start: auto; }
    .aga-composer-actions :is(.aga-send-btn, .aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn, .aga-stop-all-btn) { inline-size: 34px; block-size: 34px; font-size: var(--os-text-base); }
    .aga-composer-actions :is(.aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn) { background: transparent; color: var(--bs-secondary-color); }
    .aga-composer-actions :is(.aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn):hover { background: color-mix(in srgb, var(--bs-body-color) 9%, transparent); color: var(--bs-body-color); }
    .aga-composer-actions .aga-mic-btn.recording { background: var(--bs-danger); color: var(--os-on-color); }
    .aga-composer-actions .aga-voicemode-btn.active { color: var(--os-on-color); }
    /* Time, copy and read-aloud show on hover or keyboard focus; retry, continue and queued stay. */
    .aga-row .aga-meta > :is(.aga-time, .aga-meta-btn:not(.aga-retry-btn):not(.aga-continue-btn):not(.aga-queued-cancel-btn), .aga-meta-voice-indicator) { opacity: 0; transition: opacity var(--os-motion-duration-fast); }
    .aga-row:is(:hover, :focus-within) .aga-meta > * { opacity: 1; }
    @media (hover: none) { .aga-row .aga-meta > * { opacity: 1; } }
    @container aga (max-width: 679px) {
      .aga-host .aga-composer { padding-inline: 8px; padding-block-end: 8px; }
      .aga-host .aga-composer-actions .aga-context-meter .aga-context-text, .aga-host .aga-composer-actions .aga-compact-btn > span { display: none; }
      .aga-host .aga-composer-actions .aga-context-meter .aga-context-track { inline-size: 36px; }
      /* Narrow windows are often touched: every composer control keeps a 40 px target. */
      .aga-host .aga-composer-actions :is(.aga-send-btn, .aga-mic-btn, .aga-voicemode-btn, .aga-attach-btn, .aga-stop-all-btn) { inline-size: 40px; block-size: 40px; }
      .aga-host .aga-composer-actions .agc-trigger { block-size: 40px; }
    }

    /* A low window with a question waiting: the draft shows one line and scrolls, so that the question isn't pushed out
       at the top. If it still doesn't fit (large text, a long language), the card scrolls and its buttons stay. */
    @media (max-height: 640px) {
      .aga-dock:has(.aga-approval-banner) { max-block-size: 100%; padding-block-start: 0; }
      .aga-dock:has(.aga-approval-banner) > * { flex: none; }
      .aga-dock:has(.aga-approval-banner) > .aga-approval-container { flex: 0 1 auto; min-block-size: 0; padding-block: 0; overflow-y: auto; }
      .aga-dock .aga-approval-banner { gap: 4px; padding-block: 6px; }
      .aga-dock:has(.aga-approval-banner) .aga-approval-actions { position: sticky; inset-block-end: 0; z-index: 1; background: color-mix(in srgb, var(--bs-warning) 8%, var(--bs-secondary-bg)); }
      .aga-dock:has(.aga-approval-banner) .aga-input { max-block-size: calc(1lh + 2 * var(--os-space-2, 8px)); overflow-y: auto; }
    }

    /* --- Outer Tool Execution Accordion (DirectToolGroup style) --- */
    .aga-tool-group { margin-block: 8px 12px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-body-bg) 60%, var(--bs-secondary-bg)); overflow: hidden; font-size: calc(var(--os-text-base) * 0.893); transition: border-color var(--os-motion-duration-fast); }
    .aga-tool-group.open { border-color: color-mix(in srgb, var(--bs-primary) 35%, var(--bs-border-color)); }
    .aga-tool-group-header { display: flex; align-items: center; gap: 8px; padding: 8px 12px; cursor: pointer; user-select: none; color: var(--bs-secondary-color); transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast); }
    .aga-tool-group-header:focus-visible, .aga-tool-row-header:focus-visible { outline: 2px solid var(--bs-primary); outline-offset: -2px; border-radius: var(--os-radius-sm); }
    .aga-tool-group-header:hover { background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); color: var(--bs-body-color); }
    .aga-tool-group-chevron { font-size: var(--os-text-2xs); transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard); flex-shrink: 0; }
    .aga-tool-group.open .aga-tool-group-chevron { transform: rotate(90deg); }
    .aga-tool-group-summary { flex: 1; font-weight: 600; font-size: calc(var(--os-text-base) * 0.893); color: var(--bs-body-color); display: flex; align-items: center; gap: 6px; }
    .aga-tool-group-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; background: var(--bs-secondary-color); }
    .aga-tool-group-dot.running { background: var(--bs-warning); box-shadow: 0 0 8px color-mix(in srgb, var(--bs-warning) 60%, transparent); animation: dtg-pulse 1.2s infinite; }
    .aga-tool-group-dot.done { background: var(--bs-success); }
    .aga-tool-group-dot.failed { background: var(--bs-danger); }
    @keyframes dtg-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(1.3); } }

    .aga-tool-group-body { display: none; padding: 4px 10px 10px; border-block-start: 1px solid var(--bs-border-color-translucent); flex-direction: column; gap: 6px; }
    .aga-tool-group.open .aga-tool-group-body { display: flex; }

    .aga-tool-row { display: flex; flex-direction: column; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); background: var(--bs-body-bg); padding: 7px 10px; gap: 4px; }
    .aga-tool-row-header { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
    .aga-tool-icon { font-size: var(--os-text-base); color: var(--bs-primary); width: 16px; text-align: center; flex-shrink: 0; }
    .aga-tool-name { font-weight: 600; font-family: var(--bs-font-monospace, monospace); font-size: var(--os-text-xs); color: var(--bs-body-color); }
    .aga-tool-desc { font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .aga-tool-status-badge { font-size: calc(var(--os-text-base) * 0.714); font-weight: 700; padding: 1px 6px; border-radius: var(--os-radius-sm); text-transform: uppercase; margin-inline-start: auto; }
    .aga-tool-status-badge.running { background: color-mix(in srgb, var(--bs-warning) 18%, transparent); color: var(--bs-warning); }
    .aga-tool-status-badge.executed, .aga-tool-status-badge.succeeded { background: color-mix(in srgb, var(--bs-success) 18%, transparent); color: var(--bs-success); }
    .aga-tool-status-badge.denied, .aga-tool-status-badge.refused { background: color-mix(in srgb, var(--bs-danger) 18%, transparent); color: var(--bs-danger); }
    .aga-tool-row-detail { display: none; margin-top: 6px; border-top: 1px dashed var(--bs-border-color-translucent); padding-top: 6px; flex-direction: column; gap: 6px; }
    .aga-tool-row.expanded .aga-tool-row-detail { display: flex; }
    .aga-tool-detail-section { display: flex; flex-direction: column; gap: 3px; }
    .aga-tool-detail-label { font-size: calc(var(--os-text-base) * 0.75); font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--bs-secondary-color); }
    .aga-tool-detail-body { margin: 0; padding: 6px 8px; background: color-mix(in srgb, var(--bs-secondary-bg) 80%, transparent); border-radius: var(--os-radius-sm); font-family: var(--bs-font-monospace, monospace); font-size: var(--os-text-2xs); max-height: 180px; overflow-y: auto; white-space: pre-wrap; word-break: break-all; color: var(--bs-body-color); }

    .aga-state-badge { display: flex; align-items: center; gap: 6px; font-size: var(--os-text-xs); font-weight: 600; padding: 4px 10px; border-radius: var(--os-radius-sm); margin-block-end: 8px; width: fit-content; }
    .aga-state-badge.error { background: color-mix(in srgb, var(--bs-danger) 14%, transparent); color: var(--bs-danger); }
    .aga-state-badge.limit { background: color-mix(in srgb, var(--bs-warning) 16%, transparent); color: var(--bs-warning); }
    .aga-state-badge.stopped { background: color-mix(in srgb, var(--bs-secondary-color) 16%, transparent); color: var(--bs-secondary-color); }
    .aga-bubble.error { border: 1px solid color-mix(in srgb, var(--bs-danger) 35%, transparent); }
    .aga-bubble.iteration-limit { border: 1px solid color-mix(in srgb, var(--bs-warning) 40%, transparent); }
    .aga-bubble.stopped { border: 1px dashed var(--bs-border-color); }
    .aga-continue-btn { padding-inline: 8px; gap: 4px; color: var(--bs-warning); font-weight: var(--os-button-weight); }
    .aga-continue-btn:hover { color: var(--bs-warning); }
    .aga-retry-btn { padding-inline: 8px; gap: 4px; color: var(--bs-danger); font-weight: var(--os-button-weight); }
    .aga-retry-btn:hover { color: var(--bs-danger); background: color-mix(in srgb, var(--bs-danger) 12%, transparent); }

    .aga-disabled-state { margin: auto; padding: 24px; text-align: center; color: var(--bs-secondary-color); font-size: var(--os-text-base); max-width: 320px; }

    @keyframes aga-slide-up { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes aga-rise { from { transform: translateY(14px); } to { transform: translateY(0); } }

    /* --- Embedded Voice Mode in Assistant Window --- */
    .aga-embedded-voice { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; padding: 16px 20px; border-block-start: 1px solid var(--bs-border-color-translucent); background: color-mix(in srgb, var(--bs-secondary-bg) 88%, transparent); backdrop-filter: blur(20px); position: relative; animation: aga-slide-up var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1); box-shadow: 0 -4px 20px color-mix(in srgb, var(--os-shadow-color) 15%, transparent); z-index: 10; }
    .aga-voice-orb-wrap { position: relative; width: 64px; height: 64px; display: flex; align-items: center; justify-content: center; }
    .aga-voice-orb-ring { position: absolute; inset: 0; border-radius: 50%; border: 2px solid var(--bs-primary); opacity: .4; animation: aga-orb-pulse 2s infinite ease-in-out; pointer-events: none; }
    @keyframes aga-orb-pulse { 0%, 100% { transform: scale(1); opacity: .3; } 50% { transform: scale(1.24); opacity: .7; } }
    .aga-voice-orb-btn { width: 48px; height: 48px; border-radius: 50%; border: none; background: linear-gradient(135deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 70%, var(--bs-info))); color: var(--os-on-color); font-size: calc(var(--os-text-base) * 1.429); display: flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: 0 0 20px color-mix(in srgb, var(--bs-primary) 45%, transparent); transition: transform var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast), background var(--os-motion-duration-base); }
    .aga-voice-orb-btn:hover { transform: scale(1.06); }
    .aga-voice-orb-btn.speaking { background: linear-gradient(135deg, var(--bs-info), var(--bs-primary)); box-shadow: 0 0 24px color-mix(in srgb, var(--bs-info) 55%, transparent); }
    .aga-voice-orb-btn.processing { background: linear-gradient(135deg, var(--bs-primary), color-mix(in srgb, var(--bs-primary) 60%, var(--bs-danger))); box-shadow: 0 0 24px color-mix(in srgb, var(--bs-primary) 55%, transparent); }
    .aga-voice-orb-btn.muted { background: var(--bs-secondary-bg); color: var(--bs-secondary-color); box-shadow: none; border: 1px solid var(--bs-border-color); }
    .aga-voice-status-wrap { display: flex; flex-direction: column; align-items: center; gap: 2px; }
    .aga-voice-status-badge { font-size: var(--os-text-sm); font-weight: 600; color: var(--bs-body-color); display: flex; align-items: center; gap: 6px; }
    .aga-voice-hint { font-size: var(--os-text-2xs); color: var(--bs-secondary-color); }
    .aga-voice-waveform { display: flex; align-items: center; gap: 3.5px; height: 18px; }
    .aga-voice-waveform span { width: 3.5px; height: 5px; background: var(--bs-primary); border-radius: 2px; transition: height var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .aga-voice-actions { display: flex; align-items: center; gap: 12px; margin-top: 2px; }
    .aga-voice-btn { width: 38px; height: 38px; border-radius: 50%; border: 1px solid var(--bs-border-color-translucent); background: var(--bs-body-bg); color: var(--bs-body-color); font-size: var(--os-text-base); display: flex; align-items: center; justify-content: center; cursor: pointer; transition: all var(--os-motion-duration-fast); }
    .aga-voice-btn:hover { background: var(--bs-secondary-bg); transform: scale(1.05); }
    .aga-voice-btn.active { background: color-mix(in srgb, var(--bs-danger) 16%, transparent); color: var(--bs-danger); border-color: var(--bs-danger); }
    .aga-voice-btn.danger { background: var(--bs-danger); color: var(--os-on-color); border-color: transparent; box-shadow: 0 0 16px color-mix(in srgb, var(--os-danger) 40%, transparent); }
    .aga-voice-btn.danger:hover { transform: scale(1.08); }

    /* --- Voice Session Grouped Card --- */
    .aga-row.voice-session-row { width: 100%; margin-block: 8px 12px; }
    .aga-voice-session-card { width: 100%; border: 1px solid color-mix(in srgb, var(--bs-primary) 35%, var(--bs-border-color)); border-radius: var(--os-radius-md); background: color-mix(in srgb, var(--bs-primary) 6%, var(--bs-secondary-bg)); backdrop-filter: blur(14px); box-shadow: 0 4px 18px color-mix(in srgb, var(--os-shadow-color) 10%, transparent); overflow: hidden; transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .aga-voice-session-header { display: flex; align-items: center; gap: 10px; padding: 10px 16px; cursor: pointer; user-select: none; background: color-mix(in srgb, var(--bs-primary) 10%, transparent); border-bottom: 1px solid transparent; transition: background var(--os-motion-duration-fast); }
    .aga-voice-session-card.open .aga-voice-session-header { border-bottom-color: var(--bs-border-color-translucent); }
    .aga-voice-session-header:hover { background: color-mix(in srgb, var(--bs-primary) 16%, transparent); }
    .aga-voice-session-icon { color: var(--bs-primary); font-size: calc(var(--os-text-base) * 1.071); display: flex; align-items: center; }
    .aga-voice-session-title { font-weight: 700; font-size: var(--os-text-sm); color: var(--bs-body-color); display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
    .aga-voice-session-badge { font-size: calc(var(--os-text-base) * 0.75); font-weight: 600; background: color-mix(in srgb, var(--bs-primary) 18%, transparent); color: var(--bs-primary); padding: 1px 7px; border-radius: var(--os-radius-sm); }
    .aga-voice-session-live { display: inline-flex; align-items: center; gap: 5px; font-size: var(--os-text-2xs); font-weight: 600; color: var(--bs-success); margin-inline-start: 4px; }
    .aga-voice-session-live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--bs-success); animation: aga-pulse 1.2s infinite; }
    .aga-voice-session-chevron { font-size: var(--os-text-2xs); color: var(--bs-secondary-color); transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard); }
    .aga-voice-session-card.open .aga-voice-session-chevron { transform: rotate(180deg); }
    .aga-voice-session-body { padding: 12px 16px; display: none; flex-direction: column; gap: 10px; max-height: 400px; overflow-y: auto; }
    .aga-voice-session-card.open .aga-voice-session-body { display: flex; }
    .aga-voice-empty-hint { display: flex; align-items: center; padding: 6px 0; }
    .aga-voice-exchange { display: flex; flex-direction: column; gap: 3px; padding: 8px 12px; border-radius: var(--os-radius-md); font-size: var(--os-text-sm); line-height: 1.45; }
    .aga-voice-exchange.user { background: color-mix(in srgb, var(--bs-primary) 14%, var(--bs-body-bg)); border-inline-start: 3px solid var(--bs-primary); align-self: flex-end; max-width: 85%; }
    .aga-voice-exchange.assistant { background: color-mix(in srgb, var(--bs-secondary-bg) 70%, var(--bs-body-bg)); border-inline-start: 3px solid var(--bs-info); align-self: flex-start; max-width: 85%; }
    .aga-voice-exchange-speaker { font-size: var(--os-text-2xs); font-weight: 700; color: var(--bs-secondary-color); display: flex; align-items: center; gap: 4px; }
    .aga-voice-exchange-text { color: var(--bs-body-color); word-break: break-word; }

    /* --- Thought / Reasoning Process Fold --- */
    .aga-thought-fold { margin-block: 8px; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-sm); background: color-mix(in srgb, var(--bs-body-color) 4%, transparent); overflow: hidden; font-size: calc(var(--os-text-base) * 0.893); }
    .aga-thought-fold summary { padding: 7px 12px; cursor: pointer; display: flex; align-items: center; gap: 8px; font-weight: 600; color: var(--bs-secondary-color); user-select: none; list-style: none; }
    .aga-thought-fold summary::-webkit-details-marker { display: none; }
    .aga-thought-fold summary:hover { color: var(--bs-body-color); background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); }
    .aga-thought-fold summary i.fold-chevron { margin-inline-start: auto; transition: transform var(--os-motion-duration-base) var(--os-motion-easing-standard); font-size: var(--os-text-2xs); }
    .aga-thought-fold[open] summary i.fold-chevron { transform: rotate(180deg); }
    .aga-thought-content { padding: 10px 14px; border-block-start: 1px solid var(--bs-border-color-translucent); color: var(--bs-secondary-color); line-height: 1.5; font-style: italic; white-space: pre-wrap; word-break: break-word; }

    /* --- Expandable Tool Execution Cards --- */
    .aga-tool-chip { cursor: pointer; transition: transform var(--os-motion-duration-fast), filter var(--os-motion-duration-fast); user-select: none; }
    .aga-tool-chip:hover { filter: brightness(1.15); transform: translateY(-1px); }
    .aga-tool-detail-card { width: 100%; border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-card-radius); background: var(--bs-body-bg); padding: 10px 12px; margin-block: 6px; font-size: var(--os-text-xs); display: flex; flex-direction: column; gap: 6px; animation: aga-slide-up var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .aga-tool-detail-header { display: flex; align-items: center; justify-content: space-between; font-weight: 700; font-family: var(--bs-font-monospace, monospace); color: var(--bs-primary); }
    .aga-tool-detail-section { display: flex; flex-direction: column; gap: 3px; }
    .aga-tool-detail-label { font-size: calc(var(--os-text-base) * 0.75); font-weight: 700; text-transform: uppercase; color: var(--bs-secondary-color); letter-spacing: .04em; }
    .aga-tool-detail-body { background: var(--bs-secondary-bg); border-radius: var(--os-radius-sm); padding: 6px 8px; font-family: var(--bs-font-monospace, monospace); font-size: calc(var(--os-text-base) * 0.821); overflow-x: auto; max-height: 180px; white-space: pre-wrap; word-break: break-word; color: var(--bs-body-color); margin: 0; }

    /* --- Code Block Enhanced Header & Copy --- */
    .aga-code-wrapper { position: relative; margin-block: 0.6em; border-radius: var(--os-radius-sm); overflow: hidden; border: 1px solid var(--bs-border-color-translucent); background: var(--bs-body-bg); }
    .aga-code-wrapper pre { margin: 0; border: none; border-radius: 0; }
    .aga-code-header { display: flex; align-items: center; justify-content: space-between; padding: 4px 10px; background: color-mix(in srgb, var(--bs-body-color) 6%, transparent); border-block-end: 1px solid var(--bs-border-color-translucent); font-size: var(--os-text-2xs); font-weight: 600; color: var(--bs-secondary-color); }
    .aga-code-copy { border: none; background: transparent; color: var(--bs-secondary-color); font-size: var(--os-text-2xs); padding: 2px 6px; border-radius: var(--os-radius-xs); cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
    .aga-code-copy:hover { color: var(--bs-body-color); background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); }

    /* --- Token Usage & Conversation Details Modal --- */
    .aga-modal-overlay { position: fixed; inset: 0; z-index: 1050; background: color-mix(in srgb, var(--os-scrim-color) 55%, transparent); backdrop-filter: blur(8px); display: flex; align-items: center; justify-content: center; padding: 16px; animation: aga-fade-in var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .aga-token-modal { width: 100%; max-width: 440px; background: var(--bs-body-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-radius-md); box-shadow: 0 16px 40px color-mix(in srgb, var(--os-shadow-color) 35%, transparent); overflow: hidden; display: flex; flex-direction: column; animation: aga-scale-up var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1); }
    .aga-token-modal-header { display: flex; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid var(--bs-border-color-translucent); background: color-mix(in srgb, var(--bs-body-color) 4%, transparent); }
    .aga-token-modal-title { font-size: var(--os-text-base); font-weight: 700; color: var(--bs-body-color); display: flex; align-items: center; gap: 8px; margin: 0; }
    .aga-token-modal-close { border: none; background: transparent; color: var(--bs-secondary-color); font-size: var(--os-text-md); border-radius: var(--os-radius-sm); padding: 2px 6px; cursor: pointer; transition: all var(--os-motion-duration-fast); }
    .aga-token-modal-close:hover { color: var(--bs-body-color); background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); }
    .aga-token-modal-body { padding: 18px; display: flex; flex-direction: column; gap: 14px; }
    .aga-token-info-card { background: var(--bs-secondary-bg); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-card-radius); padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
    .aga-token-info-title { font-size: calc(var(--os-text-base) * 0.964); font-weight: 700; color: var(--bs-body-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .aga-token-info-meta { font-size: calc(var(--os-text-base) * 0.821); color: var(--bs-secondary-color); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .aga-token-stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .aga-token-stat-card { background: color-mix(in srgb, var(--bs-body-color) 4%, var(--bs-secondary-bg)); border: 1px solid var(--bs-border-color-translucent); border-radius: var(--os-card-radius); padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; }
    .aga-token-stat-card.total { grid-column: span 2; background: color-mix(in srgb, var(--bs-primary) 10%, var(--bs-secondary-bg)); border-color: color-mix(in srgb, var(--bs-primary) 30%, transparent); }
    .aga-token-stat-label { font-size: var(--os-text-2xs); font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--bs-secondary-color); display: flex; align-items: center; gap: 5px; }
    .aga-token-stat-value { font-size: var(--os-text-lg); font-weight: 800; color: var(--bs-body-color); font-family: var(--bs-font-monospace, monospace); }
    .aga-token-stat-card.total .aga-token-stat-value { font-size: calc(var(--os-text-base) * 1.571); color: var(--bs-primary); }
    .aga-token-meter-wrap { display: flex; flex-direction: column; gap: 6px; }
    .aga-token-meter-bar { height: 8px; border-radius: var(--os-radius-pill); background: var(--bs-secondary-bg); overflow: hidden; display: flex; }
    .aga-token-meter-prompt { height: 100%; background: var(--bs-primary); }
    .aga-token-meter-completion { height: 100%; background: var(--bs-info); }
    .aga-token-meter-legend { display: flex; align-items: center; justify-content: space-between; font-size: var(--os-text-2xs); color: var(--bs-secondary-color); }
    .aga-token-modal-footer { padding: 12px 18px; border-top: 1px solid var(--bs-border-color-translucent); display: flex; justify-content: flex-end; }
    .aga-token-btn-done { background: var(--bs-primary); color: var(--os-on-color); border: none; border-radius: var(--os-radius-sm); padding: 6px 16px; font-size: calc(var(--os-text-base) * 0.893); font-weight: 600; cursor: pointer; transition: filter var(--os-motion-duration-fast); }
    .aga-token-btn-done:hover { filter: brightness(1.1); }
    @keyframes aga-scale-up { from { opacity: 0; transform: scale(0.95); } to { opacity: 1; transform: scale(1); } }
  `;

  constructor(config) {
    // The Assistant window is the full chat only: it has no mini mode. Its voice conversation button
    // talks in the thread open here (this.voice); the wake word, avatar and Super+Shift+A use the
    // voice overlay (AssistantVoiceOverlay) on its own Voice conversation.
    super({ appId: "org.appmage.Agent", title: "Assistant", tabsEnabled: false, documentMode: false, normal: NORMAL_SIZE,
      titlebar: (app) => app.titlebarSpec(), ...config });
    this.threadId = "default";
    this.threads = [];
    this.messages = [];
    this.sending = false;
    this.disabled = false;
    this.agentConfig = null;
    this.timeline = null;
    this.composer = null;
    this.unsent = new AgentDrafts({
      rpc: (method, params) => this.rpc(method, params),
      changed: (threadId) => { this._showDraft(threadId); this.unsavedWorkChanged(); },
      stored: (threadId, preview) => this._draftStored(threadId, preview),
    });
    this._agentObservers = new Set(); this._agentLoaded = false; this._agentDisposed = false;
    this.applyStyles("OsAgentApp-style", this.constructor.styles);
  }

  async initialize() {
    this.createShell();

    this.setMenuModel([
      { label: "Conversation", type: "submenu", children: [
        { label: "Clear Conversation", icon: "trash", action: () => this.clearConversation() },
      ]},
      { type: "separator" },
      // Close hides a resident Assistant (it stays ready); Quit really closes it.
      { labelKey: "Close", icon: "x-lg", action: () => this.closeWindow() },
      { labelKey: "Quit", icon: "power", hint: "Alt+F4", action: () => this.quitApp() },
    ]);

    // No key clears the conversation: it deletes for good, and keys also work while typing in the message box.
    this.registerHotkey("agent-focus-input", { key: "/", ctrlKey: true }, this.t("Focus message input"), () => this.composer?.focus());

    const host = this.el("div", "aga-host");
    this.workspaceHost.appendChild(host);
    this.host = host;

    this._mountFull();

    // Immediately dismiss the GTK "Opening application..." shell loader overlay, same as
    // OsContactsApp.js/OsCalendarApp.js -- this app never called it at all, so the generic
    // OS-level loader sat on screen for the app's ENTIRE async startup (provider gate check,
    // thread list, conversation history -- each a real network round-trip that can take a
    // while), on top of whatever this app's own UI was doing underneath it. The skeleton (empty
    // timeline + composer) is mounted now; that's "something to show," same bar the other two
    // apps use, not "everything has finished loading."
    try {
      window.webkit?.messageHandlers?.loader?.postMessage(JSON.stringify({ action: "hide" }));
    } catch {}

    await this._refreshProviderGate();

    await this.loadThreads();
    // Opening the Assistant lands on a new chat; the last conversation only while it is still working or waiting on
    // the person (a turn running, an approval pending, a message written there and not sent). Earlier conversations
    // stay in the list.
    const lastThreadId = localStorage.getItem("appmage:agent:lastThreadId");
    const last = lastThreadId ? this.threads.find((t) => t.threadId === lastThreadId) : null;
    const lastStatus = last && !last.archived && lastThreadId !== VOICE_THREAD_ID
      ? await this.rpc("AiAgentRpc.getActiveTurnStatus", { threadId: lastThreadId }).catch(() => null)
      : null;
    this.threadId = launchThread({ lastThreadId, last, lastStatus });
    if (this.threadId !== lastThreadId) localStorage.setItem("appmage:agent:lastThreadId", this.threadId);
    await this.loadConversation();
    this.rpc("AiAgentRpc.markThreadRead", { threadId: this.threadId }).catch(() => {});
    // Which conversation the person is looking at (nothing is notified elsewhere then).
    this.presence = new AgentPresence(this);
    this.presence.start();
    this._renderAll();
    this._focusComposer();
    requestAnimationFrame(() => this.timeline?.scrollToBottom(true));

    // The hotkey (AgentTriggerApplet.js) launches org.appmage.Agent as a
    // singleton -- on repeat presses while already open, the server just
    // asks the compositor to refocus the existing native window rather than
    // re-running initialize(), so the composer must re-focus itself off the
    // window's own native "focus" event to catch every subsequent trigger,
    // not just the first open.
    this._onWindowFocus = async () => {
      this._focusComposer();
      try {
        const prevDisabled = this.disabled;
        await this._refreshProviderGate();
        if (this._agentDisposed) return;
        if (prevDisabled !== this.disabled) {
          this._renderAll();
        }
      } catch {}
      // See _reconcileActiveTurn's own doc comment -- a singleton refocus (the common
      // case for this hotkey-launched app) never re-runs initialize()/loadConversation(),
      // so this is the one place a message left stuck by a missed RPC response gets a
      // chance to self-correct without the user having to switch threads.
      this._reconcileActiveTurn().catch((err) => this.log.warn("Failed to reconcile active turn on focus", err));
      if (this._historyProblem) await this.retryLoading();
      if (this.threadId) {
        this.rpc("AiAgentRpc.markThreadRead", { threadId: this.threadId }).catch(() => {});
        this._refreshThreadListSoon();
      }
    };
    window.addEventListener("focus", this._onWindowFocus);

    // Periodic safety net for the same staleness _reconcileActiveTurn's own doc
    // comment describes -- catches it even without a focus event (the window never
    // lost and regained focus, but a socket reconnect or some other transport hiccup
    // still dropped the original chat() RPC's response). Cheap: the check itself
    // early-returns instantly unless a turn is actually believed to be in flight, so
    // this only ever does real work (one RPC round-trip) while genuinely waiting on
    // something.
    this._startReconcileInterval();

    // Real token streaming (AiAgentRpc.chat's RPC call itself only resolves once the
    // whole turn is done, same as before) -- the server also broadcasts each text
    // chunk live over this socket event as the model generates it (see
    // AIAgentService.converse's onTextDelta). Filtered by threadId so a stream meant
    // for a DIFFERENT thread (e.g. a background skill, or -- if ever opened twice --
    // another window) never leaks into this one's bubble.
    this._socket = this.appClient?.rpcClient?.socket || null;
    this._streamDeltaHandler = ({ threadId, delta }) => this._inConversation(threadId, () => {
      if (!this._streamingMsg) return;
      this._streamingMsg.content = (this._streamingMsg.content || "") + delta;
      delete this._streamingMsg.pending;
      delete this._streamingMsg.modelStatus;
      this._modelInitializing = false;
      this._renderSoon();
    });
    this._socket?.on?.("agent:stream-delta", this._streamDeltaHandler);
    this._reconnectHandler = () => {
      if (this._settingsProblem) void this._refreshProviderGate().then(() => this._renderAll());
      if (this._threadsProblem || this._historyProblem) void this.retryLoading();
    };
    this._socket?.on?.("connect", this._reconnectHandler);

    // First-time-trigger UX fix: on a fresh machine, the very first message (or the very
    // first time a bigger local model is needed) can sit behind a generic "..." pending
    // bubble for however long a real model download takes, with zero indication anything
    // unusual is happening. Real progress already existed server-side (LocalAiOrchestrator's
    // onStatus) but was never wired up until now -- see AIAgentService.converse's
    // onModelStatus. Same threadId-filtered pattern as stream-delta/tool-activity above.
    this._modelStatusHandler = ({ threadId, phase, percent, kind }) => this._inConversation(threadId, () => {
      if (!this._streamingMsg) return;
      this._streamingMsg.modelStatus = { phase, percent, kind };
      // Explicit request: while a local model is genuinely downloading/loading for a turn the
      // user just started, the composer must BLOCK (not silently queue a second message behind
      // it) -- distinct from the existing "type ahead while generating" queue behavior, which
      // stays exactly as it was for ordinary in-flight turns. Cleared the moment this phase
      // moves past loading (stream-delta arriving, or "ready"/"error" below).
      this._modelInitializing = phase === "downloading" || phase === "loading_model";
      this._renderSoon();
    });
    this._socket?.on?.("agent:model-status", this._modelStatusHandler);

    // §8.3's quality-tier nudge: AIAgentService.converse() already persisted this as a real
    // system-note message in the thread's own history (survives reload), but the RPC's own
    // response only ever carries the final assistant reply -- without this listener, an
    // already-open window would never actually show the note until the thread was reloaded from
    // scratch. Inserted right before the pending assistant bubble, matching where the server
    // placed it (right after the user's message, before the real reply).
    this._qualityWarningHandler = ({ threadId, activity, backendName }) => this._inConversation(threadId, () => {
      const note = {
        id: this._makeId(),
        role: "system",
        backendName,
        timestamp: Date.now(),
        qualityNote: true,
        qualityNoteActivity: activity,
      };
      const insertAt = this._streamingMsg ? this.messages.indexOf(this._streamingMsg) : this.messages.length;
      this.messages.splice(insertAt === -1 ? this.messages.length : insertAt, 0, note);
      this._renderAll();
    });
    this._socket?.on?.("agent:quality-warning", this._qualityWarningHandler);

    // Live per-tool-call activity (AgentToolLoop's onToolActivity) -- arrives WHILE a
    // tool is actually running (a shell command, a network call), not just after the
    // whole turn finishes. "started" appends a running (spinner) chip; "finished" finds
    // that same chip by callId and updates it in place to its real outcome. Targets
    // whichever pending message the in-flight turn is updating (_streamingMsg is set
    // by every send path -- _sendNow/regenerate/resolveApproval -- not just streaming
    // text), same threadId filtering as stream-delta above.
    this._toolActivityHandler = ({ threadId, phase, callId, toolName, args, description, outcome, resultSummary, reason, passwordUse, interruptible }) => this._inConversation(threadId, () => {
      const open = this._onScreen();
      if (open) this.runningStep?.onActivity({ phase, callId, toolName, description, interruptible });

      // A voice conversation in this window: the steps show under the spoken reply.
      const voiceRow = open && this.voiceModeEnabled ? this._voice?.active : null;
      if (voiceRow) {
        const exchanges = voiceRow.exchanges || (voiceRow.exchanges = []);
        let lastAsst = exchanges.filter(e => e.role === "assistant").pop();
        if (!lastAsst) {
          lastAsst = { id: this._makeId(), role: "assistant", content: "", timestamp: Date.now(), toolActivity: [] };
          exchanges.push(lastAsst);
        }
        const list = lastAsst.toolActivity || (lastAsst.toolActivity = []);
        const existing = list.find((e) => e.callId === callId);
        if (phase === "started") {
          if (!existing) list.push({ callId, toolName, args, description });
        } else if (existing) {
          Object.assign(existing, { outcome, resultSummary, reason, ...(passwordUse ? { passwordUse } : {}) });
        } else {
          list.push({ callId, toolName, args, description, outcome, resultSummary, reason, ...(passwordUse ? { passwordUse } : {}) });
        }
        this._renderSoon();
        return;
      }

      // Activity for a turn this window lost track of (reopened mid-turn, after an
      // error or a steer) starts a fresh reply here instead of being dropped.
      if (!this._streamingMsg) {
        this._streamingMsg = { id: this._makeId(), role: "assistant", content: "", pending: true, toolActivity: [] };
        this.messages.push(this._streamingMsg);
      }
      const list = this._streamingMsg.toolActivity || (this._streamingMsg.toolActivity = []);
      const existing = list.find((e) => e.callId && e.callId === callId);
      if (phase === "started") {
        if (!existing) {
          flushStreamingText(this._streamingMsg);
          list.push({ callId, toolName, args, description });
        }
      } else if (existing) {
        Object.assign(existing, { outcome, resultSummary, reason, ...(passwordUse ? { passwordUse } : {}) });
      } else {
        list.push({ callId, toolName, args, description, outcome, resultSummary, reason, ...(passwordUse ? { passwordUse } : {}) });
      }
      this._renderSoon();
    });
    this._socket?.on?.("agent:tool-activity", this._toolActivityHandler);

    // A steer joined the running turn -- it is drawn inline in the reply, where it
    // landed, so the tools before and after it form their own groups.
    this._steerDeliveredHandler = ({ threadId, text }) => this._inConversation(threadId, () => {
      if (!this._streamingMsg) return;
      flushStreamingText(this._streamingMsg);
      this._streamingMsg.toolActivity.push({ kind: "steer", content: text, at: Date.now() });
      const row = this.messages.find((m) => m.role === "user" && (m.steering || m.steered) && m.content === text && !m._inline);
      if (row) { row._inline = true; row.steered = true; delete row.steering; }
      this._renderAll();
    });
    this._socket?.on?.("agent:steer-delivered", this._steerDeliveredHandler);

    // A background skill (runSkill(..., background: true)) can finish on ANY thread,
    // not just the one currently open -- this is the only source of "another
    // conversation just got a new message while I'm looking at this one" today. Two
    // effects, neither of which the thread list otherwise gets told about on its own:
    // (1) the sidebar's unread badge/preview/ordering needs a refresh regardless of
    // which thread it landed on, and (2) if it landed on the thread that's actually
    // open right now, the new message must appear in the timeline live -- the user
    // shouldn't have to switch away and back to see it.
    this._skillCompletedHandler = ({ threadId, message }) => {
      this._inConversation(threadId, () => { this.messages = [...this.messages, message]; });
      if (threadId === this.threadId) {
        this.rpc("AiAgentRpc.markThreadRead", { threadId }).catch(() => {});
        this._renderAll();
      }
      this._refreshThreadListSoon();
    };
    this._socket?.on?.("agent:skill-completed", this._skillCompletedHandler);

    this._bindSetupRefresh();

    // Turn outcome broadcast: fires when any turn finishes (message, stopped, error, or pendingApproval).
    // If the turn belongs to the active thread, applies the reply or pending approval and marks read.
    // If the turn belongs to a background thread, refreshes the sidebar so unread badges are immediately visible.
    this._turnOutcomeHandler = (payload) => { this._onTurnOutcome(payload).catch((err) => this.log.warn("OsAgentApp: turn outcome not shown", err)); };
    this._socket?.on?.("agent:turn-outcome", this._turnOutcomeHandler);

    // An approval answered from another channel (the desktop notification), or
    // closed by expiry/restart. The card here closes; an answered turn resumes on the server
    // and its outcome arrives as agent:turn-outcome like any other.
    this._approvalResolvedHandler = (request) => { for (const view of this.views.all()) this.views.in(view, () => {
      const current = this.pendingApproval;
      if (!closesHeldApproval(current, request, { sending: this.sending })) return;
      this.pendingApproval = null;
      if (["approved", "denied", "expired"].includes(request.status)) {
        this._streamingMsg = this._resumeReplyMessage();
      }
      if (request.channel !== "thread") this.notify?.(this._approvalOutcomeText(request), { severity: "info" });
      this._renderAll();
    }); };
    this._socket?.on?.("agent:approval-resolved", this._approvalResolvedHandler);
    // An approval asked in the open conversation is on screen whenever it is pending: a request
    // this window has not got yet (its turn outcome missed, or not here yet) is fetched, and a
    // window shown again draws the card afresh (2026-12-10 s12: a card drawn while the window was
    // hidden was answered, and no frame ever showed it).
    this._approvalRequestHandler = (request) => {
      if (request?.threadId !== this.threadId || this.pendingApproval?.id === request.id) return;
      this._reconcileApprovalRequest().catch((err) => this.log.warn("OsAgentApp: approval not shown", err));
    };
    this._socket?.on?.("agent:approval-request", this._approvalRequestHandler);
    this._visibleHandler = () => { if (typeof document !== "undefined" && !document.hidden && this.pendingApproval) this._renderApprovalBanner(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this._visibleHandler);
    this.subAgentsPanel?.listen(this._socket);

    this._threadModelHandler = (change) => this.controlBox?.applyRemoteModel(change);
    this._socket?.on?.("agent:thread-model-changed", this._threadModelHandler);
    // Deleted in another window, on the phone or by a command: closed here too, so nothing is written there any more.
    this._threadDeletedHandler = ({ threadId, startsAgain } = {}) => {
      if (!threadId || this._deleting?.has(threadId)) return;
      if (startsAgain) return void this._beganAnew(threadId);
      this._closeDeleted(threadId, { elsewhere: true }).catch((err) => this.log.warn("OsAgentApp: a deleted conversation was not closed", err));
    };
    this._socket?.on?.("agent:thread-deleted", this._threadDeletedHandler);
    // Context use after each turn; a compaction adds its marker to the thread.
    this._contextHandler = (usage) => {
      if (usage?.threadId !== this.threadId) return;
      this.modelBar?.applyContextChange(usage);
      if (usage.compaction?.compacted) {
        this.messages.push({ id: this._makeId(), role: "compaction", timestamp: Date.now(), summarizedCount: usage.compaction.summarizedCount, manual: Boolean(usage.compaction.manual) });
        this._renderAll();
      }
    };
    this._socket?.on?.("agent:context-changed", this._contextHandler);
    this._permissionHandler = (change) => this.controlBox?.applyRemotePermission(change);
    this._socket?.on?.("agent:permission-changed", this._permissionHandler);
    // The lock screen ends a dictation (AudioFocusService holds "locked" while the screen is).
    this._lockHandler = (state) => this.composer?.onSessionLock(Boolean(state?.inhibitors?.includes("locked")));
    this._socket?.on?.("audio-focus:changed", this._lockHandler);

    // Opened on one conversation (launchApp {threadId}, the app's contextKey): e.g. App Center's
    // "Fix with the Assistant" starts a conversation and shows it. Held until the threads load.
    this._openThreadHandler = (data) => {
      if (data?.appId !== "org.appmage.Agent" || typeof data.threadId !== "string" || !data.threadId) return;
      if (!this._agentLoaded) { this._pendingThreadId = data.threadId; return; }
      this.switchThread(data.threadId).catch((err) => this.log.warn("Failed to open the requested conversation:", err));
    };
    this._socket?.on?.("app:open-tab", this._openThreadHandler);
    const startThread = this.launchParameter("threadId");
    if (startThread && /^[\w.-]{1,120}$/u.test(startThread)) this._pendingThreadId = startThread;
    await super.initialize();
    this._agentLoaded = true;
    for (const notify of this._agentObservers) notify();
    if (this._pendingThreadId) {
      const threadId = this._pendingThreadId;
      this._pendingThreadId = null;
      this.switchThread(threadId).catch((err) => this.log.warn("Failed to open the requested conversation:", err));
    }
  }

  /** The full chat UI, mounted once, at start. */
  _mountFull() {
    if (this._fullMounted || this._agentDisposed || !this.host) return false;
    this._fullMounted = true;
    const host = this.host;
    this.sidebar = new AgentThreadSidebar(this, {
      onSelect: (threadId) => { this._closeListDrawer(); return this.switchThread(threadId); },
      onDelete: (threadId) => this.deleteThread(threadId),
      onRename: (threadId, title) => this.renameThread(threadId, title),
      onSetFlag: (threadId, flag, value) => this.setThreadFlag(threadId, flag, value),
      onFilter: filter => this.selectSidebarFilterFromHuman(filter),
      onNeedMore: () => { if (!this._threadsProblem) this.loadMoreThreads(); },
      onTryAgain: () => this._tryAgain(),
      onQueryChange: (q) => { clearTimeout(this._findThreadsTimer); this._findThreadsTimer = setTimeout(() => this.findThreads(q), 200); },
    });
    this.sidebar.mount(host);
    const since = rememberedSinceFilter();
    if (since !== null) this.sidebar.setFilter("since", { since });
    // A narrow window (the work-along side panel, a phone-sized window) shows only the
    // conversation; the list slides in over it from a header button.
    this._listScrim = this.el("div", "aga-list-scrim");
    this._listScrim.addEventListener("click", () => this._closeListDrawer());
    host.appendChild(this._listScrim);
    host.addEventListener("keydown", (e) => { if (e.key === "Escape" && host.classList.contains("aga-list-open")) { e.stopPropagation(); this._closeListDrawer(); } });
    // Crossing 680 px swaps the side list for the drawer, so the bar's Chats re-reads whether the list shows.
    if (typeof ResizeObserver === "function") {
      this._listWidthObserver = new ResizeObserver(() => {
        const narrow = this._narrowList();
        if (narrow !== this._wasNarrow) { this._wasNarrow = narrow; this.titlebar?.sync(); }
      });
      this._listWidthObserver.observe(host);
    }

    const main = this.el("div", "aga-main");
    host.appendChild(main);
    this.mainEl = main;

    // No header. Only the sub-agents panel floats at the top, when there are any;
    // model, thinking, profile and mode sit in the bar under the message box.
    const topbar = this.el("div", "aga-topbar");
    main.appendChild(topbar);
    this._topbar = topbar;
    // The conversation's sub-agents: a top-left button with a running badge
    // opens a side panel beside the conversation (a drawer over it in a narrow window).
    this.subAgentsPanel = new AgentSubAgentsPanel(this);
    this.subAgentsPanel.mount(topbar, { sideHost: host });
    if (typeof ResizeObserver === "function") {
      this._topbarObserver = new ResizeObserver(() => main.style.setProperty("--aga-top-h", `${topbar.offsetHeight}px`));
      this._topbarObserver.observe(topbar);
    }

    this.timeline = new AgentMessageTimeline(this, {
      onNeedOlder: () => { if (this._historyProblem !== "older") this.loadOlderHistory(); },
      onTryAgain: () => this._tryAgain(),
      onRegenerate: (msg) => this.regenerate(msg),
      canRegenerate: (msg) => Boolean(this._questionOf(msg)),
      onApprove: (msg) => this.resolveApproval(msg, true),
      onDeny: (msg) => this.resolveApproval(msg, false),
      onContinue: () => this.continueAfterLimit(),
      // "Do these now" -- asks again for the optional actions that expired.
      onDoSkipped: (skipped) => {
        if (!skipped?.length) return;
        const list = skipped.map((s, i) => `${i + 1}. ${s.description || s.toolName}`).join("\n");
        this.send(`${this.t("Please do the actions you skipped earlier now (ask me for approval as required):")}\n${list}`);
      },
      onSpeak: (msg) => this.speakMessage(msg),
      isReading: (msg) => Boolean(this.readAloud?.reading(msg.id)),
      // A starter fills the message box for the user to send or edit.
      onStarter: (text) => {
        const box = this.composer?.textarea;
        if (!box || !text) return;
        box.value = text;
        box.dispatchEvent(new Event("input", { bubbles: true })); // kept like typed words
        box.focus();
        box.setSelectionRange?.(text.length, text.length);
      },
      onToggleVoiceMode: () => this.toggleVoiceMode(),
      onSetVoiceMuted: (muted) => this.setVoiceMuted(muted),
      onInterruptVoice: () => this.interruptVoice(),
      onCancelQueued: (msgId) => this.cancelQueuedMessage(msgId),
      onDismissQualityWarning: (activity) => this.rpc("AiAgentRpc.dismissQualityWarning", { activity }).catch(() => {}),
    });
    this.timeline.mount(main);

    // The conversation scrolls to the bottom of the window; approvals, the running
    // step and the message box float over its end.
    const dock = this.el("div", "aga-dock");
    this._dock = dock;
    this.approvalBannerContainer = this.el("div", "aga-approval-container");
    this.approvalBannerContainer.style.display = "none";
    dock.appendChild(this.approvalBannerContainer);
    // A sub-agent's approval request shows over the message box too, not only in its panel.
    this.subAgentsPanel?.mountNotice?.(dock, { before: this.approvalBannerContainer });
    if (typeof ResizeObserver === "function") {
      this._dockObserver = new ResizeObserver(() => main.style.setProperty("--aga-dock-h", `${dock.offsetHeight}px`));
      this._dockObserver.observe(dock);
    }

    this.noProviderOverlay = this.el("div", "aga-no-provider-overlay");
    this.noProviderOverlay.innerHTML = `
      <div class="aga-no-provider-card" data-testid="agent-welcome-card">
        <div class="aga-no-provider-icon"><i class="bi bi-stars"></i></div>
        <h4 class="aga-no-provider-title">${this.t("Meet your Assistant")}</h4>
        <p class="aga-no-provider-desc">${this.t("Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.")}</p>
        <ul class="aga-no-provider-benefits">
          <li><i class="bi bi-mic-fill" aria-hidden="true"></i><span>${this.t("Talk to your Assistant hands-free: just say its name")}</span></li>
          <li><i class="bi bi-magic" aria-hidden="true"></i><span>${this.t("It can set things up, find files and run apps for you")}</span></li>
        </ul>
        <button class="aga-no-provider-btn"><i class="bi bi-person-circle"></i> ${this.t("Sign in to your AppMage Account")}</button>
        <p class="aga-no-provider-note">${this.t("Easiest: voice and chat, free to start, with an hourly and weekly limit.")}</p>
        <button type="button" class="aga-no-provider-alt">${this.t("Use your own AI account")}</button>
        <p class="aga-no-provider-note">${this.t("Bring your own key: Anthropic, Google Gemini, OpenAI, Deepgram and more.")}</p>
        <button type="button" class="aga-no-provider-local">${this.t("Or use on-device AI: private and works offline, but slower and less capable, and its voice isn't recommended yet. It needs a large download first.")}</button>
      </div>
    `;
    this.noProviderOverlay.querySelector(".aga-no-provider-btn").onclick = () => this._openAiSetup("account");
    this.noProviderOverlay.querySelector(".aga-no-provider-alt").onclick = () => this._openAiSetup("provider");
    // Opens Settings › AI Models only: a download is the person's own step there, never started here.
    this.noProviderOverlay.querySelector(".aga-no-provider-local").onclick = () => this._openAiSetup("local");
    main.appendChild(this.noProviderOverlay);

    this.composer = new AgentComposer(this, {
      onSend: (text) => this.send(text),
      onStop: () => this.stopGeneration(),
      onStopAll: () => this.stopAll(),
      onTranscribe: (blob) => this.transcribe(blob),
      onOpenFileSelector: () => this.openAttachmentSelector(),
      onPasteFiles: () => this._pastedFiles(),
      onWrite: (written) => { this.unsent.write(this.threadId, written); this.unsavedWorkChanged(); },
      onWriteElsewhere: (threadId, added) => this.unsent.add(threadId, added),
      onNotice: (message) => this.notify(message),
      onToggleVoiceMode: () => this.toggleVoiceMode(),
      onVoiceNotReady: () => this._sayVoiceNotReady(),
    });
    this.composer.mount(dock);
    this._showDraft();
    main.appendChild(dock);
    // Which step runs, for how long, and Interrupt now.
    this.runningStep = new AgentRunningStep(this, { onInterrupt: () => this.rpc("AiAgentRpc.interruptTool", { threadId: this.threadId }) });
    this.runningStep.mount(dock, this.composer.container);
    // No row of its own under the message box. The one control box (profile,
    // model with search, thinking, mode) and the context meter with Compact sit in the composer's
    // action row, after the attach button.
    // Chats and New chat are in the title bar (titlebarSpec), not in the composer row.
    const toolSlot = this.el("div", "aga-composer-controls");
    this.composer.actionsRow.insertBefore(toolSlot, this.composer.actionsEnd);
    this.controlBox = new AgentControlBox(this);
    this.controlBox.mount(toolSlot);
    this.modelBar = new AgentModelBar(this);
    this.modelBar.mount(toolSlot);
    if (this._agentLoaded) {
      this._renderAll();
      requestAnimationFrame(() => this.timeline?.scrollToBottom(true));
    }
    return true;
  }

  /** The platform shows this resident window (normal is its only mode). */
  async mountMode() {
    this._mountFull();
  }

  /** Hidden in the background -- stop the periodic check; resumed when shown. */
  onResidentHidden() {
    clearInterval(this._reconcileInterval);
    this._reconcileInterval = null;
  }

  onResidentShown() {
    if (this._reconcileInterval || this._agentDisposed || !this._agentLoaded) return;
    this._startReconcileInterval();
    this._reconcileActiveTurn().catch((err) => this.log.warn("Failed to reconcile active turn on show", err));
  }

  _startReconcileInterval() {
    clearInterval(this._reconcileInterval);
    this._reconcileInterval = setInterval(() => {
      this._reconcileActiveTurn().catch((err) => this.log.warn("Failed to reconcile active turn (periodic)", err));
    }, 6000);
  }

  _focusComposer() {
    if (this.disabled) return;
    requestAnimationFrame(() => this.composer?.focus());
  }

  // Mirrors OsMailApp's "no account configured" blocking pattern: the agent
  // toggle alone (agentConfig.enabled) isn't enough to know the assistant can
  // actually work -- a provider can be enabled with zero API keys set, which
  // previously left the chat fully usable (silently failing per-message)
  // instead of blocking with a clear setup prompt.
  async _refreshProviderGate() {
    // A read that failed says nothing about the account: what was known stays, and only a real answer shows the setup card.
    try {
      const config = await this.rpc("AiAgentRpc.getAgentSettings");
      if (!config) throw new Error("No settings in the answer");
      this.availableBackends = await this.rpc("AiAgentRpc.listBackends", { healthyOnly: true, agentOnly: true });
      this.agentConfig = config;
      this._settingsRead(true);
      const assistantAvailable = this.agentConfig.assistantAvailable !== false && this.availableBackends?.length > 0;
      // AssistantReadiness decides the setup card. Not signed in and nothing of one's
      // own set up: the AppMage Account sign-in card. Offline or AppMage Cloud unreachable is not
      // "set up AI": the conversation stays readable and the message box says why in one sentence.
      this.readiness = this.agentConfig?.readiness || null;
      const needsSetup = this.readiness ? (!this.readiness.chat && this.readiness.reason === "needs-account") : !assistantAvailable;
      this.disabled = !this.agentConfig?.enabled || needsSetup;
    } catch (err) {
      this.log?.warn?.("Failed to check agent settings", { error: err?.message });
      this._settingsRead(false);
    }
  }

  /** Whether the settings could be read. When not, the message box says so and they are read again soon. */
  _settingsRead(ok) {
    this._settingsProblem = !ok;
    clearTimeout(this._settingsTimer);
    if (ok || this._agentDisposed) return;
    this._settingsTimer = setTimeout(() => { void this._refreshProviderGate().then(() => this._renderAll()); }, SETTINGS_RETRY_MS);
  }

  /** Settings, or the AppMage Account signing in or out (AppMage Cloud comes and goes with it),
   * re-check whether the Assistant can work, so the setup card clears without a refocus. */
  _bindSetupRefresh() {
    this._settingsChangedHandler = async () => {
      await this._refreshProviderGate();
      this._updateNoProviderOverlay();
      this._renderAll();
    };
    for (const topic of SETUP_REFRESH_TOPICS) this._socket?.on?.(topic, this._settingsChangedHandler);
  }

  _unbindSetupRefresh() {
    if (!this._settingsChangedHandler) return;
    for (const topic of SETUP_REFRESH_TOPICS) this._socket?.off?.(topic, this._settingsChangedHandler);
  }

  _openAiSetup(kind) {
    const params = kind === "provider" ? { id: "org.appmage.Settings", tab: "online-accounts", category: "ai_providers" }
      : kind === "settings" ? { id: "org.appmage.Settings", tab: "ai-agent" }
      : kind === "local" ? { id: "org.appmage.Settings", tab: "ai-models" }
      // Settings › AppMage Account (its own page since 2026-12-18).
      : { id: "org.appmage.Settings", tab: "appmage-account" };
    this.rpc("DesktopAppRegistryRpc.launchApp", params).catch((error) => this._didNotOpen(error));
  }

  _didNotOpen(error) {
    this.log.warn("It did not open", { error: error?.message });
    this.notify(this.t("That didn't work."));
  }

  _updateNoProviderOverlay() {
    if (!this.noProviderOverlay) return;
    const isAccountsConfigured = this.availableBackends && this.availableBackends.length > 0;
    const isExplicitlyDisabled = this.agentConfig && this.agentConfig.enabled === false && isAccountsConfigured;

    const titleEl = this.noProviderOverlay.querySelector(".aga-no-provider-title");
    const descEl = this.noProviderOverlay.querySelector(".aga-no-provider-desc");
    const btnEl = this.noProviderOverlay.querySelector(".aga-no-provider-btn");
    const altEl = this.noProviderOverlay.querySelector(".aga-no-provider-alt");
    const localEl = this.noProviderOverlay.querySelector(".aga-no-provider-local");
    const benefitsEl = this.noProviderOverlay.querySelector(".aga-no-provider-benefits");

    if (isExplicitlyDisabled) {
      if (altEl) altEl.hidden = true;
      if (localEl) localEl.hidden = true;
      if (benefitsEl) benefitsEl.hidden = true;
      this.noProviderOverlay.querySelectorAll?.(".aga-no-provider-note")?.forEach?.((el) => { el.hidden = true; });
      if (titleEl) titleEl.textContent = this.t("AI Assistant is Disabled");
      if (descEl) descEl.textContent = this.t("Turn on the AI Assistant in Settings to start chatting.");
      if (btnEl) {
        btnEl.innerHTML = `<i class="bi bi-gear-fill"></i> ${this.t("Open AI Settings")}`;
        btnEl.onclick = () => this._openAiSetup("settings");
      }
    } else {
      // Signed out (readiness needs-account): what the Assistant does and three real choices:
      // the AppMage Account (easiest, the primary button), an AI account of one's own
      // (a key from a provider Online Accounts supports), and the on-device model with what it costs.
      if (benefitsEl) benefitsEl.hidden = false;
      this.noProviderOverlay.querySelectorAll?.(".aga-no-provider-note")?.forEach?.((el) => { el.hidden = false; });
      if (titleEl) titleEl.textContent = this.t("Meet your Assistant");
      if (descEl) descEl.textContent = this.t("Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.");
      if (btnEl) {
        btnEl.innerHTML = `<i class="bi bi-person-circle"></i> ${this.t("Sign in to your AppMage Account")}`;
        btnEl.onclick = () => this._openAiSetup("account");
      }
      if (altEl) {
        altEl.hidden = false;
        altEl.textContent = this.t("Use your own AI account");
        altEl.onclick = () => this._openAiSetup("provider");
      }
      if (localEl) {
        localEl.hidden = false;
        localEl.textContent = this.t("Or use on-device AI: private and works offline, but slower and less capable, and its voice isn't recommended yet. It needs a large download first.");
        localEl.onclick = () => this._openAiSetup("local");
      }
    }
  }

  /** Streamed words and tool steps arrive many times a frame; they are drawn once
   * per frame. A direct _renderAll (a user action) draws now and drops the pending frame. */
  _renderSoon() {
    if (!this._onScreen() || this._renderFrame || this._agentDisposed) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f) => setTimeout(f, 16);
    this._renderFrame = raf(() => { this._renderFrame = null; this._renderAll(); });
  }

  /** Runs a change on one conversation (ConversationViews); nothing when the window holds nothing of it. */
  _inConversation(threadId, change) {
    const view = this.views.get(threadId);
    return view ? this.views.in(view, change) : undefined;
  }

  /** Whether what is being changed is the conversation on screen. */
  _onScreen() { return this.views.current === this.views.open; }

  _renderAll() {
    if (!this._onScreen()) { this._renderList(); return; }
    if (this._renderFrame) {
      (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(this._renderFrame);
      this._renderFrame = null;
    }
    if (this._agentDisposed) return;
    if (this.noProviderOverlay) {
      this.noProviderOverlay.style.display = this.disabled ? "flex" : "none";
      if (this.disabled) {
        this._updateNoProviderOverlay();
      }
    }
    const state = {
      messages: this.messages,
      agentName: this.agentConfig?.name,
      sending: turnRunning({ sending: this.sending, streaming: this._streamingMsg }),
      disabled: this.disabled,
      // Why the Assistant can't answer right now (offline, network sign-in, AppMage
      // Cloud unreachable), shown in the message box.
      readinessNotice: this.readiness && !this.readiness.chat && this.readiness.reason !== "needs-account" ? this.readiness.message || null : null,
      settingsProblem: Boolean(this._settingsProblem),
      modelInitializing: Boolean(this._modelInitializing),
      availableBackends: this.availableBackends || [],
      sttAvailable: (this.agentConfig?.standardVoiceEnabled !== false) && (this.agentConfig?.sttAvailable ?? (this.agentConfig?.systemCapabilities ? this.agentConfig.systemCapabilities.includes("stt") : true)),
      // Real bug fixed here (found live, 2026-09-14): this used to be gated behind
      // `Boolean(this.agentConfig?.voiceModeEnabled)` -- a settings field that only ever
      // existed in the legacy, dead AIAgentSettingsStore schema (never in the real
      // UserAiSettingsStore-backed config this app actually receives), so it was always
      // `undefined` -> always `false` -> the realtime voice button was permanently
      // disabled regardless of real capability. sttAvailable/ttsAvailable right above
      // never had this bogus gate; this now matches their same fail-open pattern (trust
      // the server-computed capability directly, since local-ai-engine provides realtime
      // voice with no cloud account or extra settings step required).
      sttRealtimeAvailable: this.agentConfig?.sttRealtimeAvailable ?? (this.agentConfig?.systemCapabilities ? this.agentConfig.systemCapabilities.includes("stt-realtime") : true),
      ttsAvailable: (this.agentConfig?.standardVoiceEnabled !== false) && (this.agentConfig?.ttsAvailable ?? (this.agentConfig?.systemCapabilities ? this.agentConfig.systemCapabilities.includes("tts") : true)),
      voiceMode: this.agentConfig?.voiceMode || {
        available: this.agentConfig?.sttRealtimeAvailable !== false,
        missing: this.agentConfig?.sttRealtimeAvailable === false ? ["stt-realtime"] : [],
      },
      // Voice runs in the voice overlay, never in this window.
      voiceModeEnabled: this.voiceModeEnabled,
      voiceStatus: this.voiceStatus || "idle",
      voiceModelStatus: this.voiceModelStatus || null,
      voiceRms: this.voiceRms || 0,
      voiceMuted: this.voiceMuted || false,
      voiceSoundOff: this.voiceSoundOff,
      keepScroll: Boolean(this._keepScroll),
      historyHasMore: Boolean(this._historyHasMore),
      historyProblem: this._historyProblem || null,
    };
    this.timeline?.render(state);
    this.composer?.render(state);
    this._renderApprovalBanner();
    this._renderList();
    // The bar shows the open conversation's title and whether a turn blocks New chat.
    const bar = `${this.conversationTitle()}\u0001${state.sending}\u0001${this.conversationListShown()}`;
    if (bar !== this._titlebarKey) { this._titlebarKey = bar; this.titlebar?.sync(); }
    for (const notify of this._agentObservers) notify();
  }

  _renderList() {
    // Another conversation still at work, so nobody loses sight of it.
    const working = new Set(this.views.all().filter((view) => atWork(view) && !view.pendingApproval).map((view) => view.threadId));
    this.sidebar?.render({ threads: this.threads, activeThreadId: this.views.open.threadId, problem: Boolean(this._threadsProblem), working });
  }

  /** An optional request in auto mode shows how long until it is skipped. */
  _startApprovalCountdown() {
    clearInterval(this._countdownTimer);
    const approval = this.pendingApproval;
    const node = this.approvalBannerContainer?.querySelector(".aga-approval-countdown");
    if (!approval?.expiresAt || !node) return;
    const total = Math.max(1, (approval.timeoutSeconds || 60) * 1000);
    const tick = () => {
      const left = Math.max(0, approval.expiresAt - Date.now());
      const secs = Math.ceil(left / 1000);
      const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      node.querySelector(".aga-countdown-text").textContent = left > 0
        ? this.t("Optional: skipped in {{time}} if not answered", { time: clock })
        : this.t("Skipping: no response");
      node.querySelector(".aga-countdown-fill").style.width = `${Math.round((left / total) * 100)}%`;
      if (!left || this.pendingApproval !== approval) clearInterval(this._countdownTimer);
    };
    tick();
    this._countdownTimer = setInterval(tick, 1000);
  }

  /** One line saying what it wants, Approve and Deny. The full input and the
   * Remember choice stay folded until the user opens them. */
  _renderApprovalBanner() {
    if (!this.approvalBannerContainer) return;
    if (!this.pendingApproval) {
      clearInterval(this._countdownTimer);
      this.approvalBannerContainer.innerHTML = "";
      this.approvalBannerContainer.style.display = "none";
      return;
    }

    const approval = this.pendingApproval;
    // shownRisk: a privileged RPC that asks no password here is tagged with its command's risk (server).
    const { toolName, args, description, formattedInput, elevation } = approval;
    const risk = approval.shownRisk || approval.risk;
    const once = passwordApproval(toolName);
    const remember = once ? null : approval.remember;
    // Home folders show as ~ (the card is filmed and shared): the username never reaches the screen.
    const paramText = shortHomePaths(formattedInput || (args && Object.keys(args).length ? JSON.stringify(args, null, 2) : ""));
    const lines = paramText ? paramText.split("\n") : [];
    const isScript = (lines.length > 3 || toolName === "run_privileged") && toolName !== "request_permissions";
    const riskLabel = { read: "Read", "local-write": "Write", outward: "Outward", destructive: "Destructive", privileged: "Administrator" }[elevation ? "privileged" : risk] || "";
    const t = (x) => escapeHtml(this.t(x));
    const detailsBody = isScript
      ? `<ol class="aga-approval-code" data-i18n-skip>${lines.map((line) => `<li>${escapeHtml(line) || " "}</li>`).join("")}</ol>`
      : (paramText ? `<pre class="aga-approval-code">${escapeHtml(paramText)}</pre>` : "");
    const rememberBody = remember ? `
        <div class="aga-remember-body">
          ${remember.exact
            ? `<p class="aga-remember-exact">${t(isScript ? "Remembers this exact script. If it changes, you are asked again." : "Remembers this exact command. If it changes, you are asked again.")}</p>${remember.folder ? `<p class="aga-remember-exact">${escapeHtml(this.t("Only in the folder {folder}").replace("{folder}", shortHomePaths(remember.folder)))}</p>` : ""}`
            : `<label class="aga-remember-label" for="aga-remember-pattern">${t("Allow")}</label>
               <input id="aga-remember-pattern" class="aga-remember-pattern" type="text" spellcheck="false" value="${escapeHtml(remember.pattern)}">${remember.folder ? `<p class="aga-remember-exact">${escapeHtml(this.t("Only in the folder {folder}").replace("{folder}", shortHomePaths(remember.folder)))}</p>` : ""}`}
          <label class="aga-remember-where"><input type="checkbox" class="aga-remember-profile"${remember.profileEditable ? "" : " disabled"}> ${remember.profileEditable
            ? escapeHtml(this.t("Also save in the profile “{name}”").replace("{name}", remember.profileName || ""))
            : t("Saved in this conversation (built-in profiles can't be changed)")}</label>
          <div class="aga-remember-actions">
            <button type="button" data-human-only class="aga-approve-remember">${t("Approve and remember")}</button>
            <button type="button" data-human-only class="aga-deny-remember">${t("Always deny")}</button>
          </div>
        </div>` : "";

    // A plan asked up front lists its actions openly, with one answer for all -- in plain words
    // (the task, then one line per action); the raw list with its method names stays behind Details.
    const isPlan = toolName === "request_permissions";
    const said = approvalWords(approval, (text, vars) => this.t(text, vars));
    const whole = toolName === "run_privileged" || Boolean(said.question);
    const does = escapeHtml(shortHomePaths(said.does));
    const plan = isPlan ? plainPlan({ args, formattedInput }) : null;
    const planBody = plan && plan.items.length ? `
        <div class="aga-approval-plan">
          ${plan.summary ? `<p class="aga-approval-plan-summary" data-i18n-skip>${escapeHtml(plan.summary)}</p>` : ""}
          <ul class="aga-approval-plan-items" data-i18n-skip>${plan.items.map((item) => `<li>${escapeHtml(item.text)}${item.subject ? ` <span class="aga-approval-plan-subject">${escapeHtml(item.subject)}</span>` : ""}</li>`).join("")}</ul>
          ${plan.checkedWhenRun ? `<p class="aga-approval-note">${t(CHECKED_WHEN_RUN)}</p>` : ""}
        </div>` : "";
    this.approvalBannerContainer.style.display = "block";
    this.approvalBannerContainer.innerHTML = `
      <section class="aga-approval-banner" data-human-only role="region" aria-label="${t("Approval needed")}">
        <div class="aga-approval-line">
          <i class="bi ${elevation ? "bi-shield-lock-fill" : "bi-hand-index-thumb"} aga-approval-icon" aria-hidden="true"></i>
          ${whole ? `<div class="aga-approval-what is-whole">${said.question ? `<span class="aga-approval-question">${escapeHtml(said.question)}</span>` : ""}<span class="aga-approval-does" tabindex="0" data-i18n-skip>${does}</span></div>`
            : `<span class="aga-approval-what" data-i18n-skip>${does}</span>`}
          ${approval.passwordOnly ? `<span class="aga-approval-note">${t("Allowed; needs your password")}</span>` : ""}
          ${riskLabel ? `<span class="aga-risk-tag" data-risk="${escapeHtml(elevation ? "privileged" : risk)}">${t(riskLabel)}</span>` : ""}
          ${approval.expiresAt ? `<span class="aga-approval-countdown" role="timer" aria-live="off"><span class="aga-countdown-text"></span><span class="aga-countdown-bar"><span class="aga-countdown-fill"></span></span></span>` : ""}
        </div>
        <div class="aga-approval-actions">
          <button type="button" class="aga-approve-once">${t(once ? "Approve Once" : approval.passwordOnly ? "Enter password" : isPlan ? (elevation ? "Approve all with password" : "Approve all") : approval.onceOnly ? approveText(approval) : elevation ? "Approve with password" : "Approve")}</button>
          ${once || elevation || isPlan || approval.timed === false ? "" : `<button type="button" class="aga-approve-timed" title="${t("Approve, and allow the same kind of action without asking for 15 minutes in this conversation")}">${t("Allow for 15 minutes")}</button>`}
          <button type="button" class="aga-deny">${t(denyText(approval))}</button>
          <span class="aga-approval-spacer"></span>
          ${remember ? `<button type="button" class="aga-approval-toggle" data-panel="remember" aria-expanded="false">${t("Remember…")}</button>` : ""}
          ${detailsBody ? `<button type="button" class="aga-approval-toggle" data-panel="details" aria-expanded="${Boolean(approval.descriptionUnchecked)}">${t(isScript ? "Show script" : "Details")}<i class="bi bi-chevron-down" aria-hidden="true"></i></button>` : ""}
        </div>
        ${once ? `<p class="aga-approval-note">${escapeHtml(passwordApprovalHint(this))}</p>` : ""}
        ${approval.filesChanged ? `<p class="aga-approval-note is-unchecked" role="alert">${t(FILES_CHANGED)}</p>` : ""}
        ${approval.descriptionUnchecked ? `<p class="aga-approval-note is-unchecked" role="alert">${t(UNCHECKED_DESCRIPTION)}</p>`
          : toolName === "run_privileged" ? `<p class="aga-approval-note">${t("The Assistant wrote this description. Show script has exactly what runs.")}</p>` : ""}
        ${planBody}
        ${detailsBody ? `<div class="aga-approval-panel" data-panel="details"${approval.descriptionUnchecked || (isPlan && !planBody) ? "" : " hidden"}><div class="aga-approval-meta">${escapeHtml(toolName)}${isScript ? ` · ${lines.length} ${t("lines")}` : ""}</div>${detailsBody}</div>` : ""}
        ${remember ? `<div class="aga-approval-panel" data-panel="remember" hidden>${rememberBody}</div>` : ""}
      </section>
    `;

    this._startApprovalCountdown();
    const root = this.approvalBannerContainer;
    root.querySelectorAll(".aga-approval-toggle").forEach((button) => {
      button.addEventListener("click", () => {
        const panel = root.querySelector(`.aga-approval-panel[data-panel="${button.dataset.panel}"]`);
        const open = panel.hidden;
        panel.hidden = !open;
        button.setAttribute("aria-expanded", String(open));
        if (open) panel.querySelector("input[type=text]")?.focus();
      });
    });
    const rememberOptions = () => ({
      persist: true,
      pattern: root.querySelector(".aga-remember-pattern")?.value?.trim() || remember?.pattern,
      alsoProfile: Boolean(root.querySelector(".aga-remember-profile")?.checked),
    });
    root.querySelector(".aga-approve-once")?.addEventListener("click", () => this.resolveApproval(approval, true, { persist: false }));
    root.querySelector(".aga-approve-timed")?.addEventListener("click", () => this.resolveApproval(approval, true, { persist: false, allowMinutes: 15 }));
    // Already allowed by the profile or the reviewer -- the password is the only
    // question, so its dialog opens straight away (once; cancelling leaves the card).
    if (approval.passwordOnly && !(this._passwordPrompted ||= new Set()).has(approval.id)) {
      this._passwordPrompted.add(approval.id);
      setTimeout(() => { if (this.pendingApproval?.id === approval.id) this.resolveApproval(approval, true, { persist: false }); }, 0);
    }
    root.querySelector(".aga-deny")?.addEventListener("click", () => this.resolveApproval(approval, false, { persist: false }));
    root.querySelector(".aga-approve-remember")?.addEventListener("click", () => this.resolveApproval(approval, true, rememberOptions()));
    root.querySelector(".aga-deny-remember")?.addEventListener("click", () => this.resolveApproval(approval, false, rememberOptions()));
  }

  /** The thread list a page at a time (pinned first, then newest), keeping as many as
   * were already loaded on a refresh, and always the open conversation. */
  async loadThreads() {
    const include = [...new Set([this.threadId, localStorage.getItem("appmage:agent:lastThreadId")].filter((id) => id && id !== "default"))];
    const limit = Math.min(1000, Math.max(THREAD_PAGE, this._threadsLoaded || 0));
    try {
      const page = await this.rpc("AiAgentRpc.listThreadPage", { limit, include });
      this.threads = page?.threads || [];
      this._threadsProblem = false;
      this._threadsTotal = page?.total ?? this.threads.length;
      this._threadsLoaded = Math.min(limit, this._threadsTotal);
    } catch (err) {
      this.log.warn("Paged thread list failed; loading all", { error: err?.message });
      try {
        this.threads = (await this.rpc("AiAgentRpc.listThreads", {})) || [];
        this._threadsTotal = this._threadsLoaded = this.threads.length;
        this._threadsProblem = false;
      } catch (error) {
        // What was listed stays: an empty list would read as every conversation gone.
        this.log.error("Failed to load thread list", error);
        this._threadsProblem = "list";
      }
    }
  }

  _mergeThreads(more) {
    const known = new Set(this.threads.map((t) => t.threadId));
    for (const t of more || []) if (!known.has(t.threadId)) { this.threads.push(t); known.add(t.threadId); }
  }

  /** The list scrolled to the end of what is loaded: the next page. */
  async loadMoreThreads() {
    if (this._loadingMoreThreads || (this._threadsLoaded || 0) >= (this._threadsTotal || 0)) return;
    this._loadingMoreThreads = true;
    try {
      const offset = this._threadsLoaded;
      const page = await this.rpc("AiAgentRpc.listThreadPage", { limit: THREAD_PAGE, offset });
      this._mergeThreads(page?.threads);
      this._threadsTotal = page?.total ?? this._threadsTotal;
      this._threadsLoaded = Math.min(this._threadsTotal, offset + THREAD_PAGE);
      this._renderList();
    } catch (err) {
      this.log.warn("Loading more conversations failed", { error: err?.message });
      this._threadsProblem ||= "more";
      this._renderList();
    } finally {
      this._loadingMoreThreads = false;
    }
  }

  /** A filter or search over conversations not loaded yet: ask the server for them. */
  async findThreads({ filter = "all", query = "" } = {}) {
    if (filter === "since") filter = "all"; // filtered here, by creation time
    if (filter === "all" && !query) return;
    try {
      const page = await this.rpc("AiAgentRpc.listThreadPage", { limit: 200, filter, query });
      this._mergeThreads(page?.threads);
      if (this._threadsProblem === "more") this._threadsProblem = false;
      this._renderList();
    } catch (err) {
      this.log.warn("Finding conversations failed", { error: err?.message });
      this._threadsProblem ||= "more";
      this._renderList();
    }
  }

  /** `messageIndex`, if given (from a sidebar search-result click -- see
   * AgentThreadSidebar's row handler), scrolls to and highlights that specific message
   * once loaded, even if we're already on this thread (search can match the currently
   * open thread too). */
  async switchThread(threadId, { messageIndex } = {}) {
    const alreadyOnThread = threadId === this.threadId;
    if (!alreadyOnThread) {
      this.runningStep?.clear();
      const held = this.views.get(threadId); // still at work: what is on its page is newer than what is stored
      this.threadId = threadId;
      this.presence?.update();
      if (!held) this.pendingApproval = null;
      this._renderApprovalBanner(); // at once: a card still on screen would be answered in the conversation just opened
      localStorage.setItem("appmage:agent:lastThreadId", threadId);
      this._showDraft();
      if (held) {
        this._refreshBars();
        this._renderAll();
        await this._reconcileActiveTurn();
      } else await this.loadConversation({ reuseSettings: true });
      if (this.threadId !== threadId) return; // yet another one was opened meanwhile
      // Clear this thread's unread badge now that the user is actually looking at it --
      // matches the local copy immediately (no flash of a stale badge) and persists it
      // server-side too.
      const thread = this.threads.find((t) => t.threadId === threadId);
      if (thread && thread.unreadCount > 0) {
        thread.unreadCount = 0;
        this.rpc("AiAgentRpc.markThreadRead", { threadId }).catch(() => {});
      }
      this._renderAll();
      this._focusComposer();
      requestAnimationFrame(() => this.timeline?.scrollToBottom(true));
    }
    if (messageIndex !== undefined) {
      // messageIndex is the hit's stored seq; load older pages until it is on screen.
      // Seqs only grow, so the row holding it is the last one at or before it (a voice
      // session card folds several stored rows and carries the first one's seq).
      for (let i = 0; i < 50 && this._historyOldestSeq != null && this._historyOldestSeq > messageIndex && await this.loadOlderHistory(); i += 1);
      const target = this.messages.findLast((m) => m.seq != null && m.seq <= messageIndex);
      if (target?.id) this.timeline?.highlightMessage(target.id);
    }
  }

  /** Pin/Star/Archive from the sidebar's ⋮ menu -- optimistic (updates the local copy
   * immediately, matching AppBuilder's WorkspaceSidebar convention) with a reload+
   * re-render fallback if the server call actually fails. */
  async setThreadFlag(threadId, flag, value) {
    const thread = this.threads.find((t) => t.threadId === threadId);
    if (thread) thread[flag] = value;
    this._renderAll();
    try {
      await this.rpc("AiAgentRpc.setThreadFlag", { threadId, flag, value });
      return true;
    } catch (err) {
      this.log.error(`Failed to set thread ${flag}`, err);
      this.notify(this.t("The conversation couldn't be changed. Try again."));
      await this.loadThreads();
      this._renderAll();
      return false;
    }
  }

  /** A brand-new thread only actually exists on disk once a message is sent (see
   * JsonThreadStore -- threads are created implicitly by first use); this just
   * switches the active thread id to a fresh one and clears the visible transcript,
   * matching that. */
  async newThread() {
    this._closeListDrawer();
    this.runningStep?.clear();
    this.threadId = `t${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    // While the list shows only new conversations (a recording's `since`), a new chat starts the list
    // again: the earlier takes' chats, teardown turns included, leave it (2026-12-09 test laptop showcase).
    if (this.sidebar?._activeFilter === "since") {
      const at = Date.now();
      this.sidebar.setFilter("since", { since: at });
      rememberSinceFilter(at);
    }
    this.presence?.update();
    this.pendingApproval = null;
    this.messages = [];
    this._showDraft();
    this._historyProblem = null; // nothing is stored in a new conversation yet
    this._historyHasMore = false; this._historyOldestSeq = null;
    localStorage.setItem("appmage:agent:lastThreadId", this.threadId);
    this._refreshBars();
    this._renderAll();
    this._focusComposer();
  }

  async deleteThread(threadId) {
    (this._deleting ||= new Set()).add(threadId); // the server tells every window, this one as well
    try {
      await this.rpc("AiAgentRpc.deleteThread", { threadId });
    } catch (err) {
      this.log.error("Failed to delete thread", err);
      this.notify(err?.code === "VOICE_MEMORY_DELETED"
        ? this.t("The conversation couldn't be deleted, but what the Assistant remembered from your voice calls is gone. Try again.")
        : this.t("The conversation couldn't be deleted. Try again."));
      return;
    } finally {
      this._deleting.delete(threadId);
    }
    await this._closeDeleted(threadId);
  }

  /** Voice was deleted and the person already wrote or spoke there again: the old messages go, the new ones stay. */
  _beganAnew(threadId) {
    const view = this.views.get(threadId);
    if (view) this.views.in(view, () => {
      const asked = this.sending ? this.messages.map((m) => m.role).lastIndexOf("user") : -1;
      this.messages = asked < 0 ? [] : this.messages.slice(asked);
      this._historyHasMore = false; this._historyOldestSeq = null;
      this._renderAll();
    });
    this._refreshThreadListSoon();
  }

  /** A conversation that no longer exists leaves the list and, when it is open, the page. */
  async _closeDeleted(threadId, { elsewhere = false } = {}) {
    if (elsewhere && threadId === this.threadId) this.notify(this.t("This conversation was deleted."), { severity: "info" });
    this.unsent.forget(threadId);
    this.views.forget(threadId);
    await this.loadThreads();
    if (threadId === this.threadId) {
      // Land on the next most recent thread, or a fresh empty one if that was the last.
      await this.switchThread(this.threads.find((t) => t.threadId !== VOICE_THREAD_ID && !t.archived)?.threadId || `t${Date.now()}`);
      this.views.forget(threadId); // also when it was still at work
    } else {
      this._renderAll();
    }
  }

  /** Fire-and-forget refresh of the sidebar's thread list (new thread appearing, title/
   * updatedAt changing) -- never awaited/blocking, so it never delays the chat reply
   * the user is actually waiting on. */
  _refreshThreadListSoon() {
    this.loadThreads().then(() => this._renderList()).catch(() => {});
  }

  /** The conversation with this id, also one the list has not loaded yet; never a new empty one under a wrong id. */
  async _listedThread(threadId) {
    const inner = /^(?:voip|subagent)-/u.test(threadId); // a call's or a background agent's own: never in the list
    if (!inner && !this.threads.some((t) => t.threadId === threadId)) this._mergeThreads((await this.rpc("AiAgentRpc.listThreadPage", { limit: 1, include: [threadId] }))?.threads);
    const thread = inner ? null : this.threads.find((t) => t.threadId === threadId);
    if (!thread) throw Object.assign(new Error("There is no such conversation"), { code: "TARGET_NOT_FOUND" });
    return thread;
  }

  async renameThread(threadId, title) {
    try {
      await this.rpc("AiAgentRpc.renameThread", { threadId, title });
    } catch (err) {
      this.log.error("Failed to rename thread", err);
      this.notify(this.t("The conversation couldn't be renamed. Try again."));
      return false;
    }
    await this.loadThreads();
    this._renderAll();
    return true;
  }

  async openAttachmentSelector() {
    const windowInstanceId = new URLSearchParams(location.search).get("windowInstanceId") || "singleton-org.appmage.Agent";
    if (this.transients?.open) {
      return this.transients.open({
        component: "resource_picker",
        lane: "modal",
        source: { appId: "org.appmage.Agent", windowInstanceId, coordinateSpace: "window" },
        anchor: { x: 0, y: 0, width: 0, height: 0 },
        placement: "center",
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
        props: {
          kind: "file",
          mode: "open-file",
          filters: [],
          allowAllFiles: true,
          multiSelect: true,
          path: "~",
          title: this.t("Attach Files")
        }
      }).then((handle) => handle.closed).then((result) => {
        if (result?.action !== "confirm") return [];
        return result.payload?.paths || (result.payload?.path ? [result.payload.path] : []);
      }).catch((err) => {
        this._didNotOpen(err);
        return [];
      });
    }
    return [];
  }

  /** A dismissable, non-blocking toast in the corner where every other OS notification
   * appears -- NOT a modal alert dialog. Was previously routed through alertDialog(),
   * which blocks the whole app behind an "OK" button for something as routine as "voice
   * session failed"; the user caught this directly after a raw Python DBus traceback
   * (LocalModelDownloadService hitting a missing Root1 method) landed verbatim in that
   * modal. Long/stack-trace-shaped messages are collapsed to a short, human line here --
   * the full detail still goes to this.log for anyone who needs it. */
  notify(message, options = {}) {
    const friendly = this._toFriendlyMessage(message);
    const severity = options?.severity || "error";
    const notifier = this.appClient?.notifier;
    if (notifier) {
      // Notifier.error()/warning() open a modal with an OK button (Notifier.alert); only toast()
      // is the corner notice. "Applies from the next reply" after a model change came up as a
      // blocking ERROR alert (2026-12-09 showcase take), so every severity goes to the toast.
      const title = options?.title || this.t("Assistant");
      if (typeof notifier.toast === "function") notifier.toast(friendly, { title, type: severity });
      else (notifier[severity] || notifier.error)?.call(notifier, friendly, { title });
    } else if (typeof this.alertDialog === "function") {
      // No dialog service (a test page, a surface without it): log rather than reject unhandled.
      Promise.resolve(this.alertDialog(friendly, { title: options?.title || this.t("Assistant"), severity }))
        .catch((err) => this.log?.warn?.(friendly, err?.message));
    } else {
      this.log?.warn?.(friendly);
    }
    if (friendly !== message) this.log?.warn?.("AgentApp notify(): full detail", message);
  }

  /** A raw exception/traceback (multi-line, "Traceback"/file-path shaped, or just very
   * long) is developer detail, not something to show a user verbatim in a toast -- collapse
   * it to its first real line and a short, generic hint instead. */
  _toFriendlyMessage(message) {
    const text = typeof message === "string" ? message : (message?.message || String(message || ""));
    if (!text) return this.t("Something went wrong.");
    const looksLikeTraceback = /Traceback \(most recent call last\)|\n\s+File "/.test(text) || text.length > 220;
    if (!looksLikeTraceback) return text;
    const isNoise = (l) => {
      const t = l.trim();
      return !t || t.startsWith("File \"") || t.startsWith("~") || t.startsWith("Traceback (most recent call last)");
    };
    const lines = text.split("\n");
    const bestLine = [...lines].reverse().find((l) => !isNoise(l)) || lines[0];
    this.log?.warn?.("A message for a person held a stack trace", { line: bestLine.trim().slice(0, 160) });
    return this.t("Something went wrong.");
  }

  /** Stable per-message id, assigned once at creation and never reassigned --
   * AgentMessageTimeline diffs its DOM by this id (see its own header comment) so a
   * message updating in place (pending -> final reply) never removes/re-adds a node,
   * and messages that haven't changed are never touched at all. A simple incrementing
   * counter is fine: these ids are render-keys local to this one window instance, never
   * sent to the server or persisted. */
  _makeId() {
    this._msgIdCounter = (this._msgIdCounter || 0) + 1;
    return `m${this._msgIdCounter}`;
  }

  async loadConversation({ reuseSettings = false } = {}) {
    // The newest history page is asked for first; the bars' own reads (model, sub-agents,
    // permissions) follow, so they do not queue ahead of it on the session socket. Settings do not
    // depend on the conversation and are kept current by agent:settings-changed, so switching
    // conversations reuses them instead of asking again.
    const threadId = this.threadId, view = this.views.current;
    this._historyProblem = null;
    const historyRequest = this.rpc("AiAgentRpc.getHistoryPage", { threadId, limit: HISTORY_PAGE });
    const draft = this.unsent.open(threadId);
    const settingsRequest = reuseSettings && this.agentConfig ? Promise.resolve(this.agentConfig) : this.rpc("AiAgentRpc.getAgentSettings", {});
    this._refreshBars();
    const [settings, history] = await Promise.allSettled([settingsRequest, historyRequest]);
    if (settings.status === "fulfilled") {
      this.agentConfig = settings.value;
    } else {
      this.log.error("Failed to load agent settings", { error: settings.reason?.message });
      this._settingsRead(false);
    }
    this.setWindowTitle(this.agentConfig?.name || this.t("Assistant"));

    if (this.agentConfig && !this.agentConfig.enabled) this.disabled = true;
    this.views.in(view, () => this._showNewestPage(threadId, history, draft));
    if (this.disabled && !this.agentConfig?.enabled) return;
    await this._rehydrateActiveTurn(view);
  }

  _refreshBars() {
    this.modelBar?.refresh();
    this.subAgentsPanel?.refresh();
    this.controlBox?.refresh();
  }

  _showNewestPage(threadId, history, draft) {
    if (this.agentConfig && !this.agentConfig.enabled) { this.messages = []; return; }
    try {
      // The newest page first; older pages load as the user scrolls up.
      if (history.status === "rejected") throw history.reason;
      const page = history.value || {};
      this._historyOldestSeq = page.oldestSeq ?? null;
      this._historyHasMore = Boolean(page.hasMore);
      this.messages = this._toDisplayMessages(page.messages || []);
      void draft.then(() => this.unsent.bringBack(threadId, new Set((page.messages || []).map((m) => m.messageId))));
    } catch (err) {
      this.log.error("Failed to load agent history", err);
      this.messages = [];
      this._historyHasMore = false;
      this._historyProblem = "conversation";
    }
  }

  /** A turn on any conversation finished (agent:turn-outcome). */
  async _onTurnOutcome({ threadId, outcome } = {}) {
    const view = this.views.get(threadId), isActive = view === this.views.open;
    if (isActive) this.runningStep?.clear();
    if (view && !isActive) {
      this.views.in(view, () => {
        if (outcome?.type === "pendingApproval") { this.pendingApproval = outcome.approval; this._pauseStreamingForApproval(); }
        else if (this._streamingMsg && outcome?.type === "message") { this.applyReply(outcome, this._streamingMsg); this._streamingMsg = null; this._sendQueued(); }
      });
    }
    if (isActive) {
      if (this._streamingMsg && outcome?.type === "message") {
        this.applyReply(outcome, this._streamingMsg);
        this._streamingMsg = null;
        this._sendQueued();
      } else if (outcome?.type === "message" && !this.sending && !this.voiceModeEnabled) {
        // A turn this window did not start -- a reminder firing, another window or device:
        // its messages are only on the server, so the open conversation loads them
        // (a reminder answered on time never appeared, 2026-12-04).
        await this._reloadNewestHistory(threadId);
      } else if (outcome?.type === "pendingApproval") {
        this.pendingApproval = outcome.approval;
        this._pauseStreamingForApproval();
      }
      if (typeof document !== "undefined" && !document.hidden) {
        this.rpc("AiAgentRpc.markThreadRead", { threadId }).catch(() => {});
      }
      this._renderAll();
    }
    // The thread list marks the other conversation unread. A reply the person is not looking at
    // reaches them through the server's notification router (presence-aware, never for
    // voice). This window used to add its own "Assistant reply ready: <text>" toast for every
    // other-thread reply too, voice turns included: a duplicate that stacked over the title and
    // sidebar and showed reply text on camera (2026-12-09 showcase takes).
    this._refreshThreadListSoon();
  }

  /** Replace the open conversation with its newest stored page (it is still the open one). */
  async _reloadNewestHistory(threadId) {
    const page = (await this.rpc("AiAgentRpc.getHistoryPage", { threadId, limit: HISTORY_PAGE })) || {};
    if (threadId !== this.threadId || !Array.isArray(page.messages)) return;
    this._historyProblem = null;
    this._historyOldestSeq = page.oldestSeq ?? null;
    this._historyHasMore = Boolean(page.hasMore);
    this.messages = this._toDisplayMessages(page.messages);
  }

  /** Stored rows -> timeline messages (voice turns folded into their session card). */
  _toDisplayMessages(rawHistory) {
      const messages = [];
      let currentVoiceSession = null;

      for (const m of rawHistory) {
        if (m.role === "voice_session") {
          currentVoiceSession = null;
          const row = { id: this._makeId(), ...m, isVoice: true, sessionActive: false };
          if ((!row.exchanges || row.exchanges.length === 0) && row.content) {
            row.exchanges = [];
            const parts = row.content.split(/\n\n(?=\*\*(?:User|Assistant)\*\*:)/);
            for (const p of parts) {
              const match = p.match(/^\*\*(User|Assistant)\*\*:\s*([\s\S]*)$/);
              if (match) {
                row.exchanges.push({
                  role: match[1].toLowerCase() === "user" ? "user" : "assistant",
                  content: match[2].trim(),
                });
              }
            }
          }
          messages.push(row);
        } else if (m.isVoice || m.voiceSessionId) {
          const vsId = m.voiceSessionId;
          if (currentVoiceSession && (!vsId || currentVoiceSession.voiceSessionId === vsId)) {
            currentVoiceSession.exchanges.push({
              id: this._makeId(),
              role: m.role || "user",
              content: m.content || "",
              timestamp: m.timestamp || Date.now(),
              toolActivity: m.toolActivity || [],
            });
            currentVoiceSession.endTime = m.timestamp || Date.now();
          } else {
            currentVoiceSession = {
              id: this._makeId(),
              ...(m.seq != null ? { seq: m.seq } : {}),
              role: "voice_session",
              isVoice: true,
              voiceSessionId: vsId || null,
              sessionActive: false,
              startTime: m.timestamp || Date.now(),
              endTime: m.timestamp || Date.now(),
              exchanges: [{
                id: this._makeId(),
                role: m.role || "user",
                content: m.content || "",
                timestamp: m.timestamp || Date.now(),
                toolActivity: m.toolActivity || [],
              }],
              timestamp: m.timestamp || Date.now(),
            };
            messages.push(currentVoiceSession);
          }
        } else {
          currentVoiceSession = null;
          messages.push({ id: this._makeId(), ...m });
        }
      }
      return messages;
  }

  // ---- What is written and not sent (AgentDrafts) ----

  _showDraft(threadId = this.threadId) {
    if (threadId !== this.threadId || !this.composer) return;
    const { text, files, notSaved } = this.unsent.of(threadId);
    this.composer.setDraft({ place: threadId, text, files, notSaved });
  }

  /** The conversation list says where something is written and not sent, also for a chat that was never sent. */
  _draftStored(threadId, preview) {
    const thread = this.threads.find((t) => t.threadId === threadId);
    if ((thread?.draft || null) === preview) return;
    if (!thread || (!preview && !thread.messageCount)) { this._refreshThreadListSoon(); return; }
    thread.draft = preview;
    this._renderList();
  }

  async _pastedFiles() {
    try {
      const got = await this.rpc("ClipboardRpc.read", {});
      return got?.ok === false ? [] : (got?.paths || [got?.path]).filter(Boolean);
    } catch (err) {
      this.log.warn("The clipboard could not be read", { error: err?.message });
      return [];
    }
  }

  // Closing waits until what is half-written is stored (the shared close guard); only when it can't be is the person asked.
  unsavedWork() {
    const titles = new Map(this.threads.map((t) => [t.threadId, t.title]));
    return this.unsent.unstored().map((id) => ({ id, title: titles.get(id) || this.t("New conversation") }));
  }
  async settleUnsavedWork() { await this.unsent.flush(); }
  async saveUnsavedWork() { return this.unsent.flush(); }

  /** The page before the oldest loaded message, prepended without moving what
   * the user is looking at. */
  async loadOlderHistory() {
    if (!this._historyHasMore || this._loadingOlder || this._historyOldestSeq == null) return false;
    const threadId = this.threadId, view = this.views.current;
    view._loadingOlder = true;
    try {
      const page = (await this.rpc("AiAgentRpc.getHistoryPage", { threadId, beforeSeq: this._historyOldestSeq, limit: HISTORY_PAGE })) || {};
      if (threadId !== this.threadId) return false;
      this._historyOldestSeq = page.oldestSeq ?? this._historyOldestSeq;
      this._historyHasMore = Boolean(page.hasMore);
      this._historyProblem = null;
      const older = this._toDisplayMessages(page.messages || []);
      if (!older.length) return false;
      const scroller = this.timeline?.container;
      const before = scroller ? scroller.scrollHeight - scroller.scrollTop : 0;
      this.messages = [...older, ...this.messages];
      this._keepScroll = true;
      try { this._renderAll(); } finally { this._keepScroll = false; }
      if (scroller) scroller.scrollTop = scroller.scrollHeight - before;
      return true;
    } catch (err) {
      this.log.warn("Failed to load older history", { error: err?.message });
      if (threadId === this.threadId) { this._historyProblem = "older"; this._keepScroll = true; try { this._renderAll(); } finally { this._keepScroll = false; } }
      return false;
    } finally {
      view._loadingOlder = false;
    }
  }

  /** A pendingApproval (or an in-flight generation) only ever lives in this client's
   * own `this.messages` array -- nothing has executed yet, so nothing is persisted (see
   * AgentToolLoop.findPendingApprovalByThread's own doc comment). Switching away from a
   * thread mid-turn and back (or reopening the app) used to silently orphan it: the
   * server kept the turn genuinely paused, but the client had no record of it left,
   * making the thread look permanently stuck with no way to resolve it -- a real,
   * live-reported bug. Called after every loadConversation() so opening/switching to a
   * thread always re-syncs against the server's actual state first. Only APPENDS a
   * fresh row (unlike _reconcileActiveTurn below, which may need to replace one) --
   * loadConversation always starts from a freshly (re)loaded, turn-free message list. */
  async _rehydrateActiveTurn(view = this.views.current) {
    const status = await this._fetchActiveTurnStatus(view.threadId);
    this.views.in(view, () => {
      if (status?.status === "pendingApproval") {
        this.pendingApproval = status.approval;
      } else if (status?.status === "generating" && !this._streamingMsg && !this.sending) {
        // The reply goes on in this row, and Stop is there for it.
        this._streamingMsg = { id: this._makeId(), role: "assistant", content: "", pending: true };
        this.messages.push(this._streamingMsg);
      }
    });
  }

  /** A request for the open conversation that this window has not shown: read the turn's state and show it. */
  async _reconcileApprovalRequest() {
    const { threadId } = this;
    const status = await this._fetchActiveTurnStatus();
    if (threadId !== this.threadId || status?.status !== "pendingApproval" || !status.approval || this.pendingApproval?.id === status.approval.id) return;
    this.pendingApproval = status.approval;
    this._pauseStreamingForApproval();
    this._renderAll();
  }

  async _fetchActiveTurnStatus(threadId = this.threadId) {
    try {
      return await this.rpc("AiAgentRpc.getActiveTurnStatus", { threadId });
    } catch (err) {
      this.log.warn("Failed to check active turn status", err);
      return null;
    }
  }

  async _reconcileActiveTurn() {
    if (this.sending) return; // Do not interrupt locally active RPCs
    if (!this._streamingMsg && !this.pendingApproval) return;
    const { threadId } = this;
    const status = await this._fetchActiveTurnStatus();
    if (!status || threadId !== this.threadId || this.sending) return;

    if (status.status === "generating") return;

    if (status.status === "pendingApproval") {
      this.pendingApproval = status.approval;
      this._pauseStreamingForApproval();
      this._renderAll();
      return;
    }

    if (this._streamingMsg || this.pendingApproval) {
      this._streamingMsg = null;
      this.pendingApproval = null;
      await this.loadConversation();
      this._renderAll();
    }
  }

  /** Applies a chat/resumeToolApproval RPC result (either a normal message, or a
   *  pendingApproval that needs its own card) by MUTATING pendingMsg in place, not
   *  replacing its array slot with a new object. */
  /** One line for an approval answered somewhere other than this card. */
  _approvalOutcomeText(request) {
    const where = request.channel === "notification" ? this.t("from the notification") : "";
    if (request.status === "approved") return where ? this.t("Approved {{where}}", { where }) : this.t("Approved");
    if (request.status === "denied") return where ? this.t("Denied {{where}}", { where }) : this.t("Denied");
    if (request.status === "expired") return this.t("The approval request expired, so it was refused.");
    return this.t("The approval request was closed; nothing ran.");
  }

  /** A turn paused on an approval keeps what it already did on screen (the tools
   * that ran, the text so far); an empty placeholder goes. The resumed turn continues in it. */
  _pauseStreamingForApproval() {
    const msg = this._streamingMsg;
    if (!msg) return;
    this._streamingMsg = null;
    if (msg.toolActivity?.length || msg.content?.trim()) {
      delete msg.pending;
      msg.awaitingApproval = true;
      return;
    }
    const idx = this.messages.indexOf(msg);
    if (idx !== -1) this.messages.splice(idx, 1);
  }

  /** The reply a resumed turn continues in: the one paused on the approval, else a new one. */
  _resumeReplyMessage() {
    const paused = resumeTarget(this.messages);
    const msg = paused || { id: this._makeId(), role: "assistant", content: "" };
    if (!paused) this.messages.push(msg);
    delete msg.awaitingApproval;
    msg.pending = true;
    msg.toolActivity ||= [];
    return msg;
  }

  applyReply(reply, pendingMsg) {
    if (reply && reply.type === "approvalAnswered") {
      // Answered first from another channel; that answer stands.
      this.pendingApproval = null;
      if (pendingMsg && this.messages.includes(pendingMsg) && !pendingMsg.content) this.messages.splice(this.messages.indexOf(pendingMsg), 1);
      this.notify?.(this._approvalOutcomeText(reply.approval || {}), { severity: "info" });
      this._renderAll();
      return;
    }
    if (reply && reply.type === "pendingApproval") {
      this.pendingApproval = reply.approval;
      if (pendingMsg) {
        delete pendingMsg.pending;
        // The answer to this card continues this reply (resumeTarget), not a new one.
        if (pendingMsg.toolActivity?.length || pendingMsg.content?.trim()) pendingMsg.awaitingApproval = true;
      }
      this._renderAll();
      return;
    }
    this.pendingApproval = null;
    if (!this.messages.includes(pendingMsg)) return;
    delete pendingMsg.pending;
    if (reply && reply.type === "message") {
      Object.assign(pendingMsg, reply.message, { timestamp: Date.now() });
    } else {
      Object.assign(pendingMsg, reply);
    }
  }

  /** Mutates pendingMsg in place into an inline error bubble -- same in-place-update
   * reasoning as applyReply above. */
  _applyError(pendingMsg, err) {
    if (!this.messages.includes(pendingMsg)) return;
    delete pendingMsg.pending;
    delete pendingMsg.approval;
    pendingMsg.role = "assistant";
    this.log.warn("No answer to a message", { code: err?.code, error: err?.message });
    if (err?.code === "THREAD_DELETED") this._threadDeletedHandler?.({ threadId: this.threadId }); // this window was not connected when it was deleted
    pendingMsg.content = this.t("There was no answer. Your message may not have arrived. Press Retry: it never goes twice.");
    pendingMsg.error = true;
    pendingMsg.timestamp = Date.now();
  }

  /** Non-blocking. While a turn is running, the message steers it: it is sent at
   * once and joins the running turn at its next step. While the turn waits on an approval it
   * is delivered at once too: the request is withdrawn and the Assistant may ask again. */
  async send(text) {
    if (!text || this.disabled) return;
    if ((this.sending || this._streamingMsg) && !this.pendingApproval) {
      await this._steer(text);
      return;
    }
    if (this.pendingApproval && !this.sending) {
      await this._steerApproval(text);
      return;
    }
    if (this.sending || this.pendingApproval) {
      this._queuedMessages.push(text);
      const row = this._questionRow(text, { queued: true });
      this.messages.push(row);
      this.unsent.hold(this.threadId, { messageId: row.messageId, text });
      this._renderAll();
      return;
    }
    await this._sendNow(text);
  }

  /** The user wrote instead of answering the approval card. The paused reply
   * continues with the message; the card closes (the Assistant asks again if it still needs to). */
  async _steerApproval(text) {
    this.pendingApproval = null;
    const msg = this._resumeReplyMessage();
    const row = this._questionRow(text, { steering: true });
    this.messages.push(row);
    const sent = this._onItsWay(row);
    await this._runTurn(msg, () => this.rpc("AiAgentRpc.chat", { threadId: this.threadId, message: text, messageId: row.messageId }), {
      replied: (reply) => { row.steered = true; this.applyReply(reply, msg); },
      ended: (arrived) => { delete row.steering; if (arrived) row.steered = true; sent(arrived); },
    });
  }

  /**
   * Runs a turn's call for the open conversation. What comes back goes to that conversation, also when another one
   * is open by then. `ended(arrived)`: whether the server had the message; `failed` says why there is no reply.
   */
  async _runTurn(pendingMsg, call, { replied = (reply) => this.applyReply(reply, pendingMsg), failed = (err) => this._applyError(pendingMsg, err), ended = () => {} } = {}) {
    const view = this.views.current;
    this.sending = true;
    this._streamingMsg = pendingMsg;
    this._renderAll();
    let reply = null, error = null;
    try { reply = await call(); } catch (err) { error = err; }
    // A long turn (waiting on its helpers) outlives the client RPC: it is still running on the
    // server, and its outcome event fills this reply (a false "(error) ... timed out", 2026-12-04).
    const stillRunning = error ? turnRpcTimedOut(error) : reply?.type === "running";
    this.views.in(view, () => {
      ended(!error || stillRunning);
      if (error && !stillRunning) failed(error);
      else if (!stillRunning) replied(reply);
      this.sending = false;
      this._streamingMsg = stillRunning ? pendingMsg : null;
      this._renderAll();
      this._sendQueued();
    });
    return view;
  }

  /** The next message written while the turn could not take it. */
  _sendQueued() {
    if (!this._queuedMessages.length || this.pendingApproval || this.sending || this._streamingMsg) return;
    const next = this._queuedMessages.shift();
    const row = this.messages.find((m) => m.queued && m.content === next);
    if (row) delete row.queued;
    this._sendNow(next, { row }).catch((e) => this.log.error("A queued message was not sent", { error: e?.message }));
  }

  async _steer(text) {
    const view = this.views.current;
    const row = this._questionRow(text, { steering: true });
    this.messages.push(row);
    const sent = this._onItsWay(row);
    this._renderAll();
    let reply = null, error = null;
    try {
      reply = await this.rpc("AiAgentRpc.chat", { threadId: this.threadId, message: text, steer: true, messageId: row.messageId });
    } catch (err) { error = err; }
    this.views.in(view, () => {
      delete row.steering;
      sent(!error || turnRpcTimedOut(error));
      if (error) {
        const failed = { id: this._makeId(), role: "assistant", content: "" };
        this.messages.push(failed);
        this._applyError(failed, error);
      } else if (reply?.type === "steered") {
        row.steered = true;
      } else {
        // The turn had just ended: the server ran this as an ordinary turn instead.
        const answer = { id: this._makeId(), role: "assistant", content: "" };
        this.messages.push(answer);
        this.applyReply(reply, answer);
      }
      this._renderAll();
    });
  }

  /** The person's message as a row. Its messageId goes to the server with it, so Retry names this question. */
  _questionRow(text, extra = {}) {
    return { id: this._makeId(), role: "user", content: text, messageId: globalThis.crypto.randomUUID(), timestamp: Date.now(), ...extra };
  }

  /** Keeps the message with what is unsent until it arrived; call the result with whether it did. */
  _onItsWay(row) {
    const threadId = this.threadId;
    this.unsent.hold(threadId, { messageId: row.messageId, text: row.content });
    return (arrived) => (arrived ? this.unsent.release(threadId, row.messageId) : this.unsent.failed(threadId, row.messageId));
  }

  async _sendNow(text, { row = this._questionRow(text) } = {}) {
    if (!this.messages.includes(row)) this.messages.push(row);
    const pendingMsg = { id: this._makeId(), role: "assistant", content: "", pending: true };
    this.messages.push(pendingMsg);
    // The conversation's model is set in the composer row (setThreadModel), not per send.
    await this._runTurn(pendingMsg, () => this.rpc("AiAgentRpc.chat", { threadId: this.threadId, message: text, messageId: row.messageId }), { ended: this._onItsWay(row) });
    this._refreshThreadListSoon();
  }

  /** Stop button: aborts the in-flight generation server-side (AiAgentRpc.stopTurn). */
  async stopGeneration() {
    if (!turnRunning({ sending: this.sending, streaming: this._streamingMsg })) return;
    try {
      const result = await this.rpc("AiAgentRpc.stopTurn", { threadId: this.threadId });
      // Nothing ran any more: the window had missed the end of the turn.
      if (result?.stopped === false) await this._reconcileActiveTurn();
    } catch (err) {
      this.log?.warn?.("Failed to stop generation", { error: err?.message });
      this.notify(this.t("The Assistant couldn't be stopped. It may still be working. Try again."));
    }
  }

  /** Stop all: the turn, everything queued on this conversation, its sub-agents
   * and background jobs. */
  async stopAll() {
    const view = this.views.current;
    try {
      const result = await this.rpc("AiAgentRpc.stopTurn", { threadId: this.threadId, all: true });
      this.views.in(view, () => {
        for (const m of this.messages) if (m.queued) this.unsent.release(this.threadId, m.messageId);
        this._queuedMessages = [];
        // Queued messages and steers the turn never received are gone (the server dropped them).
        this.messages = this.messages.filter((m) => !m.queued && !(m.role === "user" && (m.steering || m.steered) && !m._inline));
        this._renderAll();
      });
      return result;
    } catch (err) {
      this.log?.warn?.("Failed to stop all", { error: err?.message });
      this.notify(this.t("The Assistant couldn't be stopped. It may still be working. Try again."));
      return null;
    }
  }

  /** The person's question that `msg` answers, or null: a wake-up's or another program's reply has none to ask again. */
  _questionOf(msg) {
    const before = this.messages.slice(0, this.messages.indexOf(msg));
    const row = before.findLast((m) => m.role === "user" && !m.steered && !m.steering && !m.resumed);
    return row && !row.source && (!row.wakeKind || row.wakeKind === "user") && (row.messageId || row.seq != null) ? row : null;
  }

  /** Retry (a reply that failed) and Regenerate: the same question is answered again in its place, never sent as a
   * second message (server: AskAgain.js). An answer that was there comes back when the new one fails. */
  async regenerate(msg) {
    if (this.sending || this.pendingApproval || this.disabled) return;
    const question = this.messages.includes(msg) ? this._questionOf(msg) : null;
    if (!question) return;
    const threadId = this.threadId;
    const pendingMsg = { id: msg.id, role: "assistant", content: "", pending: true };
    const swap = (from, to) => { const at = this.messages.indexOf(from); if (at !== -1) this.messages[at] = to; };
    swap(msg, pendingMsg);
    let reload = false;
    const view = await this._runTurn(pendingMsg, () => this.rpc("AiAgentRpc.chat", { threadId, message: question.content,
      retry: { ...(question.messageId ? { messageId: question.messageId } : { seq: question.seq }), ...(msg.error ? {} : { regenerate: true }) } }), {
      ended: (arrived) => { if (arrived && question.messageId) this.unsent.release(threadId, question.messageId); },
      replied: (reply) => {
        if (reply?.type === "notReplaced") {
          swap(pendingMsg, msg);
          reload = reply.reason === "moved";
          this.notify(reload ? this.t("The conversation went on meanwhile, so this message was not answered again.")
            : this.t("There is no new answer, so the earlier one stays. {{reason}}", { reason: reply.message?.content || "" }).trim(), { severity: "info" });
          return;
        }
        this.applyReply(reply, pendingMsg);
        // What was added while the first attempt ran is part of the question now.
        reload = this.messages.slice(this.messages.indexOf(question) + 1, this.messages.indexOf(pendingMsg)).some((m) => m.role === "user");
      },
      failed: (err) => {
        if (msg.error) { this._applyError(pendingMsg, err); return; }
        this.log.warn("Asking again failed", { threadId, error: err?.message });
        swap(pendingMsg, msg);
        this.notify(this.t("There is no new answer, so the earlier one stays. {{reason}}", { reason: "" }).trim());
      },
    });
    if (!reload || view !== this.views.open) return;
    await this._reloadNewestHistory(threadId).catch((err) => this.log.warn("The conversation was not read again", { error: err?.message }));
    this._renderAll();
  }

  /** "Continue" button on a paused (iterationLimitReached) reply. */
  async continueAfterLimit() {
    await this.send(this.t("Please continue from where you left off."));
  }

  /** Cancels and removes a queued follow-up message before it is sent to the server. */
  cancelQueuedMessage(msgId) {
    const idx = this.messages.findIndex((m) => m.id === msgId && m.queued);
    if (idx === -1) return;
    const [msg] = this.messages.splice(idx, 1);
    this.unsent.release(this.threadId, msg.messageId);
    if (this._queuedMessages && msg?.content) {
      const qIdx = this._queuedMessages.indexOf(msg.content);
      if (qIdx !== -1) this._queuedMessages.splice(qIdx, 1);
    }
    this._renderAll();
  }

  async resolveApproval(approval, approved, persistOptions = {}) {
    // The answer belongs to the conversation that asked, whichever one is open by now.
    const view = this.views.all().find((v) => v.pendingApproval?.id === approval?.id) || this.views.current;
    if (view.sending) return;
    // A command as administrator is approved with the system password dialog
    // (never typed here); cancelling it leaves the request waiting.
    let elevationToken = null;
    if (approved && approval?.elevation) {
      try {
        // "agent.run-privileged" (a command as root) or the { appId, scopes } a privileged
        // operation checks; the dialog names the Assistant and the action.
        const need = typeof approval.elevation === "object" ? approval.elevation : { appId: "org.appmage.Agent", scopes: [approval.elevation] };
        elevationToken = await this.requestElevationForApp({ id: need.appId, name: this.t("Assistant") }, need.scopes, { reason: `${this.t("Assistant")}: ${approval.description || approval.toolName}`, approvalId: approval.id });
      } catch (error) {
        this.log.warn("Administrator authorization failed", { error: error?.message });
        if (!error?.told) this.notify(this.t("Administrator approval couldn't be asked for. Try again."));
      }
      if (!elevationToken) return;
    }
    await this.views.in(view, () => this._answerApproval(approval, approved, persistOptions, elevationToken));
    this._refreshThreadListSoon();
  }

  async _answerApproval(approval, approved, persistOptions, elevationToken) {
    if (this.pendingApproval?.id === approval.id) this.pendingApproval = null; // a newer request may have come during the password dialog
    if (this._onScreen()) this._renderApprovalBanner();
    await this._runTurn(this._resumeReplyMessage(), () => this.rpc("AiAgentRpc.resumeToolApproval", {
        threadId: this.threadId,
        approvalId: approval.id,
        approved,
        persist: Boolean(persistOptions.persist),
        ...(persistOptions.persist && persistOptions.pattern ? { pattern: persistOptions.pattern } : {}),
        ...(persistOptions.alsoProfile ? { alsoProfile: true } : {}),
        ...(approved && persistOptions.allowMinutes ? { allowMinutes: persistOptions.allowMinutes } : {}),
      }, elevationToken ? { elevationToken } : undefined), {
      // Nothing was decided: the request is still waiting, so its card comes back.
      failed: (err) => {
        this.log.warn("The answer to a request did not arrive", { code: err?.code, error: err?.message });
        this._pauseStreamingForApproval();
        this.pendingApproval ||= approval;
        this.notify(this.t("That didn't work."));
      },
    });
  }

  /** Records via AgentComposer, sends the base64 audio to AiAgentRpc.transcribeAudio,
   *  and returns the transcript text (or null on failure). Only wired end-to-end for
   *  the OpenAI provider today -- see OpenAIProvider.transcribeAudio. */
  async transcribe(blob) {
    try {
      const audioBase64 = await this._blobToBase64(blob);
      const result = await this.rpc("AiAgentRpc.transcribeAudio", {
        audioBase64,
        mimeType: blob.type || "audio/webm",
        filename: "recording.webm",
      });
      return result?.text || "";
    } catch (err) {
      this.log.error("Voice transcription failed", err);
      this.notify(this.t("What you said couldn't be turned into text. Try again."));
      return null;
    }
  }

  _blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const dataUrl = reader.result || "";
        const comma = dataUrl.indexOf(",");
        resolve(comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl);
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // ---- The voice conversation button: a voice conversation in the thread open in this window ----
  // (The wake word, the avatar and Super+Shift+A open the voice overlay instead, on the Voice
  // conversation; this button never goes there. The composer's mic button is dictation, apart.)

  /** The window's call: AssistantVoiceSession with its rows in this window's conversation. */
  get voice() {
    if (!this._voice) {
      this._voice = new AssistantVoiceSession({
        rpc: (method, params) => this.rpc(method, params),
        socket: this._socket || this.socket,
        log: this.log,
        rows: () => (this._callView || this.views.current).messages, // the call's own conversation, whichever one is open
        onChange: () => this._renderSoon(),
        onLevel: (rms) => this.timeline?.updateVoiceWaveform(rms),
        onError: (msg) => { if (!this.voiceModeEnabled) this._callOver(); this.notify(this.t(msg || "Voice session error")); },
        onEnded: () => this._callOver(),
      });
    }
    return this._voice;
  }
  get voiceModeEnabled() { return Boolean(this._voice?.enabled); }
  get voiceStatus() { return this._voice?.status || "idle"; }
  get voiceMuted() { return Boolean(this._voice?.microphoneSilent); }
  get voiceSoundOff() { return Boolean(this._voice?.soundOff); }
  get voiceModelStatus() { return this._voice?.modelStatus || null; }
  get voiceRms() { return this._voice?.rms || 0; }

  async toggleVoiceMode() {
    if (this.voiceModeEnabled) await this.stopVoiceMode();
    else await this.startVoiceMode();
  }

  async startVoiceMode() {
    if (this.disabled) return;
    if (this.voiceModeEnabled || ["connecting", "listening", "speaking"].includes(this.voiceStatus)) {
      this.log.info("startVoiceMode: voice already active or connecting, ignoring duplicate request.");
      return;
    }
    // Readiness first (fresh), then the voice capabilities; the way to voice is the
    // AppMage Account (or the network), never a speech provider's name.
    const readiness = this.readiness;
    const unavailable = voiceUnavailableMessage(readiness ? { ...(this.agentConfig || {}), readiness } : this.agentConfig);
    if (unavailable) {
      await this._sayVoiceNotReady(unavailable);
      return;
    }
    this._voiceThreadId = this.threadId;
    this._callView = this.views.open;
    this._callView.inCall = true;
    try {
      await this.voice.start({ threadId: this.threadId, agentName: this.agentConfig?.name, source: "assistant" });
    } catch (err) {
      this._callOver();
      this.log.error("Voice mode start failed", { error: err?.message });
      this.notify(this.t("The voice conversation couldn't be started. Try again."));
    }
  }

  /** What voice needs, with the button that does it. Used by the voice conversation and the dictation button. */
  async _sayVoiceNotReady(unavailable = voiceUnavailableMessage({ ...(this.agentConfig || {}), ...(this.readiness ? { readiness: this.readiness } : {}) }) || "Voice needs your AppMage Account or your own Deepgram account.") {
    if (this.agentConfig?.standardVoiceEnabled === false) {
      const open = await this.confirmDialog(this.t("Dictation and reading aloud are turned off in Settings."), {
        title: this.t("Voice is turned off"), labels: { primary: this.t("Open AI Settings"), secondary: this.t("Not now") }, severity: "info", icon: "info",
      });
      if (open === true) this._openAiSetup("settings");
      return;
    }
    const readiness = this.readiness;
    const msg = this.t(unavailable);
    const action = readiness && !readiness.voice ? voiceUnavailableAction(readiness) : "account-sign-in";
    const target = readinessActionTarget(action, readiness);
    sayVoiceNotice((method, params) => this.rpc(method, params), readiness, unavailable, this.log);
    // The shared dialog on this window (the app client has none, so this used to fall through to a
    // plain OK alert with no way on): the message says what voice needs, the button does it.
    if (target && typeof this.confirmDialog === "function") {
      const res = await this.confirmDialog(msg, {
        title: this.t("Voice isn't ready yet"), labels: { primary: this.t(READINESS_ACTION_LABELS[action]), secondary: this.t("Not now") }, severity: "info", icon: "info",
      }).catch((error) => { this.log.warn("Voice readiness dialog failed", { error: error?.message }); return false; });
      if (res === true) await this.rpc(target.method, target.params).catch((error) => this._didNotOpen(error));
    } else {
      this.notify(msg);
    }
  }

  async stopVoiceMode() {
    const stopping = this._voice?.stop(); // closes its row first, in its own conversation
    this._callOver();
    await stopping;
  }

  /** No call any more: its conversation is held on only when it is still at work. */
  _callOver() {
    const view = this._callView;
    this._voiceThreadId = this._callView = null;
    if (view) this.views.in(view, () => { view.inCall = false; });
  }

  async setVoiceMuted(muted) { await this._voice?.setMuted(muted); }

  async interruptVoice() { await this._voice?.interrupt(); }

  /** Read aloud and its stop: one button on each reply. */
  async speakMessage(msg) {
    if (!msg?.content) return;
    this.readAloud ||= new ReadAloud({
      rpc: (method, params) => this.rpc(method, params),
      socket: this._socket,
      changed: () => this._renderAll(),
      failed: (problem, error) => {
        this.log.warn("Reading aloud failed", { problem, error: error?.message });
        this.notify(this.t(problem === "stop" ? "Reading aloud couldn't be stopped. Try again." : "This reply couldn't be read aloud. Try again."));
      },
    });
    await this.readAloud.toggle(msg);
  }

  /** Deletes every message of the open conversation, after asking. The messages stay on screen
   * unless the server deleted them. */
  async clearConversation() {
    const threadId = this.threadId;
    if (!this.messages.length) return;
    const confirmed = await this.confirmDialog(threadId === VOICE_THREAD_ID
      ? this.t("Clear this conversation? All its messages are deleted. What the Assistant remembers from your voice calls is deleted too. This can't be undone.")
      : this.t("Clear this conversation? All its messages are deleted. This can't be undone."), {
      title: this.t("Clear conversation"), confirmLabel: this.t("Clear conversation"), isDestructive: true, humanOnly: true,
    });
    if (!confirmed) return;
    try {
      const result = await this.rpc("AiAgentRpc.clearHistory", { threadId });
      if (result?.success !== true) throw new Error("The server did not confirm the clear");
    } catch (err) {
      this.log.warn("Failed to clear conversation history", { threadId, error: err?.message });
      this.notify(err?.code === "VOICE_MEMORY_DELETED"
        ? this.t("The conversation couldn't be cleared, but what the Assistant remembered from your voice calls is gone. Try again.")
        : this.t("The conversation couldn't be cleared. Try again."));
      return;
    }
    if (this.unsent.of(threadId).text) this.unsent.add(threadId, {}); // what is written there stays with it
    if (this.threadId !== threadId) return; // another conversation was opened meanwhile
    this.messages = [];
    this._historyHasMore = false; this._historyOldestSeq = null;
    this._renderAll();
  }

  async render() {
    return this.container;
  }

  destroy() {
    clearInterval(this._countdownTimer);
    clearTimeout(this._settingsTimer);
    this._agentDisposed = true; this._agentLoaded = false; this._agentObservers.clear();
    if (this._onWindowFocus) window.removeEventListener("focus", this._onWindowFocus);
    this.presence?.stop();
    if (this._reconcileInterval) clearInterval(this._reconcileInterval);
    if (this._streamDeltaHandler) this._socket?.off?.("agent:stream-delta", this._streamDeltaHandler);
    if (this._reconnectHandler) this._socket?.off?.("connect", this._reconnectHandler);
    if (this._threadModelHandler) this._socket?.off?.("agent:thread-model-changed", this._threadModelHandler);
    if (this._threadDeletedHandler) this._socket?.off?.("agent:thread-deleted", this._threadDeletedHandler);
    if (this._contextHandler) this._socket?.off?.("agent:context-changed", this._contextHandler);
    if (this._permissionHandler) this._socket?.off?.("agent:permission-changed", this._permissionHandler);
    if (this._lockHandler) this._socket?.off?.("audio-focus:changed", this._lockHandler);
    if (this._modelStatusHandler) this._socket?.off?.("agent:model-status", this._modelStatusHandler);
    if (this._qualityWarningHandler) this._socket?.off?.("agent:quality-warning", this._qualityWarningHandler);
    if (this._toolActivityHandler) this._socket?.off?.("agent:tool-activity", this._toolActivityHandler);
    this._voice?.stop?.().catch?.(() => {});
    this.readAloud?.destroy();
    this.runningStep?.destroy();
    if (this._steerDeliveredHandler) this._socket?.off?.("agent:steer-delivered", this._steerDeliveredHandler);
    if (this._skillCompletedHandler) this._socket?.off?.("agent:skill-completed", this._skillCompletedHandler);
    if (this._turnOutcomeHandler) this._socket?.off?.("agent:turn-outcome", this._turnOutcomeHandler);
    if (this._approvalResolvedHandler) this._socket?.off?.("agent:approval-resolved", this._approvalResolvedHandler);
    if (this._approvalRequestHandler) this._socket?.off?.("agent:approval-request", this._approvalRequestHandler);
    if (this._visibleHandler && typeof document !== "undefined") document.removeEventListener("visibilitychange", this._visibleHandler);
    this.subAgentsPanel?.destroy();
    if (this._openThreadHandler) this._socket?.off?.("app:open-tab", this._openThreadHandler);
    this._unbindSetupRefresh();
    this._topbarObserver?.disconnect();
    this._listWidthObserver?.disconnect();
    this._dockObserver?.disconnect();
    this.modelBar?.destroy?.();
    this.controlBox?.destroy?.();
    this.timeline?.destroy();
    void this.unsent.flush();
    this.composer?.destroy();
    this.sidebar?.destroy();
    super.destroy();
  }
}
