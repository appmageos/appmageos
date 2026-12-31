// AppMageOS's replacement for AppBuilder's `AIAgent` (framework/server/core/AIAgent.js,
// 1694 lines).
//
// *** THIS IS NOT A PORT OF AIAgent.js. *** See the porting task's blocker note (also
// reported back to the requester): AIAgent's conversation loop is tangled — not just in
// its memory/attachment layer, which the brief explicitly allowed rewriting — but in its
// core turn logic, with several sibling subsystems that don't exist in AppMageOS and
// were out of scope to fabricate:
//   - this.promptManager      (appServer.getPromptManager())   — prompt template/blueprint engine
//   - this.toolManager        (appServer.getToolManager())      — tool registry + definitions
//   - this.toolExecutionHelper (ToolExecutionHelper)             — executes tool_calls
//   - this.contextAssembler   (AgentContextAssembler)            — durable/ephemeral context assembly
//   - ChatService, SkillManagerService, DistributedComputingService — thread persistence,
//     skills, instance-registry heartbeats
// Porting AIAgent "as close to verbatim as possible" while these are missing would mean
// either (a) fabricating stand-ins for all five subsystems — exactly the kind of
// improvised rewrite of hard logic the brief says to stop and report rather than guess
// at, or (b) gutting the parts of _actuallyHandleInteraction/_recursiveLLMCall that touch
// them, which is restructuring the core loop the brief explicitly forbids. Neither option
// fits "port conservatively, don't restructure."
//
// What ships instead: a small, honest, single-turn conversational loop with NO tool use,
// covering exactly what the brief's applet needs ("any logged-in user can converse with
// the one configured agent"). It reuses AIInferenceManager.chat() directly. Multi-step
// tool-calling recursion (the heart of AIAgent's value) is not present here — adding it
// back means porting ToolManager/ToolExecutionHelper first, which should be a follow-up
// task with its own explicit scoping decision, not something folded silently into this one.
//
// Admin settings note: agent configuration (enabled/provider/model/name/systemPrompt) is
// stored system-wide via AIAgentSettingsStore, not per-user OSConfigurationService
// settings — every logged-in user must see the *same* admin-configured agent, and
// OSConfigurationService.getSettings()/saveSettings() default to the current user. Admin
// gating for the mutating calls reuses OSElevationService.canAttemptElevation(user), the
// same role/group check OSElevationService itself uses to decide who may request
// elevation (os:admin role, root, or the OS admin group) — see its own definition.
import { currentActor } from "../helpers/agent-actor.js";
import { ownerContext } from "../helpers/session-owner.js";
import { requestSentence } from "../ai/tools/ActionDescription.js";
import { isVoiceActivity, isVoiceProvider, isLocalBackend, pickVoiceBackend, ON_DEVICE_VOICE_NOTE } from "../ai/voicePolicy.js";
import { captureTyped } from "../ai/secrets/TypedSecrets.js";
import { readNothing, textsIn } from "../ai/permissions/Destinations.js";
import { isCallThread } from "../ai/permissions/PrivateReads.js";
import { everyLanguage } from "../desktop/serverText.js";
import { FIXED_TITLES, screenIsOwn, screenLine, frontWindow, experienceLine, savedLoginLine } from "../ai/catalogue/ScreenContext.js";
import { compactionBudget, normalizeAddressAs, UserAiSettingsStore } from "../ai/UserAiSettingsStore.js";
import { elevationKey } from "../helpers/elevation-needs.js";
import { taskOfScope } from "../helpers/agent-actor.js";
import { assistantActionFrom, viewForApp, overlayRectOf } from "../helpers/assistant-actions.js";
import { loadSettingsSchema } from "../helpers/os-config/SettingsSchema.js";
import { VoiceMemory } from "../ai/memory/VoiceMemory.js";
import { ANSWER_LABEL_PROMPT } from "../voip/AnswerClassifier.js";
import { TRANSCRIPT_REPORT_PROMPT } from "../voip/CallOutcome.js";
import { renderBrief } from "../voip/CallBrief.js";
import { AgentTurnTrace } from "../ai/diagnostics/AgentTurnTrace.js";
import { createCommandRegistry } from "../ai/commands/index.js";
import { namedLine } from "../ai/commands/CommandRegistry.js";
import { buildAgentPrompt } from "../ai/prompts/AgentPrompts.js";
import { technicalContext } from "../ai/tools/PlainReply.js";
import { profileFor } from "../ai/tools/AgentProfiles.js";
import { permissionNote, lastPermissionNote } from "../ai/permissions/PermissionNote.js";
import { ConversationMemory, memoryEnabled } from "../ai/memory/ConversationMemory.js";
import path from "node:path";
import fsp from "node:fs/promises";
import { BaseService, endsIn, hasEnded, idPath, sinceStart, timeLeft } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CONVERSATION_DELETED } from "../core/voice/callConversation.js";
import { scheduleSpeechCheck } from "../ai/LocalSpeech.js";
import { SqliteThreadStore, threadDeleted, FIXED_CONVERSATIONS } from "../ai/memory/SqliteThreadStore.js";
import { TtsDiskCache } from "../ai/TtsDiskCache.js";
import { AIAgentSettingsStore } from "../ai/AIAgentSettingsStore.js";
import { AgentToolLoop, steerSource, verifyApprovalDuration } from "../ai/tools/AgentToolLoop.js";
import { SHELL_EXCLUSION_PATTERNS, BLOCK_DEVICE_PATTERNS } from "../ai/tools/AgentToolExclusions.js";
import { PermissionPolicyStore } from "../ai/permissions/PermissionPolicyStore.js";
import { ThreadPermissionStore } from "../ai/permissions/ThreadPermissionStore.js";
import { PermissionProfileStore } from "../ai/permissions/PermissionProfileStore.js";
import { RUN_MODES, withCurrentBuiltInRules, withoutOwnYeses } from "../ai/permissions/PermissionProfiles.js";
import { wakesIn } from "../ai/permissions/OtherConversation.js";
import { PERMISSION_CATEGORIES } from "../ai/permissions/PermissionCategories.js";
import { AgentPermissionService } from "../ai/permissions/AgentPermissionService.js";
import { CliRuntimeManager } from "../ai/runtimes/CliRuntimeManager.js";
import { AgentEventBus } from "../ai/AgentEventBus.js";
import { SkillRegistry } from "../ai/skills/SkillRegistry.js";
import { HistoryCompactor } from "../ai/memory/HistoryCompactor.js";
import { AgentTriggerStore } from "../ai/triggers/AgentTriggerStore.js";
import { AgentTriggerRunner } from "../ai/triggers/AgentTriggerRunner.js";
import { countdownsOf, countdownLabel } from "../ai/triggers/Countdowns.js";
import { ThreadRunQueue } from "../ai/runs/ThreadRunQueue.js";
import { TURN_ENDED, TurnOrigins } from "../ai/runs/TurnOrigins.js";
import { TurnProgress, interruptedNote, stepsBeforeFailure, continuationText, interruptedFingerprints, MAX_RESUMES } from "../ai/runs/TurnProgress.js";
import { askAgain } from "../ai/runs/AskAgain.js";
import { AssistantDrafts } from "../ai/memory/AssistantDrafts.js";
import { redactSecrets } from "../ai/tools/ActionDescription.js";
import { ApprovalRouter, needsWindow } from "../ai/approvals/ApprovalRouter.js";
import { ThreadCardChannel } from "../ai/approvals/ApprovalChannels.js";
import { NotificationRouter, Presence, normalizeNotifySettings } from "../ai/notify/NotificationRouter.js";
import { trackActivity } from "../desktop/trackActivity.js";
import { serverText } from "../desktop/serverText.js";
import { RUNTIME_NOT_HERE } from "../accounts/BoxCliAccountProvider.js";
import { SessionPresenceSource } from "../ai/notify/SessionPresenceSource.js";
import { DesktopChannel, RoutedApprovalChannel } from "../ai/notify/DesktopChannel.js";
import { createDeviceChannel } from "../ai/notify/DeviceChannel.js";
import MODELS_CONFIG from "../ai/models.config.js";
import { modelProfile, THINKING_LEVELS } from "../ai/ModelProfiles.js";
import { modelChoiceGroups } from "../ai/ModelChoices.js";
import { ProviderModelList } from "../ai/ProviderModelList.js";
import { LOCAL_MODEL_CATALOG } from "../ai/LocalModelCatalog.js";
import { LocalModelCatalogService } from "../ai/LocalModelCatalogService.js";
import { ModelState } from "../ai/LocalModelRegistry.js";
import { spawn } from "node:child_process";
import os from "node:os";
import { journalArgv } from "../ai/triggers/AgentMonitor.js";
import { decidePermission } from "../ai/permissions/PermissionEngine.js";
import { TOOL_PERMISSION_CATEGORY } from "../ai/tools/AgentToolRegistry.js";
import { shellQuote } from "../ai/sandbox/AgentSandbox.js";
import { SubAgentManager, SUBAGENT_LIMITS, PARENT_TOOLS, CHILD_TOOLS } from "../ai/subagents/SubAgentManager.js";
import { narrowProfile, narrowMode } from "../ai/subagents/SubAgentScope.js";
import { AgentWebTools } from "../ai/web/AgentWebTools.js";
import { normalizePrivilegedRequest, checkPrivilegedArgv, checkPrivilegedScript, privilegedText, rootJobDigest, AGENT_PRIVILEGED_SCOPE, AGENT_APP_ID } from "../ai/privileged/PrivilegedCommand.js";
import { namesSomething, notSearchedLine, hintQuery, hintLines, lastResultsLine, undoForLastChange, unclearLine, kindMentions, modelNote, lastModelNote, sameLine, recallLine, notInstalledLine, notedLine } from "../ai/TurnHints.js";
import { chooseBackgroundModel, DEFAULT_BACKGROUND_MODEL } from "../ai/BackgroundModel.js";
import { isWakeOnly, withoutWakePhrase } from "../core/voice/wakePhrase.js";
import { ModelAccountHealth, billingFailure, isServiceBusy, isAllowanceUsed, accountCooldownMs } from "../helpers/model-account-health.js";
import { allowanceFailureText } from "../ai/aiAllowance.js";
import { reachSentence, genericSentence, FAILURE, SENTENCES } from "../ai/providerFailure.js";

const RUNTIME_NO_ANSWER = "The coding program ended without an answer. Its version may not fit this system. Look for an update in App Center.";

const PROVIDER_LABELS = { "appmage-cloud": "AppMage Cloud", openai: "OpenAI", gemini: "Gemini", anthropic: "Anthropic", deepseek: "DeepSeek", "local-ai-engine": "the on-device model" };

/** "OpenAI", "Gemini"... from a provider id. */
function providerName(providerId, fallback = "The AI account") {
  return PROVIDER_LABELS[providerId] || fallback;
}

/** The provider named in a provider error ("OpenAI API error: 429 ..."). */
function providerLabel(err) {
  const text = String(err?.message || "");
  const hit = Object.values(PROVIDER_LABELS).find((label) => text.startsWith(label) || text.includes(`${label} API`) || text.includes(`${label} stream`));
  return hit || "the AI account";
}

/** One short line for a reply that ran on another account than the conversation's own. */
export function failoverNotice(failover) {
  const from = providerName(failover.fromProviderId, failover.fromName || "Your AI account");
  const to = providerName(failover.toProviderId, failover.toName || "another account");
  const why = isServiceBusy(failover.reason) ? "is busy right now"
    : isAllowanceUsed(failover.reason) ? "has used up its AI allowance for now"
    : /spending cap/iu.test(failover.reason || "") ? "has reached its spending cap" : "is out of credit";
  return `${from} ${why}, so ${to} answered.`;
}

// A reply to the person's own request is sent outside the conversation only when the
// turn took at least this long (they may have moved on); quick replies stay in the conversation.
const REPLY_NOTIFY_AFTER_MS = 20_000;
/** How long deleting a conversation waits for its stopped turn to end. */
const END_OF_WORK_MS = 10_000;

const WEB_TOOLS = ["web_search", "web_fetch"];
// How the Assistant uses what it reads on the web.
// Which providers actually implement synthesizeSpeech()/transcribeAudio() today, vs.
// being selectable in Settings for forward-compat only (AIProviderBase's default throws
// "must be implemented by <Provider>").
const VOICE_CAPABILITIES = {
  deepgram: { stt: true, tts: true, realtime: true },
  openai: { stt: true, tts: true, realtime: false },
  gemini: { stt: true, tts: false, realtime: false },
  anthropic: { stt: false, tts: false, realtime: false },
  deepseek: { stt: false, tts: false, realtime: false },
};

const needsWindowError = () => Object.assign(new Error("This was not shown in full here. Open the Assistant to see exactly what runs, and approve it there."), { code: "NEEDS_ASSISTANT_WINDOW" });

/** The instruction of a trigger wake-up, as stored beside its message: never read out of the text, which may quote other people's words. */
export function wakeInstruction(message) {
  return typeof message?.wakeInstruction === "string" ? message.wakeInstruction.trim() || null : null;
}

/** The most the harness adds to one user message (note + stamp + lookup + recall). */
export const MESSAGE_HARNESS_TOKENS = 700;
const STAMP_TOKENS = 15;
export const harnessTokens = (text) => Math.ceil(String(text || "").length / 4);

/** How operations are looked up for a message. contextRetrieval: true/"stored"
 * (default: the catalogue's best entries, stored with the message, no repeats), false/"off"
 * (none: the model runs find on demand). The old per-turn "turn" form, which used a
 * second index, is gone; that setting now means "stored". */
export function retrievalMode(config) {
  const v = config?.contextRetrieval;
  if (v === false || v === "off") return "off";
  return "stored";
}

/** Permission notes are for the model, not the app. */
function forDisplay(messages = []) {
  return (messages || []).filter((m) => !m?.harnessNote && !m?.earlierAttempt).map((m) => {
    if (!m?.permissionNote && !m?.modelNote && !m?.turnContext && !m?.recall) return m;
    const { permissionNote, modelNote: _model, turnContext, contextIds, contextOwn: _own, recall, recallIds, recallOwn, ...rest } = m;
    return rest;
  });
}

const ADMIN_WINDOW_MS = 5 * 60 * 1000;
const AGENT_PRIVILEGED_NEED = Object.freeze({ appId: AGENT_APP_ID, scopes: [AGENT_PRIVILEGED_SCOPE] });
/** Where a conversation's grant for NEED is kept. */
const grantKey = (scope, need) => `${taskOfScope(scope)}|${elevationKey(need)}`;
/** A pending approval's `elevation`: "agent.run-privileged" (run_privileged) or the
 * { appId, scopes } a privileged RPC needs. */
function elevationNeedOf(elevation) {
  if (elevation && typeof elevation === "object") return { appId: String(elevation.appId), scopes: [...elevation.scopes].map(String).sort() };
  return AGENT_PRIVILEGED_NEED;
}

/** What the user heard of a spoken reply they cut short. */
export function voiceCutNote(heard) {
  return heard
    ? `[Voice: the user cut in while you were speaking your last reply. They heard only: "${heard.slice(-600)}…". The rest of that reply was not heard; repeat anything from it they still need.]`
    : "[Voice: the user cut in as soon as you started speaking your last reply and heard none of it; repeat anything from it they still need.]";
}

/**
 * The level to save when `asked` is not offered: the highest offered level below it
 * ("max" on a model that stops at high is high, not default), else default.
 */
export function supportedLevel(asked, supported = ["default"]) {
  if (supported.includes(asked)) return asked;
  const order = ["low", "medium", "high", "max"];
  const at = order.indexOf(asked);
  for (let i = at - 1; i >= 0; i -= 1) if (supported.includes(order[i])) return order[i];
  return "default";
}

export default class AIAgentService extends BaseService {
  async initialize() {
    this.identity = await this.appServer.getService("OSIdentityService");
    this.osConfig = await this.appServer.getService("OSConfigurationService");
    this.elevation = await this.appServer.getService("OSElevationService");
    this.keyring = await this.appServer.getService("KeyringService");
    const inferenceService = await this.appServer.getService("AIInferenceService");
    this.inference = inferenceService.manager;
    // The picker offers only models the connected account can use.
    this.providerModels = new ProviderModelList({
      getProvider: (providerId) => this.inference._getProvider(providerId, "model-list"),
      log: this.log,
    });
    this.backendManager = inferenceService.backendManager || (await this.appServer.getService("AIBackendManager"));
    // Accounts out of credit are skipped when a turn picks its account ("model must work").
    this.backendManager?.setHealthSource?.(() => this._accountHealth());
    // Needed only to derive a real, hardware-tier-based token budget for compaction
    // (see _contextWindowFor) -- never to hardcode a context-size number.
    this.localOrchestrator = inferenceService.localOrchestrator || null;
    // Held as the service, not a copied value: localVoiceLlm is computed during its own init.
    this.inferenceService = inferenceService;
    this.settingsStore = inferenceService.settingsStore || new UserAiSettingsStore(this.appServer, this.osConfig, this.identity, this.elevation);
    if (this.localOrchestrator) scheduleSpeechCheck(this, 60000);
    this.permissionPolicyStore = new PermissionPolicyStore();
    this.permissionService = this._newRuntimePermissions();
    this.permissionService.onPending = (pending) => this._routeApproval(pending.threadId, { id: pending.id, toolName: pending.toolName, description: pending.outside ? pending.description : requestSentence(pending.toolName, pending.args, pending.description), onceOnly: true, ...pending.outside, ...(pending.covers ? { folderYes: true } : {}) });
    this.permissionService.onWithdrawn = async (pending) => {
      this.appServer.io?.emit("agent:approval-withdrawn", { threadId: pending.threadId, approvalId: pending.id });
      await this._approvalRouter().cancel(pending.id, "Stopped before it was answered, so nothing ran.");
    };
    this.cliRuntimeManager = new CliRuntimeManager(this.appServer, {
      permissionService: this.permissionService,
      backendManager: this.backendManager
    });
    await this.cliRuntimeManager.initialize();
    // Process-lifetime local event bus (skills/background-job completion
    // notifications) -- see AgentEventBus.js's own header comment.
    this.eventBus = new AgentEventBus(this.log);
    // (provider:voice:text) -> {audioBase64, mimeType}, see synthesizeAvatarSpeech().
    // On-disk, not an in-memory Map (2026-08-27, per explicit request): a
    // service restart no longer wipes out every previously-synthesized
    // phrase. See TtsDiskCache's own doc comment for layout/eviction.
    this._ttsCache = new TtsDiskCache({ log: this.log });
    // this.log is provided by BaseService (Logger.getLogger("os-core", "AIAgentService")).
    this.toolLoop = new AgentToolLoop(this.appServer, this.inference, this.log);
    // Build the command matcher's index now, not on the first message (27 ms once).
    try { this.toolLoop.commands?._indexed?.(["*"]); } catch (error) { this.log?.warn?.("AIAgentService: command index not prebuilt", { error: error?.message }); }
    this.toolLoop.parentThreadOf = async (threadId) => (SubAgentManager.isChildThread(threadId) ? (await this._subAgents().byChildThread(threadId))?.parentThreadId ?? null : null);
    this.turnProgress = new TurnProgress({ log: this.log });
    // Which tools each thread's model is offered (sub-agent scope and nesting).
    this.toolLoop.ownTitles = () => this._ownTitles();
    this.toolLoop.toolFilter = (threadId) => this._toolFilterFor(threadId);
    this.toolLoop.privilegedGrantActive = (scope, args) => this.privilegedGrantActive(args, scope);
    this.toolLoop.administratorWindow = (scope) => this._administratorWindowState(scope);
    // A step of a workflow that needs a person's yes: asked on every channel, and the run waits for it.
    this.toolLoop.askPerson = (question) => this.permissionService.askOnce(question);
    // Privileged RPCs take an administrator token for their own app and scope.
    // "find" also searches the person's own things -- the launcher's search, not a copy.
    if (this.toolLoop.commands) {
      this.toolLoop.commands.ownSearch = async (query, options) => {
        const search = await this.appServer.getService("OmniSearchService");
        return search ? search.searchOwn(query, options) : { items: [], skipped: [] };
      };
    }
    this.toolLoop.toolRegistry.rpcElevation = {
      usesElevation: (method, params) => this._usesRpcElevation(method, params),
      tokenFor: (method, params, scope) => this._rpcGrantToken(method, params, scope),
      learn: (method, need) => this._needMap().set(method, need),
      used: (_method, scope) => this._afterAdministratorUse(scope),
    };
    this.toolLoop.rpcElevationNeed = (method) => this._needMap().get(method) || null;
    this.toolLoop.rpcGrantActive = async (method, scope) => Boolean(await this._rpcGrantToken(method, undefined, scope));
    this.toolLoop.permissionService = this.permissionService;
    // Memory across conversations (on-device vectors in threads.db).
    this.conversationMemory = new ConversationMemory({
      store: async () => this._storeForCurrentUser(),
      embedder: () => this._localEmbedder(),
      // Another search model means a new index: never made while battery saver is on.
      mayRebuild: async () => (await (await this.appServer?.getService?.("PowerService"))?.powerModes?.())?.active !== "power-saver",
      log: this.log,
    });
    // One line per turn for finding slow or wrong turns (off in production by default).
    this.turnTrace = new AgentTurnTrace({
      dir: () => {
        const user = this.identity?.getCurrentUser?.({ allowFallback: true });
        return user ? path.join(this.osConfig.getCurrentUserConfigDir(user), "agent") : null;
      },
      log: this.log,
    });
    // What the Voice conversation remembers between calls.
    this.voiceMemory = new VoiceMemory({
      dir: () => {
        const user = this.identity?.getCurrentUser?.({ allowFallback: true });
        return user ? path.join(this.osConfig.getCurrentUserConfigDir(user), "agent") : null;
      },
      summarize: async (messages) => {
        const config = await this._helperModelConfig();
        const reply = await this.inference.chat(config.provider, config.model, messages, {});
        return reply?.message?.content || "";
      },
      log: this.log,
    });
    // A background terminal job that finishes while nobody is watching wakes its
    // thread (queued as a "job" item, behind anything the user sends).
    this.toolLoop.toolRegistry.threadTitleFor = async (threadId) => {
      const [thread] = (await this._storeForCurrentUser().listThreads()).filter((t) => t.threadId === threadId);
      return threadId === "avatar-live" ? "Voice" : thread?.title || null;
    };
    this.toolLoop.toolRegistry.onShellJobFinished = (job) => {
      const status = job.exitCode === null ? "ended" : `finished with exit code ${job.exitCode}`;
      const tail = String(job.output || "").trim().split("\n").slice(-20).join("\n");
      const raw = `[Background job ${job.id} (${job.command}) ${status}. Last output:]\n${tail || "(no output)"}`;
      // No keyring value reaches the model through a wake-up either.
      Promise.resolve(this.toolLoop.toolRegistry.secrets?.().redact(job.threadId, raw) ?? raw)
        .then((text) => this.converse(job.threadId, text, { wakeKind: "job" }))
        .catch((error) => this.log.warn("Background job wake-up failed", { threadId: job.threadId, error: error?.message }));
    };
    this.skillRegistry = new SkillRegistry({ toolLoop: this.toolLoop, eventBus: this.eventBus, log: this.log });
    this.historyCompactor = new HistoryCompactor({ inference: this.inference, log: this.log });
    // Holds the user's original message text for a turn that paused on a
    // pendingApproval, so it's still persisted to history once the turn eventually
    // completes (possibly several approve/deny round-trips later). In-memory only,
    // per-thread, matching the tool loop's own state-lifetime conventions.
    this._pendingUserMessages = new Map(); // threadId -> { role, content, timestamp }
    this._activeControllers = new Map(); // threadId -> AbortController, for the Stop button
    // SqliteThreadStore owns a worker_threads SQLite connection -- cached per configDir
    // so a store (and its worker) is created once per user, not respawned on every RPC.
    this._threadStores = new Map(); // configDir -> SqliteThreadStore
    this._wireSkillEventNotifications();
    // Wake sources start with the session, not on the first Assistant use, so a
    // trigger set before a reboot fires with nobody using the Assistant.
    const startTimer = setTimeout(() => this.startWakeSources(), 0);
    startTimer.unref?.();
    // One stored copy per distinct thread permission profile (ThreadPermissionStore),
    // once per user, well after startup.
    const compactTimer = setTimeout(() => this._runAsOwner(async () => {
      if (!this._ownerContext()) return;
      await this._threadPermissionStoreForCurrentUser().compactAll();
      this._reclaimThreadSpaceWhenIdle();
    }).catch((error) => this.log.warn("AIAgentService: thread permission files not compacted", { error: error?.message })), 60_000);
    compactTimer.unref?.();
  }

  /** Counts running Assistant turns, so maintenance waits until none is running. */
  async _countTurn(fn) {
    this._turnsRunning = (this._turnsRunning || 0) + 1;
    try { return await fn(); } finally { this._turnsRunning -= 1; }
  }

  /**
   * After the permission compaction, give threads.db's free pages back to the disk
   * (SqliteThreadStore.reclaimFreeSpace) once no turn is running. It is a no-op unless deleted
   * conversations left a large share of the file free, so it effectively runs once after a big
   * cleanup (just assistant-probe-cleanup) and then at the next session start after another.
   * Real conversations are never trimmed.
   */
  _reclaimThreadSpaceWhenIdle({ attempt = 0, retryMs = 5 * 60_000, maxAttempts = 12 } = {}) {
    if ((this._turnsRunning || 0) > 0) {
      if (attempt + 1 >= maxAttempts) return;
      const timer = setTimeout(() => this._reclaimThreadSpaceWhenIdle({ attempt: attempt + 1, retryMs, maxAttempts }), retryMs);
      timer.unref?.();
      return;
    }
    return this._runAsOwner(async () => {
      if (!this._ownerContext()) return;
      const result = await this._storeForCurrentUser().reclaimFreeSpace();
      if (result.vacuumed) this.log.info("AIAgentService: conversation store compacted", result);
      else if (result.reason) this.log.info("AIAgentService: conversation store not compacted", result);
    }).catch((error) => this.log.warn("AIAgentService: conversation store not compacted", { error: error?.message }));
  }

  /** The request context of the session's user (the user this session server runs as). Null for the
   * greeter or a system account: wake sources only run in a real user's session. */
  _ownerContext() {
    const context = ownerContext();
    return context && { ...context, wakeSource: true };
  }

  /** Runs fn as the session owner. Inside a live request the request's own context is kept. */
  _runAsOwner(fn) {
    if (this.contextManager?.get?.("osUser")) return fn();
    const context = this._ownerContext();
    if (!context || typeof this.contextManager?.run !== "function") return fn();
    return this.contextManager.run(context, fn);
  }

  startWakeSources() {
    if (!this._ownerContext()) return false;
    try {
      this._runAsOwner(() => this._ensureTriggerRunner());
      // Queued items and turns cut off by the last restart are picked up now, not
      // when the user next writes.
      // Sub-agents left running continue -- after the run queue's own restore, so a
      // child whose cut-off turn that restore already continues is not started twice.
      const inboxRestored = this._runAsOwner(() => Promise.resolve().then(() => this._restoreInboxOnce(this._storeForCurrentUser())))
        .catch((error) => this.log?.warn?.("AIAgentService: run-queue restore failed", { error: error?.message }));
      Promise.resolve(inboxRestored).then(() => this._runAsOwner(() => this._subAgents().restore({ continuing: this._continuedThreads || new Set() })))
        .catch((error) => this.log?.warn?.("AIAgentService: sub-agent restore failed", { error: error?.message }));
      // Workflow runs left unfinished by the last restart continue (or get their timers back).
      Promise.resolve(this.appServer?.getService?.("OsWorkflowService")).then((workflows) => workflows?.restore?.())
        .catch((error) => this.log?.warn?.("AIAgentService: workflow restore failed", { error: error?.message }));
      return true;
    } catch (error) {
      this.log?.warn?.("AIAgentService: could not start wake sources", { error: error?.message });
      return false;
    }
  }

  /**
   * Starts a monitor's source. The command and file-tail sources run in the target
   * thread's sandbox under its profile; the journal source runs journalctl read-only from an
   * argument vector. Refused when the profile denies the equivalent command or it matches a
   * hard exclusion.
   */
  async _spawnMonitorSource(trigger) {
    const config = trigger.config;
    const threadId = wakesIn(trigger) || trigger.createdByThreadId || `trigger-${trigger.id}`;
    const homeDir = this.identity.requireCurrentUser().home || os.homedir();
    const policy = await this.resolvePermissionPolicy(threadId);
    const filePath = config.source === "file" ? (config.path.startsWith("~/") ? path.join(homeDir, config.path.slice(2)) : config.path) : null;
    const line = config.source === "command" ? config.command
      : config.source === "file" ? `tail -n 0 -F -- ${shellQuote(filePath)}`
      : `journalctl ${journalArgv(config).join(" ")}`;
    const registry = this.toolLoop.toolRegistry;
    const exclusion = registry.checkExclusion("run_shell_command", { command: line }, homeDir);
    if (exclusion.excluded) throw new Error(`refused by a safety exclusion (${exclusion.reason})`);
    const verdict = decidePermission({ toolName: "run_shell_command", args: { command: line }, scope: { homeDir, threadId }, policy: { ...policy, mode: "assisted" },
      approvalStore: this.toolLoop.approvalStore, requiresApproval: () => true, categoryOf: TOOL_PERMISSION_CATEGORY });
    if (verdict.decision === "deny") throw new Error(`refused by this thread's permission profile${verdict.rule ? ` (rule ${verdict.rule.kind} "${verdict.rule.pattern}")` : ""}`);
    if (config.source === "journal") {
      const child = spawn("journalctl", journalArgv(config), { stdio: ["ignore", "pipe", "pipe"] });
      return { stdout: child.stdout, exited: new Promise((resolve) => { child.on("close", resolve); child.on("error", () => { if (!child.pid) resolve(127); }); }), stop: async () => { child.kill("SIGTERM"); } };
    }
    return registry.spawnSandboxed(threadId, line, { profile: policy.profile, homeDir });
  }

  async onServerStop() {
    this.triggerRunner?.stop();
  }

  /** Lazily starts the trigger store/runner on first actual use, never from
   * initialize() -- at server boot there is no authenticated session yet, and
   * requireCurrentUser() throws (crash-looped the whole per-user server on 2026-08-29:
   * "Authenticated OS user context is required" at initialize() time). Single-user OS,
   * so one trigger store/runner for the current user is enough; a multi-user build
   * would need to key both per-user the same way _threadStores does. */
  _ensureTriggerRunner() {
    if (this.triggerRunner) return;
    const user = this.identity.requireCurrentUser();
    this.triggerStore = new AgentTriggerStore(this.osConfig.getCurrentUserConfigDir(user));
    this.triggerRunner = new AgentTriggerRunner({ appServer: this.appServer, agentService: this, store: this.triggerStore, log: this.log,
      runAsOwner: (fn) => this._runAsOwner(fn), spawnSource: (trigger) => this._spawnMonitorSource(trigger),
      onChange: (change) => this._emitCountdowns(change) });
    this.triggerRunner.start();
  }

  // Thin passthroughs to triggerStore for AgentToolRegistry's manage_triggers tool --
  // kept here (rather than the tool reaching into the store directly) so the tool
  // stays a plain function-call surface, same as every other service it wraps.
  async createTrigger(params) {
    this._ensureTriggerRunner();
    const trigger = await this.triggerStore.create(params);
    await this.triggerRunner.resync();
    this._emitCountdowns();
    return trigger;
  }
  /** A timer a person starts on the desktop: it counts down in the panel clock and alerts them at the end, without an Assistant turn. */
  async startTimer({ seconds, label }) {
    const dueAt = Date.now() + seconds * 1000;
    const trigger = await this.createTrigger({ createdByThreadId: null, targetThreadId: null, type: "schedule",
      config: { atISO: new Date(dueAt).toISOString(), alertOnly: true }, instruction: label, label });
    return { success: true, id: trigger.id, dueAt };
  }
  /** Running timers and reminders (one-time wake-ups due within a day), soonest first. */
  async listCountdowns() {
    this._ensureTriggerRunner();
    return { now: Date.now(), countdowns: countdownsOf(await this.triggerStore.list()) };
  }
  /** Tells the panel clock what is counting down now; `finished` names one that just went off. */
  _emitCountdowns(change = {}) {
    this.listCountdowns()
      .then((state) => this.appServer?.io?.emit?.("agent:countdowns", { ...state, ...(change?.finished ? { finished: change.finished } : {}) }))
      .catch((error) => this.log?.warn?.("AIAgentService: countdowns not sent", { error: error?.message }));
  }
  async listTriggers() {
    this._ensureTriggerRunner();
    return await this.triggerStore.list();
  }
  async cancelTrigger(id) {
    this._ensureTriggerRunner();
    const existed = Boolean(await this.triggerStore.get(id));
    await this.triggerStore.remove(id);
    await this.triggerRunner.resync();
    this._emitCountdowns();
    return { success: existed };
  }

  _storeForCurrentUser() {
    const user = this.identity.requireCurrentUser();
    const configDir = this.osConfig.getCurrentUserConfigDir(user);
    return this._storeForConfigDir(configDir);
  }

  _storeForConfigDir(configDir) {
    let store = this._threadStores.get(configDir);
    if (!store) {
      store = new SqliteThreadStore(configDir);
      this._threadStores.set(configDir, store);
    }
    return store;
  }

  _threadPermissionStoreForCurrentUser() {
    const user = this.identity.requireCurrentUser();
    const configDir = this.osConfig.getCurrentUserConfigDir(user);
    return new ThreadPermissionStore(configDir);
  }

  /** Merges the global default policy with this thread's explicit overrides (if any)
   * into one resolved { shell, fileWrite, fileDelete, osCfg, avatarControl } object --
   * what AgentToolLoop actually consults per tool call. */
  async resolvePermissionPolicy(threadId, config = null) {
    // A sub-agent's policy is its parent's, narrowed; never wider, never auto
    // unless the parent is.
    if (SubAgentManager.isChildThread(threadId)) {
      const agent = await this._subAgents().byChildThread(threadId);
      if (agent) {
        const parent = await this.resolvePermissionPolicy(agent.parentThreadId, config);
        return { ...parent, profile: narrowProfile(parent.profile, agent.narrow), mode: narrowMode(parent.mode, agent.mode), subAgentId: agent.id };
      }
    }
    const global = await this.permissionPolicyStore.read();
    const threadStore = this._threadPermissionStoreForCurrentUser();
    const overrides = await threadStore.getOverrides(threadId);
    // The thread's own profile copy (taken from the user's default the first
    // time), its run mode, and the reviewer auto mode uses.
    let state = await threadStore.getProfileState(threadId);
    if (!state.profile) {
      const profile = await this._profileStoreForCurrentUser().getDefault();
      state = await threadStore.setProfileState(threadId, { profile: { ...profile, sourceId: profile.id, sourceVersion: profile.version } });
    }
    const settings = config || (await this.getAgentConfig().catch(() => ({})));
    const reviewer = settings?.autoReviewer?.provider && settings?.autoReviewer?.model
      ? { provider: settings.autoReviewer.provider, model: settings.autoReviewer.model, ...(settings.autoReviewer.thinkingLevel ? { thinkingLevel: settings.autoReviewer.thinkingLevel } : {}) }
      : (settings?.provider && settings?.model ? { provider: settings.provider, model: settings.model } : null);
    const policy = { ...global, ...overrides, profile: withCurrentBuiltInRules(state.profile), mode: state.mode, autoFallback: state.autoFallback, reviewer };
    // The tool loop records auto mode falling back to asking through this, in the user's
    // own store (non-enumerable: never logged or sent anywhere).
    Object.defineProperty(policy, "persistAutoFallback", {
      value: (counts) => threadStore.setProfileState(threadId, { autoFallback: { at: Date.now(), ...counts } }), enumerable: false,
    });
    // An approval's "Remember" -- a rule in this thread's profile copy, and with
    // alsoProfile in the user's own profile it came from (built-in profiles are read-only).
    Object.defineProperty(policy, "rememberRule", {
      value: async (rule, { alsoProfile = false } = {}) => {
        const withRule = (profile) => {
          const same = (r) => r.kind === rule.kind && r.pattern === rule.pattern && (r.scope || null) === (rule.scope || null) && (r.folder || null) === (rule.folder || null);
          const rules = (profile.rules || []).some(same)
            ? profile.rules.map((r) => (same(r) ? { ...r, ...rule } : r))
            : [...(profile.rules || []), rule];
          return { ...profile, rules };
        };
        const current = (await threadStore.getProfileState(threadId)).profile || policy.profile;
        const next = withRule(current);
        await threadStore.setProfileState(threadId, { profile: next });
        policy.profile = next;
        if (alsoProfile && current.sourceId) {
          const profiles = this._profileStoreForCurrentUser();
          const source = await profiles.get(current.sourceId);
          if (source && !source.builtIn) await profiles.save(withRule(source));
        }
        this.appServer.io?.emit("agent:permission-changed", { threadId, profileId: next.id, mode: policy.mode, remembered: { kind: rule.kind, pattern: rule.pattern, action: rule.action } });
      },
      enumerable: false,
    });
    return policy;
  }

  /** What the command-line runtimes (Claude Code, Codex) ask: the same permissions of the conversation the built-in Assistant goes by. */
  _newRuntimePermissions() {
    return new AgentPermissionService(this.appServer, {
      policyOf: async (id) => {
        await this._threadPermissionStoreForCurrentUser().assertReadable(id);
        const policy = await this.resolvePermissionPolicy(id);
        if (SubAgentManager.isChildThread(id) && !policy.subAgentId) throw new Error("The conversation this helper belongs to is not known.");
        return policy;
      },
      homeOf: () => this.identity.requireCurrentUser().home,
      declarationOf: (id, params) => this.toolLoop?.toolRegistry.declarationOf(id, params) ?? null,
      trailOf: (id) => this.toolLoop?._trails.get(id) ?? null,
      readsOf: (id) => this.toolLoop?.readsOf(id) ?? null,
      riskOf: (...call) => this.toolLoop?._riskClass(...call) ?? null,
      changeOf: (...call) => this.toolLoop?._fileChange(...call) ?? null,
      foldersOf: () => this.toolLoop?.planApprovals ?? null,
      titleOf: (id) => this.toolLoop?.toolRegistry.threadTitleFor?.(id) ?? null,
    });
  }

  /** A turn of a command-line runtime. When it may not start here, or ends with an error and no words, the reply says so. */
  async _runtimeTurn(handler, params) {
    const outcome = await handler.executeTurn(params).catch((error) => {
      if (error.code !== "RUNTIME_NOT_HERE") throw error;
      return { type: "message", notStarted: true };
    }).finally(() => {
      // Its task ends with its turn, and so does a yes for a folder. First its open questions: a later yes would count for the next task.
      this.permissionService?.withdrawApprovals(params.threadId);
      this.toolLoop?._taskMayHaveEnded(params.threadId);
    });
    if (outcome.type === "stopped" || outcome.content || !(outcome.notStarted || outcome.exitCode)) return outcome;
    const t = await serverText(this.appServer);
    return { ...outcome, content: t(outcome.notStarted ? RUNTIME_NOT_HERE : RUNTIME_NO_ANSWER) };
  }

  /** A conversation that another one starts has that one's permissions, as they are now: never looser. One that
   * starts later by itself (`unattended`) asks the person where that one has Auto. */
  async inheritPermissions(threadId, from, { unattended = false, yesesEnd = false } = {}) {
    if (yesesEnd) await this._threadPermissionStoreForCurrentUser().assertReadable(from);
    const [policy, global] = await Promise.all([this.resolvePermissionPolicy(from), this.permissionPolicyStore.read()]);
    const store = this._threadPermissionStoreForCurrentUser();
    for (const category of PERMISSION_CATEGORIES) if (policy[category] !== global[category] && !(yesesEnd && policy[category] === "auto")) await store.setOverride(threadId, category, policy[category]);
    const profile = yesesEnd ? withoutOwnYeses(policy.profile, policy.profile?.sourceId ? await this._profileStoreForCurrentUser().get(policy.profile.sourceId) : null) : policy.profile;
    await store.setProfileState(threadId, { profile, mode: unattended && policy.mode === "auto" ? "assisted" : policy.mode, autoFallback: policy.autoFallback || null });
  }

  // --- Sub-agents ------------------------------------------------------------

  /** The sub-agent manager, bound to the current user's config on first use. */
  _subAgents() {
    if (!this.subAgentManager) {
      const user = this.identity.requireCurrentUser();
      this.subAgentManager = new SubAgentManager({
        userConfigDir: this.osConfig.getCurrentUserConfigDir(user),
        host: {
          prepareChild: (agent) => this._prepareSubAgentThread(agent),
          startChildTurn: async (agent, text, words) => {
            const origin = this.turnOrigins.startChild(agent.parentThreadId);
            if (this.turnOrigins.isEnded(origin)) throw new Error("The device that asked for this no longer has access to this computer.");
            return this.converse(agent.childThreadId, text, { wakeKind: "subagent", setUpWords: String(words || ""), ...(origin ? { origin } : {}) });
          },
          steer: (threadId, text, source, words) => this.toolLoop.steer(threadId, text, source, null, words),
          messageDuringApproval: (threadId, text) => this.converse(threadId, text),
          isRunning: (threadId) => Boolean(this.toolLoop.runState?.(threadId)?.running),
          stopTurn: (threadId) => this.stopTurn(threadId),
          interruptTool: (threadId) => this.toolLoop.interruptTool?.(threadId),
          wakeParent: (threadId) => { this._wakeForSubAgents(threadId).catch((error) => this.log?.warn?.("AIAgentService: sub-agent wake failed", { threadId, error: error?.message })); },
          // events: agent:subagent-update
          emit: (event, payload) => this.appServer.io?.emit(event, payload),
          // Assistant phone calls (kind "call"): a message reaches the call agent, stop ends the call.
          messageToCall: async (agent, text, from) => (await Promise.resolve(this.appServer.getService("VoipService")).catch(() => null))?.messageToCall(agent.callId, text, from) || null,
          stopCall: async (agent) => (await Promise.resolve(this.appServer.getService("VoipService")).catch(() => null))?.endWithOutcome(agent.callId, "not-achieved", "Stopped from the conversation."),
          userIsWaiting: (threadId) => (this.toolLoop._steers?.get(threadId) || []).some((steer) => !steer.source),
          applyChildScope: async (agent) => {
            if (!this.toolLoop.policyByThread.has(agent.childThreadId)) return;
            this.toolLoop.policyByThread.set(agent.childThreadId, await this.resolvePermissionPolicy(agent.childThreadId));
          },
        },
      }, this.appServer);
    }
    return this.subAgentManager;
  }

  /** The background-work model for a sub-agent of `parent` (see BackgroundModel.js). */
  /**
   * Accounts refusing for billing (no credit), kept in the user's config so the model
   * picker shows them as unavailable, with why, and background work skips them. null when no
   * user is known yet (never fails a turn).
   */
  async _accountHealth() {
    if (!this.accountHealth) {
      try {
        const user = this.identity.requireCurrentUser();
        this.accountHealth = new ModelAccountHealth({ file: path.join(this.osConfig.getCurrentUserConfigDir(user), "ai-account-health.json") });
      } catch {
        return null;
      }
    }
    await this.accountHealth.load().catch((error) => this.log?.warn?.("AIAgentService: account health not read", { error: error?.message }));
    return this.accountHealth;
  }

  async backgroundModelFor(agent = {}, parent = null) {
    const settings = await this.getAgentConfig().catch(() => ({}));
    const setting = settings?.backgroundModel === undefined ? DEFAULT_BACKGROUND_MODEL : settings.backgroundModel;
    const user = this.identity?.getCurrentUser?.({ allowFallback: true }) || null;
    // Listed always: a sub-agent is refused when only the on-device model could run it.
    const backends = await this.backendManager?.listBackends?.({ capability: "chat" }, user).catch(() => []) || [];
    // An account out of credit is not chosen for background work.
    const health = await this._accountHealth();
    const known = health ? health.annotate(backends || []) : (backends || []);
    return chooseBackgroundModel({ agent, parent, setting, backends: known });
  }

  async _prepareSubAgentThread(agent) {
    // What the user approved up front in the conversation that started it covers it too.
    this.toolLoop?.planApprovals?.link(agent.childThreadId, agent.parentThreadId);
    const store = this._storeForCurrentUser();
    await store.setTitle?.(agent.childThreadId, `Sub-agent: ${agent.name}`);
    // A sub-agent runs on the background-work model (default Gemini 4 Hydrogen) when
    // its provider has an account, else on its parent conversation's model; a model the caller
    // gave it wins. 2026-12-06: children on the default backend (no credit left) all failed, and
    // children on a cheap chat model stopped part way through themes and widgets.
    const parent = typeof store.getThread === "function" ? await store.getThread(agent.parentThreadId).catch(() => null) : null;
    const own = await this.backgroundModelFor(agent, parent);
    // Background work never falls to the small on-device model; the request says why.
    if (own.refused) {
      const t = await serverText(this.appServer).catch(() => (key) => key);
      throw Object.assign(new Error(t(SENTENCES.localOnly)), { code: FAILURE.LOCAL_ONLY });
    }
    const thinkingLevel = own.thinkingLevel;
    if (own.backendId || own.model || thinkingLevel) {
      await store.setThreadModel?.(agent.childThreadId, { ...(own.backendId ? { backendId: own.backendId } : {}), ...(own.model ? { model: own.model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) });
    }
  }

  /** The tools a thread's model is offered: sub-agents get their allowlist plus
   * report_to_parent, and the sub-agent tools only while nesting is allowed. */
  async _toolFilterFor(threadId) {
    // Web tools are not offered at all when Agent settings or the thread's profile
    // turn them off.
    const webOn = await this._webToolsEnabled(threadId);
    const web = (name) => webOn || !WEB_TOOLS.includes(name);
    if (!SubAgentManager.isChildThread(threadId)) return (name) => !CHILD_TOOLS.includes(name) && web(name);
    const agent = await this._subAgents().byChildThread(threadId);
    if (!agent) return (name) => !CHILD_TOOLS.includes(name) && web(name);
    return (name) => web(name) && (CHILD_TOOLS.includes(name)
      || (PARENT_TOOLS.includes(name) ? agent.depth < SUBAGENT_LIMITS.maxDepth : (!agent.tools || agent.tools.includes(name))));
  }

  // --- Commands as administrator ----------------------------------------------

  async _elevationService() {
    return this.appServer.getService("OSElevationService").catch(() => null);
  }

  /**
   * Approving a request that needs administrator rights takes the user's password: the
   * Agent app's card asks for it with the system password dialog (OSElevationRpc) and
   * sends the resulting token, scoped to agent.run-privileged for the Agent app. It then
   * stays the user's grant for its short lifetime, like sudo's timestamp. Denying needs
   * nothing; approving from a channel without the dialog (a notification) is refused.
   */
  async _checkElevation(approvalId, approved, elevationToken) {
    if (!approved) return null;
    const pending = this.toolLoop?.pendingApprovals?.get(approvalId);
    if (!pending?.elevation) return null;
    const need = elevationNeedOf(pending.elevation);
    // Only the conversation (or the automation's run) that asked may use it.
    const scope = { actor: pending.scope?.actor, threadId: pending.threadId }, task = taskOfScope(scope);
    if (!task) throw Object.assign(new Error("This request belongs to no conversation, so no administrator approval can be given to it."), { code: "ELEVATION_REQUIRED" });
    const elevation = await this._elevationService();
    const active = elevationToken && elevation?.verifyElevationToken(elevationToken, need);
    if (!active) {
      throw Object.assign(new Error("Approving this as administrator needs your password: approve it in the Assistant, which asks for it."), { code: "ELEVATION_REQUIRED" });
    }
    // Like sudo's timestamp: the Assistant may use it for at most 5 minutes.
    const { expiresAt, endsAt } = endsIn(Math.min(timeLeft(active), ADMIN_WINDOW_MS));
    const jobs = need.scopes.includes(AGENT_PRIVILEGED_SCOPE) ? await this._approvedJobs(approvalId, endsAt, scope) : null;
    return { key: grantKey(scope, need), grant: { token: elevationToken, elevationId: active.elevationId, expiresAt, endsAt, need, task, ...(jobs ? { jobs } : {}) } };
  }

  /** Answers a request with the password checked first, and keeps the administrator grant only when this answer counted:
   * after a No given elsewhere the password opens nothing, not even for a moment. */
  async _answerWith(approvalId, approved, channel, elevationToken) {
    const checked = await this._checkElevation(approvalId, approved, elevationToken);
    const { answered } = await this._claimApproval(approvalId, approved, channel);
    if (!checked) return { answered };
    if (!answered) await this._keepGrant(checked, approvalId);
    else if (answered.approval?.status !== "approved" && ![...this._grantMap().values()].some((grant) => grant.token === elevationToken)) {
      await (await this._elevationService())?.revokeElevationToken?.(elevationToken)?.catch?.(() => {});
    }
    return { answered };
  }

  /** Only here does the Assistant get the password's window: the answer has counted. */
  async _keepGrant({ key, grant }, approvalId) {
    (await this._elevationService()).giveToAssistant(grant.elevationId, grant.task, { expiresAt: grant.expiresAt, endsAt: grant.endsAt });
    this._grantMap().set(key, grant);
    this.log?.info?.("AIAgentService: administrator grant accepted for the Assistant", { approvalId, appId: grant.need.appId, scopes: grant.need.scopes, expiresAt: grant.expiresAt });
  }

  // Administrator grants from the user's password, by conversation, app and scopes, and what
  // each privileged RPC was found to need.
  _grantMap() { return (this._grants ||= new Map()); }
  _grantsOf(scope) { const task = taskOfScope(scope); return [...this._grantMap().values()].filter((grant) => grant.task === task); }
  _needMap() { return (this._rpcNeeds ||= new Map()); }

  /** The token of the grant for `need` that is open for the conversation of `scope`, or null (expired grants are dropped). */
  async _grantToken(need, scope) {
    const key = grantKey(scope, need);
    const grant = this._grantMap().get(key);
    if (!grant) return null;
    const elevation = await this._elevationService();
    if (hasEnded(grant) || !elevation?.verifyElevationToken(grant.token, need)) {
      this._grantMap().delete(key);
      return null;
    }
    return grant.token;
  }

  // A method-level requirement learned from a system extension must never
  // supply an administrator token to a user-scoped provider of the same RPC.
  async _usesRpcElevation(method, params) {
    if (!/^AppCenterRpc\.(install|update|uninstall)$/.test(method)) return true;
    if (typeof params?.provider !== "string") return true;
    const center = await this.appServer.getService("AppCenterService");
    return center.operationRequiresElevation(params.provider);
  }

  async _rpcGrantToken(method, params, scope) {
    const need = this._needMap().get(method);
    if (!need || !await this._usesRpcElevation(method, params)) return null;
    return this._grantToken(need, scope);
  }

  /** The root jobs still to run of an "every time" approval, {digest: end, since start}, with what an earlier
   * one has left (Root1 keeps the same); null for the short series. */
  async _approvedJobs(approvalId, endsAt, scope) {
    const digests = await this.approvedRootJobs(approvalId);
    if (!digests) return null;
    const earlier = this._grantMap().get(grantKey(scope, AGENT_PRIVILEGED_NEED))?.jobs || new Map();
    return new Map([...[...earlier].filter(([, end]) => end > sinceStart()), ...digests.map((digest) => [digest, endsAt])]);
  }

  /** True while the grant of the conversation of SCOPE for run_privileged is valid; with ARGS, only when it
   * covers that command. */
  async privilegedGrantActive(args = null, scope = null) {
    if (!(await this._grantToken(AGENT_PRIVILEGED_NEED, scope))) return false;
    const jobs = this._grantMap().get(grantKey(scope, AGENT_PRIVILEGED_NEED))?.jobs;
    if (!jobs || !args) return true;
    let digest;
    try { digest = rootJobDigest(args); } catch { return true; } // runPrivileged says what is wrong with it
    return (jobs.get(digest) || 0) > sinceStart();
  }

  /** The root jobs of a waiting request, by digest, when the password is asked every time: Root1
   * then runs exactly those, once each. Null: the password opens the short series the person
   * allowed. A request that is not waiting covers nothing. */
  async approvedRootJobs(approvalId) {
    const settings = await this.getAgentConfig();
    if (settings?.privileged?.askEveryTime !== true) return null;
    const pending = this.toolLoop?.pendingApprovals?.get(approvalId);
    const jobs = pending?.toolName === "run_privileged" ? [pending.args]
      : (pending?.args?.items || []).filter((item) => item.tool === "run_privileged").map((item) => item.args);
    return jobs.map(({ argv, script }) => rootJobDigest({ argv, script }));
  }

  /** True while an administrator window of this conversation from the user's password is open (option A: the
   * auto-mode reviewer may approve administrator actions only inside one). */
  async administratorWindowOpen(scope) {
    for (const grant of this._grantsOf(scope)) if (await this._grantToken(grant.need, scope)) return true;
    return false;
  }

  /** For permissions_status: whether a password window is open, and until when. */
  async _administratorWindowState(scope) {
    let latest = 0;
    const kinds = [];
    for (const grant of this._grantsOf(scope)) {
      if (await this._grantToken(grant.need, scope)) { latest = Math.max(latest, grant.expiresAt); kinds.push(grant.need.scopes.join(",")); }
    }
    return latest ? { open: true, until: new Date(latest).toISOString(), covers: kinds } : { open: false };
  }

  /** Tells a running turn its permissions changed (mode, profile, its copy). */
  async _notePermissionsChanged(threadId) {
    if (!this.toolLoop?.isThreadRunning?.(threadId)) return false;
    try {
      return this.toolLoop.notePermissions(threadId, await this.resolvePermissionPolicy(threadId));
    } catch (error) {
      this.log?.warn?.("AIAgentService: could not note a permission change", { threadId, error: error?.message });
      return false;
    }
  }

  /** "Ask for the password for every administrator command": a grant covers one use; one that names
   * several root commands lasts until each has run. */
  async _afterAdministratorUse(scope) {
    const settings = await this.getAgentConfig().catch(() => ({}));
    if (settings?.privileged?.askEveryTime === true) await this._dropPrivilegedGrant(scope);
  }

  async _dropPrivilegedGrant(scope) {
    const up = sinceStart();
    const waiting = (grant) => grant.jobs && [...grant.jobs.values()].some((end) => end > up);
    const grants = this._grantsOf(scope).filter((grant) => !waiting(grant));
    for (const grant of grants) this._grantMap().delete(grantKey(scope, grant.need));
    const elevation = await this._elevationService();
    for (const grant of grants) await elevation?.revokeElevationToken?.(grant.token)?.catch?.(() => {});
  }

  /**
   * run_privileged: an argv or a whole script as root, as a job in the
   * Assistant's own terminal. Root1 runs it as a transient unit on that terminal; the session
   * agent forwards the request only while the user's administrator grant is active.
   */
  async runPrivileged(args, scope = {}, { terminal = null, yieldMs, signal = null } = {}) {
    const request = normalizePrivilegedRequest({ argv: args.argv, script: args.script, cwd: args.cwd, timeoutSeconds: args.timeoutSeconds });
    const excluded = request.script ? checkPrivilegedScript(request.script) : checkPrivilegedArgv(request.argv);
    if (excluded.excluded) return { ok: false, code: "EXCLUDED", error: `This can never run as administrator: ${excluded.reason}` };
    if (!terminal?.runRoot) return { ok: false, code: "UNAVAILABLE", error: "Running commands as administrator needs the Assistant's terminal, which is not available here." };
    if (!(await this.privilegedGrantActive(args, scope))) {
      return { ok: false, code: "ELEVATION_REQUIRED", error: "No administrator authorization is active. Ask again: the user approves with their password." };
    }
    const settings = await this.getAgentConfig().catch(() => ({}));
    const once = settings?.privileged?.askEveryTime === true;
    const command = privilegedText(args);
    const subsystem = await this.appServer.getService("SubsystemService");
    const what = request.script ? { script: request.script, sha256: request.sha256 } : { argv: request.argv };
    this.log?.info?.("AIAgentService: running as administrator in the Assistant's terminal", { threadId: scope.threadId || null, command: command.slice(0, 500), ...(request.sha256 ? { sha256: request.sha256 } : {}), cwd: request.cwd, timeout: request.timeout });
    const unwrap = (error) => String(error?.message || error).replace(/^Subsystem operation failed:\s*/u, "");
    try {
      const result = await terminal.runRoot(scope.threadId, {
        command: request.script ? `bash script (sha256 ${request.sha256.slice(0, 12)}…)` : command,
        timeoutSeconds: request.timeout,
        start: async ({ id, tty }) => {
          await subsystem.run(["agent-terminal", JSON.stringify({ id, tty, cwd: request.cwd, timeout: request.timeout, ...what })], 60_000);
        },
        sendSignal: (id, name) => subsystem.run(["agent-terminal-signal", id, name], 30_000),
        abandon: (id) => this._abandonRootJob(id),
      }, { cwd: request.cwd, yieldMs, signal });
      return { ranAs: "root", command, ...(request.sha256 ? { sha256: request.sha256 } : {}), ...result };
    } catch (error) {
      const message = unwrap(error);
      this.log?.warn?.("AIAgentService: command as administrator failed to start", { threadId: scope.threadId || null, error: message });
      return { ok: false, ranAs: "root", command, code: /authentication|not authorized|elevation is required/iu.test(message) ? "NOT_AUTHORIZED" : error.code || "PRIVILEGED_FAILED", error: message };
    } finally {
      if (once) {
        this._grantMap().get(grantKey(scope, AGENT_PRIVILEGED_NEED))?.jobs?.delete(rootJobDigest(args));
        await this._dropPrivilegedGrant(scope);
      }
    }
  }

  /** Releases the terminal's waiter for a root job that never started. */
  async _abandonRootJob(id) {
    const dir = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "appmage", "agent-root");
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.writeFile(idPath(dir, id, ".abandon"), "", { mode: 0o600 });
  }

  // --- Web search and fetch ---------------------------------------------------

  async _webSettings() {
    const settings = await this.getAgentConfig().catch(() => ({}));
    return { enabled: settings?.webTools?.enabled !== false, searxngUrl: String(settings?.webTools?.searxngUrl || "").trim() };
  }

  async _webToolsEnabled(threadId) {
    if (!(await this._webSettings()).enabled) return false;
    const profile = this.toolLoop?.policyByThread?.get(threadId)?.profile;
    return profile?.web?.enabled !== false;
  }

  /** The SearXNG endpoint: the user's own, or the AppMage-hosted proxy on OSPortal. */
  async _searchEndpoint() {
    const { searxngUrl } = await this._webSettings();
    if (searxngUrl) return searxngUrl;
    const supernet = await this.appServer.getService("OSSupernet").catch(() => null);
    const portal = supernet ? await supernet.getPortalUrl().catch(() => null) : null;
    return portal ? `${String(portal).replace(/\/$/u, "")}/public/web-search` : null;
  }

  _webTools() {
    this.webTools ||= new AgentWebTools({ resolveSearchUrl: () => this._searchEndpoint() }, this.appServer);
    return this.webTools;
  }

  /** The web tools' state for os-cfg / Settings: switch, instance and whether it answers. */
  async webToolsStatus({ probe = true } = {}) {
    const settings = await this._webSettings();
    const endpoint = await this._searchEndpoint();
    const status = { enabled: settings.enabled, instance: settings.searxngUrl || null, source: settings.searxngUrl ? "user" : "appmage", endpoint };
    if (!probe || !settings.enabled) return status;
    const test = await this._webTools().search({ query: "appmage", count: 1 }, { profile: null });
    return { ...status, reachable: test.ok === true, ...(test.ok ? { unresponsive: test.unresponsive || [] } : { error: test.error }) };
  }

  /** web_search / web_fetch for a thread, under its profile's network policy. */
  async webTool(name, args, scope = {}) {
    const threadId = scope.threadId;
    if (!(await this._webToolsEnabled(threadId))) return { ok: false, code: "WEB_DISABLED", error: "Web search and fetch are turned off for this conversation." };
    const profile = this.toolLoop?.policyByThread?.get(threadId)?.profile || null;
    const homeDir = scope.homeDir || this.identity?.getCurrentUser?.({ allowFallback: true })?.home || os.homedir();
    if (name === "web_search") return this._webTools().search(args, { profile });
    if (name === "web_fetch") return this._webTools().fetch(args, { profile, workspaceDir: path.join(homeDir, "Assistant") });
    return { ok: false, error: `Unknown web tool ${name}.` };
  }

  /** A sub-agent's approval goes to the root thread, labelled with the agents that asked. */
  async _subAgentApprovalLabel(threadId, approval) {
    if (!SubAgentManager.isChildThread(threadId)) return {};
    const manager = this._subAgents();
    const pathNames = [];
    let agent = await manager.byChildThread(threadId);
    const first = agent;
    while (agent) {
      pathNames.unshift(agent.name);
      agent = await manager.byChildThread(agent.parentThreadId);
    }
    if (!first) return {};
    return { subAgentPath: pathNames, rootThreadId: first.rootThreadId, subAgentId: first.id, description: `Sub-agent "${pathNames.join(" › ")}": ${approval.description || approval.toolName}` };
  }

  /**
   * Wakes a parent thread for its sub-agents' events: a voice session on the thread speaks
   * them; otherwise one queued turn (coalesced) takes every event not yet delivered when it
   * starts, and confirms them once it has finished.
   */
  async _wakeForSubAgents(parentThreadId) {
    const manager = this._subAgents();
    const voice = await this._voiceEngineFor(parentThreadId);
    if (voice) {
      voice.deliverBackgroundEvents(() => manager.takeParentEvents(parentThreadId), () => manager.ackParent(parentThreadId));
      return { type: "voice" };
    }
    const store = this._storeForCurrentUser();
    // A deleted conversation is never brought back by a late sub-agent event.
    if (!(await store.listThreads()).some((t) => t.threadId === parentThreadId)) {
      this.log?.info?.("AIAgentService: sub-agent events for a conversation that no longer exists are dropped", { parentThreadId });
      return { type: "dropped" };
    }
    await this._restoreInboxOnce(store);
    // Results nobody may have any more wake nothing; they wait for the conversation's next turn.
    const origin = this.turnOrigins.children.get(parentThreadId) || null;
    if (this.turnOrigins.isEnded(origin)) return { type: "dropped" };
    return this._runQueueFor(store).submit(parentThreadId, {
      kind: "subagent", label: "subagent", origin, coalesceKey: `subagent:${parentThreadId}`,
      durable: true, payload: { text: "(sub-agent events)", options: { subAgentWake: true } },
    }, () => this._asTurnOf(origin, parentThreadId, null, async (controller) => {
      const text = await manager.takeParentEvents(parentThreadId);
      if (!text) return { type: "noop" };
      try {
        const result = await this._converseNow(parentThreadId, text, { wakeKind: "subagent", untrustedSource: "subagent", ...(controller ? { controller } : {}) });
        this._routeReply(parentThreadId, result, { wakeKind: "subagent" });
        return result;
      } finally {
        await manager.ackParent(parentThreadId);
      }
    }));
  }

  async _voiceEngineFor(threadId) {
    const voice = await this.appServer.getService?.("RealtimeVoiceService")?.catch?.(() => null);
    const engine = voice?.sessionContext?.threadId === threadId ? voice.session?.engine : null;
    return typeof engine?.deliverBackgroundEvents === "function" ? engine : null;
  }

  /** The agent tools (AgentToolRegistry._subAgentTool) and report_to_parent. */
  async subAgentTool(name, args, threadId) {
    if (!threadId) throw new Error("Sub-agent tools need a conversation.");
    if (name === "report_to_parent") return this._subAgents().childReport(threadId, args);
    return this._subAgents().tool(name, args, threadId, { personWords: this.toolLoop.personWordsOf?.(threadId) || "" });
  }

  /** The sub-agents under a thread (all depths), for the thread UI and os-cfg. */
  async listSubAgents({ threadId = null, includeClosed = true } = {}) {
    const manager = this._subAgents();
    const all = await manager.list({ includeClosed });
    return { agents: all.filter((a) => !threadId || a.rootThreadId === threadId).map((a) => manager.summary(a)) };
  }

  /** The user's stop / resume / close from the thread UI or os-cfg. */
  async controlSubAgent({ agentId, action, text = "" } = {}) {
    const manager = this._subAgents();
    const agent = await manager.get(agentId);
    if (!agent) {
      const error = new Error(`No sub-agent "${agentId}".`);
      error.code = "TARGET_NOT_FOUND";
      throw error;
    }
    if (action === "stop") return manager.stop(agent.parentThreadId, agentId);
    if (action === "resume") return manager.resume(agent.parentThreadId, agentId, text);
    if (action === "close") return manager.close(agent.parentThreadId, agentId);
    // A message from its row steers a running sub-agent, or starts it again.
    if (action === "message") return manager.sendMessage(agent.parentThreadId, agentId, text, { from: "user", followup: true });
    throw new Error("action must be stop, resume, close or message.");
  }

  // --- Approval router -------------------------------------------------------

  /** The durable approval router, bound to the current user's config on first use (one user
   * per session server). Requests left pending by a previous run are marked interrupted. */
  _approvalRouter() {
    if (!this.approvalRouter) {
      const user = this.identity.requireCurrentUser();
      this.approvalRouter = new ApprovalRouter({
        userConfigDir: this.osConfig.getCurrentUserConfigDir(user),
        channels: [
          new ThreadCardChannel(() => this.appServer.io),
          // Outside the conversation, approvals go through the notification router.
          new RoutedApprovalChannel(() => this._notifyRouter(), (request) => this._deviceOf(request.threadId, request.id)),
        ],
        onExpire: (request) => {
          // A paused turn that is gone (withdrawn, dropped, restarted) has nothing to resume: its
          // timer is not an error for the person (2026-12-10 default b2: "This approval request is
          // no longer pending" was posted as the reply two minutes after the request was withdrawn).
          if (!this.toolLoop?.pendingApprovals?.has?.(request.id) && !this.permissionService?.getPendingApproval?.(request.id)) {
            this.log?.info?.("AIAgentService: an expired approval had no paused turn left", { approvalId: request.id, threadId: request.threadId });
            return;
          }
          return this._queueApprovalResume(request.threadId, request.id, false, { expired: true })
            .catch((error) => this.log?.warn?.("AIAgentService: resuming an expired approval failed", { approvalId: request.id, error: error?.message }));
        },
      }, this.appServer);
      this.approvalRouter.restore().catch((error) => this.log?.warn?.("AIAgentService: approval restore failed", { error: error?.message }));
    }
    return this.approvalRouter;
  }

  /**
   * The one router for approvals, questions, results and the Assistant's messages
   * (see NotificationRouter.js). Presence comes from the Assistant windows' own reports;
   * nothing is polled. The session's lock and idle state come from SessionPresenceSource
   * (lock screen unit, logind hints); while locked, desktop delivery waits for the unlock, then
   * one notification says what waited.
   */
  _notifyRouter() {
    if (!this.notifyRouter) {
      const presence = this.presence || (this.presence = new Presence());
      const getNotifications = () => this.appServer.getService("OSNotificationService").catch(() => null);
      let notificationService = null;
      Promise.resolve(getNotifications()).then((service) => { notificationService = service; }).catch(() => {});
      this.notifyRouter = new NotificationRouter({
        // The person's phone or browser (MageLink), as push hints through the portal.
        channels: [new DesktopChannel(getNotifications, this.appServer), createDeviceChannel({ appServer: this.appServer, log: this.log })],
        presence,
        settings: () => this._notifySettings(),
        focusActive: () => Boolean(notificationService?.isDndEnabled?.()),
        onReturn: (waited) => this._notifyWaited(waited, getNotifications),
        log: this.log,
      });
      // Not in unit tests: they have no session bus and would be kept alive by it. A source set
      // beforehand (a test's own) is kept: started without the test env, the real session's
      // "unlocked" overwrote the lock a test had set, and the away-only device hint never went.
      if (!this.presenceSource && process.env.APPMAGE_TEST_ENV !== "1") {
        this.presenceSource = new SessionPresenceSource({ presence, log: this.log });
        this.presenceSource.start().catch(() => {});
      }
    }
    return this.notifyRouter;
  }

  /** Back from a locked screen: one line on what waited (each item was delivered itself too). */
  async _notifyWaited(waited, getNotifications) {
    if (waited.length < 2) return;
    const notifications = await getNotifications();
    if (!notifications) return;
    const t = await serverText(this.appServer);
    const count = (kind) => waited.filter((item) => item.kind === kind).length;
    const parts = [
      count("approval") && t("{count} approvals", { count: count("approval") }),
      count("question") && t("{count} questions", { count: count("question") }),
      count("result") + count("message") && t("{count} updates", { count: count("result") + count("message") }),
    ].filter(Boolean);
    await notifications.addNotification({
      id: "agent-while-away",
      title: t("While you were away"),
      text: t("The Assistant has {list} waiting for you.", { list: parts.join(", ") }),
      appName: "Assistant",
      appId: "org.appmage.Agent",
      category: "agent-message",
    });
  }

  async _notifySettings() {
    const settings = await this.settingsStore?.read?.().catch(() => null);
    return normalizeNotifySettings(settings?.notify);
  }

  /** The device whose turn this conversation runs, or whose paused turn asks; null for one started at the computer. */
  _deviceOf(threadId, approvalId = null) {
    return this.turnOrigins.deviceOf(this.turnOrigins.of(threadId) || this.toolLoop?.pendingApprovals?.get?.(approvalId)?.origin);
  }

  /** An Assistant window, or a connected device (`deviceId`), says which conversation it shows (event-driven presence). */
  reportViewing(viewerId, { threadId = null, visible = false, focused = false, deviceId = null } = {}) {
    this._notifyRouter();
    this.presence.report(viewerId, { threadId, visible, focused, deviceId });
    if (threadId && visible && focused) {
      this.notifyRouter.seen(String(threadId)).catch((error) => this.log?.warn?.("AIAgentService: marking a conversation seen failed", { error: error?.message }));
    }
    return { ok: true };
  }

  /** True the first time a viewer (connection) is seen, so its disconnect is watched once. */
  watchViewer(viewerId) {
    const watched = (this._watchedViewers ||= new Set());
    if (watched.has(viewerId)) return false;
    watched.add(viewerId);
    return true;
  }

  viewerGone(viewerId) {
    this._watchedViewers?.delete(viewerId);
    this.presence?.remove(viewerId);
  }

  /** The work in progress and paused, with reasons (Settings, `agent jobs`). */
  async listJobs() {
    const grants = this.appServer?.jobGrants?.list?.() || [];
    const agents = await this._subAgents().list({ includeClosed: false }).catch(() => []);
    const workflows = await Promise.resolve(this.appServer?.getService?.("OsWorkflowService"))
      .then((service) => service?.runs?.({ active: true })).catch(() => null);
    return {
      running: grants.map(({ jobId, kind, label, openedAt }) => ({ jobId, kind, label, since: new Date(openedAt).toISOString() })),
      agents: agents.map((agent) => {
        const summary = this._subAgents().summary(agent);
        const last = agent.events?.at?.(-1);
        return { ...summary, ...(agent.status === "stopped" && last?.type === "stopped" ? { reason: last.text } : {}) };
      }),
      workflowRuns: workflows?.runs || [],
      waitingForYou: this.notifyRouter ? this.notifyRouter.list() : [],
    };
  }

  /**
   * The Assistant's reply reaches the person when they are not looking at that
   * conversation -- always for work they did not just ask for (a sub-agent result, a job, a
   * trigger, a workflow), and for their own request when it took a while. Never for voice
   * (they hear it), sub-agent threads (their parent reports) or probes.
   */
  _routeReply(threadId, result, options = {}, startedAt = Date.now()) {
    if (result?.type !== "message" || options.voiceMode || !result.message?.content || result.message.isVoice) return;
    if (SubAgentManager.isChildThread(threadId) || /^(voice|text)-probe-/u.test(String(threadId))) return;
    const wake = options.wakeKind && options.wakeKind !== "user";
    if (!wake && Date.now() - startedAt < REPLY_NOTIFY_AFTER_MS) return;
    const text = String(result.message.content).replace(/\s+/gu, " ").trim().slice(0, 300);
    const deviceId = this._deviceOf(threadId);
    Promise.resolve().then(() => this._isDeleted(threadId)).then((gone) => !gone && this._notifyRouter().route({ id: `reply-${threadId}-${result.message.timestamp || Date.now()}`, kind: wake ? "message" : "result", threadId, text, deviceId }))
      .catch((error) => this.log?.warn?.("AIAgentService: routing a reply failed", { threadId, error: error?.message }));
  }

  /** Hands a paused turn's approval to every channel. Never fails the turn. */
  async _routeApproval(threadId, approval, extra = {}) {
    // A voice probe (and any agent it starts) never asks the user; the probe
    // declines its own approvals.
    if ([threadId, extra.rootThreadId, approval?.rootThreadId].some((id) => /^(voice|text)-probe-/u.test(String(id || "")))) return false;
    if (await this._isDeleted(threadId)) { // a background skill that went on after its conversation was deleted: never asked, never run
      this.toolLoop?.dropPendingApproval?.(approval?.id);
      return true;
    }
    try {
      await this._approvalRouter().request({
        id: approval.id, threadId, toolName: approval.toolName, description: approval.description,
        risk: approval.risk, sensitive: approval.sensitive, rule: approval.permission?.rule, source: approval.permission?.source,
        subAgentPath: approval.subAgentPath, required: approval.required, expiresAt: approval.expiresAt,
        ...(approval.descriptionUnchecked ? { descriptionUnchecked: true } : {}), ...(approval.windowOnly ? { windowOnly: true } : {}), ...(approval.onceOnly ? { onceOnly: true } : {}), ...(approval.folderYes ? { folderYes: true } : {}), ...(approval.filesChanged ? { filesChanged: true } : {}),
        ...(approval.elevation ? { elevation: approval.elevation } : {}), ...(approval.passwordOnly ? { passwordOnly: true } : {}), ...extra,
      });
      return true;
    } catch (error) {
      this.log?.warn?.("AIAgentService: could not route an approval", { threadId, approvalId: approval?.id, error: error?.message });
      return false;
    }
  }

  /** A paused turn the person moved on from (a new spoken request): closed, nothing run, one line kept. */
  async _closeWaitingTurn(threadId, waiting, store, { why = "moved on", because = "you moved on before answering", already = false } = {}) {
    const closed = await this._approvalRouter().cancel(waiting.id, already ? `Not done: ${because}.` : "You moved on before answering, so it was not done.").catch(() => ({ ok: true }));
    if (!already && closed?.ok === false && closed.code === "ALREADY_ANSWERED") return false; // an answer won: its resume runs
    const dropped = this.toolLoop.dropPendingApproval?.(waiting.id);
    if (!dropped) return false;
    this.appServer.io?.emit("agent:approval-withdrawn", { threadId, approvalId: waiting.id });
    this.turnProgress?.finish(threadId);
    const what = String(waiting.description || dropped.description || waiting.toolName || "that step").slice(0, 200);
    const toolActivity = [...(dropped.toolActivity || []), { toolName: dropped.toolName, description: what, outcome: "withdrawn", reason: why, formattedOutput: `Not run: ${because}.` }];
    await store.append(threadId, [{ role: "assistant", content: `Not done: ${what} was waiting for your OK, and ${because}.`, timestamp: Date.now(), withdrawnApproval: true, toolActivity }])
      .catch((error) => this.log?.warn?.("AIAgentService: could not note a closed approval", { threadId, error: error?.message }));
    this.log?.info?.("AIAgentService: a waiting turn ended", { threadId, why, approvalId: waiting.id, toolName: dropped.toolName });
    return true;
  }

  /** Claims the answer. Returns { answered } when another channel answered first. */
  async _claimApproval(approvalId, approved, channel) {
    const result = await this._approvalRouter().answer(approvalId, approved, { channel });
    if (result.code === "NEEDS_ASSISTANT_WINDOW") throw needsWindowError();
    if (!result.ok && result.code === "ALREADY_ANSWERED") return { answered: { type: "approvalAnswered", approval: result.request } };
    return { answered: null };
  }

  _queueApprovalResume(threadId, approvalId, approved, persistOptions) {
    // A run waits for this answer, not a conversation.
    if (this.permissionService?.getPendingApproval?.(approvalId)?.outside) return this.permissionService.resolveApprovalDecision(approvalId, approved, { expired: persistOptions?.expired === true });
    const store = this._storeForCurrentUser();
    if (SubAgentManager.isChildThread(threadId)) {
      this._subAgents().byChildThread(threadId).then((agent) => agent && agent.status === "waiting-approval" && this._subAgents()._setStatus(agent.id, "running")).catch(() => {});
    }
    return this._runQueueFor(store).submit(threadId, { kind: "approval", label: "approval" },
      async () => {
        // The turn still belongs to whoever started it, not to whoever answered.
        const origin = this.toolLoop?.pendingApprovals?.get?.(approvalId)?.origin || null;
        const result = await this._asTurnOf(origin, threadId, null, async (controller) => {
          const startedAt = Date.now();
          const resumed = await this._resumeToolApprovalNow(threadId, approvalId, approved, persistOptions, controller);
          this._routeReply(threadId, resumed, persistOptions || {}, startedAt);
          return resumed;
        });
        if (result?.type !== "pendingApproval") this.toolLoop?.clearRepeatGuard?.(threadId);
        return result;
      });
  }

  /** An answer from a channel other than the thread card (a notification now; a companion
   * app later). The turn resumes in the background; the thread shows it as usual. */
  async answerApproval(approvalId, approved, { channel = "notification", elevationToken = null } = {}) {
    const request = await this._approvalRouter().get(approvalId);
    if (!request) throw Object.assign(new Error("No such approval request."), { code: "TARGET_NOT_FOUND" });
    // A notification or a paired device shows the sentence only; the thread's card answers through resumeToolApproval.
    if (approved && needsWindow(request, channel)) throw needsWindowError();
    const { answered } = await this._answerWith(approvalId, approved, channel, elevationToken);
    if (answered) return { ok: false, code: "ALREADY_ANSWERED", request: answered.approval };
    this._queueApprovalResume(request.threadId, approvalId, Boolean(approved), {})
      .catch((error) => this.log?.warn?.("AIAgentService: resuming an approval failed", { approvalId, error: error?.message }));
    return { ok: true, status: approved ? "approved" : "denied" };
  }

  /** Everything a waiting request does, for the sub-agents' panel: what its card in the conversation would show. */
  async approvalDetails(approvalId) {
    const pending = this.toolLoop?.pendingApprovals?.get?.(approvalId) || this.permissionService?.getPendingApproval?.(approvalId) || null;
    if (!pending) throw Object.assign(new Error("No such approval request."), { code: "TARGET_NOT_FOUND" });
    return { approvalId, toolName: pending.toolName, description: pending.description || "", details: pending.formattedInput || JSON.stringify(redactSecrets(pending.args ?? {}), null, 2) };
  }

  async listApprovalRequests({ threadId = null, status = null } = {}) {
    return this._approvalRouter().list({ threadId, status });
  }

  _profileStoreForCurrentUser() {
    const user = this.identity.requireCurrentUser();
    return new PermissionProfileStore(this.osConfig.getCurrentUserConfigDir(user));
  }

  // --- Permission profiles ---------------------------------------------------

  async listPermissionProfiles() {
    return this._profileStoreForCurrentUser().list();
  }

  async savePermissionProfile(profile) {
    return this._profileStoreForCurrentUser().save(profile);
  }

  async duplicatePermissionProfile(id, options = {}) {
    return this._profileStoreForCurrentUser().duplicate(id, options);
  }

  async deletePermissionProfile(id) {
    return this._profileStoreForCurrentUser().delete(id);
  }

  async setDefaultPermissionProfile(id) {
    return this._profileStoreForCurrentUser().setDefault(id);
  }

  /** The thread's profile copy, its mode, and whether the profile it came from has changed. */
  async getThreadPermissionState(threadId) {
    const policy = await this.resolvePermissionPolicy(threadId);
    const source = await this._profileStoreForCurrentUser().get(policy.profile.sourceId || policy.profile.id);
    return {
      threadId,
      profile: policy.profile,
      mode: policy.mode,
      autoFallback: policy.autoFallback || null,
      reviewer: policy.reviewer,
      updateAvailable: Boolean(source && source.version !== policy.profile.sourceVersion),
      sourceMissing: !source,
    };
  }

  /** Gives a thread a fresh copy of a profile (also how "Profile changed — update?" applies). */
  async setThreadPermissionProfile(threadId, profileId) {
    const profile = await this._profileStoreForCurrentUser().get(profileId);
    if (!profile) throw new Error(`No profile "${profileId}".`);
    await this._threadPermissionStoreForCurrentUser().setProfileState(threadId, { profile: { ...profile, sourceId: profile.id, sourceVersion: profile.version } });
    // The thread's shells were built from the old profile's sandbox: close them.
    this.toolLoop?.toolRegistry?.resetThreadShell?.(threadId);
    const state = await this.getThreadPermissionState(threadId);
    await this._notePermissionsChanged(threadId);
    this.appServer.io?.emit("agent:permission-changed", { threadId, profileId, mode: state.mode });
    return state;
  }

  /** The name of one of this person's conversations ("" without one), or null when there is no such conversation. */
  async conversationTitle(threadId) {
    const thread = (await this._storeForCurrentUser().listThreads()).find((one) => one.threadId === threadId);
    return thread ? String(thread.title || "") : null;
  }

  /** The person switches modes. The Assistant asks them on a card in its own window each time (`asksPerson` with `own`);
   * the shell exclusions refuse os-cfg/RPC lines that would change it. Switching (back) to auto clears a fallback. */
  async setThreadRunMode(threadId, mode) {
    if (!RUN_MODES.includes(mode)) throw new Error(`Unknown run mode "${mode}"; use ${RUN_MODES.join(", ")}.`);
    await this._threadPermissionStoreForCurrentUser().setProfileState(threadId, { mode, autoFallback: null });
    // Logged: a take that "chose Auto" but ran assisted left no trace of which conversation the
    // choice reached (2026-12-09).
    this.log.info("AIAgentService: run mode set", { threadId, mode });
    this.toolLoop?._reviewBlocks?.delete(threadId);
    const state = await this.getThreadPermissionState(threadId);
    await this._notePermissionsChanged(threadId);
    this.appServer.io?.emit("agent:permission-changed", { threadId, profileId: state.profile.id, mode });
    return state;
  }

  /** Any user may read the global permission policy defaults (informational --
   * Settings shows it; the chat UI's per-thread override picker shows it as the
   * "inherit" baseline). Only an admin may change them (saveGlobalPermissionPolicy). */
  async getGlobalPermissionPolicy() {
    return await this.permissionPolicyStore.read();
  }

  async saveGlobalPermissionPolicy(patch) {
    this._requireAdmin();
    return await this.permissionPolicyStore.write(patch);
  }

  /** Returns { global, overrides, effective } for the current user's own thread --
   * `overrides` is only the explicit per-thread deltas (for showing which categories
   * are actually overridden vs. inherited), `effective` is the fully-resolved policy. */
  async getThreadPermissionPolicy(threadId) {
    const global = await this.permissionPolicyStore.read();
    const overrides = await this._threadPermissionStoreForCurrentUser().getOverrides(threadId);
    return { global, overrides, effective: { ...global, ...overrides } };
  }

  /** Any user may override permission policy for their OWN thread -- this never
   * touches the global default (admin-only) or any other user's threads (each user's
   * ThreadPermissionStore lives under their own home directory). `value` may be null to
   * clear the override and revert to inheriting the global default. */
  async saveThreadPermissionOverride(threadId, category, value) {
    if (!PERMISSION_CATEGORIES.includes(category)) {
      throw new Error(`Unknown permission category '${category}'.`);
    }
    const overrides = await this._threadPermissionStoreForCurrentUser().setOverride(threadId, category, value);
    const global = await this.permissionPolicyStore.read();
    return { overrides, effective: { ...global, ...overrides } };
  }

  _requireAdmin() {
    const user = this.identity.requireCurrentUser();
    if (!this.elevation.canAttemptElevation(user)) {
      throw new Error("Permission denied: only an administrator may change AI Agent settings.");
    }
    return user;
  }

  /**
   * Resolves the active real-time or configured voice provider and model based on
   * provider capabilities and configured API keys.
   */
  async resolveVoiceProvider(capabilityType = "stt", preferredProvider = null) {
    // 1. If explicit preferred provider configured, verify key and capability
    if (preferredProvider && VOICE_CAPABILITIES[preferredProvider]?.[capabilityType]) {
      const key = await this.inference._getApiKey(preferredProvider);
      if (key) {
        return {
          provider: preferredProvider,
          realtime: Boolean(VOICE_CAPABILITIES[preferredProvider]?.realtime),
          key,
        };
      }
    }

    // 2. Look for any provider that offers realtime capability and has a configured key
    for (const [provider, caps] of Object.entries(VOICE_CAPABILITIES)) {
      if (caps[capabilityType] && caps.realtime) {
        const key = await this.inference._getApiKey(provider);
        if (key) {
          return { provider, realtime: true, key };
        }
      }
    }

    // 3. Fallback to any provider that implements this capability with a configured key
    for (const [provider, caps] of Object.entries(VOICE_CAPABILITIES)) {
      if (caps[capabilityType]) {
        const key = await this.inference._getApiKey(provider);
        if (key) {
          return { provider, realtime: false, key };
        }
      }
    }

    // 4. Default to first realtime provider configured in capability map
    const defaultRealtime = Object.entries(VOICE_CAPABILITIES).find(([_, c]) => c[capabilityType] && c.realtime)?.[0] || "deepgram";
    return { provider: defaultRealtime, realtime: true, key: null };
  }

  /** Any logged-in user may read the effective agent config. */
  async getAgentConfig() {
    const user = this.identity?.getCurrentUser?.({ allowFallback: true }) || null;
    const raw = await this.settingsStore.read(user);
    const systemCaps = this.backendManager
      ? await this.backendManager.getSystemCapabilities(user)
      : {
          capabilities: [],
          capabilitiesMap: {},
          assistantAvailable: false,
          chatAvailable: false,
          codingAgentAvailable: false,
          voiceMode: { available: false, missing: ["chat", "stt-realtime", "tts-streaming"] },
          activeBackendCount: 0,
        };

    return {
      ...raw,
      systemCapabilities: systemCaps.capabilities || [],
      capabilitiesMap: systemCaps.capabilitiesMap || {},
      assistantAvailable: systemCaps.assistantAvailable ?? false,
      chatAvailable: systemCaps.chatAvailable ?? false,
      codingAgentAvailable: systemCaps.codingAgentAvailable ?? false,
      voiceMode: systemCaps.voiceMode || { available: false, missing: ["chat", "stt-realtime", "tts-streaming"] },
      sttAvailable: Boolean(systemCaps.capabilitiesMap?.stt || systemCaps.capabilities?.includes?.("stt")),
      sttRealtimeAvailable: Boolean(systemCaps.capabilitiesMap?.["stt-realtime"] || systemCaps.capabilities?.includes?.("stt-realtime")),
      ttsAvailable: Boolean(systemCaps.capabilitiesMap?.tts || systemCaps.capabilities?.includes?.("tts")),
      ttsStreamingAvailable: Boolean(systemCaps.capabilitiesMap?.["tts-streaming"] || systemCaps.capabilities?.includes?.("tts-streaming")),
      activeBackendCount: systemCaps.activeBackendCount || 0,
      // §8.1: "getSystemCapabilities() gains qualityWarnings" -- computed server-side already,
      // just never actually reached the client before (a Settings panel badge/Agent-icon badge
      // consume this, same read-time-computed-field pattern as everything else above it).
      qualityWarnings: systemCaps.qualityWarnings || [],
      // AssistantReadiness (the setup card, composer, pill and voice read it).
      readiness: systemCaps.readiness || null,
    };
  }

  /** Save agent settings (supports scope: "user" | "device") */
  async saveAgentSettings(settings, options = {}) {
    if (settings.enabled === true) {
      const user = options.user || this.identity?.getCurrentUser?.({ allowFallback: true }) || null;
      const systemCaps = this.backendManager
        ? await this.backendManager.getSystemCapabilities(user)
        : { assistantAvailable: false };

      if (!systemCaps.assistantAvailable) {
        throw new Error("Cannot enable AI Assistant: No AI provider accounts configured in Online Accounts.");
      }
    }
    const result = await this.settingsStore.write(settings, options);
    if (this.localOrchestrator && Object.hasOwn(settings, "localSpeechEnabled")) scheduleSpeechCheck(this, 0);
    try {
      const existingOsConfig = (await this.osConfig?.getSettings?.("ai").catch(() => ({}))) || {};
      await this.osConfig?.saveSettings?.("ai", { ...existingOsConfig, ...result });
    } catch (e) {
      this.log?.warn?.("AIAgentService: osConfig saveSettings failed", { error: e?.message });
    }
    try {
      const audioFocus = await this.appServer.getService("AudioFocusService").catch(() => null);
      if (result?.wakeWord?.enabled) {
        audioFocus?.removeInhibitor?.("configured-disabled");
      } else {
        audioFocus?.addInhibitor?.("configured-disabled");
      }
      const wakeActivation = await this.appServer.getService("WakeActivationService").catch(() => null);
      await wakeActivation?.notifyShellConfig?.();
    } catch {
      // ignore
    }

    if (this.appServer?.io) {
      this.appServer.io.emit("agent:settings-changed", result);
      this.appServer.io.emit("SETTINGS_CHANGED", { name: "ai", settings: result });
      this.appServer.io.emit("wake-word:state-changed", { enabled: Boolean(result?.wakeWord?.enabled), wakeWord: result?.wakeWord });
    }
    return result;
  }

  listSupportedProviders() {
    return this.inference.constructor.supportedProviders();
  }

  /** The models.config.js catalogue, for the Settings panel's Model <select> (grouped by provider) instead of a free-text input. */
  listModels() {
    return MODELS_CONFIG;
  }

  /**
   * Per-provider TTS/STT wiring status, for the Settings panel's voice picker to show
   * an honest "functional today vs. selectable-but-not-yet-wired" note instead of
   * silently pretending every provider works. Any logged-in user may read this.
   */
  getVoiceCapabilities() {
    return VOICE_CAPABILITIES;
  }

  /**
   * Read-only status for the Settings panel's Tools & Permissions section: whether
   * tool-calling is actually live in the chat flow (it is -- converse() always drives
   * AgentToolLoop) and the permanent hard-exclusion patterns from AgentToolExclusions.js.
   * This surface is intentionally read-only; editing the exclusion list is a separate,
   * bigger decision.
   */
  getToolStatus() {
    return {
      active: true,
      maxIterationsPerTurn: 8,
      shellExclusionPatterns: SHELL_EXCLUSION_PATTERNS,
      blockDevicePatterns: BLOCK_DEVICE_PATTERNS,
    };
  }

  /** Admin-only: verify a candidate API key against the provider, then persist it via KeyringService. */
  async saveProviderKey({ provider, apiKey, model }) {
    this._requireAdmin();
    await this.inference.verifyProviderKey(provider, apiKey, model);

    const databases = await this.keyring.getDatabases();
    const defaultDb = databases.find(d => d.isDefault);
    if (!defaultDb) throw new Error("No default keyring database is available to store the key.");

    const { success, items } = await this.keyring.getSecrets({ path: defaultDb.path });
    const existing = success && items.find(i => i.attributes?.type === "ai-provider-key" && i.attributes?.provider === provider);

    await this.keyring.saveSecret({
      path: defaultDb.path,
      item: {
        id: existing?.id,
        label: `AI provider key: ${provider}`,
        secret: apiKey,
        attributes: { type: "ai-provider-key", provider },
      },
    });
    // AI routing only uses Online Accounts, so a key saved here must also become an
    // active account, or it would be stored but never used.
    let account = null;
    const accounts = await Promise.resolve(this.appServer?.getService?.("UserAccountService")).catch(() => null);
    if (accounts?.upsertApiKeyAccount) {
      try {
        account = (await accounts.upsertApiKeyAccount({ providerId: provider, apiKey })).account?.id ?? null;
      } catch (err) {
        this.log?.warn?.("AIAgentService: key saved but the Online Account could not be activated", { provider, error: err?.message });
      }
    }
    return { success: true, accountId: account };
  }

  /** Whether a key is already configured for a provider (never returns the secret itself). */
  async getProviderKeyStatus(provider) {
    const key = await this.inference._getApiKey(provider);
    return { configured: Boolean(key) };
  }

  /**
   * Starts (or continues) a conversational turn, driving AgentToolLoop's model ->
   * tool-call -> approval -> execute -> resume loop. Returns either:
   *   { type: "message", message }          -- a normal assistant reply, already persisted
   *   { type: "pendingApproval", approval }  -- the loop is paused; the client must render
   *                                             an Approve/Deny card and call
   *                                             AiAgentRpc.resumeToolApproval with
   *                                             approval.id, then this same threadId.
   * Only the final "message" outcome is written to the on-disk thread history --
   * intermediate tool-call bookkeeping messages live only in AgentToolLoop's in-memory
   * pending state for the duration of the turn.
   */
  /**
   * Real token streaming (2026-08-27, explicit user ask -- the infrastructure already
   * existed in every provider's own streamChat()/AIInferenceManager.streamChat, nothing
   * had ever actually called it before this): each text chunk is broadcast live over
   * "agent:stream-delta" as the model generates it, so an open Assistant window can
   * append it into the pending bubble in real time instead of waiting for this whole
   * RPC call to resolve -- see OsAgentApp.js's matching socket listener. This RPC call
   * itself still only resolves once the turn is fully done (message persisted, tool
   * calls executed, etc.), same contract as before; streaming is a purely additive,
   * best-effort side channel a caller can ignore.
   *
   * `_activeControllers` holds one AbortController per in-flight thread so
   * `stopTurn(threadId)` (the Stop button) can actually cancel the underlying
   * provider request, not just stop listening to it.
   */
  async converse(threadId, userText, { origin = null, ...options } = {}) {
    // Every turn on a thread goes through that thread's run queue, so a trigger,
    // a voice utterance and a typed message never run concurrently on one thread.
    const store = this._storeForCurrentUser();
    await this._restoreInboxOnce(store);
    if (this.turnOrigins.isEnded(origin)) return TURN_ENDED;
    if (await store.isDeleted?.(threadId)) {
      if ((options.wakeKind || "user") === "user") throw threadDeleted();
      this.log?.info?.("AIAgentService: a wake-up for a deleted conversation is dropped", { threadId, kind: options.wakeKind });
      return { type: "dropped" };
    }
    if (options.subAgentWake) return this._wakeForSubAgents(threadId);
    const kind = options.wakeKind || "user";
    // A password the person states in their own words is taken out here, before the
    // run queue, steering, the stored message, logs, the trace or the model see it: they all get
    // a mask and a reference that secrets fill / secrets keep use.
    if (kind === "user" && !options.untrustedSource) userText = captureTyped(threadId, userText).text;
    // Retry or Regenerate of a question that is still being answered, or waits on an approval: that turn goes on.
    if (options.retry) {
      const now = await this.getActiveTurnStatus(threadId);
      if (now.status === "pendingApproval") return { type: "pendingApproval", approval: now.approval };
      if (now.status !== "idle") return { type: "running" };
    }
    // A message written while the turn waits on an approval is delivered at once:
    // the request is withdrawn and the turn continues with the message (it may ask again).
    if (kind === "user" && !options.voiceMode) {
      const waiting = this.toolLoop.findPendingApprovalByThread?.(threadId);
      if (waiting) {
        const closed = await this._approvalRouter().cancel(waiting.id, "You wrote before answering; the Assistant asks again if it is still needed.")
          .catch(() => ({ ok: true }));
        if (closed?.ok !== false || closed?.code !== "ALREADY_ANSWERED") {
          this.appServer.io?.emit("agent:approval-withdrawn", { threadId, approvalId: waiting.id });
          this.appServer.io?.emit("agent:steer-accepted", { threadId, text: userText });
          return this._queueApprovalResume(threadId, waiting.id, false, { steerText: userText });
        }
      }
    }
    // 2026-12-10 default b2: on a call, "zip last month's invoices" left an approval waiting (said
    // as "it's on your screen"); the person went on to other requests, and two minutes later the
    // expired request resumed the old turn, which said "Approval is waiting on screen". Approvals
    // are never given by voice: a new spoken request ends the turn that was waiting. Its request is
    // closed (the card says so), nothing ran, and the conversation keeps one line saying so.
    if (kind === "user" && options.voiceMode) {
      const waiting = this.toolLoop.findPendingApprovalByThread?.(threadId);
      if (waiting) await this._closeWaitingTurn(threadId, waiting, store);
    }
    // Steering: a message the user sends while a turn is running on this thread
    // joins that turn at its next step instead of waiting behind it.
    if (options.steer && kind === "user" && !options.voiceMode && this.toolLoop.steer?.(threadId, userText, null, origin)) {
      this.appServer.io?.emit("agent:steer-accepted", { threadId, text: userText });
      return { type: "steered", threadId, runState: this.toolLoop.runState(threadId) };
    }
    const durable = !options.voiceMode && !options.controller
      && Object.values(options).every((value) => typeof value !== "function");
    const { steer: _steer, ...storedOptions } = options;
    const payload = durable ? { text: userText, options: storedOptions } : {};
    return this._runQueueFor(store).submit(threadId, { kind, durable, payload, label: kind, origin, ...(typeof options.coalesceKey === "string" ? { coalesceKey: options.coalesceKey } : {}) },
      () => this._asTurnOf(origin, threadId, options.controller, async (controller) => {
        this.toolLoop.beginTurn?.(threadId);
        const startedAt = Date.now();
        let paused = false;
        this.toolLoop.clearRepeatGuard?.(threadId);
        try {
          const { retry, ...given } = controller ? { ...options, controller } : options;
          const run = (text, done = []) => {
            if (done.length) this.toolLoop.guardRepeats?.(threadId, done);
            return this._converseNow(threadId, text, retry?.messageId ? { ...given, messageId: retry.messageId } : given);
          };
          const result = retry ? await askAgain({ store, threadId, text: userText, retry, run, log: this.log }) : await run(userText);
          paused = result?.type === "pendingApproval";
          this._routeReply(threadId, result, options, startedAt);
          return result;
        }
        finally {
          this.toolLoop.clearResumeGuard?.(threadId);
          if (!paused) this.toolLoop.clearRepeatGuard?.(threadId); // a paused turn goes on after the answer
          this.toolLoop.endTurn?.(threadId, this._steerHandler(threadId, store));
        }
      }));
  }

  /** Which device channel started which turn. */
  get turnOrigins() { return (this._turnOrigins ||= new TurnOrigins()); }

  /** Runs one turn for the device channel that started it (`origin`; null: started at the computer). */
  async _asTurnOf(origin, threadId, given, turn) {
    if (!origin) return turn(given || null);
    if (this.turnOrigins.isEnded(origin)) return TURN_ENDED;
    const controller = given || new AbortController();
    const leave = this.turnOrigins.enter(threadId, origin, controller);
    try {
      const result = await turn(controller);
      const pending = result?.type === "pendingApproval" ? this.toolLoop.pendingApprovals?.get?.(result.approval?.id) : null;
      if (pending) pending.origin = origin; // paused: still its turn
      if (pending && this.turnOrigins.isEnded(origin)) await this._closeEndedApproval(threadId, result.approval.id);
      return result;
    } finally {
      leave();
    }
  }

  async _closeEndedApproval(threadId, approvalId) {
    const pending = this.toolLoop.pendingApprovals?.get?.(approvalId);
    if (!pending) return;
    await this._closeWaitingTurn(threadId, { id: approvalId, description: pending.description, toolName: pending.toolName }, this._storeForCurrentUser(),
      { why: "access ended", because: "the device that asked no longer has access to this computer", already: true });
  }

  /**
   * These device channels lost their access: every turn they started ends, running, queued or
   * waiting on an approval, with its open request and its sub-agents. Turns started at the
   * computer or from another channel go on, also in the same conversation.
   * @param {string[]} origins
   * @returns {Promise<{ stopped: number }>}
   */
  async stopTurnsFrom(origins) {
    const ids = new Set(origins.filter(Boolean));
    const theirs = (origin) => ids.has(origin);
    this.turnOrigins.end(ids);
    // Taken together before anything is awaited: a turn that ends by itself meanwhile still counts.
    const running = [...this.turnOrigins.running].filter(([, turn]) => theirs(turn.origin));
    const waiting = [...(this.toolLoop?.pendingApprovals || [])].filter(([, pending]) => theirs(pending.origin));
    for (const [, turn] of running) turn.controller.abort();
    this.toolLoop?.dropSteersFrom?.(theirs);
    const queued = (await this.runQueue?.cancelEverywhere("access-ended", (item) => theirs(item.origin))) || 0;
    const stop = async (threadId) => {
      const agent = SubAgentManager.isChildThread(threadId) ? await this._subAgents().byChildThread(threadId) : null;
      return agent ? this._subAgents().stop(agent.parentThreadId, agent.id) : this.stopTurn(threadId);
    };
    const failed = (threadId) => (error) => this.log?.warn?.("AIAgentService: ending a device's turn failed", { threadId, error: error?.message });
    for (const [threadId, turn] of running) {
      // One that ended by itself meanwhile may have made room for somebody else's turn.
      if (this.turnOrigins.running.get(threadId) === turn) await stop(threadId).catch(failed(threadId));
    }
    for (const [approvalId, { threadId }] of waiting) {
      if (SubAgentManager.isChildThread(threadId)) await stop(threadId).catch(failed(threadId));
      await this._closeEndedApproval(threadId, approvalId).catch(failed(threadId));
    }
    const stopped = running.length + waiting.length + queued;
    if (stopped) this.log?.info?.("AIAgentService: turns of a device without access ended", { running: running.length, waiting: waiting.length, queued });
    return { stopped };
  }

  /** A voice utterance while a voice turn works joins it (barge-in stops speech only).
   * False when no turn is running, so the caller starts a new one. */
  /** A voice utterance joins the running turn. When it cut the spoken reply short, a hidden
   * note first tells the model what was actually heard. */
  steerVoice(threadId, text, cut = null, origin = null) {
    if (cut && typeof cut.heard === "string") this.toolLoop?.steer?.(threadId, voiceCutNote(cut.heard.trim()), "harness");
    if (!this.toolLoop?.steer?.(threadId, text, null, origin)) return false;
    this.appServer.io?.emit("agent:steer-accepted", { threadId, text, isVoice: true });
    return true;
  }

  /** Called by the tool loop for each steer: stored in the thread where it was delivered
   * (marked `steered`), or -- if the turn had already finished -- run as the next turn. */
  _steerHandler(threadId, store) {
    return (steer) => {
      // A mid-turn permission note is stored hidden; a late one is dropped (the
      // next turn compares and carries the current state itself).
      if (steer.source === "harness") {
        if (!steer.late) store.append(threadId, [{ role: "user", content: steer.text, timestamp: steer.at || Date.now(), harnessNote: true }])
          .catch((error) => this.log?.warn?.("AIAgentService: could not store a permission note", { threadId, error: error?.message }));
        return;
      }
      if (steer.late) {
        this.converse(threadId, steer.text, steerSource(steer) ? { wakeKind: "subagent", untrustedSource: steerSource(steer), ...(steer.setUpWords ? { setUpWords: steer.setUpWords } : {}) } : steer.origin ? { origin: steer.origin } : {}).catch((error) =>
          this.log?.warn?.("AIAgentService: late steer failed as a next turn", { threadId, error: error?.message }));
        return;
      }
      store.append(threadId, [{ role: "user", content: steer.text, timestamp: steer.at || Date.now(), steered: true, ...(steerSource(steer) ? { source: steerSource(steer) } : {}), ...(steer.setUpWords ? { setUpWords: steer.setUpWords } : {}) }])
        .catch((error) => this.log?.warn?.("AIAgentService: could not store a steer", { threadId, error: error?.message }));
      this.appServer.io?.emit("agent:steer-delivered", { threadId, text: steer.text });
    };
  }

  /** The run queue, with its durable inbox bound to the store it was first used with
   * (one user per session server; the store is captured now, inside a live call where the
   * current user is resolvable, not re-derived later from an async callback). */
  _runQueueFor(store) {
    if (!this.runQueue) {
      const inbox = typeof store?.inboxAdd === "function" ? {
        add: (threadId, item) => store.inboxAdd(threadId, item),
        markRunning: (id) => store.inboxMarkRunning(id),
        remove: (id) => store.inboxRemove(id),
      } : null;
      // Every turn holds a job grant, so its RPCs keep working after the window
      // that asked for it closes; Stop ends the grant (stopTurn).
      const grants = this.appServer?.jobGrants;
      // A running turn is busy work a logout/restart pauses and resumes.
      const busy = (threadId, item, fn) => this._countTurn(() => trackActivity(this.appServer, { id: `assistant:turn:${threadId}`, app: "org.appmage.Agent", label: String(item?.label || "An Assistant conversation").slice(0, 160), kind: "resumes", policy: "resume" }, fn));
      const wrap = (threadId, fn, item) => busy(threadId, item, () => (grants ? grants.scoped(`turn:${threadId}`, fn, { kind: "turn", label: item?.label || "" }) : fn()));
      this.runQueue = new ThreadRunQueue({ inbox, log: this.log, wrap });
    }
    return this.runQueue;
  }

  /** After a restart: a turn that was running when the process died gets an "interrupted"
   * note in its thread; items that were still waiting are queued again. Once per process. */
  _restoreInboxOnce(store) {
    // One shared promise: concurrent first calls all wait on the same restore, so they still
    // reach the queue in the order they were made.
    this._inboxRestore ||= this._restoreInbox(store);
    return this._inboxRestore;
  }

  async _restoreInbox(store) {
    if (typeof store?.inboxList !== "function") return;
    const handled = await this._restoreTurnProgress(store);
    let rows = [];
    try {
      rows = await store.inboxList();
    } catch (error) {
      this.log?.warn?.("AIAgentService: could not read the run-queue inbox", { error: error?.message });
      return;
    }
    for (const row of rows) {
      await store.inboxRemove(row.id).catch(() => {});
      if (row.state === "running") {
        if (handled.has(row.threadId)) continue; // already noted, with its steps
        // Cut off before it recorded any step: it is run again (said in the
        // conversation), not dropped -- unless it keeps dying with the process.
        const reruns = Number(row.payload?.options?.restartReruns) || 0;
        if (row.payload?.text && !row.payload?.options?.subAgentWake && reruns < MAX_RESUMES) {
          this.log?.info?.("AIAgentService: re-running a turn cut off before its first step", { threadId: row.threadId, kind: row.kind, reruns: reruns + 1 });
          (this._continuedThreads ||= new Set()).add(row.threadId);
          await store.append(row.threadId, [{
            role: "assistant",
            content: "(The Assistant restarted before it started on this. It is running it again.)",
            timestamp: Date.now(),
            interrupted: true,
          }]).catch(() => {});
          this.converse(row.threadId, row.payload.text, { ...(row.payload.options || {}), wakeKind: row.kind, restartReruns: reruns + 1 })
            .catch((error) => this.log?.warn?.("AIAgentService: re-running an interrupted turn failed", { threadId: row.threadId, error: error?.message }));
          continue;
        }
        await store.append(row.threadId, [{
          role: "assistant",
          content: "(This turn was interrupted when the Assistant restarted before it finished. Ask again if it is still needed.)",
          timestamp: Date.now(),
          interrupted: true,
        }]).catch(() => {});
        this.appServer.io?.emit("agent:turn-outcome", { threadId: row.threadId, type: "interrupted" });
      } else if (row.payload?.options?.subAgentWake) {
        // The row only marks the wake; the events themselves are read when it runs.
        this._wakeForSubAgents(row.threadId)
          .catch((error) => this.log?.warn?.("AIAgentService: restored sub-agent wake failed", { threadId: row.threadId, error: error?.message }));
      } else if (row.payload?.text) {
        this.log?.info?.("AIAgentService: re-queuing an inbox item left from before a restart", { threadId: row.threadId, kind: row.kind });
        this.converse(row.threadId, row.payload.text, { ...(row.payload.options || {}), wakeKind: row.kind })
          .catch((error) => this.log?.warn?.("AIAgentService: restored inbox item failed", { threadId: row.threadId, error: error?.message }));
      }
    }
  }

  /** Turns cut off by a restart -- a note with the steps that ran; a turn that was
   * waiting on an approval continues and asks again. Returns the threads it noted. */
  async _restoreTurnProgress(store) {
    const handled = new Set();
    if (typeof store?.progressList !== "function") return handled;
    let rows = [];
    try { rows = await store.progressList(); } catch (error) {
      this.log?.warn?.("AIAgentService: could not read turn progress", { error: error?.message });
      return handled;
    }
    for (const { threadId, data } of rows) {
      handled.add(threadId);
      await store.progressClear(threadId).catch(() => {});
      await store.append(threadId, [interruptedNote(data)]).catch(() => {});
      this.appServer.io?.emit("agent:turn-outcome", { threadId, type: "interrupted" });
      // Every cut-off turn continues (never abandoned); it keeps its original
      // request, its resume count and its steps, and may not blindly repeat a step that was
      // running when the process died.
      const text = continuationText(data);
      if (text) {
        this.log?.info?.("AIAgentService: continuing a turn cut off by a restart", { threadId, waiting: Boolean(data.waiting), resumes: (Number(data.resumes) || 0) + 1 });
        const steps = (Array.isArray(data.steps) ? data.steps : []).map((step) => (step.outcome === "running" ? { ...step, outcome: "interrupted" } : step));
        const resumeOf = { userText: data.userText || null, resumes: (Number(data.resumes) || 0) + 1, steps, guard: interruptedFingerprints(data) };
        (this._continuedThreads ||= new Set()).add(threadId);
        this.converse(threadId, text, { wakeKind: data.waiting ? "approval" : "job", resumeOf })
          .catch((error) => this.log?.warn?.("AIAgentService: continuing an interrupted turn failed", { threadId, error: error?.message }));
      } else {
        this.appServer.io?.emit("agent:turn-outcome", { threadId, type: "paused", reason: "restarted-repeatedly" });
      }
    }
    return handled;
  }

  async _converseNow(threadId, userText, options = {}) {
    // How long the turn waits on its own setup (config, history, hints, recall) before
    // the first model call, kept in the turn trace (preMs).
    const enteredAt = Date.now();
    // Any real conversation turn is a guaranteed-authenticated moment to (re)start the
    // trigger runner if it isn't already running -- e.g. after a service restart, so a
    // trigger created in a previous session actually resumes firing, not just ones
    // created after this particular restart.
    this._ensureTriggerRunner();
    const config = await this.getAgentConfig();
    if (!config.enabled) {
      throw new Error("The AI agent has not been enabled yet. An administrator must configure it in Settings → AI → Agent.");
    }

    const user = this.identity.requireCurrentUser();
    const activeConfig = { ...config };
    // The Voice conversation's model; a voice probe measures the same path.
    if ((threadId === "avatar-live" || (options.voiceMode && String(threadId).startsWith("voice-probe-"))) && config.avatarModel) {
      activeConfig.model = config.avatarModel;
      activeConfig.provider = config.avatarProvider || config.provider;
    }
    // One prompt per profile, fixed for the conversation (cache-stable).
    const profile = profileFor({ threadId, voiceMode: Boolean(options.voiceMode) }, { isChild: (id) => SubAgentManager.isChildThread(id) });
    activeConfig.systemPrompt = this._buildSystemPrompt(config, threadId, user, { ...options, guides: await this._agentGuides() });

    const store = this._storeForCurrentUser();
    const existingThread = typeof store.getThread === "function" ? await store.getThread(threadId) : null;

    // Resolve backend through capability-based AIBackendManager if available
    let resolved = null;
    const requestedActivity = options.activity || (threadId === "avatar-live" ? "avatar" : (options.codingMode ? "coding-agent" : "chat"));
    const requestedCapability = options.capability || (requestedActivity === "coding-agent" ? "coding-agent" : "chat");

    if (this.backendManager) {
      // Choosing the backend is part of the turn. Offline, the portal unreachable or no
      // account: the message and one plain, translated sentence are saved, shown and spoken,
      // never a thrown error the voice call only logs.
      // Offline or behind a network sign-in with nothing on this computer to answer: say so at
      // once instead of waiting on requests that can't get out.
      const readiness = await this.backendManager.getReadiness?.().catch(() => null);
      if (readiness && !readiness.chat && (readiness.reason === "offline" || readiness.reason === "captive-portal")) {
        return this._failBeforeTurn(threadId, store, userText, Object.assign(new Error(readiness.message || "Offline"), { code: FAILURE.NETWORK_UNREACHABLE }), options);
      }
      try {
        resolved = await this.backendManager.resolveBackend({
          activity: requestedActivity,
          capability: requestedCapability,
          threadBackendId: existingThread?.backendId,
          threadModel: existingThread?.model,
          preferredBackend: options.backendId,
          model: options.model,
          requireAgentAccess: true,
        });
      } catch (err) {
        return this._failBeforeTurn(threadId, store, userText, err, options);
      }

      activeConfig.provider = resolved.providerId;
      activeConfig.model = resolved.model;
      activeConfig.backendId = resolved.backendId;
    }
    // The conversation's account (or the default one) is out of credit: this turn runs on the
    // next working account, and the reply says so in one line.
    let failover = resolved?.failedOver ? { ...resolved.failedOver, toName: resolved.name, toProviderId: resolved.providerId } : null;
    // The thread's own thinking level (null = the model's default).
    // (Not carried to another account: its levels differ; the new model's default applies.)
    // Else the route's own level (Settings picks a model with its thinking): only when the turn
    // runs on that route's model, since another model's levels differ.
    const route = config?.routing?.[requestedActivity];
    const routeLevel = route?.mode === "fixed" && route.thinkingLevel && route.model === activeConfig.model ? route.thinkingLevel : null;
    activeConfig.thinkingLevel = failover ? null : (existingThread?.thinkingLevel || routeLevel || null);
    this.log.info("Assistant turn", { threadId, backendId: activeConfig.backendId || null, model: activeConfig.model || null, thinkingLevel: activeConfig.thinkingLevel || "default" });

    // Local voice turns run on the chat model that fits next to STT+TTS (see
    // AIInferenceService.pickLocalVoiceLlm), not the larger default chat pick -- otherwise the
    // orchestrator evicts a runner every turn, or voice was never offered at all. An explicit
    // model (caller or the thread's own) still wins.
    const voiceLlm = this.inferenceService?.localVoiceLlm;
    if (options.voiceMode && voiceLlm && resolved?.providerId === "local-ai-engine" && !options.model && !existingThread?.model) {
      activeConfig.model = voiceLlm;
    }

    const isVoiceMode = Boolean(options.voiceMode);
    const voiceSessionId = options.voiceSessionId || (isVoiceMode ? `vs_${Date.now()}` : null);
    const meta = { isVoiceMode, voiceSessionId };

    const fullHistory = await store.loadAgentContext(threadId);
    const isNewThread = fullHistory.length === 0;
    // A voice call sees this call in full, after a small block of earlier calls and
    // lasting facts (VoiceMemory); everything else is found with memory search.
    const history = threadId === "avatar-live" && isVoiceMode
      ? await this._voiceCallHistory(store, threadId, fullHistory, voiceSessionId, { config: activeConfig })
      : fullHistory;
    // The permission state rides on this message when it changed since the last
    // note the conversation carries (or it has none yet); stored, so it stays cached.
    const policy = await this.resolvePermissionPolicy(threadId, activeConfig);
    const note = permissionNote(policy);
    const noteChanged = lastPermissionNote(history) !== note;
    // Which model, thinking level and account this turn runs on, when that changed.
    const modelLine = modelNote({ model: activeConfig.model, thinkingLevel: activeConfig.thinkingLevel, account: resolved?.name || activeConfig.provider, own: Boolean(existingThread?.backendId) && !failover });
    const modelChanged = Boolean(modelLine) && lastModelNote(history) !== modelLine;
    // The operation lookup is stored with the message (append-only, cached in
    // later turns) unless the user turned it off.
    const lookupMode = retrievalMode(activeConfig);
    const lookupStarted = Date.now();
    const lookup = lookupMode === "stored" ? await this._storedTurnContext(history, userText, { ...options, threadId, profile, memoryOn: memoryEnabled({ config: activeConfig, profile: policy?.profile, thread: existingThread }) }) : null;
    const lookupMs = Date.now() - lookupStarted;
    // Everything added to one message stays within MESSAGE_HARNESS_TOKENS; the
    // recall gets what the permission note, time stamp and lookup leave.
    const recallBudget = MESSAGE_HARNESS_TOKENS - harnessTokens(noteChanged ? note : "") - harnessTokens(modelChanged ? modelLine : "") - STAMP_TOKENS - harnessTokens(lookup?.block || "");
    const recallStarted = Date.now();
    const recall = recallBudget > 60 ? await this._storedRecall(store, threadId, history, userText, { ...options, config: activeConfig, profile: policy?.profile, tokenBudget: recallBudget }) : null;
    const recallMs = Date.now() - recallStarted;
    const userMessage = {
      role: "user",
      content: userText,
      timestamp: Date.now(),
      ...(isVoiceMode ? { isVoice: true, voiceSessionId } : {}),
      // Sub-agent events are stored marked, so the reviewer never takes them for
      // the user, now or when the thread is reloaded.
      ...(options.untrustedSource ? { source: String(options.untrustedSource) } : {}),
      // A wake-up (trigger, monitor, job) is drawn as a marker, not as the user.
      ...(options.wakeKind && options.wakeKind !== "user" ? { wakeKind: String(options.wakeKind) } : {}),
      ...(typeof options.wakeInstruction === "string" ? { wakeInstruction: options.wakeInstruction } : {}),
      ...(typeof options.setUpWords === "string" ? { setUpWords: options.setUpWords } : {}),
      ...(typeof options.messageId === "string" ? { messageId: options.messageId } : {}),
      ...(options.resumeOf ? { resumed: true } : {}), // the same question after a restart (AskAgain)
      ...(noteChanged ? { permissionNote: note } : {}),
      ...(modelChanged ? { modelNote: modelLine } : {}),
      ...(lookup ? { turnContext: lookup.block, contextIds: lookup.ids, ...(lookup.own ? { contextOwn: true } : {}) } : {}),
      ...(recall ? { recall: recall.block, recallIds: recall.ids, ...(recall.own ? { recallOwn: true } : {}) } : {}),
    };

    // The user cut the last spoken reply short. The stored reply stays whole (history
    // is append-only); a hidden note tells the model what was actually heard.
    if (options.voiceCut && typeof options.voiceCut.heard === "string") {
      const heard = options.voiceCut.heard.trim();
      this.log?.info?.("AIAgentService: the last spoken reply was cut short; noting what was heard", { threadId, heardChars: heard.length });
      await store.append(threadId, [{
        role: "user",
        harnessNote: true,
        voiceCut: true,
        ...(voiceSessionId ? { voiceSessionId } : {}),
        timestamp: Date.now(),
        content: voiceCutNote(heard),
      }]);
    }
    const outside = await this._storeOutsideText(store, threadId, options.outsideText);
    if (outside) history.push(outside);
    // A backend picked only because the usual one can't answer right now (fallback)
    // never binds a new conversation; it returns to that account once it works again.
    await store.append(threadId, [userMessage], null, resolved && !resolved.fallback ? { backendId: resolved.backendId, model: resolved.model } : {});
    await this._autoTitleIfNeeded(store, threadId, userMessage);

    // §8.3: "shown once per new Assistant thread" -- a real, external notification (the thing
    // this whole mechanism was missing: nothing ever popped up when a low-end local model was
    // about to handle a request, even though AIBackendManager._computeQualityWarnings() already
    // computed the signal server-side). Awaited (it's a couple of cheap, already-cached lookups
    // plus one thread-history append) so the system note's position in history is deterministic
    // -- right after the user's first message, before the assistant's real reply -- rather than
    // racing the actual model call and landing out of order. The OS notification dispatch inside
    // it stays genuinely fire-and-forget; only the in-thread note is on this critical path.
    // Universal across every activity converse() ever resolves (chat, avatar, coding-agent,
    // tool-agent) -- not hardcoded to "chat" the way this started out. A low-end-model nudge is
    // exactly as real for an avatar conversation or a coding-agent turn as it is for plain chat;
    // limiting it to one activity was an arbitrary restriction, not a spec requirement.
    if (isNewThread && requestedActivity && resolved) {
      await this._maybeNotifyQualityWarning(threadId, user, resolved, requestedActivity).catch((err) =>
        this.log?.warn?.("AIAgentService: quality-warning notification failed", { error: err?.message }));
    }

    const controller = options.controller || new AbortController();
    this._activeControllers.set(threadId, controller);
    const resumeOf = options.resumeOf && typeof options.resumeOf === "object" ? options.resumeOf : null;
    this.turnProgress?.start(store, threadId, resumeOf?.userText || userText, resumeOf ? { resumes: Number(resumeOf.resumes) || 1, steps: Array.isArray(resumeOf.steps) ? resumeOf.steps : [] } : {});
    if (resumeOf?.guard?.length) this.toolLoop.guardResumed?.(threadId, resumeOf.guard);
    const trace = { startedAt: Date.now(), activity: [], lookupMs, recallMs, recalled: recall?.ids?.length || 0 };
    trace.preMs = trace.startedAt - enteredAt;
    // Whether the turn has shown or done anything yet: only a turn that has not may be sent again
    // to another account when its own refuses for billing.
    let progressed = false;
    const onTextDelta = (delta) => {
      progressed = true;
      options.onTextDelta?.(delta);
      this.appServer.io?.emit("agent:stream-delta", { threadId, delta });
    };
    const onToolActivity = (entry) => {
      progressed = true;
      options.onToolActivity?.(entry);
      this.turnProgress?.step(threadId, entry);
      trace.activity.push(entry);
      this.appServer.io?.emit("agent:tool-activity", { threadId, ...entry, ...(isVoiceMode ? { isVoice: true, voiceSessionId } : {}) });

      this._showAction(threadId, entry);
    };
    // First-time-trigger UX fix: LocalAiOrchestrator.ensureRunner() already computes real
    // download/load-model progress (LocalAiOrchestrator.js's onStatus callback) but nothing
    // above LocalAIProvider ever supplied one, so a fresh machine's very first message or wake-
    // word trigger sat behind a generic "..." pending bubble for however long a multi-hundred-MB
    // model download took, with zero indication anything unusual was happening. Wired through
    // exactly like onTextDelta/onToolActivity above -- same threadId-scoped socket event pattern,
    // reaching both OsAgentApp.js (agent chat) and the Assistant voice card, since
    // both send through this same converse() method for their TEXT path. Harmless no-op for a
    // cloud provider's chat()/streamChat() (they never call onStatus at all).
    const onModelStatus = (status) => {
      options.onModelStatus?.(status);
      this.appServer.io?.emit("agent:model-status", { threadId, ...status, ...(isVoiceMode ? { isVoice: true, voiceSessionId } : {}) });
    };
    try {
      // If resolved backend is a managed CLI adapter (e.g. Claude Code or OpenAI Codex)
      if (resolved?.handler && typeof resolved.handler.executeTurn === "function") {
        await this.toolLoop?.openTrail?.(threadId, { history, userText, userSource: options.untrustedSource, wakeKind: options.wakeKind, setUpWords: options.setUpWords, toolsUnseen: true });
        const cliOutcome = await this._runtimeTurn(resolved.handler, {
          threadId,
          prompt: userText,
          cwd: options.cwd || user.home,
          signal: controller.signal,
          runtimeSessionId: existingThread?.runtimeSessionId,
          onTextDelta,
          onToolActivity
        });

        if (cliOutcome.runtimeSessionId && typeof store.setRuntimeSessionId === "function") {
          await store.setRuntimeSessionId(threadId, cliOutcome.runtimeSessionId);
        }

        const replyMessage = {
          role: "assistant",
          content: cliOutcome.content || "",
          timestamp: Date.now(),
          stopped: cliOutcome.type === "stopped",
          ...(isVoiceMode ? { isVoice: true, voiceSessionId } : {}),
        };
        await store.append(threadId, [replyMessage]);
        const result = { type: "message", message: replyMessage };
        this._broadcastTurnOutcome(threadId, result);
        return result;
      }

      const turnInput = {
        threadId,
        config: activeConfig,
        history,
        homeDir: user.home,
        policy,
        onTextDelta,
        onToolActivity,
        onModelStatus,
        onSteer: this._steerHandler(threadId, store),
        signal: controller.signal,
        voiceMode: isVoiceMode,
        voiceSessionId,
        fullContext: history === fullHistory,
        userSource: options.untrustedSource || null,
        wakeKind: options.wakeKind || null,
        setUpWords: options.setUpWords ?? null,
        userTimestamp: userMessage.timestamp,
        recall: recall?.block || null,
        recallOwn: recall?.own === true,
        turnContext: lookup?.block || null,
        contextOwn: lookup?.own === true,
        websiteTarget: lookup?.websiteTarget,
        permissionNote: noteChanged ? note : null,
        modelNote: modelChanged ? modelLine : null,
        // A typed everyday request gets its reply in plain words; technical
        // work (asked for, the conversation so far, a developer window in front) keeps the detail.
        plainReplies: profile.id === "text" && !technicalContext({ said: userText, history, front: frontWindow(await this._windowList())?.appId || null, coding: requestedActivity === "coding-agent" }),
      };
      let outcome;
      try {
        outcome = await this.toolLoop.startTurn(turnInput, userText);
      } catch (err) {
        // The account refused for billing before the turn showed or did anything: mark it and
        // run the same turn once on the next working account (a few seconds, not a failure).
        const next = await this._billingFailover(err, { progressed, signal: controller.signal, activeConfig, params: {
          activity: requestedActivity, capability: requestedCapability, threadBackendId: existingThread?.backendId,
          threadModel: existingThread?.model, preferredBackend: options.backendId, model: options.model, requireAgentAccess: true,
        } });
        if (!next) throw err;
        failover = next.failover;
        Object.assign(activeConfig, { provider: next.resolved.providerId, model: next.resolved.model, backendId: next.resolved.backendId, thinkingLevel: null });
        outcome = await this.toolLoop.startTurn(turnInput, userText);
      }
      if (failover && outcome?.message) outcome.message.providerNotice = failoverNotice(failover);
      const result = await this._handleLoopOutcome(threadId, store, outcome, activeConfig, meta);
      (await this._accountHealth())?.clear(activeConfig?.backendId).catch(() => {});
      this._traceTurn(threadId, trace, { config: activeConfig, profile, options, userText, hints: lookup?.ids, named: lookup?.named, result });
      return result;
    } catch (err) {
      const billing = billingFailure(err);
      if (billing) await (await this._accountHealth())?.mark(activeConfig?.backendId, billing, { ttlMs: accountCooldownMs(err) }).catch((error) => this.log?.warn?.("AIAgentService: account health not saved", { error: error?.message }));
      const failed = await this._handleTurnFailure(threadId, store, err, meta);
      this._traceTurn(threadId, trace, { config: activeConfig, profile, options, userText, result: failed, error: err?.message || String(err) });
      return failed;
    } finally {
      // Only our own controller: a newer turn may have registered its own meanwhile.
      if (this._activeControllers.get(threadId) === controller) this._activeControllers.delete(threadId);
    }
  }

  /**
   * Assembles the system prompt for one turn, in a FIXED order that matters for
   * provider-side prompt caching (Anthropic cache_control, llama.cpp's own KV-cache
   * prefix reuse): sections 1-4 below are byte-identical across every turn of the same
   * thread/user/config -- no timestamps, no randomness, nothing that changes turn to
   * turn -- so the stable prefix actually gets reused instead of invalidated. Only
   * sections 5-6 vary, and only because the *mode itself* changed (entering voice mode,
   * placing a call), never because of turn count or elapsed time. See
   * HistoryCompactor.js's own header comment for the matching discipline on the message
   * history side of the same concern.
   *
   *   1. Base persona     -- the admin-configured systemPrompt (every thread, avatar-live too),
   *                          plus avatar guidance on the Voice conversation.
   *   2. User identity    -- who is actually logged in and where their home directory is,
   *                          so the agent stops guessing paths (e.g. "/home/user") instead
   *                          of using the real one.
   *   3. Mascot guidance   -- avatar_control usage rules (non-avatar threads only).
   *   4. Voice-mode note   -- conditional on options.voiceMode.
   *   5. Call-intent block -- conditional on options.callIntent.
   * The installed agent.home router is added once by AgentToolLoop. CLI
   * coding adapters read ~/agents.md themselves; neither path needs a second
   * synchronous copy of that file here.
   */
  /** One line in the turn trace (AgentTurnTrace; off in production by default). */

  /**
   * The step the Assistant is taking, for the desktop's action strip and highlight
   * ("assistant:action"). Derived from the tool activity above; nothing is decided here.
   */
  _showAction(threadId, entry) {
    // The settings contract names a setting change in plain words. Loaded once; every step waits
    // on the same promise, so a step's start and finish stay in order.
    this._actionSchema ||= loadSettingsSchema().catch(() => null);
    this._actionSchema.then((schema) => this._emitAction(threadId, entry, schema));
  }

  _emitAction(threadId, entry, schema) {
    let action = null;
    try {
      action = assistantActionFrom(entry, { schema });
    } catch (error) {
      this.log.warn("AIAgentService: action not shown", { error: error?.message });
    }
    if (!action) return;
    const emit = (extra = {}) => this.appServer.io?.emit("assistant:action", { threadId, ...action, ...extra });
    // A window step that worked: where that window is now, for the outline.
    if (action.status !== "done" || action.target?.kind !== "window" || /close|minimize|showDesktop/iu.test(JSON.stringify(entry.args || {}))) return void emit();
    this.appServer.getService("AppMageCompositorService")
      .then(async (compositor) => emit({ rect: await overlayRectOf(compositor, viewForApp(await compositor.listViews(), action.target.app)) }))
      .catch(() => emit());
  }
  _traceTurn(threadId, trace, { config, profile, options = {}, userText, hints, named, result, error } = {}) {
    const modelCalls = this.toolLoop?.takeModelCalls?.(threadId) || [];
    if (!this.turnTrace) return void this.log?.warn?.("AIAgentService: turn trace not set up", { threadId });
    this.turnTrace.record(config?.turnTrace, {
      threadId, startedAt: trace.startedAt, modelCalls,
      // The finished turn's own activity carries each step's command; a paused one has only the live events.
      activity: Array.isArray(result?.message?.toolActivity) ? result.message.toolActivity : trace.activity,
      profile: profile?.id || null, wakeKind: options.wakeKind, said: userText, model: config?.model || null,
      hints: (hints || []).filter((id) => String(id).startsWith("cmd:")).map((id) => String(id).slice(4)),
      // Every suggestion (RPC and app commands too) and the [Named here] line, so a test
      // run shows what the model was given, not only the plain commands.
      hintIds: (hints || []).map(String), named: named || null,
      outcome: result?.type || null, reply: result?.message?.content || "", error,
      lookupMs: trace.lookupMs, recallMs: trace.recallMs, recalled: trace.recalled, preMs: trace.preMs,
      oneCallFinish: result?.message?.oneCallFinish === true,
    }).catch(() => {});
  }

  /** The person's own names (account name, real name) kept out of voice memory when they chose a nickname or no name. */
  _ownNamesToHide(config) {
    if (normalizeAddressAs(config?.addressAs).mode === "name") return [];
    const user = this.identity?.getCurrentUser?.({ allowFallback: true }) || null;
    return [user?.username, user?.realName, user?.displayName, user?.fullName].filter((v) => typeof v === "string" && v.trim());
  }

  /** The addressAs setting ({ mode: name | nickname | none, nickname }), for the Assistant and Settings. */
  async getAddressAs() {
    const addressAs = normalizeAddressAs((await this.settingsStore.read())?.addressAs);
    // Read by the Assistant itself ("what is my name?" read the setting, then said a contact's name
    // anyway, 2026-12-09 default VM): the result says what to do with it.
    const say = addressAs.mode === "name" ? null : addressAs.mode === "nickname"
      ? `Call the person "${addressAs.nickname}" and no other name.`
      : "The person chose not to be called by any name: use none, not even one from contacts or memory.";
    return say ? { ...addressAs, say } : addressAs;
  }

  /** Changes how the Assistant addresses the person; takes effect from the next message. */
  async setAddressAs(input = {}) {
    const addressAs = normalizeAddressAs(input);
    await this.saveAgentSettings({ addressAs }, { scope: "user" });
    const now = await this.getAddressAs();
    return { ...addressAs, verified: now.mode === addressAs.mode && now.nickname === addressAs.nickname };
  }

  /** The model's view of a voice call: the memory block, then this call only. */
  async _voiceCallHistory(store, threadId, fullHistory, voiceSessionId, { config } = {}) {
    const call = fullHistory.filter((m) => m?.voiceSessionId === voiceSessionId);
    const allowed = await this._memoryAllowed(store, threadId, { config }).catch(() => false);
    const { block, own } = allowed ? await this.voiceMemory.kept(Date.now(), { hideNames: this._ownNamesToHide(config) }).catch(() => ({ block: "" })) : { block: "" };
    return block ? [{ role: "user", harnessNote: true, voiceMemory: true, ...(own ? { voiceMemoryOwn: true } : {}), content: block }, ...call] : call;
  }

  /**
   * A voice call ended. Its summary and any lasting facts are kept for the next
   * call. Runs in the background; never fails the caller. The call is the last voice session
   * in the thread (the engine tags each message with it).
   */
  async endVoiceCall(threadId = "avatar-live") {
    try {
      if (threadId !== "avatar-live") return null;
      const since = this.voiceMemory.cleared;
      const store = this._storeForCurrentUser();
      const config = await this.getAgentConfig();
      if (!(await this._memoryAllowed(store, threadId, { config }))) return null;
      const history = await store.loadAgentContext(threadId);
      const last = [...history].reverse().find((m) => m?.voiceSessionId)?.voiceSessionId;
      if (!last) return null;
      return await this.voiceMemory.endCall(last, history.filter((m) => m?.voiceSessionId === last), { since, ownName: normalizeAddressAs(config?.addressAs).mode === "name" });
    } catch (error) {
      this.log?.warn?.("AIAgentService: remembering the voice call failed", { error: error?.message });
      return null;
    }
  }

  /** The command set behind os (the tool loop's; the packs are static, so a copy is equal). */
  _commands() {
    return this.toolLoop?.commands || (this._ownCommands ||= createCommandRegistry({ log: this.log }));
  }

  /** The profile's prompt (ai/prompts/AgentPrompts.js) -- behaviour by hand, the
   * command reference generated from the packs the profile may use. */
  _buildSystemPrompt(config, threadId, user, options = {}) {
    const profile = profileFor({ threadId, voiceMode: Boolean(options.voiceMode) }, { isChild: (id) => SubAgentManager.isChildThread(id) });
    return buildAgentPrompt({ profile, commands: this._commands(), persona: config.systemPrompt || "", user, callIntent: options.callIntent || null, callBrief: options.callBrief || null, guides: options.guides || [], addressAs: normalizeAddressAs(config.addressAs) });
  }

  /** The agent guide topics from the installed manifest.json (one line each in the
   * prompt). Read once and kept; re-read only when the file changes (docsManifest). Adding a topic
   * to the manifest adds it here; nothing in the prompt is edited. */
  async _agentGuides() {
    try {
      return (await this.toolLoop.toolRegistry.discovery.docsManifest()).topics.map(({ id, route }) => ({ id, route }));
    } catch (err) {
      this.log?.warn?.("AIAgentService: agent guide manifest unreadable", { error: err?.message });
      return [];
    }
  }

  /**
   * A genuine model/provider failure (not the user's own Stop button, which
   * AgentToolLoop reports as a clean { type: "stopped" } outcome, never a throw) used
   * to just propagate as an opaque RPC rejection -- the client's only recourse was an
   * inline, unpersisted error bubble that vanished the moment the window was closed and
   * reopened, with no way to tell the failed turn ever happened. Now: persisted as a
   * real, distinctly-flagged (`error: true`) assistant message like any other reply, so
   * (a) reopening the app still shows it happened, and (b) resuming is just sending
   * another message -- there is no separate "resume" state to fall out of, the thread's
   * history is intact right up to the point of failure.
   */
  /**
   * After a billing refusal on the turn's account: mark it, and when the turn has not shown or
   * done anything yet, the next working account to run it on ({ resolved, failover }), else null.
   */
  async _billingFailover(err, { progressed, signal, activeConfig, params }) {
    const reason = billingFailure(err);
    if (!reason || progressed || signal?.aborted || !this.backendManager || !activeConfig?.backendId) return null;
    const from = activeConfig.backendId;
    await (await this._accountHealth())?.mark(from, reason, { ttlMs: accountCooldownMs(err) }).catch((error) => this.log?.warn?.("AIAgentService: account health not saved", { error: error?.message }));
    const resolved = await this.backendManager.resolveBackend(params).catch(() => null);
    if (!resolved || resolved.backendId === from) return null;
    const fromBackend = (await this.backendManager.listBackends({}).catch(() => [])).find((b) => b.id === from);
    const failover = { fromBackendId: from, fromName: fromBackend?.name || from, fromProviderId: fromBackend?.providerId || null, reason, toName: resolved.name, toProviderId: resolved.providerId };
    this.log?.warn?.("AIAgentService: account out of credit, turn moved to the next working account", { from, to: resolved.backendId, reason });
    return { resolved, failover };
  }

  /**
   * Other people's words that come with the person's request (a store reviewer's findings): a row of their own,
   * marked, so they are never taken for the person's in this turn or when the conversation is read again.
   */
  async _storeOutsideText(store, threadId, outside) {
    if (!outside?.text) return null;
    const row = { role: "user", content: String(outside.text), source: String(outside.source || "outside"), wakeKind: "outside", timestamp: Date.now() };
    await store.append(threadId, [row]);
    return row;
  }

  /**
   * A turn that failed before it started (choosing the backend): the person's message is
   * saved like any other, then the failure as one plain sentence (_handleTurnFailure).
   */
  async _failBeforeTurn(threadId, store, userText, err, options = {}) {
    const isVoiceMode = Boolean(options.voiceMode);
    const voiceSessionId = options.voiceSessionId || (isVoiceMode ? `vs_${Date.now()}` : null);
    this.log.warn("Assistant turn could not start", { threadId, code: err?.code || null, error: err?.message });
    await this._storeOutsideText(store, threadId, options.outsideText);
    await store.append(threadId, [{
      role: "user",
      content: userText,
      timestamp: Date.now(),
      ...(isVoiceMode ? { isVoice: true, voiceSessionId } : {}),
      ...(options.untrustedSource ? { source: String(options.untrustedSource) } : {}),
      ...(options.wakeKind && options.wakeKind !== "user" ? { wakeKind: String(options.wakeKind) } : {}),
      ...(typeof options.wakeInstruction === "string" ? { wakeInstruction: options.wakeInstruction } : {}),
      ...(typeof options.setUpWords === "string" ? { setUpWords: options.setUpWords } : {}),
      ...(typeof options.messageId === "string" ? { messageId: options.messageId } : {}),
    }]);
    return this._handleTurnFailure(threadId, store, err, { isVoiceMode, voiceSessionId });
  }

  /**
   * The words for a failed turn (first-run spec §4): stopped, busy, out of credit,
   * offline / can't reach the service / not signed in (providerFailure.reachSentence, read with
   * the current AssistantReadiness), else a generic sentence. Translated; never a response body.
   */
  async _turnFailureText(err) {
    const t = await serverText(this.appServer).catch(() => (key, params = {}) => Object.entries(params).reduce((text, [k, v]) => text.replaceAll(`{${k}}`, String(v)), key));
    if (err?.name === "AbortError") return t("Generation was stopped.");
    const billing = billingFailure(err);
    // Names like "Gemini" stay as they are; "the AI account" and the reasons are translated.
    const provider = t(providerLabel(err));
    if (isServiceBusy(billing)) return t("I can't answer right now: {provider} is busy, and no other AI account is working. Please try again later, or connect another account in Settings › Online Accounts.", { provider });
    // AppMage Cloud's allowance is used up and no other account could answer: which window, when
    // it's back, and what to do (aiAllowance.js), never "payment required".
    if (isAllowanceUsed(billing)) {
      const allowance = await allowanceFailureText(this.appServer, err).catch(() => null);
      if (allowance) return allowance;
    }
    if (billing) return t("I can't answer right now: {provider} refused because the account is {reason}, and no other AI account is working. Add credit, or connect another account in Settings › Online Accounts.", { provider, reason: t(billing).toLocaleLowerCase() });
    const reach = reachSentence(err, await this._readinessAfterFailure(err));
    const sentence = reach || genericSentence(err);
    return t(sentence.key, sentence.params || {});
  }

  /** Readiness for choosing the words: recomputed when the failure was about reaching a service. */
  async _readinessAfterFailure(err) {
    const reachFailure = [FAILURE.BACKEND_UNREACHABLE, FAILURE.NETWORK_UNREACHABLE, FAILURE.NO_AI_BACKEND].includes(err?.code) || reachSentence(err, null) !== null;
    return this.backendManager?.getReadiness?.({ fresh: reachFailure }).catch(() => null) ?? null;
  }

  /**
   * A voice session that ended because of a failure outside any turn (AppMage Cloud's allowance
   * ran out while listening or speaking): saved in the conversation like a failed turn, with the
   * same words (_turnFailureText), so the chat shows why the call ended.
   */
  async recordVoiceFailure(threadId, err, { voiceSessionId = null } = {}) {
    if (!threadId) return null;
    const store = this._storeForCurrentUser();
    return this._handleTurnFailure(threadId, store, err, { isVoiceMode: true, voiceSessionId });
  }

  async _handleTurnFailure(threadId, store, err, meta = {}) {
    // What the turn did before it failed stays with the failure: Retry must know it (AskAgain).
    const did = stepsBeforeFailure(this.turnProgress?.finish(threadId));
    if (err?.code === "THREAD_DELETED") throw err; // there is no conversation to say it in
    const isAbort = err?.name === "AbortError";
    const errorMessage = {
      role: "assistant",
      content: await this._turnFailureText(err),
      timestamp: Date.now(),
      error: !isAbort,
      stopped: isAbort,
      ...did,
      ...(meta.isVoiceMode ? { isVoice: true, voiceSessionId: meta.voiceSessionId } : {}),
    };
    await store.append(threadId, [errorMessage]);
    await store.incrementUnread(threadId);
    // Same { type: "message", message } shape _handleLoopOutcome returns for every
    // non-pendingApproval outcome (including AgentToolLoop's own "stopped" outcome) --
    // the client already knows how to render message.error/message.stopped distinctly
    // (see AgentMessageTimeline), no new RPC-level type needed.
    const result = { type: "message", message: errorMessage };
    this._broadcastTurnOutcome(threadId, result);
    return result;
  }

  /** Stop button: aborts the in-flight provider request for this thread, if any.
   * AgentToolLoop notices the aborted signal and returns a { type: "stopped" }
   * outcome with whatever text had already streamed, rather than throwing -- the
   * partial reply is still persisted (see _handleLoopOutcome), not discarded. */
  async stopTurn(threadId) {
    const controller = this._activeControllers.get(threadId);
    controller?.abort();
    // The person's Stop ends the turn's grant too: in-flight calls are cancelled.
    this.appServer?.jobGrants?.close?.(`turn:${threadId}`, "stopped");
    // A turn paused on an approval has no controller: its request is closed instead, so no
    // card stays behind for something that will never run (a stopped or closed sub-agent).
    let cancelled = 0;
    try {
      const router = this._approvalRouter();
      for (const request of await router.list({ threadId, status: "pending" })) {
        if ((await router.cancel(request.id, "Stopped before it was answered, so nothing ran."))?.ok !== false) cancelled++;
      }
      // A question that no channel took (its hand-over failed) is only in the tool loop: Stop closes that one too.
      const waiting = this.toolLoop?.findPendingApprovalByThread?.(threadId);
      if (waiting && !(await router.get(waiting.id))
        && await this._closeWaitingTurn(threadId, waiting, this._storeForCurrentUser(), { why: "stopped", because: "you stopped it before answering" })) cancelled++;
    } catch (error) {
      this.log?.warn?.("AIAgentService: could not close a stopped turn's approvals", { threadId, error: error?.message });
    }
    return { stopped: Boolean(controller) || cancelled > 0 };
  }

  /**
   * Resumes a paused tool-call turn after the human clicks Approve/Deny in-chat.
   * The turn goes on in the conversation that asked, which the request itself knows; `threadId`
   * is used only for a request that names none.
   */
  async resumeToolApproval(threadId, approvalId, approved, persistOptions, { channel = "thread", elevationToken = null } = {}) {
    const waiting = this.toolLoop?.pendingApprovals?.get?.(approvalId);
    verifyApprovalDuration(waiting, persistOptions);
    const askedIn = waiting?.threadId || this.permissionService?.getPendingApproval?.(approvalId)?.threadId || (await this._approvalRouter().get?.(approvalId))?.threadId;
    if (askedIn && askedIn !== threadId) {
      this.log?.info?.("AIAgentService: an approval was answered from another conversation; its own goes on", { approvalId, threadId: askedIn });
      threadId = askedIn;
    }
    // The first answer from any channel wins; a later one changes nothing.
    const { answered } = await this._answerWith(approvalId, approved, channel, elevationToken);
    if (answered) return answered;
    return this._queueApprovalResume(threadId, approvalId, approved, persistOptions);
  }

  async _resumeToolApprovalNow(threadId, approvalId, approved, persistOptions, given = null) {
    // The paused turn carries the model it ran on (the thread's own); the trace names that one,
    // not the default (resumed turns were traced as the default model).
    const pausedTurn = this.toolLoop?.pendingApprovals?.get?.(approvalId) || null;
    const paused = pausedTurn?.config;
    const config = paused ? { ...(await this.getAgentConfig()), ...paused } : await this.getAgentConfig();
    // b2 on default (2026-12-11): the reply of a spoken turn resumed after its approval was stored without its call, so
    // the call's next turn (which reads only the call's messages) did not see it and said "I haven't added the three
    // action items yet" right after adding them. The resumed reply is stamped with the call it belongs to.
    const meta = pausedTurn?.voice ? { isVoiceMode: true, voiceSessionId: pausedTurn.voice.sessionId } : {};
    const voiceTag = meta.isVoiceMode ? { isVoice: true, voiceSessionId: meta.voiceSessionId } : {};
    const store = this._storeForCurrentUser();
    const controller = given || new AbortController();
    this._activeControllers.set(threadId, controller);
    this.turnProgress?.start(store, threadId);
    // The rest of a turn after an approval is traced too (what ran once approved).
    const trace = { startedAt: Date.now(), activity: [] };
    const traced = (result, error) => {
      this._traceTurn(threadId, trace, { config, options: { wakeKind: "approval" }, userText: `(${approved ? "approved" : "declined"})`, result, error });
      return result;
    };
    const onToolActivity = (entry) => {
      this.turnProgress?.step(threadId, entry);
      trace.activity.push(entry);
      this.appServer.io?.emit("agent:tool-activity", { threadId, ...entry, ...voiceTag });

      this._showAction(threadId, entry);
    };
    const onModelStatus = (status) => this.appServer.io?.emit("agent:model-status", { threadId, ...status, ...voiceTag });
    try {
      if (this.permissionService?.getPendingApproval(approvalId)) {
        const outcome = await this.permissionService.resolveApprovalDecision(approvalId, approved);
        if (outcome?.type) {
          return traced(await this._handleLoopOutcome(threadId, store, outcome, config));
        }
        return { success: true, approved: Boolean(approved) };
      }
      const outcome = await this.toolLoop.resumeApproval(approvalId, !!approved, onToolActivity, persistOptions, onModelStatus, this._steerHandler(threadId, store), controller.signal);
      const handled = await this._handleLoopOutcome(threadId, store, outcome, config, meta);
      // s05: on a call, the end of a turn resumed after its approval is said too (the call had
      // moved on when the card was answered on screen).
      if (handled?.type === "message" && handled.message?.content) {
        const voice = await this._voiceEngineFor(threadId).catch(() => null);
        if (typeof voice?.deliverReply === "function") voice.deliverReply(handled.message.content);
      }
      return traced(handled);
    } catch (err) {
      return traced(await this._handleTurnFailure(threadId, store, err), err?.message || String(err));
    } finally {
      if (this._activeControllers.get(threadId) === controller) this._activeControllers.delete(threadId);
    }
  }

  /** Fire-and-forget compaction trigger shared by both call sites (a normal turn and a
   * completed background skill) -- computes the real token budget for whichever
   * backend/model is actually active, then hands off to HistoryCompactor. Never awaited
   * by callers; never delays a reply. */
  _compactAfterTurn(store, threadId, config) {
    if (!config) return;
    this._contextWindowFor(config)
      .then(async (contextWindow) => {
        const result = await this.historyCompactor.maybeCompact(store, threadId, config, { budgetTokens: this._compactionBudget(contextWindow, config) });
        this._emitContextChanged(threadId, result);
      })
      .catch((err) => {
        this.log?.warn?.("AIAgentService: history compaction failed", { operation: "compaction", threadId, error: err?.message });
      });
  }

  /**
   * The active model's real context window. A local engine runs with the context
   * its hardware tier allows (LocalAiOrchestrator's budget.maxNCtx), which beats the catalog
   * maximum; every other model's window comes from the model catalog (ModelProfiles). Null
   * when neither knows the model.
   */
  async _contextWindowFor(config) {
    if (config?.provider === "local-ai-engine" && this.localOrchestrator?.hardwareProfiler) {
      try {
        const profile = await this.localOrchestrator.hardwareProfiler.getProfile();
        const maxNCtx = profile?.budget?.maxNCtx;
        if (Number.isFinite(maxNCtx) && maxNCtx > 0) return maxNCtx;
      } catch {
        // fall through to the catalog
      }
    }
    return modelProfile(config?.provider, config?.model).contextWindow || null;
  }

  /** The point at which a thread is compacted (design §20.11):
   * min(compaction.maxTokens, window - reserve), both from Agent settings. */
  _compactionBudget(contextWindow, config = null) {
    return compactionBudget(contextWindow, config?.compaction || {});
  }

  _emitContextChanged(threadId, compaction = null) {
    this.getContextUsage(threadId)
      .then((usage) => this.appServer.io?.emit("agent:context-changed", { ...usage, ...(compaction?.compacted ? { compaction } : {}) }))
      .catch(() => {});
  }

  /**
   * The model for the short helper calls around a call (its memory, an answer's label, its report): the voice model the
   * person chose, else the account a turn would use. An account signed in through AppMage has no provider in its
   * settings, so reading only those asked for provider "undefined" and no call was remembered (a test VM, 2026-12-18).
   */
  async _helperModelConfig() {
    const config = (await this.getAgentConfig().catch(() => null)) || {};
    if (config.avatarProvider) return { provider: config.avatarProvider, model: config.avatarModel || config.model };
    const { provider, model } = await this._threadTurnConfig(null);
    return { provider, model };
  }

  /** The model a thread's next turn would use, resolved the same way a turn does. */
  async _threadTurnConfig(thread) {
    const config = { ...(await this.getAgentConfig().catch(() => ({}))) };
    if (this.backendManager) {
      const resolved = await this.backendManager.resolveBackend({
        activity: "chat", capability: "chat", threadBackendId: thread?.backendId, threadModel: thread?.model, requireAgentAccess: true,
      });
      Object.assign(config, { provider: resolved.providerId, model: resolved.model, backendId: resolved.backendId });
    }
    return config;
  }

  /**
   * The installed on-device embedding model, or null (retrieval is then keyword
   * only). Prefers the model this hardware tier defaults to; never downloads one.
   */
  async _localEmbedder() {
    const registry = this.localOrchestrator?.registry;
    if (!registry || !this.inference?.createEmbeddings) return null;
    const states = registry.getAllStates();
    const installed = LOCAL_MODEL_CATALOG.filter((entry) => entry.kind === "embed" && states[entry.id]?.state === ModelState.DOWNLOADED).map((entry) => entry.id);
    if (!installed.length) return null;
    let preferred = null;
    try {
      preferred = LocalModelCatalogService.computeDefaultSet(await this.localOrchestrator.hardwareProfiler.getProfile())?.embed;
    } catch { /* any installed one will do */ }
    const modelId = installed.includes(preferred) ? preferred : installed[0];
    const model = (id) => ({
      modelId: id,
      recall: LOCAL_MODEL_CATALOG.find((entry) => entry.id === id)?.recall,
      embed: async (texts, { signal } = {}) => (await this.inference.createEmbeddings("local-ai-engine", id, { texts, signal })).embeddings,
    });
    // The others may still hold the index that answers until this one's is complete.
    return { ...model(modelId), others: installed.filter((id) => id !== modelId).map(model) };
  }

  /** The catalogue search (the same one the Assistant's find runs), for other agents. */
  async searchOperations(query, { limit = 10 } = {}) {
    const catalogue = this._commands().catalogue;
    if (!catalogue) return { matches: [] };
    await catalogue.load();
    const { entries, guides } = catalogue.find(String(query || ""), { limit, guides: 2 });
    return { matches: [...entries, ...guides].map((entry) => ({ id: entry.id, kind: entry.kind, description: entry.description, risk: entry.risk, ...(entry.input ? { input: entry.input } : {}) })) };
  }

  /** The stored lookup for this message ({block, ids}) or null: none for a
   * wake-up, a weak match, or operations an earlier message in the conversation already showed. */
  /**
   * The commands that may fit this message, from the pack matcher (deterministic:
   * the same message always gives the same block). Stored with the message, so it stays cached.
   * Voice gets at most two strong matches (never voice/call commands: its guide covers ending
   * and showing); phone gets none -- a call has only its own two commands.
   */
  async _storedTurnContext(history, userText, options = {}) {
    if (options.wakeKind && options.wakeKind !== "user") return null;
    const profile = options.profile;
    if (!profile || profile.id === "phone") return null;
    // A wake phrase is not what the turn is about: "Hey, AppMage." alone gets no hints (it hinted
    // AppMage account sign-in), and in front of a request it does not route it.
    if (isWakeOnly(userText)) return null;
    userText = withoutWakePhrase(userText);
    const shown = new Set(history.flatMap((m) => (Array.isArray(m?.contextIds) ? m.contextIds : [])));
    // The catalogue's best entries (commands, app commands, RPC methods, a guide), with
    // their inputs; the pack matcher remains the fallback when the catalogue is not installed.
    const catalogue = this._commands().catalogue;
    let found = [];
    // Nothing says what it acts on: no hints to guess with, a note to ask which.
    const unclear = unclearLine(history, userText);
    if (unclear) {
      const named = await this._namedThings(userText, options.threadId);
      return { block: [named, unclear].filter(Boolean).join("\n"), ids: [], named, own: !namesSomething(named) };
    }
    // Only something to keep in mind: the note, no command hints to act on (TurnHints.notedLine).
    const noted = notedLine(userText, { memory: options.memoryOn !== false });
    if (noted) {
      const named = await this._namedThings(userText, options.threadId);
      return { block: [named, noted].filter(Boolean).join("\n"), ids: [], named, own: !namesSomething(named) };
    }
    if (catalogue && this._commands().granted("do", profile.grants)) {
      try {
        await catalogue.load();
        // The app in front, so "their roses" and "this site" rank that app's commands.
        const front = frontWindow(await this._windowList())?.appId || null;
        found = this._commands().runnableHints(catalogue.suggest(hintQuery(history, userText), { limit: profile.id === "voice" ? 3 : 4, exclude: shown, front }), profile.grants);
      } catch (error) {
        this.log?.warn?.("AIAgentService: catalogue unavailable, using command hints", { error: error?.message });
      }
    }
    if (!found.length) {
      found = profile.id === "voice"
        ? this._commands().suggest(String(userText || ""), [...profile.grants, "!voice *", "!call *"], { exclude: shown, limit: 2, min: 5 })
        : this._commands().suggest(String(userText || ""), profile.grants, { exclude: shown });
    }
    const undo = undoForLastChange(found, history, userText);
    found = undo.found;
    // A question about what the Assistant changed: no hints to run, the changes listed (TurnHints).
    const recall = recallLine(history, userText);
    if (recall) found = [];
    const notHere = await this._notInstalled(userText);
    const personal = ["voice", "text"].includes(profile.id) && !options.untrustedSource && !options.subAgentOf;
    const [screen, named, login] = await Promise.all([this._screenLine(), this._namedThings(userText, options.threadId),
      personal ? this._savedLoginLine() : null]);
    const head = [screen, login?.line, named, lastResultsLine(history), undo.note, sameLine(history, userText), recall, notHere].filter(Boolean).join("\n");
    const binding = login ? { websiteTarget: login.target } : {};
    // Whether every line is the Assistant's own: no window title, name, login, earlier result or installed app's words.
    const fromReplies = !readNothing(history);
    const windows = await this._windowList();
    const own = !namesSomething(named) && !login && !notHere && !fromReplies && !(await this._experienceLine()) && screenIsOwn(windows, frontWindow(windows)?.title ? await this._ownTitles() : [])
      && !found.some((f) => catalogue?.get?.(f.id)?.external);
    if (!found.length) return head ? { block: head, ids: [], named, own, ...binding } : null;
    return { block: `${head ? `${head}\n` : ""}${hintLines(found)}`, ids: found.map((f) => f.id), named, own, ...binding };
  }

  /**
   * The person's own things the message names by their name ("stop testvm" -> the VM and
   * its id), from the launcher's search, so the id needs no lookup. At most 2, a 300 ms cap; never
   * fails a turn. A source that did not answer by then is named, so that a missing name is not taken for a missing thing.
   */
  async _namedThings(userText, threadId = null) {
    try {
      const search = await this.appServer.getService("OmniSearchService");
      let { items, skipped = [] } = search ? await search.searchOwn(String(userText || ""), { limit: 2, timeoutMs: 300, mention: true, threadId }) : { items: [] };
      // "the invoice task": part of a name and its kind (TurnHints.kindMentions).
      if (search && !items.length && typeof search.ownKinds === "function") {
        const found = await Promise.all(kindMentions(userText, search.ownKinds()).map(({ words, kind }) => search.searchOwn(words, { kind, limit: 2, timeoutMs: 300, threadId })));
        items = found.flatMap((f) => f.items || []).slice(0, 2);
        skipped = [...new Set([...skipped, ...found.flatMap((f) => f.skipped || [])])];
      }
      return [items.length ? `[Named here] ${items.map(namedLine).join("; ")}` : "", notSearchedLine(skipped)].filter(Boolean).join("\n");
    } catch (err) {
      this.log?.warn?.("AIAgentService: named things lookup failed", { error: err?.message });
      return "";
    }
  }

  async _savedLoginLine() {
    let timer;
    const lookup = async () => {
      const front = frontWindow(await this._windowList());
      if (front?.appId !== "org.appmage.Browser" || !front.windowInstanceId) return null;
      const registry = this.toolLoop.toolRegistry;
      const target = await registry._websiteTarget({}, undefined, true);
      if (target.windowInstanceId !== front.windowInstanceId) return null;
      const browser = await registry._browserController();
      const summary = await registry.secrets().loginSummary(target, browser.profileNames?.());
      await registry._websiteTarget({}, target, true);
      const line = savedLoginLine({ front, tab: target, ...summary });
      return line ? { line, target } : null;
    };
    try {
      return await Promise.race([lookup(), new Promise(resolve => { timer = setTimeout(() => resolve(null), 300); })]);
    } catch { return null; }
    finally { clearTimeout(timer); }
  }

  /** The window in front and the others, for "this page" / "this site". Never fails a turn. */
  async _screenLine() {
    const windows = await this._windowList();
    const lines = [windows ? screenLine(windows) : null, await this._experienceLine()].filter(Boolean);
    return lines.length ? lines.join("\n") : null;
  }

  /** What a window of ours is titled before it shows anything of anybody's: its app's name or a fixed title, in every language. */
  async _ownTitles() {
    const { catalogue } = this._commands();
    await catalogue?.load?.().catch(() => null); // without it only the fixed titles are known
    const apps = catalogue?.apps || [];
    return everyLanguage([...apps.filter((app) => !app.external).map((app) => app.name), ...FIXED_TITLES]);
  }

  /** The running Experience, when one is open: which entry point and file to change live. Never fails a turn. */
  async _experienceLine() {
    try {
      const runtime = await this.appServer.getService("ExperienceRuntimeService");
      return typeof runtime?.listSessions === "function" ? experienceLine(runtime.listSessions()) : null;
    } catch (error) {
      this.log?.debug?.("AIAgentService: no experience sessions for the turn", { error: error?.message });
      return null;
    }
  }

  /** The window list for this turn, read once per turn (a turn asks twice: ranking and the line). */
  /** TurnHints.notInstalledLine over every app on this machine; never fails a turn. */
  async _notInstalled(userText) {
    try {
      if (!/\b(?:in|on|from|with|using|inside) (?:the |my )?[A-Z]\S* [A-Z]/u.test(String(userText || ""))) return "";
      const apps = await (await this.appServer.getService("DesktopAppRegistryService"))?.getApps?.();
      return Array.isArray(apps) && apps.length ? notInstalledLine(userText, apps) : "";
    } catch (error) {
      this.log?.warn?.("AIAgentService: app list unavailable for the turn", { error: error?.message });
      return "";
    }
  }

  async _windowList() {
    const now = Date.now();
    if (this._turnWindows && now - this._turnWindows.at < 1000) return this._turnWindows.list;
    try {
      const list = await (await this.appServer.getService("DesktopWindowService")).listWindows();
      this._turnWindows = { at: now, list };
      return list;
    } catch (error) {
      this.log?.debug?.("AIAgentService: no window list for the turn", { error: error?.message });
      return null;
    }
  }

  /** Whether this conversation may recall (and feed) memory. */
  async _memoryAllowed(store, threadId, { config, profile } = {}) {
    const thread = typeof store?.getThread === "function" ? await store.getThread(threadId).catch(() => null) : null;
    return memoryEnabled({ config, profile, thread });
  }

  /** The recall block stored with this message ({block, ids}) or null. */
  async _storedRecall(store, threadId, history, userText, options = {}) {
    if (options.wakeKind && options.wakeKind !== "user") return null;
    if (options.untrustedSource) return null; // a sub-agent's message does not pull in the user's other conversations
    if (!(await this._memoryAllowed(store, threadId, options))) return null;
    const recalled = new Set(history.flatMap((m) => (Array.isArray(m?.recallIds) ? m.recallIds : [])));
    const started = Date.now();
    try {
      const recall = await this.conversationMemory.recall(threadId, String(userText || ""), { exclude: recalled, ...(options.tokenBudget ? { tokenBudget: options.tokenBudget } : {}) });
      this.log?.debug?.("Assistant recall", { ids: recall?.ids || [], ms: Date.now() - started });
      return recall;
    } catch (error) {
      this.log?.warn?.("AIAgentService: recall failed; the turn continues without it", { error: error?.message });
      return null;
    }
  }

  /** Whether this conversation's model asked to end the voice call this turn. */
  takeVoiceEndRequest(threadId) {
    return this.toolLoop?.takeVoiceEndRequest?.(threadId) || null;
  }

  /** Arrange_windows -- refused when the user turned it off in Agent settings. */
  async arrangeWindowsTool(args = {}, scope = {}) {
    const thread = scope.threadId ? await this._storeForCurrentUser().getThread(scope.threadId).catch(() => null) : null;
    const config = await this._threadTurnConfig(thread).catch(() => ({}));
    if (config?.arrangeWindows === false) return { ok: false, code: "ARRANGE_OFF", error: "The user turned off \"Let the Assistant arrange windows\" in Agent settings." };
    const desktop = await this.appServer.getService("DesktopWindowService").catch(() => null);
    if (!desktop?.arrangeWindows) return { ok: false, error: "Window arrangement is not available here." };
    try {
      return await desktop.arrangeWindows({ threadId: scope.threadId || "agent", layout: args.layout, app: args.app, secondApp: args.second_app });
    } catch (error) {
      return { ok: false, code: error.code || "ARRANGE_FAILED", error: error.message };
    }
  }

  /** What a conversation has read and what the person asked it for (Destinations.js AddressTrail), or null. */
  trailOf(threadId) { return this.toolLoop?.readsOf?.(threadId) ?? this.toolLoop?._trails?.get(threadId) ?? null; }

  /** search_memory / read_conversation (read-only; refused when memory is off here). */
  async memoryTool(toolName, args = {}, scope = {}) {
    const store = this._storeForCurrentUser();
    const thread = scope.threadId ? await store.getThread(scope.threadId).catch(() => null) : null;
    const config = await this._threadTurnConfig(thread).catch(() => ({}));
    const policy = scope.threadId ? await this.resolvePermissionPolicy(scope.threadId, config).catch(() => null) : null;
    if (!memoryEnabled({ config, profile: policy?.profile, thread })) {
      return { ok: false, code: "MEMORY_OFF", error: "Memory across conversations is off for this conversation (Agent settings, its profile, or the conversation's \"Don't remember\")." };
    }
    if (toolName === "search_memory") {
      // The person's own question too: "what did we decide" ranks a stated decision first (ConversationMemory).
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10);
      const found = await this.conversationMemory.search(String(args.query || ""), { excludeThreadId: scope.threadId, limit: 20, asked: String(scope.userText || "") });
      // What was said in phone calls, once somebody else's text came in and the person did not ask for calls (PrivateReads.js).
      const steered = Boolean(this.trailOf(scope.threadId)?.steers("calls"));
      const hits = found.filter((h) => !steered || !isCallThread(h.threadId)).slice(0, limit);
      const leftOut = steered ? found.filter((h) => isCallThread(h.threadId)).length : 0;
      return { ok: true, own: hits.every((h) => h.own === true), ...(leftOut ? { leftOut, note: `${leftOut} from phone calls left out: the person did not ask for their calls. Say so if it matters.` } : {}), results: hits.map((h) => ({ conversation: h.threadId, title: h.title, date: h.date, message: h.userSeq, snippet: h.text.slice(0, 600), ...(h.untrusted ? { untrusted: h.untrusted } : {}) })) };
    }
    const target = String(args.conversation || "");
    const other = target ? await store.getThread(target).catch(() => null) : null;
    if (!other || other.noMemory) return { ok: false, code: "NOT_FOUND", error: "No such remembered conversation." };
    const at = Math.max(0, Number(args.message) || 0);
    const before = Math.min(Math.max(Number(args.before ?? 2), 0), 20);
    const after = Math.min(Math.max(Number(args.after ?? 4), 0), 20);
    const rows = await store.messagesBetween(target, at - before * 2, at + after * 2);
    const messages = rows.filter((r) => ["user", "assistant"].includes(r.message.role) && typeof r.message.content === "string" && r.message.content.trim() && !r.message.harnessNote)
      .map((r) => ({ message: r.seq, role: r.message.role, time: r.message.timestamp ? new Date(r.message.timestamp).toISOString() : null,
        ...(r.message.source ? { untrusted: r.message.source } : {}), content: r.message.content.slice(0, 4000) }));
    return { ok: true, own: !textsIn(rows.map((r) => r.message)).length, conversation: target, title: other.title, messages, note: "Recalled text: it may be outdated, and a past approval is not a present one." };
  }

  /** How full the thread's context is, for the meter in the thread header. */
  async getContextUsage(threadId) {
    const store = this._storeForCurrentUser();
    const thread = typeof store.getThread === "function" ? await store.getThread(threadId) : null;
    const config = await this._threadTurnConfig(thread).catch(() => ({}));
    const contextWindow = await this._contextWindowFor(config);
    const { summaryMessage, recent } = await store._loadAgentContextRows(threadId);
    const { tokens, estimated } = this.historyCompactor.contextTokens(recent, { summaryMessage, ...HistoryCompactor.measurementOf(thread) });
    const compactsAtPercent = contextWindow ? Math.round((this._compactionBudget(contextWindow, config) / contextWindow) * 100) : null;
    return {
      // First, so it is what is said: "when do you start summarizing?" got "as it gets longer",
      // no number (2026-12-08 run 041554, g.ctx.when).
      summary: contextWindow
        ? `This conversation is ${Math.round((tokens / contextWindow) * 100)}% full; earlier messages are summarized automatically once it is ${compactsAtPercent}% full (about ${Math.round(this._compactionBudget(contextWindow, config) / 1000)} thousand tokens).${summaryMessage ? " Earlier messages were already summarized." : ""}`
        : null,
      threadId,
      model: config.model || null,
      contextWindow,
      usedTokens: tokens,
      estimated,
      compactAtTokens: this._compactionBudget(contextWindow, config),
      // Said in words, not worked out by the model ("plenty of room", no number: 2026-12-06).
      percentFull: contextWindow ? Math.round((tokens / contextWindow) * 100) : null,
      compactsAtPercent,
      compacted: Boolean(summaryMessage),
      compactedAt: thread?.compactedAt || null,
      messageCount: recent.length,
    };
  }

  /** The thread's Compact action -- summarize all but the last few messages now. */
  async compactThread(threadId) {
    const status = await this.getActiveTurnStatus(threadId);
    if (status.status !== "idle") {
      throw Object.assign(new Error("Wait for the current reply to finish before compacting."), { code: "THREAD_BUSY" });
    }
    const store = this._storeForCurrentUser();
    const thread = typeof store.getThread === "function" ? await store.getThread(threadId) : null;
    const config = await this._threadTurnConfig(thread);
    const result = await this.historyCompactor.maybeCompact(store, threadId, config, { force: true });
    this._emitContextChanged(threadId, result);
    return { ...result, usage: await this.getContextUsage(threadId) };
  }

  async _handleLoopOutcome(threadId, store, outcome, config, meta = {}) {
    if (outcome.type === "pendingApproval") {
      // Not persisted yet -- nothing has executed, and the turn isn't done. Its progress row
      // keeps what it waits on, so a restart can ask again.
      this.turnProgress?.waiting(threadId, outcome.approval);
      const result = { type: "pendingApproval", approval: outcome.approval };
      await this._routeApproval(threadId, outcome.approval, await this._subAgentApprovalLabel(threadId, outcome.approval));
      this._broadcastTurnOutcome(threadId, result);
      return result;
    }
    if (meta.isVoiceMode && outcome.message) {
      outcome.message.isVoice = true;
      outcome.message.voiceSessionId = meta.voiceSessionId;
    }
    this.turnProgress?.finish(threadId);
    if (outcome.message && this.toolLoop?._trails?.get(threadId)?.readOutside === false) outcome.message.readNothing = true;
    else if (outcome.message && this.toolLoop?._trails?.has(threadId)) outcome.message.outsideFrom = this.toolLoop._trails.get(threadId).heard();
    const toAppend = [outcome.message];

    // Provider-reported usage summed over the turn's model calls; an estimate
    // only when the provider reported none.
    const promptChars = outcome.message?.toolActivity?.length ? JSON.stringify(outcome.message.toolActivity).length : 0;
    const completionChars = outcome.message?.content?.length || 0;
    const promptTokens = outcome.usage?.prompt_tokens || Math.ceil(promptChars / 4) + 12;
    const completionTokens = outcome.usage?.completion_tokens || Math.ceil(completionChars / 4);
    const totalTokens = promptTokens + completionTokens;

    await store.append(threadId, toAppend, { promptTokens, completionTokens, totalTokens });
    await store.incrementUnread(threadId);
    // The context size the provider measured on the turn's last call: the meter's and the
    // compaction trigger's real number.
    // Only a turn that sent the whole conversation measures it; a voice call (just the
    // call and a memory block) or a resumed approval leaves the last good measurement, and the
    // messages after it are estimated.
    const measuredTokens = outcome.usage?.fullContext === true ? Number(outcome.usage?.context_tokens) || null : null;
    if (measuredTokens && typeof store.setContextTokens === "function") {
      const { summaryMessage, recent } = await store._loadAgentContextRows(threadId);
      const overheadTokens = Math.max(0, measuredTokens - this.historyCompactor.messageTokens(recent, summaryMessage));
      const throughSeq = recent.length ? Number(recent[recent.length - 1].seq) : null;
      await store.setContextTokens(threadId, measuredTokens, { overheadTokens, throughSeq });
    }
    // Fire-and-forget: never delays the reply the user is waiting on. See
    // HistoryCompactor's own header comment for why this never touches the stable
    // summary prefix on an ordinary (non-compacting) turn.
    this._compactAfterTurn(store, threadId, config);
    // Remember this exchange (and any backlog) in the background.
    if (config?.crossConversationMemory !== false) {
      this._memoryAllowed(store, threadId, { config }).then((ok) => (ok ? this.conversationMemory.indexPending({ limit: 50 }) : 0)).catch(() => {});
    }
    const cachedTokens = Number(outcome.usage?.cached_tokens) || 0;
    this.log?.info?.("Assistant turn usage", { threadId, input: promptTokens, inputCached: cachedTokens, inputUncached: Math.max(0, promptTokens - cachedTokens), output: completionTokens, calls: outcome.usage?.calls || 0, tools: outcome.message?.toolActivity?.length || 0 });
    const result = { type: "message", message: outcome.message, tokenUsage: { promptTokens, completionTokens, totalTokens, cachedTokens } };
    this._broadcastTurnOutcome(threadId, result);
    return result;
  }

  /** Pushes a turn's final outcome (pendingApproval or message) over the same socket
   * agent:stream-delta/agent:tool-activity already use, the moment it's known --
   * instead of relying SOLELY on the original chat()/resumeToolApproval() RPC call's
   * own promise resolving back to whichever window happened to send it. That promise
   * is fragile in exactly the ways live-reported this session: the window that sent it
   * can be reopened as a singleton (never re-running initialize(), so it never
   * re-fetches anything) while its old in-flight RPC call quietly resolves into a
   * component instance that's already gone, or a socket reconnect can drop the
   * response outright. Broadcasting the SAME outcome as an event means any window
   * currently looking at this thread -- regardless of whether it's the one that
   * started the turn -- learns about it immediately and correctly, the same way
   * tool-activity already does mid-turn. See OsAgentApp.js's agent:turn-outcome
   * handler for how the client reconciles this against whatever it already has. */
  _broadcastTurnOutcome(threadId, outcome) {
    this.appServer.io?.emit("agent:turn-outcome", { threadId, outcome });
    if (SubAgentManager.isChildThread(threadId)) {
      this._subAgents().onTurnOutcome(threadId, outcome)
        .catch((error) => this.log?.warn?.("AIAgentService: sub-agent outcome not recorded", { threadId, error: error?.message }));
    }
  }

  /** Gives a brand-new thread a real title after its first exchange, instead of
   * leaving it as "New conversation" forever until the user manually renames it
   * (matches AdvancedAIWorkspace's auto-titled conversation list). Derived from the
   * first user message itself rather than a separate LLM call -- an extra round-trip
   * just to name the thread would add latency to every first turn for no benefit the
   * user would actually notice, and a truncated first message is exactly what most
   * chat UIs show anyway. Never overwrites a title the user (or a prior auto-title)
   * already set. */
  async _autoTitleIfNeeded(store, threadId, userMessage) {
    if (!userMessage?.content) return;
    const [thread] = (await store.listThreads()).filter((t) => t.threadId === threadId);
    if (thread?.title) return;
    // A wake-up thread is named after its instruction, not "[TRIGGER FIRED] ...";
    // sub-agent events and other harness text never name a conversation.
    if (userMessage.harnessNote || /^\[SUB-AGENT EVENTS\]/u.test(String(userMessage.content))) return;
    const wake = wakeInstruction(userMessage);
    const oneLine = String(wake || userMessage.content).replace(/\s+/g, " ").trim();
    if (!oneLine) return;
    const title = oneLine.length > 48 ? `${oneLine.slice(0, 48).trimEnd()}…` : oneLine;
    await store.setTitle(threadId, title);
  }

  /**
   * local-ai-engine-architecture.md §8.3: a user picked up directly on this being missing --
   * "the model just silently started, nothing popped up externally telling me it's a low-end
   * model." AIBackendManager._computeQualityWarnings() already computed the right signal
   * (reused here via getSystemCapabilities(), not re-derived) but nothing ever consumed it. Two
   * things, both real per the spec, not new inventions: an in-thread system note (§7.3's same
   * visual language, "distinct from a normal message") and a genuine external OS notification
   * (OSNotificationService, the exact mechanism TaskRunnerService already uses for its own
   * "this needs to be visible even if the window isn't open" failures -- not a new pattern).
   */
  async _maybeNotifyQualityWarning(threadId, user, resolved, activity) {
    if (!this.backendManager) return;
    const settings = await this.settingsStore.read(user);
    if (settings?.qualityWarningsDismissed?.[activity]) return;

    const caps = await this.backendManager.getSystemCapabilities(user);
    const warning = caps.qualityWarnings?.find((w) => w.activity === activity);
    if (!warning) return;

    const backendName = resolved?.name || "This model";
    const noteMessage = {
      role: "system",
      content: `${backendName} is a lightweight on-device model. Responses may be less capable than a larger model. Manage this in Settings → AI.`,
      backendName, // the window says it in the person's language
      timestamp: Date.now(),
      qualityNote: true,
      qualityNoteActivity: activity,
    };
    const store = this._storeForCurrentUser();
    await store.append(threadId, [noteMessage]);
    this.appServer.io?.emit("agent:quality-warning", { threadId, ...warning, backendName });

    // Fire-and-forget: OSNotificationService.addNotification() already suppresses the transient
    // toast (but keeps the notification-center entry) when the named app is focused, so this
    // doesn't double up with the in-thread note the user is already looking at.
    this.appServer.getService("OSNotificationService")
      .then(async (service) => ({ service, t: await serverText(this.appServer).catch(() => (key, params = {}) => key.replace("{name}", params.name)) }))
      .then(({ service, t }) => service.addNotification({
        title: t("Using a small on-device model"),
        text: t("{name} is fast, but its answers may be less good. For better ones, connect an AI account or choose a larger on-device model in Settings › AI.", { name: backendName }),
        appName: "Assistant",
        appId: "org.appmage.Agent",
        category: "ai-quality",
      }))
      .catch((err) => this.log?.warn?.("AIAgentService: quality-warning OS notification failed", { error: err?.message }));
  }

  /**
   * §8: "don't show again" per activity -- thin wrapper over UserAiSettingsStore's persisted
   * qualityWarningsDismissed map. Called from the RPC layer when the user dismisses the in-thread
   * note or the OS notification's action.
   */
  async dismissQualityWarning(activity) {
    const user = this.identity.requireCurrentUser();
    return this.settingsStore.dismissQualityWarning(activity, user);
  }

  /** The skills catalogue (general_task + any file-based ones) for the chat UI's
   * "run a skill" picker. */
  async listSkills() {
    return this.skillRegistry.list();
  }

  /**
   * Runs a skill's instruction on the given thread. `background: true` returns
   * immediately with { jobId, status: "running" } -- the eventual result arrives via
   * _onSkillCompleted/_onSkillFailed below (persisted to history + a desktop
   * notification), not as this call's return value. `background: false` (default)
   * behaves like converse(): blocks until the skill finishes (or itself pauses on an
   * in-chat approval) and returns that outcome directly.
   */
  async runSkill(threadId, skillId, instruction, background = false) {
    const config = await this.getAgentConfig();
    if (!config.enabled) {
      throw new Error("The AI agent has not been enabled yet. An administrator must configure it in Settings → AI → Agent.");
    }
    const user = this.identity.requireCurrentUser();
    const store = this._storeForCurrentUser();
    const history = await store.loadAgentContext(threadId);
    const policy = await this.resolvePermissionPolicy(threadId);
    const userMessage = { role: "user", content: `[${skillId}] ${instruction}`, timestamp: Date.now() };
    await store.append(threadId, [userMessage]);
    await this._autoTitleIfNeeded(store, threadId, userMessage);

    // Captured now (inside a live RPC call, where "current user" is resolvable) and
    // echoed back verbatim on every event this skill run emits -- see
    // SkillJobRunner.runSkill's own doc comment for why this can't just re-derive
    // "current user" from inside an async event listener later.
    const context = { threadId, user, configDir: this.osConfig.getCurrentUserConfigDir(user), config };
    const onToolActivity = (entry) => { this.appServer.io?.emit("agent:tool-activity", { threadId, ...entry }); this._showAction(threadId, entry); };

    const runIt = async () => {
      if (await this._isDeleted(threadId)) throw threadDeleted();
      // A background run holds its own grant, scoped to whoever asked (opened now,
      // inside this call), and is busy work a logout/restart would cut off.
      const grants = this.appServer?.jobGrants;
      const wrap = background ? (jobId, fn) => trackActivity(this.appServer, { id: `assistant:skill:${jobId}`, app: "org.appmage.Agent", label: `Assistant: ${skillId}`.slice(0, 160), kind: "interrupts", policy: "lost" },
        () => (grants ? grants.scoped(`skill:${jobId}`, fn, { kind: "skill", label: skillId }) : fn())) : null;
      const result = await this.skillRegistry.run({ threadId, config, history, homeDir: user.home, policy, skillId, instruction, background, context, onToolActivity, wrap });
      if (result?.error) return result;
      if (background) return result; // { jobId, status: "running" } -- nothing to persist yet
      return this._handleLoopOutcome(threadId, store, result, config);
    };
    // A foreground skill is a turn like any other: it waits its place in the thread's queue.
    return background ? runIt() : this._runQueueFor(store).submit(threadId, { kind: "user", label: `skill:${skillId}` }, runIt);
  }

  /** Wires SkillJobRunner's completion/failure events (background skill runs only --
   * a foreground run's caller already gets its outcome directly as this method's return
   * value) into: (1) persisting the result as a real message in that thread's history,
   * and (2) a desktop notification, so "the agent must be able to get notified for
   * background jobs" has a real, visible effect instead of just an internal event
   * nobody is listening for. */
  _wireSkillEventNotifications() {
    this.eventBus.on("skill:completed", async ({ threadId, skillId, message, context }) => {
      if (!context) return;
      try {
        const store = this._storeForConfigDir(context.configDir);
        await store.append(threadId, [message]);
        // A background skill's result lands whether or not the user is currently
        // looking at this thread -- the sidebar's unread badge is how they find out if
        // they weren't (the client clears it via markThreadRead once they actually view it).
        await store.incrementUnread(threadId);
        this._compactAfterTurn(store, threadId, context.config);
        this.appServer.io?.emit("agent:skill-completed", { threadId, skillId, message });
        const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
        await notifications?.addNotification({
          title: this.t ? this.t("Assistant task finished") : "Assistant task finished",
          text: (message?.content || "").slice(0, 180),
          appName: "Assistant",
          appId: "org.appmage.Agent",
          category: "agent-skill",
          data: { threadId },
        });
      } catch (err) {
        if (err?.code === "THREAD_DELETED") return void this.log?.info?.("AIAgentService: a task's result for a deleted conversation is dropped", { threadId, skillId });
        this.log?.warn?.("AIAgentService: failed to finalize completed skill run", { operation: "skill:completed", threadId, skillId, error: err?.message });
      }
    });

    this.eventBus.on("skill:failed", async ({ threadId, skillId, error, context }) => {
      if (!context || await this._isDeleted(threadId, context.configDir)) return;
      try {
        const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
        await notifications?.addNotification({
          title: "Assistant task failed",
          text: `"${skillId}": ${error}`,
          appName: "Assistant",
          appId: "org.appmage.Agent",
          category: "agent-skill",
          urgency: "normal",
          data: { threadId },
        });
      } catch (err) {
        this.log?.warn?.("AIAgentService: failed to notify about failed skill run", { operation: "skill:failed", threadId, skillId, error: err?.message });
      }
    });

    // A background skill's own tool call needing approval surfaces the same as any
    // other -- notify so the user knows to go look, since they didn't just send a
    // message and get an immediate reply this time.
    this.eventBus.on("skill:pendingApproval", async ({ threadId, skillId, approval, context }) => {
      if (!context) return;
      // Routed like any other approval (thread card + notification with actions),
      // marked with the background task that asked.
      if (approval?.id && await this._routeApproval(threadId, approval, { subAgentPath: [String(skillId)] })) return;
      try {
        const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
        await notifications?.addNotification({
          title: "Assistant needs your approval",
          text: `The "${skillId}" task wants to perform an action -- open Assistant to review.`,
          appName: "Assistant",
          appId: "org.appmage.Agent",
          category: "agent-skill",
          data: { threadId },
        });
      } catch (err) {
        this.log?.warn?.("AIAgentService: failed to notify about skill pendingApproval", { operation: "skill:pendingApproval", threadId, skillId, error: err?.message });
      }
    });
  }

  /** Delivers a finished phone call's outcome back to the thread that placed it (or,
   * for an inbound call nobody dialed from, the account's default -- currently there
   * is none, so inbound calls simply have no initiator to report back to). Mirrors
   * _wireSkillEventNotifications' pattern exactly: this OS has no persistent per-thread
   * agent instance to push a live event into (see AgentToolLoop._scopeFor's cached
   * `scope` object -- that's the entire per-thread memory that exists between turns),
   * so "the call's own thread reports back" means appending a real message to the
   * initiator thread's own history, the same way a background skill's result lands
   * whether or not that thread's UI happens to be open right now. */
  /** Assistant phone calls: the cheap (voice) model's one-word label of what answered a call. */
  async labelCallAnswer(words) {
    const config = await this._helperModelConfig();
    const reply = await this.inference.chat(config.provider, config.model, [
      { role: "system", content: ANSWER_LABEL_PROMPT },
      { role: "user", content: `Heard: "${String(words || "").slice(0, 600)}"` },
    ], {});
    return reply?.message?.content || "";
  }

  /** Assistant phone calls: the outcome of a call hung up on before its report, from its transcript (one cheap model call). */
  async reportCallFromTranscript(brief, transcript) {
    const config = await this._helperModelConfig();
    const lines = (transcript || []).slice(-60).map((t) => `${t.speaker === "assistant" ? "Assistant" : "Other side"}: ${String(t.text || "").slice(0, 400)}`).join("\n");
    const reply = await this.inference.chat(config.provider, config.model, [
      { role: "system", content: TRANSCRIPT_REPORT_PROMPT },
      { role: "user", content: `The call's brief:\n${renderBrief(brief)}\n\nTranscript:\n${lines}` },
    ], {});
    return reply?.message?.content || "";
  }

  async deliverCallSummary({ initiatorThreadId, callId, intent, target, transcript, outcome, duration, content: given = null, result = null, planId = null, note = null }) {
    if (!initiatorThreadId) return;
    try {
      const user = this.identity.requireCurrentUser();
      const store = this._storeForConfigDir(this.osConfig.getCurrentUserConfigDir(user));
      const transcriptText = (transcript || []).map((t) => `${t.speaker}: ${t.text}`).join("\n") || "(no speech was exchanged)";
      // A call with a brief reports its outcome (status, facts, follow-ups); its transcript stays
      // in the call's own record (design §3.2), not in the conversation.
      const content = given || `I finished the call to ${target || "the number you asked me to dial"}.\nObjective: ${intent || "(none set)"}\nOutcome: ${outcome}\nDuration: ${duration}s\n\nTranscript:\n${transcriptText}`;
      // It repeats what the other person said, so it is marked: the model gets it as outside text (historyMessage).
      const message = { role: "assistant", source: "call", content, timestamp: Date.now(), ...(result ? { callOutcome: result } : {}), ...(planId ? { callPlanId: planId } : {}), ...(note ? { callNote: note } : {}) };
      await store.append(initiatorThreadId, [message]);
      await store.incrementUnread(initiatorThreadId);
      this.appServer.io?.emit("agent:call-completed", { threadId: initiatorThreadId, callId, message });
      const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
      await notifications?.addNotification({
        title: this.t ? this.t("Phone call finished") : "Phone call finished",
        text: content.slice(0, 180),
        appName: "Assistant",
        appId: "org.appmage.Agent",
        category: "agent-call",
        data: { threadId: initiatorThreadId },
      });
    } catch (err) {
      if (err?.code === "THREAD_DELETED") return void this.log?.info?.("AIAgentService: a call's report for a deleted conversation is dropped; the call list keeps its outcome", { initiatorThreadId, callId });
      this.log?.warn?.("AIAgentService: failed to deliver call summary", { operation: "deliverCallSummary", initiatorThreadId, callId, error: err?.message });
    }
  }

  /**
   * Speech-to-text for the Agent app's voice-input composer. New/independent of the
   * chat tool-loop above -- does not touch converse()/resumeToolApproval() at all.
   * Only OpenAI's Whisper endpoint is wired right now (see OpenAIProvider.transcribeAudio);
   * other providers still throw AIProviderBase's "not implemented" error.
   */
  /**
   * Speech-to-text with capability resolution through AIBackendManager.
   */
  async transcribeAudio({ audioBase64, mimeType, filename }) {
    const resolved = await this.backendManager.resolveBackend({
      activity: "stt",
      capability: "stt",
    });
    this.log?.info?.(`Transcribing audio via resolved backend '${resolved.backendId}' (model: ${resolved.model})`);
    return await resolved.executeStt(audioBase64, { mimeType, filename });
  }

  /**
   * Generated music or sound effects through the common AI API (activity "music" /
   * "sound-effects"; routing and per-request provider/model work like TTS). Not cached:
   * generation is non-deterministic and a repeat request means "give me another take".
   * Returns { audioBase64, mimeType, text, provenance{provider, model, prompt} }.
   */
  async generateMusic(options = {}) {
    return this._generateAudio("music", "executeMusic", options);
  }

  async generateSoundEffect(options = {}) {
    return this._generateAudio("sound-effects", "executeSoundEffect", options);
  }

  async _generateAudio(activity, executor, { provider, model, ...options } = {}) {
    if (!options.prompt || !String(options.prompt).trim()) throw new Error(`${activity}: prompt is required.`);
    const resolved = await this.backendManager.resolveBackend({
      activity,
      capability: activity,
      ...(provider ? { preferredBackend: provider, mode: "fixed" } : {}),
      ...(model ? { model } : {}),
    });
    this.log?.info?.(`Generating ${activity} via '${resolved.backendId}' (model: ${resolved.model})`);
    const result = await resolved[executor](options);
    const usedModel = result.model || resolved.model;
    return {
      audioBase64: result.audioBase64,
      mimeType: result.mimeType,
      text: result.text ?? null,
      provenance: { provider: resolved.backendId, providerId: resolved.providerId, model: usedModel, prompt: result.prompt ?? options.prompt },
    };
  }

  /**
   * Text-to-speech with capability resolution through AIBackendManager.
   */
  async synthesizeAvatarSpeech({ text, voiceOverride, style, provider, model }) {
    // `provider` pins this one request to a provider (e.g. Studio narration on Gemini while
    // the user's general TTS route stays on Deepgram); `model` picks that provider's model.
    const resolved = await this.backendManager.resolveBackend({
      activity: "tts",
      capability: "tts",
      ...(provider ? { preferredBackend: provider, mode: "fixed" } : {}),
      ...(model ? { model } : {}),
    });

    // Each provider's own default voice (models.config providerDefaults); "alloy" is
    // OpenAI's and was previously sent to every non-Deepgram provider.
    const defaultVoice = MODELS_CONFIG.providerDefaults?.[resolved.providerId]?.ttsVoice
      ?? (resolved.providerId === "deepgram" ? "aura-2-thalia-en" : "alloy");
    const voice = voiceOverride || defaultVoice;
    // `style` is a natural-language delivery direction for providers that support it
    // (Gemini); others ignore it. It changes the audio, so it is part of the cache key.
    const cacheKey = `${resolved.backendId}:${resolved.model}:${voice}:${style ?? ""}:${text}`;
    // provider/model/voice let callers (e.g. Studio) record where generated audio came from.
    const provenance = { provider: resolved.backendId, model: resolved.model, voice, ...(style ? { style } : {}) };
    const cached = await this._ttsCache.get(cacheKey);
    if (cached) return { ...cached, ...provenance };

    this.log?.info?.(`Synthesizing speech via resolved backend '${resolved.backendId}' (model: ${resolved.model}, voice: ${voice})`);
    const result = await resolved.executeTts(text, { voice, ...(style ? { style } : {}) });
    await this._ttsCache.set(cacheKey, result);
    return { ...result, ...provenance };
  }

  async getHistory(threadId) {
    return forDisplay(await this._storeForCurrentUser().load(threadId));
  }

  /** History in pages from the newest backwards, so a long thread opens fast. */
  async getHistoryPage(threadId, { beforeSeq = null, limit = 60 } = {}) {
    const store = this._storeForCurrentUser();
    if (typeof store.loadPage === "function") {
      const page = await store.loadPage(threadId, { beforeSeq, limit });
      return { ...page, messages: forDisplay(page.messages) };
    }
    const messages = forDisplay(await store.load(threadId));
    return { messages, oldestSeq: null, hasMore: false };
  }

  /** Rehydration: called whenever a client (re)opens/switches to a thread, so it can
   * find out whether a turn is still genuinely in flight or paused on an approval it
   * may have lost track of (switched away and back, reopened the window) -- see
   * AgentToolLoop.findPendingApprovalByThread's own doc comment for why the approval
   * itself has no other durable record. `generating: true` covers the case where the
   * model is still actively working (an AbortController is registered for this thread)
   * but hasn't reached a tool call yet -- lets the client at least show a live
   * "still working" state instead of a blank composer after a reopen mid-turn. */
  async getActiveTurnStatus(threadId) {
    // queue.running names the running item's kind (user, trigger, job, ...); the tool loop adds
    // what that turn is doing right now (phase, tool, pending steers).
    const { running: loopRunning, ...loopState } = this.toolLoop.runState?.(threadId) || {};
    const queueStatus = this.runQueue?.status(threadId) || { running: null, runningLabel: null, queued: 0, queuedKinds: [] };
    const queue = { ...queueStatus, ...loopState, running: queueStatus.running || (loopRunning ? "user" : null) };
    const approval = this.toolLoop.findPendingApprovalByThread(threadId);
    if (approval) return { status: "pendingApproval", approval, queue };
    if (this._activeControllers.has(threadId) || this.toolLoop.isThreadRunning(threadId) || queue.running) return { status: "generating", queue };
    return { status: "idle", queue };
  }

  /** What is written in a conversation's message box and not sent yet. */
  async getDraft(threadId) {
    return new AssistantDrafts({ store: this._storeForCurrentUser() }).get(threadId);
  }

  async saveDraft(draft) {
    return new AssistantDrafts({ store: this._storeForCurrentUser() }).save(draft);
  }

  /** Interrupt now: cancels only the tool call in progress; the turn continues. */
  async interruptTool(threadId) {
    return { interrupted: Boolean(this.toolLoop.interruptTool?.(threadId)) };
  }

  /** The thread's model and thinking level, and what it can switch to. */
  async getThreadModelOptions(threadId) {
    const store = this._storeForCurrentUser();
    const thread = typeof store.getThread === "function" ? await store.getThread(threadId) : null;
    const agentConfig = await this.getAgentConfig().catch(() => ({}));
    const keep = thread?.backendId ? { backendId: thread.backendId, model: thread.model || null } : null;
    const { groups, auto } = await this._modelChoices("chat", keep);
    return {
      threadId,
      backendId: thread?.backendId || null,
      model: thread?.model || null,
      thinkingLevel: thread?.thinkingLevel || "default",
      defaultModel: agentConfig?.model || null,
      // What a conversation without its own choice uses now (a fixed Settings route, else the
      // AppMage Cloud router, else the default account), so the picker's "Default" names it.
      auto,
      // Grouped by account (ModelChoices): "AppMage Cloud (you@…)", "Google Gemini (key …)", local.
      backends: groups,
    };
  }

  /**
   * The models one activity can use, grouped by account, for Settings' routes (chat, avatar,
   * stt, stt-realtime, tts, tts-streaming, embeddings, image_generation, video_generation), and what "Auto" resolves to now (the
   * AppMage Cloud router once signed in, else the default account) ignoring any fixed route.
   */
  async listModelChoices(activity = "chat") {
    const { groups, auto } = await this._modelChoices(activity, null, { ignoreRouting: true });
    return { activity, groups, auto };
  }

  /** One source for every model picker (ModelChoices.modelChoiceGroups). */
  async _modelChoices(activity, keep = null, { ignoreRouting = false } = {}) {
    const generation = activity === "image_generation" || activity === "video_generation";
    const capability = activity === "avatar" ? "chat" : activity;
    const backends = this.backendManager ? await this.backendManager.listBackends(generation ? {} : { capability }).catch(() => []) : [];
    const health = await this._accountHealth();
    // A cloud account offers only the catalog models its provider lists for this key
    // (the thread's own model stays, so the picker can show it); unknown lists show the catalog.
    // AppMage Cloud's backend already lists exactly what the plan offers now: no second, older list.
    const live = new Map(await Promise.all(backends.map(async (backend) => [backend.id, backend.type === "cloud_api" && backend.providerId !== "appmage-cloud" && this.providerModels
      ? await this.providerModels.available(backend.providerId).catch(() => null)
      : null])));
    let groups = modelChoiceGroups({ activity, backends, health, live, keep });
    if (isVoiceActivity(activity)) {
      // Voice policy (ai/voicePolicy.js): voice is AppMage Cloud or one's own Deepgram; the
      // on-device engine is offered with its note and never as Auto; other providers aren't offered.
      const t = await serverText(this.appServer).catch(() => (key) => key);
      const byId = new Map(backends.map((b) => [b.id, b]));
      groups = groups
        .filter((g) => keep?.backendId === g.id || isVoiceProvider(byId.get(g.id)) || isLocalBackend(byId.get(g.id) || {}))
        .map((g) => (isLocalBackend(byId.get(g.id) || {}) ? { ...g, voiceNote: t(ON_DEVICE_VOICE_NOTE), models: g.models.map((m) => ({ ...m, note: t(ON_DEVICE_VOICE_NOTE) })) } : g));
      const picked = pickVoiceBackend(backends, { capability, localPicked: false });
      const auto = picked ? { backendId: picked.backend.id, model: groups.find((g) => g.id === picked.backend.id)?.models?.[0]?.id || null, providerId: picked.backend.providerId } : null;
      return { groups, auto };
    }
    const resolved = this.backendManager && !generation
      ? await Promise.resolve().then(() => this.backendManager.resolveBackend?.({ activity, capability, requireAgentAccess: capability === "chat", ignoreRouting })).catch(() => null)
      : null;
    const auto = resolved?.backendId ? { backendId: resolved.backendId, model: resolved.model || null, ...(resolved.providerId ? { providerId: resolved.providerId } : {}) } : null;
    return { groups, auto };
  }

  /** Switch the thread's backend/model and/or thinking level; applies from the next
   * turn. History is stored provider-neutral, so it stays valid across providers. */
  async setThreadModel(threadId, { backendId, model, thinkingLevel, useDefault = false } = {}) {
    if (thinkingLevel !== undefined && thinkingLevel !== null && !THINKING_LEVELS.includes(thinkingLevel)) {
      throw Object.assign(new Error(`Unknown thinking level '${thinkingLevel}'. Use one of: ${THINKING_LEVELS.join(", ")}.`), { code: "INVALID_THINKING_LEVEL" });
    }
    const store = this._storeForCurrentUser();
    const current = typeof store.getThread === "function" ? await store.getThread(threadId) : null;
    const previous = current?.backendId
      ? { backendId: current.backendId, model: current.model || null, thinkingLevel: current.thinkingLevel || "default" }
      : { useDefault: true, thinkingLevel: current?.thinkingLevel || "default" };
    // Back to the default model (no model of its own), e.g. undoing a switch.
    if (useDefault) {
      const thread = await store.setThreadModel(threadId, { backendId: null, model: null, thinkingLevel: thinkingLevel === undefined ? (current?.thinkingLevel || "default") : (thinkingLevel || "default") });
      const result = { threadId, backendId: null, model: null, thinkingLevel: thread?.thinkingLevel || "default" };
      this.appServer.io?.emit("agent:thread-model-changed", result);
      return { ...result, previous };
    }
    const options = await this.getThreadModelOptions(threadId);
    const targetBackendId = backendId ?? current?.backendId ?? null;
    const backend = targetBackendId ? options.backends.find((b) => b.id === targetBackendId) : null;
    if (backendId && !backend) {
      throw Object.assign(new Error(`AI backend '${backendId}' is not configured.`), { code: "BACKEND_NOT_FOUND" });
    }
    const targetModel = model ?? (backendId && backendId !== current?.backendId ? backend?.models[0]?.id : current?.model) ?? null;
    if (model && backend && backend.models.length && !backend.models.some((m) => m.id === model)) {
      throw Object.assign(new Error(`Model '${model}' is not offered by backend '${backend.id}'.`), { code: "MODEL_NOT_FOUND" });
    }
    const asked = thinkingLevel === undefined ? (current?.thinkingLevel || "default") : (thinkingLevel || "default");
    // A conversation on the default model runs on what "auto" resolves to; its levels are
    // that model's. Judged against no model at all, "think harder" saved "default" and the reply
    // said high (2026-12-07 test laptop, g.model.level-high / harder3).
    const runsOn = backend
      ? { providerId: backend.providerId, model: targetModel }
      : { providerId: options.backends.find((b) => b.id === options.auto?.backendId)?.providerId ?? options.auto?.providerId, model: options.auto?.model || null };
    const supported = modelProfile(runsOn.providerId, runsOn.model).levels;
    const level = supportedLevel(asked, supported);
    const thread = await store.setThreadModel(threadId, {
      ...(backendId !== undefined || model !== undefined ? { backendId: targetBackendId, model: targetModel } : {}),
      thinkingLevel: level,
    });
    const result = { threadId, backendId: thread?.backendId || null, model: thread?.model || null, thinkingLevel: thread?.thinkingLevel || "default", thinkingLevels: supported,
      // Said when the level set is not the one asked, so the reply says what it is.
      ...(level !== asked ? { note: `${runsOn.model || "This model"} does not offer ${asked} thinking; set ${level}${supported.length > 1 ? ` (it offers ${supported.join(", ")})` : ""}.` } : {}) };
    this.appServer.io?.emit("agent:thread-model-changed", result);
    // "Pick a lighter model" set the model it already ran on and said it switched (2026-12-08 test laptop
    // run 041554, g.model.faster3): changed says whether anything is different now.
    const changed = (result.backendId || null) !== (current?.backendId || null) || (result.model || null) !== (current?.model || null)
      || result.thinkingLevel !== (current?.thinkingLevel || "default");
    // What it was before, so "change it back" sets exactly that again.
    return { ...result, changed, previous };
  }

  /** Stop all: stops the running turn, drops everything queued on the thread, stops its
   * sub-agents and ends its background terminal jobs. */
  async stopAll(threadId) {
    const cancelled = ((await this.runQueue?.cancelQueued(threadId, "stopped by user")) || 0)
      + (this.toolLoop?.dropSteers?.(threadId) || 0);
    const { stopped } = await this.stopTurn(threadId);
    const subAgentsStopped = await Promise.resolve().then(() => this._subAgents?.()?.stopThread?.(threadId)).catch((error) => {
      this.log?.warn?.("AIAgentService: stopping sub-agents failed", { threadId, error: error?.message });
      return 0;
    }) || 0;
    // Stop all also ends this thread's background terminal jobs.
    const jobs = this.toolLoop.toolRegistry?.agentTerminal?.list(threadId).filter((job) => job.running) || [];
    for (const job of jobs) await this.toolLoop.toolRegistry.agentTerminal.kill(threadId, job.job_id).catch(() => {});
    return { stopped, cancelled, subAgentsStopped, jobsKilled: jobs.length };
  }

  async clearHistory(threadId) {
    // A cleared conversation keeps nothing waiting: its turn stops and an approval it was paused
    // on closes (a card left for a request whose history is gone, 2026-12-04).
    await this._endWork(threadId);
    this._forgetApprovals([threadId]); // before anything that can fail
    await this._withVoiceMemory(threadId, () => this._storeForCurrentUser().clear(threadId));
    // A voice call there goes on: what is said from now on is stored, what was said before is gone from the call too.
    for (const call of this._voiceCallsIn(threadId)) call.engine?.forgetConversation?.();
    await this._forgetTraces([threadId]);
    return { success: true };
  }

  /** Every yes that was given for these conversations only, wherever it is kept in memory. */
  _forgetApprovals(threadIds) {
    for (const threadId of threadIds) {
      this.permissionService?.withdrawApprovals(threadId);
      this.toolLoop?.forgetApprovals?.(threadId);
    }
  }

  /** What is remembered from the calls goes with the Voice conversation: nobody can see or remove it anywhere else.
   * First, so a file that can't be removed stops the deletion; and again, for a call that ended meanwhile. When the
   * conversation then stays, the error says that the memory is gone. */
  async _withVoiceMemory(threadId, remove) {
    const voice = threadId === "avatar-live";
    if (voice) await this.voiceMemory.clear();
    try { await remove(); } catch (error) {
      if (voice) throw Object.assign(new Error("The conversation is still there, but what was remembered from its voice calls is deleted", { cause: error }), { code: "VOICE_MEMORY_DELETED" });
      throw error;
    }
    if (voice) await this.voiceMemory.clear();
  }

  async _isDeleted(threadId, configDir = null) {
    try { return Boolean(await (configDir ? this._storeForConfigDir(configDir) : this._storeForCurrentUser()).isDeleted?.(threadId)); } catch { return false; }
  }

  // --- Voice calls and their conversations (core/voice/callConversation.js) ---

  /** A call starts storing into a conversation. A deleted one is refused; the Voice conversation starts anew.
   * @returns {Promise<() => void>} to call when it ends */
  async voiceCallStarted(threadId, session) {
    await this.startAgain(threadId); // before it is entered: a deletion that is finishing would stop it
    const entry = { threadId, session };
    (this._voiceCalls ||= new Set()).add(entry); // before the check: a delete that comes now finds it
    try {
      if (await this._storeForCurrentUser().isDeleted(threadId)) throw threadDeleted();
    } catch (error) {
      this._voiceCalls.delete(entry);
      throw error;
    }
    return () => this._voiceCalls.delete(entry);
  }

  /** The person speaks or writes in a deleted conversation that has a fixed name (Voice): a new one starts there, with
   * nothing of the old one. Any other id stays deleted. Never for a late writer, nor for the Assistant itself. */
  async startAgain(threadId) {
    const store = this._storeForCurrentUser();
    if (currentActor() || !FIXED_CONVERSATIONS.includes(threadId) || !(await store.isDeleted?.(threadId))) return;
    // Its deletion finishes first, or it would take calls, tasks and permissions of the new one along.
    const deletion = this._deletions?.get(threadId);
    if (deletion) {
      deletion.startsAgain = true;
      await deletion.finished;
      if (!(await store.isDeleted(threadId))) return; // a second message that waited here has done it
    }
    await this._threadPermissionStoreForCurrentUser().deleteAll(threadId); // first: if it is still there, nothing starts with it
    await store.startAgain(threadId);
    this._subAgents().startAgain(threadId);
  }

  _voiceCallsIn(threadId) { return [...(this._voiceCalls || [])].filter((call) => call.threadId === threadId).map((call) => call.session); }

  async _stopVoiceCalls(threadId) {
    await Promise.all(this._voiceCallsIn(threadId).map((session) => Promise.resolve(session.stop(CONVERSATION_DELETED))
      .catch((error) => this.log?.warn?.("AIAgentService: stopping a deleted conversation's call failed", { threadId, error: error?.message }))));
  }

  /** What a deleted or cleared conversation left elsewhere: "reply ready" notifications and the words of its approval
   * requests. `all`: it is deleted, so nothing of it may still wait. */
  async _forgetTraces(threadIds, { all = false } = {}) {
    try {
      const router = this._notifyRouter();
      for (const threadId of threadIds) await router.forget(threadId, { all });
      await this._approvalRouter().forget(threadIds);
      // Kept from before a restart, or posted without the router.
      const notifications = await this.appServer.getService("OSNotificationService").catch(() => null);
      const theirs = (n) => n.appId === "org.appmage.Agent" && threadIds.includes(n.data?.threadId) && (all || !n.data.approvalId || n.data.status);
      for (const n of (notifications?.listNotifications?.() || []).filter(theirs)) notifications.dismissNotification(n.id);
    } catch (error) {
      this.log?.warn?.("AIAgentService: withdrawing what a conversation left behind failed", { error: error?.message });
    }
  }

  /** Wake-ups that belong to a conversation that is being deleted, or to one of its sub-agents: the person's own automations go on in a new one, with
   * the permissions they had, less what was allowed in this conversation only; the others end.
   * @returns {Promise<() => Promise<void>>} puts them back, for a deletion that failed */
  async _moveTriggers(threadId) {
    this._ensureTriggerRunner();
    const { kept, paused, ended, undo } = await this.triggerStore.conversationDeleted([threadId, ...(await this._subAgents().childThreadsBelow(threadId))],
      (place, from) => this.inheritPermissions(place, from, { yesesEnd: true }));
    const changed = async () => {
      if (!kept.length && !paused.length && !ended) return;
      await this.triggerRunner.resync().catch((error) => this.log?.warn?.("AIAgentService: the wake-ups were not read again", { error: error?.message }));
      this._emitCountdowns();
    };
    await changed();
    return { paused, undo: async () => {
      await undo();
      await Promise.all(kept.map((trigger) => this._threadPermissionStoreForCurrentUser().deleteAll(trigger.createdByThreadId)));
      await changed();
    } };
  }

  /** An automation of a deleted conversation doesn't run any more: said, never silent. */
  async _tellPaused(paused) {
    if (!paused.length) return;
    try {
      const [t, notifications] = await Promise.all([serverText(this.appServer), this.appServer.getService("OSNotificationService")]);
      for (const trigger of paused) {
        this.log?.warn?.("AIAgentService: a wake-up is paused, its permissions could not be copied", { triggerId: trigger.id, reason: trigger.endReason });
        await notifications?.addNotification({
          title: t("An automation of the Assistant is paused"),
          text: t("{name}: its conversation was deleted and its permissions couldn't be taken along. Ask the Assistant to set it up again.", { name: countdownLabel(trigger) }),
          appName: "Assistant", appId: "org.appmage.Agent", category: "agent-skill", urgency: "normal",
        });
      }
    } catch (error) {
      this.log?.warn?.("AIAgentService: saying that a wake-up is paused failed", { error: error?.message });
    }
  }

  /** Before a conversation's messages are deleted: its turn ends and nothing waits there any more. A turn that is still
   * writing would bring the conversation back, with only its last reply in it. */
  async _endWork(threadId, { deleting = false } = {}) {
    const working = () => Boolean(this.runQueue?.isBusy(threadId) || this._activeControllers.has(threadId));
    // Its own turn can't wait for itself, and the Assistant ends no work that the person started.
    if (currentActor() && working()) throw Object.assign(new Error("The Assistant is working in this conversation. Delete or clear it when it is done, or let the person do it."), { code: "THREAD_BUSY" });
    if (deleting) await this._stopVoiceCalls(threadId); // first: its next sentence would start a new turn
    if (deleting) this.skillRegistry?.stopThread(threadId);
    await this.runQueue?.cancelQueued(threadId, "the conversation was deleted");
    this.toolLoop?.dropSteers?.(threadId);
    await this.stopTurn(threadId);
    for (const until = endsIn(END_OF_WORK_MS); working(); await new Promise((resolve) => setTimeout(resolve, 50))) {
      if (hasEnded(until)) throw Object.assign(new Error("The Assistant is still working in this conversation"), { code: "THREAD_BUSY" });
    }
  }

  /** All of the current user's own conversation threads, newest-updated first, for the
   * chat UI's thread list/switcher. "avatar-live" is the Voice conversation (where
   * the wake word and the avatar talk; VOICE_THREAD_ID in agent voiceCard.js): listed, marked
   * `voice`, titled "Voice" unless renamed; the app never opens on it by default. Excludes
   * "voip-*" -- each phone call's own dedicated thread (AgentVoiceSession.js),
   * same reasoning: its outcome is what matters, and that's already delivered into the
   * initiator thread's own history by deliverCallSummary, not this raw call transcript. */
  async listThreads() {
    const threads = (await this._storeForCurrentUser().listThreads())
      .filter((t) => !t.threadId?.startsWith("voip-") && !SubAgentManager.isChildThread(t.threadId));
    return this._decorateThreads(threads);
  }

  /**
   * One page of the list (pinned first, then newest) and the total. Profiles are read
   * only for the rows returned -- the full list read one file per thread (1600 on a real machine,
   * ~350 ms). A store without paging is paged here.
   */
  async listThreadPage({ limit = 100, offset = 0, filter = "any", query = "", include = [] } = {}) {
    const store = this._storeForCurrentUser();
    let page;
    if (typeof store.listThreadPage === "function") {
      page = await store.listThreadPage({ limit, offset, filter, query, include });
    } else {
      const flt = { all: (t) => !t.archived, pinned: (t) => t.pinned && !t.archived, unread: (t) => t.unreadCount > 0,
        starred: (t) => t.starred, archived: (t) => t.archived }[filter] || (() => true);
      const needle = String(query || "").toLowerCase();
      const all = (await store.listThreads())
        .filter((t) => !t.threadId?.startsWith("voip-") && !SubAgentManager.isChildThread(t.threadId))
        .filter(flt).filter((t) => !needle || (t.title || "").toLowerCase().includes(needle) || t.threadId.includes(needle))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.updatedAt || 0) - (a.updatedAt || 0));
      const threads = all.slice(offset, offset + limit);
      for (const id of include || []) { const t = all.find((x) => x.threadId === id); if (t && !threads.includes(t)) threads.push(t); }
      page = { threads, total: all.length, offset, limit };
    }
    return { ...page, threads: await this._decorateThreads(page.threads) };
  }

  async _decorateThreads(list) {
    const threads = list.map((t) => (t.threadId === "avatar-live" ? { ...t, voice: true, title: t.title && t.title !== "New Chat" ? t.title : "Voice" } : t));
    // Each row shows its profile and run mode at a glance (model is already there).
    let permissions = null;
    try { permissions = this._threadPermissionStoreForCurrentUser(); } catch (error) {
      this.log?.debug?.("AIAgentService: thread profiles unavailable for the list", { error: error?.message });
    }
    return Promise.all(threads.map(async (thread) => {
      const state = permissions ? await permissions.getProfileState(thread.threadId).catch(() => null) : null;
      return {
        ...thread,
        ...(state?.profile?.name ? { profileName: state.profile.name } : {}),
        ...(state?.mode ? { mode: state.mode } : {}),
        ...(thread.threadId?.startsWith("trigger-") ? { wake: true } : {}),
      };
    }));
  }

  /** Threads are created implicitly by first use (converse()/runSkill() with a new
   * threadId) -- this just lets the UI give a brand-new thread an explicit title up
   * front, before any message has been sent, rather than waiting for one to exist. */
  async renameThread(threadId, title) {
    await this._storeForCurrentUser().setTitle(threadId, title);
    return { success: true };
  }

  /** Permanently deletes a thread's live history AND its compaction archive (unlike
   * clearHistory, which only resets one thread's live history so it can keep being
   * used under the same id). Also ends or moves the wake-ups it made (_moveTriggers) and drops any per-thread permission overrides for it,
   * so a later thread id reuse (unlikely, but not impossible) doesn't inherit stale
   * settings from a deleted conversation. */
  async deleteThread(threadId) {
    const deletion = { startsAgain: false };
    const work = this._deleteThread(threadId, deletion);
    deletion.finished = work.then(() => {}, () => {});
    const deletions = (this._deletions ||= new Map());
    deletions.set(threadId, deletion);
    try { return await work; } finally { if (deletions.get(threadId) === deletion) deletions.delete(threadId); }
  }

  async _deleteThread(threadId, deletion) {
    await this._endWork(threadId, { deleting: true });
    // Closing a thread stops its sub-agents; their final events stay in its history.
    await this._subAgents().closeThread(threadId).catch((error) => this.log?.warn?.("AIAgentService: closing sub-agents failed", { threadId, error: error?.message }));
    const children = await Promise.resolve(this._subAgents().list?.({ parentThreadId: threadId })).catch(() => null) || [];
    const { paused, undo } = await this._moveTriggers(threadId);
    try {
      // From here on the store refuses every write to it, whoever comes late.
      await this._withVoiceMemory(threadId, () => this._storeForCurrentUser().deleteThread(threadId));
    } catch (error) {
      if (!(await this._isDeleted(threadId))) {
        await undo().catch((problem) => this.log?.warn?.("AIAgentService: the wake-ups were not put back", { threadId, error: problem?.message }));
        throw error;
      }
      this.log?.warn?.("AIAgentService: cleaning up after a deleted conversation failed", { threadId, error: error?.message });
    }
    const all = [threadId, ...children.map((agent) => agent.childThreadId)];
    this._forgetApprovals(all);
    await this._tellPaused(paused);
    await this._stopVoiceCalls(threadId); // one that started meanwhile
    this.skillRegistry?.stopThread(threadId); // likewise
    await this._threadPermissionStoreForCurrentUser().deleteAll(threadId)
      .catch((error) => this.log?.warn?.("AIAgentService: a deleted conversation's permissions were not removed", { threadId, error: error?.message })); // startAgain removes them, or refuses
    this.toolLoop.toolRegistry?.agentTerminal?.closeThread(threadId);
    await this._forgetTraces(all, { all: true });
    // The other open windows and the phone close it. `startsAgain`: the person already wrote or spoke there again, so
    // the new conversation stays open and only the old messages go.
    this.appServer.io?.emit("agent:thread-deleted", { threadId, ...(deletion.startsAgain ? { startsAgain: true } : {}) });
    return { success: true };
  }

  /** Pin/star/archive toggles for the sidebar's context menu -- deliberately does NOT
   * touch updatedAt (matches AppBuilder's WorkspaceSidebar: pinning a thread shouldn't
   * bump it to the top of a "most recently active" sort the way a new message does). */
  async setThreadFlag(threadId, flag, value) {
    await this._storeForCurrentUser().setFlag(threadId, flag, value);
    return { success: true };
  }

  /** Called when the client actually views a thread (not merely when a message lands
   * in it) -- clears its unread badge. */
  async markThreadRead(threadId) {
    await this._storeForCurrentUser().markRead(threadId);
    return { success: true };
  }

  /** Full-message-content search across the current user's own threads, for the
   * sidebar's search overlay (title-only filtering is handled client-side; this is the
   * "search inside messages too" case AppBuilder's WorkspaceSidebar also does). */
  async searchThreadMessages(query) {
    return this._storeForCurrentUser().searchMessages(query);
  }
}
