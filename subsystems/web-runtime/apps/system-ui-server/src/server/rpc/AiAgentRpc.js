// RPC surface for the AppMageOS AI Agent feature.
//
// Two audiences:
//  - Any logged-in user: converse/getHistory/clearHistory (the Agent app's chat window,
//    see OsAgentApp.js) plus getAgentSettings (read-only, to know if/what agent is
//    enabled) and listSupportedProviders/getProviderKeyStatus (read-only status).
//  - Admin only (enforced inside AIAgentService via OSElevationService.canAttemptElevation,
//    the same admin/root/os-admin-group check OSElevationService uses for itself):
//    saveAgentSettings, saveProviderKey. These throw a plain Error which the settings
//    panel surfaces to the caller; there is deliberately no separate elevation-token
//    dance here (unlike saveGreeterSettings) since this is a same-session settings toggle,
//    not a privileged system action requiring a polkit-style re-auth prompt.
import { helpersFor } from "../ai/permissions/PrivateNotifications.js";
import { CLIP_KEYS } from "../ai/systemSentences.js";
import { systemSentencePlayer } from "../core/voice/SystemSentencePlayer.js";
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { randomUUID } from "node:crypto";
import { DEFAULT_BACKGROUND_MODEL } from "../ai/BackgroundModel.js";
import { loosensTheRules } from "../ai/UserAiSettingsStore.js";
import { AVATAR_CHOICES, lookOf, lookPatch } from "../ai/AvatarLook.js";
import { localVoiceState } from "../ai/LocalSpeech.js";
import * as ask from "../helpers/settings-questions.js";

// Awaited avatar actions (controlAvatar wait: true) by request id, resolved by avatarActionDone. Module scope: the
// avatar layer may report back on a different RPC instance than the one that sent the action.
const AVATAR_WAITERS = new Map();

const DEVICE_CHANNEL_WORDS = new Set(["phone", "mobile", "magelink", "browser", "my-phone", "devices"]);

export default class AiAgentRpc extends BaseRpc {
  static ownerApps = ["org.appmage.Agent"];

  @rpcMethod({ permission: "system-only",
    description: "Send a message to the configured AI agent and get its reply. May instead return a pendingApproval if the agent wants to run a tool (shell/file/os-cfg) that requires in-chat human approval -- see resumeToolApproval.",
    schema: z.object({
      threadId: z.string(),
      message: z.string(),
      backendId: z.string().optional(),
      model: z.string().optional(),
      steer: z.boolean().optional(),
      voice: z.boolean().optional().describe("Measurement: run as a voice turn (voice profile and model). Only on voice-probe-* threads."),
      messageId: z.string().regex(/^[\w-]{8,64}$/u).optional().describe("The window's own id for this message, kept with it, so a retry finds it."),
      retry: z.object({ messageId: z.string().max(64).optional(), seq: z.number().int().min(0).optional(), regenerate: z.boolean().optional() }).optional()
        .describe("Answer the conversation's last question again, in its place, instead of adding a message: its message id, or its place in the history. regenerate: also when it was answered."),
    }),
  })
  async chat({ threadId, message, backendId, model, steer, voice, messageId, retry }) {
    const service = await this.appServer.getService("AIAgentService");
    // A voice turn can only be probed on its own thread: never the user's Voice conversation.
    if (voice && !String(threadId).startsWith("voice-probe-")) throw Object.assign(new Error("voice is only for voice-probe-* threads"), { code: "INVALID_ARGS" });
    await service.startAgain(threadId);
    // steer: while a turn is running on this thread, deliver the message into it at its next
    // step and return { type: "steered" } at once; otherwise it runs as a normal turn.
    return service.converse(threadId, message, { backendId, model, ...(steer ? { steer: true } : {}), ...(voice ? { voiceMode: true } : {}), ...(messageId ? { messageId } : {}), ...(retry ? { retry } : {}) });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Find the installed OS operations (Assistant commands, app commands, RPC methods, guide sections) that fit a request in plain words: the agent catalogue's search, the same one the Assistant's find runs. Returns { matches: [{id, kind, description, risk, input?}] }.",
    schema: z.object({ query: z.string().min(2).max(500), limit: z.number().int().min(1).max(50).optional() }),
  })
  async searchOperations({ query, limit }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.searchOperations(query, { limit });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    intents: ["how full is this conversation", "how much room is left in this chat", "when will you summarize this conversation", "how much context is left"],
    description: "How full one of the current user's threads' context is (threadId \"this\" is the conversation you are in): usedTokens (the provider's own count from the last turn, else an estimate -- see estimated), the model's contextWindow, compactAtTokens (when it is summarized automatically), percentFull, compactsAtPercent and a summary sentence (say it), and whether/when earlier messages were already summarized.",
    schema: z.object({ threadId: z.string() }),
  })
  async getContextUsage({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getContextUsage(threadId);
  }

  @rpcMethod({ permission: "system-only",
    intents: ["compact this conversation", "summarize this conversation to make room"],
    description: "Compact one of the current user's threads now (threadId \"this\" is the conversation you are in): summarize all but its last few messages into one summary the model sees instead (decisions, approvals/denials, verified outcomes and open tasks are kept). The full history stays visible and a marker shows where it happened. Fails with THREAD_BUSY while a reply is running. Read getContextUsage afterwards to confirm.",
    schema: z.object({ threadId: z.string() }),
  })
  async compactThread({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.compactThread(threadId);
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "The model this conversation runs on (threadId \"this\"): its account (backendId), model and thinking level (null backendId = the default, see auto), plus every account's models, grouped by account, with a short note (fast/strong), context window and the thinking levels each offers (default|low|medium|high|max). Read it before switching with setThreadModel. Nothing changes.",
    intents: ["which model are you using", "what model is this conversation running on", "whose account are you running on", "which account pays for this conversation", "what thinking level is this chat on", "which models can I pick for this chat"],
    example: { threadId: "this" },
    schema: z.object({ threadId: z.string() }),
  })
  async getThreadModelOptions({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getThreadModelOptions(threadId);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    risk: "read",
    description: "The models one activity can use, grouped by account (AppMage Cloud with its login's email, each Online Accounts AI account, on-device engines): each model's name, a short note (fast/strong, AppMage plan weight), context window and the thinking levels it supports; plus what Auto resolves to now. Activities: chat, avatar, stt, stt-realtime, tts, tts-streaming, embeddings, image_generation, video_generation. Settings' model pickers read this; nothing changes.",
    intents: ["which models can I use", "list models by account", "what models does each account offer"],
    schema: z.object({ activity: z.enum(["chat", "avatar", "stt", "stt-realtime", "tts", "tts-streaming", "embeddings", "image_generation", "video_generation"]).optional() }).optional(),
  })
  async listModelChoices({ activity = "chat" } = {}) {
    const service = await this.appServer.getService("AIAgentService");
    return service.listModelChoices(activity);
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    check: "AiAgentRpc.getThreadModelOptions",
    description: "Switch this conversation (threadId \"this\") to another account/model (backendId + model, from getThreadModelOptions: pick by its note, e.g. fast or strong) and/or thinking level (default|low|medium|high|max: \"think harder\" is a higher one, \"normal\" is default). useDefault true goes back to the default model. Only when the person asks in this request. Applies from the next reply; history is kept. A level the model does not offer falls back to default. Returns the new choice and previous (set it again to undo).",
    intents: ["use the faster model for this chat", "switch this conversation to a lighter model", "use your strongest model for this conversation", "think harder", "think it through properly from now on", "think less, quicker answers", "use high thinking in this chat", "set the thinking level to high for this chat", "use my Gemini key for this chat", "go back to normal thinking", "go back to the default model"],
    example: { threadId: "this", thinkingLevel: "high" },
    schema: z.object({
      threadId: z.string(),
      backendId: z.string().optional(),
      model: z.string().optional(),
      thinkingLevel: z.enum(["default", "low", "medium", "high", "max"]).optional(),
      useDefault: z.boolean().optional(),
    }),
  })
  async setThreadModel({ threadId, backendId, model, thinkingLevel, useDefault }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.setThreadModel(threadId, { backendId, model, thinkingLevel, useDefault });
  }

  @rpcMethod({ permission: "system-only",
    description: "Interrupt now: cancel the tool call the thread's running turn is waiting on (the turn continues, and any steer is delivered right after).",
    schema: z.object({ threadId: z.string() }),
  })
  async interruptTool({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.interruptTool(threadId);
  }

  async _getBackendManager() {
    try {
      const inference = await this.appServer.getService("AIInferenceService");
      if (inference?.backendManager) return inference.backendManager;
    } catch {}
    try {
      const agent = await this.appServer.getService("AIAgentService");
      if (agent?.backendManager) return agent.backendManager;
    } catch {}
    return null;
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "List all available AI backends across Online Accounts and local runtimes with capability metadata and zero secrets.",
    schema: z.object({
      capability: z.string().optional(),
      activity: z.string().optional(),
      healthyOnly: z.boolean().optional(),
      type: z.string().optional(),
      agentOnly: z.boolean().optional(),
    }).optional(),
  })
  async listBackends(filter = {}) {
    const backendManager = await this._getBackendManager();
    return backendManager ? backendManager.listBackends(filter || {}) : [];
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Resolve an AI backend descriptor for an activity or capability with zero credentials.",
    schema: z.object({
      activity: z.string().optional(),
      capability: z.string().optional(),
      backendId: z.string().optional(),
      model: z.string().optional(),
      mode: z.enum(["auto", "fixed"]).optional(),
      requireAgentAccess: z.boolean().optional(),
    }).optional(),
  })
  async resolveBackend(params = {}) {
    const backendManager = await this._getBackendManager();
    if (!backendManager) throw new Error("AIBackendManager service is not available.");
    const res = await backendManager.resolveBackend(params || {});
    return {
      backendId: res.backendId,
      name: res.name,
      type: res.type,
      providerId: res.providerId,
      accountId: res.accountId,
      capability: res.capability,
      activity: res.activity,
      model: res.model,
    };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    intents: ["can the assistant answer right now", "why is the assistant not working", "is the assistant offline", "do i need to sign in for the assistant"],
    description: "Whether the Assistant can answer right now (AssistantReadiness): { chat, voice, reason: ready | offline | captive-portal | portal-unreachable | needs-account | local-only, action: account-sign-in | network-settings | network-sign-in | retry | null, message (one plain sentence to show and say, null when ready), captivePortalUrl, connectivity }. Pushed on change as the 'assistant-readiness-changed' event. fresh: recompute now instead of the last state.",
    schema: z.object({ fresh: z.boolean().optional() }).optional(),
  })
  async getReadiness({ fresh = false } = {}) {
    const backendManager = await this._getBackendManager();
    const readiness = await backendManager?.getReadiness?.({ fresh: Boolean(fresh) });
    return readiness || { chat: false, voice: false, reason: "needs-account", action: "account-sign-in", message: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.", captivePortalUrl: null, connectivity: "unknown" };
  }

  @rpcMethod({ permission: "system-only", agent: false, risk: "read",
    description: "Say one of the Assistant's own system sentences (offline, network sign-in, voice needs an account, the allowance used up, ...) from its pre-recorded clip in the person's language, without live speech. key: the sentence's message key (the English text shown). Returns { played } (false: no clip for this language, show the text only).",
    schema: z.object({ key: z.string().max(400) }),
  })
  async saySystemSentence({ key } = {}) {
    if (!CLIP_KEYS.includes(key)) return { played: false };
    const { played } = await systemSentencePlayer(this.appServer).play(key);
    return { played };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Get active system-wide AI capabilities and overall Assistant availability.",
    schema: z.object({}).optional(),
  })
  async getSystemCapabilities() {
    const backendManager = await this._getBackendManager();
    return backendManager
      ? backendManager.getSystemCapabilities()
      : {
          capabilities: [],
          capabilitiesMap: {},
          assistantAvailable: false,
          chatAvailable: false,
          codingAgentAvailable: false,
          voiceMode: { available: false, missing: ["chat", "stt-realtime", "tts-streaming"] },
          activeBackendCount: 0,
        };
  }

  // The person's own unsent words: only their window reads and writes them. The Assistant has no command for it, because
  // words it put in the message box would be sent as the person's.
  @rpcMethod({ permission: "system-only", agent: false, pageOnly: true, risk: "read",
    description: "What is written in a conversation's message box and not sent yet: { text, files, held, revision }. held: messages the window sent that never arrived.",
    schema: z.object({ threadId: z.string().min(1).max(200) }),
  })
  async getDraft({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getDraft(threadId);
  }

  @rpcMethod({ permission: "system-only", agent: false, pageOnly: true, risk: "local-write", check: "AiAgentRpc.getDraft",
    destinations: { text: "none", "held[].text": "none" }, paths: { "files[]": "read" },
    description: "Keep what is written in a conversation's message box, made from the draft with this revision. Returns { revision, arrived, preview }, or { conflict, draft } when it was changed elsewhere. arrived: the held messages the server has.",
    schema: z.object({
      threadId: z.string().min(1).max(200),
      text: z.string().max(400_000),
      files: z.array(z.string().max(4096)).max(200),
      held: z.array(z.object({ messageId: z.string().max(64), text: z.string().max(400_000), at: z.number().optional() })).max(50),
      revision: z.number().int().min(0),
    }),
  })
  async saveDraft(draft) {
    const service = await this.appServer.getService("AIAgentService");
    return service.saveDraft(draft);
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop (abort) the in-flight generation for a thread, if any -- the Stop button. Whatever text had already streamed is still persisted as a partial reply (message.stopped will be true), not discarded.",
    schema: z.object({ threadId: z.string(), all: z.boolean().optional() }),
  })
  async stopTurn({ threadId, all }) {
    const service = await this.appServer.getService("AIAgentService");
    // all: also drop everything queued on the thread (Stop all). Default keeps the queue.
    return all ? service.stopAll(threadId) : service.stopTurn(threadId);
  }

  @rpcMethod({ permission: "system-only", agent: false, pageOnly: true,
    description: "Approve or deny a pending tool-call action the agent proposed (see the pendingApproval shape returned by chat/resumeToolApproval). Nothing executes until this is called with approved: true.",
    schema: z.object({
      threadId: z.string(),
      approvalId: z.string(),
      approved: z.boolean(),
      persist: z.boolean().optional(),
      pattern: z.string().max(4000).optional(),
      alsoProfile: z.boolean().optional(),
      // "Allow for 15 minutes in this conversation".
      allowMinutes: z.number().int().min(1).max(60).optional(),
    }),
  })
  async resumeToolApproval({ threadId, approvalId, approved, persist, pattern, alsoProfile, allowMinutes }, context) {
    const service = await this.appServer.getService("AIAgentService");
    // Approving a command as administrator carries the elevation token from the
    // system password dialog (agent.run-privileged) in the call context.
    return service.resumeToolApproval(threadId, approvalId, approved, { persist, pattern, alsoProfile, allowMinutes }, { elevationToken: context?.elevationToken || null });
  }

  @rpcMethod({ permission: "system-only", agent: false, pageOnly: true,
    description: "Answer an Assistant approval request from a channel other than its thread card (the desktop notification's Approve/Deny). The first answer from any channel wins; a later one returns ALREADY_ANSWERED and changes nothing. The paused turn resumes in the background. A request whose text was shortened, could not be checked, or whose files changed is approved only with shownWhole: the person's surface showed all of it (approvalDetails).",
    schema: z.object({ approvalId: z.string().min(1).max(128), approved: z.boolean(), shownWhole: z.boolean().optional() }),
  })
  async answerApproval({ approvalId, approved, shownWhole }, context) {
    const service = await this.appServer.getService("AIAgentService");
    return service.answerApproval(approvalId, approved, { channel: shownWhole ? "panel" : "notification", elevationToken: context?.elevationToken || null });
  }

  @rpcMethod({ permission: "system-only", agent: false, pageOnly: true, risk: "read",
    description: "Everything one waiting approval request does (its exact command, script or inputs, secrets hidden), for the panel where the person answers it.",
    schema: z.object({ approvalId: z.string().min(1).max(128) }),
  })
  async approvalDetails({ approvalId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.approvalDetails(approvalId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List the Assistant's durable approval requests (pending, approved, denied, expired, interrupted), newest last, optionally for one thread or one status. Each carries thread, sub-agent path, action, risk, the rule that matched, which channel answered and when.",
    schema: z.object({ threadId: z.string().optional(), status: z.enum(["pending", "approved", "denied", "expired", "interrupted"]).optional() }),
  })
  async listApprovalRequests({ threadId, status } = {}) {
    const service = await this.appServer.getService("AIAgentService");
    return service.listApprovalRequests({ threadId, status });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List the Assistant's wake-up triggers (schedule, file, process, event, monitor) with their configuration, target thread, last firing and, for an ended monitor, why it ended. Triggers run with the session, also when the Assistant isn't open.",
    schema: z.object({}).optional(),
  })
  async listTriggers() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listTriggers();
  }

  @rpcMethod({ permission: "system-only", check: "AiAgentRpc.listCountdowns",
    description: "Start a timer that only alerts the person when it ends (sound and a notification that stays), without waking the Assistant. It counts down in the panel clock; the desktop's Timer widget uses it. Cancel it with cancelTrigger.",
    schema: z.object({ seconds: z.number().int().min(1).max(86_400), label: z.string().trim().min(1).max(60) }),
  })
  async startTimer({ seconds, label }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.startTimer({ seconds, label });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The timers and reminders counting down now (one-time wake-ups due within a day), soonest first: id, label, dueAt and startedAt (ms), with the server's now. Shown in the panel clock; cancel one with cancelTrigger.",
    intents: ["how long is left on my timer", "is my timer running", "time left on the timer"],
    schema: z.object({}).optional(),
  })
  async listCountdowns() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listCountdowns();
  }

  @rpcMethod({ permission: "system-only",
    description: "Cancel one of the Assistant's wake-up triggers; a running monitor's process is stopped.",
    schema: z.object({ triggerId: z.string().min(1).max(64) }),
  })
  async cancelTrigger({ triggerId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.cancelTrigger(triggerId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List the Assistant's sub-agents (background agents a conversation started), optionally only those under one root conversation: status (running, waiting-approval, waiting-answer, idle, stopped, failed, closed), name, task, model, depth, latest progress, open question and how many events the parent has not seen yet.",
    schema: z.object({ threadId: z.string().max(200).optional(), includeClosed: z.boolean().optional() }).optional(),
  })
  async listSubAgents({ threadId, includeClosed } = {}, context) {
    const service = await this.appServer.getService("AIAgentService");
    const { agents } = await service.listSubAgents({ threadId: threadId || null, includeClosed: includeClosed !== false });
    return helpersFor(agents, { context, trailOf: (id) => service.trailOf(id) });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "The Assistant's web search and page reading (web_search / web_fetch): whether it is on, which SearXNG instance it uses (the user's own, or the AppMage service through OSPortal) and whether that instance answers.",
    schema: z.object({ probe: z.boolean().optional() }).optional(),
  })
  async getWebToolsStatus({ probe } = {}) {
    const service = await this.appServer.getService("AIAgentService");
    return service.webToolsStatus({ probe: probe !== false });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Search the web through the Assistant's SearXNG instance, as its web_search tool does. Returns titles, URLs and snippets (untrusted content).",
    schema: z.object({ query: z.string().min(1).max(400), count: z.number().int().min(1).max(20).optional(), categories: z.string().max(60).optional(), timeRange: z.enum(["day", "week", "month", "year"]).optional(), language: z.string().max(10).optional() }),
  })
  async webSearch(args) {
    const service = await this.appServer.getService("AIAgentService");
    return service.webTool("web_search", args, {});
  }

  @rpcMethod({ risk: "read", destinations: { url: "fetch" }, permission: "system-only",
    description: "Read a public web page or PDF as clean text, as the Assistant's web_fetch tool does (private and local addresses are refused). The text is untrusted content.",
    schema: z.object({ url: z.string().url().max(2000), maxChars: z.number().int().min(1000).max(40000).optional() }),
  })
  async webFetch({ url, maxChars }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.webTool("web_fetch", { url, mode: "text", maxChars }, {});
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop, resume, close or message one of the Assistant's sub-agents. Stop keeps its state (resume continues it, optionally with an instruction in text); close also refuses further messages until it is resumed. Its own sub-agents are stopped or closed with it. message sends text from the user: a running sub-agent gets it at its next step, an idle one starts again with it.",
    risk: "local-write",
    schema: z.object({ agentId: z.string().min(1).max(64), action: z.enum(["stop", "resume", "close", "message"]), text: z.string().max(4000).optional() }),
  })
  async controlSubAgent({ agentId, action, text }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.controlSubAgent({ agentId, action, text: text || "" });
  }

  @rpcMethod({ paths: { filename: "none" }, permission: "system-only",
    description: "Transcribe a voice recording (base64-encoded audio) to text using the configured agent's provider, for the Agent app's mic/voice-input composer. Only OpenAI (Whisper) is wired today -- other providers throw a not-implemented error.",
    schema: z.object({
      audioBase64: z.string(),
      mimeType: z.string().optional(),
      filename: z.string().optional(),
    }),
  })
  async transcribeAudio({ audioBase64, mimeType, filename }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.transcribeAudio({ audioBase64, mimeType, filename });
  }

  @rpcMethod({ permission: "system-only",
    description: "Synthesize speech (base64 audio) for the avatar's speak() -- uses the admin-configured ttsProvider/ttsVoice unless voiceOverride is given. Only OpenAI is wired today.",
    schema: z.object({
      text: z.string(),
      voiceOverride: z.string().optional(),
    }),
  })
  async synthesizeAvatarSpeech({ text, voiceOverride }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.synthesizeAvatarSpeech({ text, voiceOverride });
  }

  @rpcMethod({ permission: "system-only",
    description: "Generate music (a bed, loop or song) through the central AI service (activity 'music'; Google Lyria today). Returns base64 audio plus any lyrics/structure text and provenance. Paid per request.",
    schema: z.object({
      prompt: z.string().min(1).max(4000).describe("Style, mood, instruments, tempo, in words"),
      durationSeconds: z.number().min(1).max(600).optional(),
      instrumental: z.boolean().optional().describe("Default true; false lets the model sing"),
      lyrics: z.string().max(8000).optional().describe("Exact lyrics to sing; [Verse]/[Chorus] tags allowed"),
      structure: z.string().max(2000).optional().describe("Section plan, e.g. '[0:00-0:08] intro, [0:08-0:40] build'"),
      format: z.enum(["mp3", "wav"]).optional(),
      provider: z.string().max(64).optional(),
      model: z.string().max(128).optional(),
    }).strict(),
  })
  async generateMusic(params) {
    const service = await this.appServer.getService("AIAgentService");
    return service.generateMusic(params);
  }

  @rpcMethod({ permission: "system-only",
    description: "Generate a sound effect through the central AI service (activity 'sound-effects'; Google Lyria clip model today, which returns a 30 s clip to trim). Paid per request.",
    schema: z.object({
      prompt: z.string().min(1).max(2000).describe("The sound, e.g. 'soft UI whoosh, airy, short'"),
      durationSeconds: z.number().min(0.1).max(30).optional(),
      format: z.enum(["mp3", "wav"]).optional(),
      provider: z.string().max(64).optional(),
      model: z.string().max(128).optional(),
    }).strict(),
  })
  async generateSoundEffect(params) {
    const service = await this.appServer.getService("AIAgentService");
    return service.generateSoundEffect(params);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the message history for a conversation thread.",
    schema: z.object({ threadId: z.string() }),
  })
  async getHistory({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getHistory(threadId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get one page of a conversation's history, newest first by page: the latest messages, or those before `beforeSeq`. Returns { messages (oldest first), oldestSeq, hasMore }.",
    schema: z.object({ threadId: z.string(), beforeSeq: z.number().int().nonnegative().nullable().optional(), limit: z.number().int().min(1).max(200).optional() }),
  })
  async getHistoryPage({ threadId, beforeSeq = null, limit = 60 }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getHistoryPage(threadId, { beforeSeq, limit });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Clear a conversation thread's history.",
    schema: z.object({ threadId: z.string() }),
  })
  async clearHistory({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.clearHistory(threadId);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Rehydration: whether a thread has a turn genuinely still in flight or paused on an approval the client may have lost track of (switched away and back, reopened the window).",
    schema: z.object({ threadId: z.string() }),
  })
  async getActiveTurnStatus({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getActiveTurnStatus(threadId);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Get the current (admin-configured) agent settings. Readable by any user.",
    schema: z.object({}).optional(),
  })
  async getAgentSettings() {
    const service = await this.appServer.getService("AIAgentService");
    return service.getAgentConfig();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only", risk: "read", returns: "own",
    description: "Whether the next voice conversation uses the voice on this computer (state: ready, stopped, checking, waiting, slow, language, memory, sign-in or off). offered is false in a live session or when the image has no voices. Starts nothing.",
    intents: ["does my voice stay on this computer", "is the voice on this computer ready"],
    schema: z.object({}).optional(),
  })
  async getLocalVoiceState() {
    return localVoiceState(await this.appServer.getService("AIAgentService"));
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "How the Assistant addresses the person: mode name (their account name), nickname (only that nickname) or none (no name), and the nickname.",
    intents: ["what do you call me", "how do you address me", "what name do you use for me"],
    schema: z.object({}).optional(),
  })
  async getAddressAs() {
    const service = await this.appServer.getService("AIAgentService");
    return service.getAddressAs();
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    check: "AiAgentRpc.getAddressAs",
    description: "Change how the Assistant addresses the person from the next message: mode name (their account name), nickname (give nickname: only that name) or none (never a name, e.g. while recording).",
    intents: ["call me", "don't use my name", "stop calling me by my name", "use my nickname", "you can use my name again"],
    schema: z.object({ mode: z.enum(["name", "nickname", "none"]), nickname: z.string().max(40).optional() }),
  })
  async setAddressAs({ mode, nickname }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.setAddressAs({ mode, nickname });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    risk: "read",
    description: "How the desktop avatar looks and behaves now (shown, character, size, colours, pattern, voice, wanders, sounds, bubble, actsOutWork), and the choices there are, each with its id and name.",
    intents: ["which avatars are there", "what colours can the avatar have", "which voice does the avatar have", "how big is the avatar"],
    schema: z.object({}).optional(),
  })
  async getAvatarLook() {
    const service = await this.appServer.getService("AIAgentService");
    return { ...lookOf(await service.settingsStore.read()), choices: AVATAR_CHOICES };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    risk: "local-write",
    check: "AiAgentRpc.getAvatarLook",
    description: "Change how the desktop avatar looks and behaves, for good; send only what changes. shown: it is there at all. character, size, colours, pattern, voice: an id (names in getAvatarLook). wanders: walks about by itself. sounds: makes sounds. bubble: shows what it says in a speech bubble. actsOutWork: moves while the Assistant works.",
    intents: ["change the look of the avatar", "switch to a different mascot", "make the avatar bigger", "make the avatar smaller", "another avatar character", "change the avatar's colours", "change the avatar's pattern", "change the avatar's voice", "avatar wanders around by itself", "keep the avatar in one place", "mute the avatar's sounds", "show the avatar's speech bubble", "turn the avatar off for good", "turn the avatar on", "stop moving the avatar while you work"],
    example: { size: "large" },
    schema: z.object({
      shown: z.boolean().optional(),
      character: z.enum(["appmage-spark-v2", "appmage-halo"]).optional(),
      size: z.enum(["compact", "mini", "standard", "large"]).optional(),
      colours: z.enum(["royal_purple_shell", "appmage_classic", "orion_ceramic_white", "cyber_violet_neon", "final_for_default", "imperial_gold", "liquid_platinum", "rose_gold_prestige", "royal_sapphire", "cyber_emerald", "solar_phoenix", "dark_void_stealth", "sakura_blossom", "cyberpunk_2077", "oceanic_abyss"]).optional(),
      pattern: z.enum(["clean", "racing", "equator", "chevrons", "hex", "circuit", "orbital", "diamond", "starburst", "patches", "continents"]).optional(),
      voice: z.enum(["alloy", "echo", "fable", "onyx", "nova", "shimmer", "ash", "ballad", "coral", "sage", "verse"]).optional(),
      wanders: z.boolean().optional(), sounds: z.boolean().optional(), bubble: z.boolean().optional(), actsOutWork: z.boolean().optional(),
    }).strict(),
  })
  async setAvatarLook(change) {
    const service = await this.appServer.getService("AIAgentService");
    await service.saveAgentSettings(lookPatch(change));
    const now = lookOf(await service.settingsStore.read());
    if (Object.entries(change).some(([name, value]) => now[name] !== value)) return { ok: false, code: "VERIFICATION_FAILED", error: "The avatar did not change." };
    return { ok: true, verified: true, ...Object.fromEntries(Object.keys(change).map((name) => [name, now[name]])) };
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "The model background agents (agent spawn) run on: the background-work setting ({ provider, model, thinkingLevel }; null = the conversation's own model) and what it resolves to now (backendId, model, thinkingLevel, source background|parent). Nothing is started.",
    intents: ["which model does background work use", "what model do background agents run on", "background agent model"],
    schema: z.object({ threadId: z.string().optional() }).optional(),
  })
  async getBackgroundModel({ threadId } = {}) {
    const service = await this.appServer.getService("AIAgentService");
    const settings = await service.getAgentConfig().catch(() => ({}));
    const parent = threadId ? await service._storeForCurrentUser().getThread?.(threadId).catch(() => null) : null;
    const resolved = await service.backgroundModelFor({}, parent);
    return { setting: settings?.backgroundModel === undefined ? null : settings.backgroundModel, resolved };
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    check: "AiAgentRpc.getBackgroundModel",
    description: "Choose the model background agents run on (long multi-step work: themes, apps, applets, widgets, experiences, videos). provider + model (e.g. gemini, gemini-4-hydrogen) and thinkingLevel (default medium); thinkingLevel alone keeps the model and changes only the thinking; sameAsConversation true = use the conversation's own model.",
    intents: ["use a better model for background work", "run background agents on hydrogen", "change the background agent model", "use the conversation's model for background work", "let background agents think harder", "background agents use high thinking"],
    example: { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "medium" },
    schema: z.object({
      provider: z.string().min(1).max(64).optional(),
      model: z.string().min(1).max(200).optional(),
      thinkingLevel: z.enum(["default", "low", "medium", "high", "max"]).optional(),
      sameAsConversation: z.boolean().optional(),
    }).strict(),
  })
  async setBackgroundModel({ provider, model, thinkingLevel, sameAsConversation }) {
    const service = await this.appServer.getService("AIAgentService");
    let keep = null;
    // "Use high thinking for background work" changes only the thinking: the model stays
    // (2026-12-06: thinkingLevel alone was refused, and the retry also switched the model).
    if (!sameAsConversation && !provider && !model && thinkingLevel) {
      const settings = await service.getAgentConfig().catch(() => ({}));
      const current = settings?.backgroundModel === undefined ? DEFAULT_BACKGROUND_MODEL : settings.backgroundModel;
      if (!current?.provider) return { ok: false, code: "INVALID_COMMAND_INPUT", error: "Background agents use the conversation's own model, whose thinking is set with the conversation; give provider and model to choose one for background work." };
      ({ provider, model } = current);
      // Only the thinking changes: whether the model was the person's own choice stays as it was.
      keep = { ...(current.backendId ? { backendId: current.backendId } : {}), ...(current.chosen ? { chosen: true } : {}) };
    }
    if (!sameAsConversation && !(provider && model)) return { ok: false, code: "INVALID_COMMAND_INPUT", error: "Give provider and model, or sameAsConversation: true." };
    // A model named here is the person's own choice (chosen): it beats the AppMage Cloud default
    // even when it is the shipped default model (BackgroundModel.isShippedDefault).
    const value = sameAsConversation ? null : { provider, model, thinkingLevel: thinkingLevel || "medium", ...(keep || { chosen: true }) };
    const saved = await service.saveAgentSettings({ backgroundModel: value });
    const stored = saved?.backgroundModel === undefined ? null : saved.backgroundModel;
    const verified = JSON.stringify(stored) === JSON.stringify(value);
    if (!verified) return { ok: false, code: "VERIFICATION_FAILED", error: "The background model setting did not change." };
    return { ok: true, verified: true, backgroundModel: stored, resolved: await service.backgroundModelFor({}, null) };
  }

  // --- Where the Assistant reaches you, and the work it is doing -------------------

  @rpcMethod({ permission: "system-only",
    risk: "read",
    agent: false,
    description: "An Assistant window reports which conversation it shows and whether it is visible and focused (presence for the notification router: nothing is sent elsewhere while you look at that conversation).",
    schema: z.object({ threadId: z.string().max(200).nullable().optional(), visible: z.boolean(), focused: z.boolean() }).strict(),
  })
  async reportViewing({ threadId = null, visible, focused }) {
    const service = await this.appServer.getService("AIAgentService");
    const viewerId = this.socket?.id || "local";
    // The window's connection closing is the window going away (watched once per connection).
    if (this.socket?.on && service.watchViewer(viewerId)) this.socket.on("disconnect", () => service.viewerGone(viewerId));
    return service.reportViewing(viewerId, { threadId, visible, focused });
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "Where the Assistant's approvals, questions, results and messages reach you: channels per kind in order ('desktop', a desktop notification; 'device', the person's phone or browser through AppMage Link; WhatsApp and calls later; each channel's label says what the person sees; summary says it in words; whether a phone is connected is ConnectedDevicesRpc.status), how long before it tries the next channel (normal / urgent), whether urgent items break through a focus mode, and whether it stays quiet while you look at that conversation. What was asked from a phone goes to that phone first; what is open when you lock the computer or walk away goes on to the phone at once.",
    intents: ["how does the assistant notify me", "where do assistant approvals go", "where do you send me approval requests", "how will you reach me if I'm away"],
    schema: z.object({}).strict().optional(),
  })
  async getNotifySettings() {
    const service = await this.appServer.getService("AIAgentService");
    const settings = await service._notifySettings();
    const channels = [...service._notifyRouter().channels.values()].map((c) => ({ id: c.id, ...(c.label ? { label: c.label } : {}), trusted: Boolean(c.trusted), local: Boolean(c.local) }));
    // In words, so the answer comes from these settings, not from the prompt's "approval card".
    const label = (id) => channels.find((c) => c.id === id)?.label || id;
    const summary = Object.entries(settings.channels || {}).map(([kind, ids]) => `${kind}s: ${(ids || []).map(label).join(", then ") || "nowhere"}`).join(". ");
    return { settings, channels, summary };
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    check: "AiAgentRpc.getNotifySettings",
    description: "Change where the Assistant's approvals, questions, results and messages reach you. channels: { approval|question|result|message: [channel ids in order] } with ids 'desktop' and 'device' (the person's phone or browser, AppMage Link; 'send them to my phone' puts device in the list, keeping desktop unless they say otherwise; if ConnectedDevicesRpc.status shows no phone yet, say it takes effect once one is connected); escalateAfterSec: { normal, urgent } (30 s to 24 h); urgentBreaksThrough (true/false: whether urgent requests break through a focus mode); skipWhileViewing (true/false: stay quiet while you look at that conversation).",
    intents: ["send your approvals to my phone", "send approvals to my phone from now on", "notify me on my phone", "stop sending things to my phone", "don't notify me while I'm in the assistant", "notify me even while I'm looking at the conversation", "keep assistant notifications for when I unlock", "let urgent assistant requests through focus mode", "don't let urgent approval requests break through focus mode", "escalate assistant approvals sooner", "wait longer before trying my next channel"],
    example: { escalateAfterSec: { urgent: 60 } },
    schema: z.object({
      channels: z.object({
        approval: z.array(z.string().max(32)).max(8).optional(), question: z.array(z.string().max(32)).max(8).optional(),
        result: z.array(z.string().max(32)).max(8).optional(), message: z.array(z.string().max(32)).max(8).optional(),
      }).strict().optional(),
      escalateAfterSec: z.object({ normal: z.number().int().min(30).max(86400).optional(), urgent: z.number().int().min(30).max(86400).optional() }).strict().optional(),
      urgentBreaksThrough: z.boolean().optional(),
      skipWhileViewing: z.boolean().optional(),
      holdWhileLocked: z.boolean().optional(),
    }).strict(),
  })
  async setNotifySettings(change) {
    const service = await this.appServer.getService("AIAgentService");
    const known = new Set(service._notifyRouter().channels.keys());
    // The person's words for the device channel ("my phone") name it too.
    if (change.channels) {
      change = { ...change, channels: Object.fromEntries(Object.entries(change.channels).map(([kind, list]) => [kind,
        [...new Set(list.map((id) => (DEVICE_CHANNEL_WORDS.has(String(id).toLowerCase()) ? "device" : id)))]])) };
    }
    for (const [kind, list] of Object.entries(change.channels || {})) {
      const unknown = list.filter((id) => !known.has(id));
      if (unknown.length) return { ok: false, code: "INVALID_COMMAND_INPUT", error: `No channel ${unknown.join(", ")} for ${kind}. Channels: ${[...known].join(", ")}.` };
    }
    const saved = await service.saveAgentSettings({ notify: change });
    const stored = saved?.notify || {};
    const verified = Object.entries(change).every(([key, value]) => (value && typeof value === "object"
      ? Object.entries(value).every(([k, v]) => JSON.stringify(stored[key]?.[k]) === JSON.stringify(v))
      : stored[key] === value));
    if (!verified) return { ok: false, code: "VERIFICATION_FAILED", error: "The notification settings did not change." };
    return { ok: true, verified: true, settings: stored };
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    risk: "read",
    description: "The Assistant's work in progress and paused: conversation turns holding a job grant, background agents (running, waiting on approval, stopped -- with why), workflow runs, and what it is waiting for you to see or answer. Work keeps running when its window closes and resumes after a restart or the next login.",
    intents: ["what is the assistant working on", "show paused assistant jobs", "what background agents are running"],
    schema: z.object({}).strict().optional(),
  })
  async listJobs() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listJobs();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], destinations: { settings: "fetch" }, permission: "system-only", pageOnly: ({ settings }) => loosensTheRules(settings),
    description: "Save AI settings (supports user and device scope).",
    schema: z.object({
      settings: z.record(z.any()),
      scope: z.enum(["user", "device"]).optional(),
    }),
  })
  async saveAgentSettings({ settings, scope }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.saveAgentSettings(settings, { scope });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only", asksPerson: { own: true, says: ask.ownReview }, risk: "privileged", evidence: "result",
    description: "Who checks the Assistant's own requests in auto mode (reviewer: a model from listModelChoices, or null for the conversation's own model), and whether every administrator command asks for the password (askPasswordEveryTime). The person agrees each time.",
    intents: ["change the auto mode reviewer", "ask for my password every time", "stop asking for my password every time"],
    schema: z.object({
      reviewer: z.object({ provider: z.string().min(1).max(80), model: z.string().min(1).max(200), backendId: z.string().max(200).optional() }).strict().nullable().optional(),
      askPasswordEveryTime: z.boolean().optional(),
    }).strict().refine((input) => input.reviewer !== undefined || input.askPasswordEveryTime !== undefined, { message: "Say reviewer or askPasswordEveryTime." }),
  })
  async setOwnReview({ reviewer, askPasswordEveryTime }) {
    const service = await this.appServer.getService("AIAgentService");
    const saved = await service.saveAgentSettings({
      ...(reviewer === undefined ? {} : { autoReviewer: reviewer }),
      ...(askPasswordEveryTime === undefined ? {} : { privileged: { askEveryTime: askPasswordEveryTime } }),
    });
    return { reviewer: saved?.autoReviewer ?? null, askPasswordEveryTime: saved?.privileged?.askEveryTime === true };
  }

  @rpcMethod({ permission: "system-only",
    description: "Dismiss the low-end/quality-tier local model warning for a given activity (\"don't show again\"). Persisted per-activity in AI settings.",
    schema: z.object({
      activity: z.string(),
    }),
  })
  async dismissQualityWarning({ activity }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.dismissQualityWarning(activity);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List AI providers supported by the inference layer.",
    schema: z.object({}).optional(),
  })
  async listSupportedProviders() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listSupportedProviders();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "The model catalogue (models.config.js): providers and their known models, for the Settings panel's Model picker.",
    schema: z.object({}).optional(),
  })
  async listModels() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listModels();
  }

  @rpcMethod({ permission: "system-only",
    description: "Verify a provider API key by test-calling the provider, then store it via KeyringService (Admin only).",
    schema: z.object({
      provider: z.string(),
      apiKey: z.string(),
      model: z.string().optional(),
    }),
  })
  async saveProviderKey({ provider, apiKey, model }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.saveProviderKey({ provider, apiKey, model });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Check whether an API key is already configured for a provider (never returns the secret).",
    schema: z.object({ provider: z.string() }),
  })
  async getProviderKeyStatus({ provider }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getProviderKeyStatus(provider);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Get which providers actually implement TTS (synthesizeSpeech)/STT (transcribeAudio) today vs. selectable-but-not-yet-wired, for the Settings voice picker.",
    schema: z.object({}).optional(),
  })
  async getVoiceCapabilities() {
    const service = await this.appServer.getService("AIAgentService");
    return service.getVoiceCapabilities();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Read-only status of the agent's tool-calling loop: whether it is active in the live chat flow, and the permanent hard-exclusion patterns it enforces (not editable here).",
    schema: z.object({}).optional(),
  })
  async getToolStatus() {
    const service = await this.appServer.getService("AIAgentService");
    return service.getToolStatus();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the global default permission policy (shell/fileWrite/fileDelete/osCfg/avatarControl -> 'approval'|'auto'). Readable by any user; only an admin may change it.",
    schema: z.object({}).optional(),
  })
  async getGlobalPermissionPolicy() {
    const service = await this.appServer.getService("AIAgentService");
    return service.getGlobalPermissionPolicy();
  }

  @rpcMethod({ risk: "privileged", permission: "system-only", pageOnly: ({ policy }) => Object.values(policy || {}).includes("auto"),
    sensitive: true,
    description: "Save the global default permission policy (Admin only). Any category omitted from `policy` keeps its current value.",
    schema: z.object({
      policy: z.object({
        shell: z.enum(["approval", "auto"]).optional(),
        fileWrite: z.enum(["approval", "auto"]).optional(),
        fileDelete: z.enum(["approval", "auto"]).optional(),
        osCfg: z.enum(["approval", "auto"]).optional(),
        avatarControl: z.enum(["approval", "auto"]).optional(),
      }),
    }),
  })
  async saveGlobalPermissionPolicy({ policy }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.saveGlobalPermissionPolicy(policy);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the resolved permission policy for one of the current user's own conversation threads: { global, overrides, effective }.",
    schema: z.object({ threadId: z.string() }),
  })
  async getThreadPermissionPolicy({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.getThreadPermissionPolicy(threadId);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "List the current user's Assistant permission profiles (built-ins first) and which one new threads use: { defaultId, profiles }.",
    schema: z.object({}).optional(),
  })
  async listPermissionProfiles() {
    return (await this.appServer.getService("AIAgentService")).listPermissionProfiles();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only", pageOnly: true,
    asksPerson: { own: true, says: ask.saveProfile }, paths: { "profile.rules[].folder": "none" }, // stored with the rule, not opened
    sensitive: true,
    description: "Create or replace one of the user's own permission profiles: ordered allow/ask/deny glob rules (command, fileRead, fileWrite, rpc, url, app, secret), riskDefaults per risk class, per-category fallback, the shell sandbox (rule scope sandboxed/unsandboxed; sandbox.network none/allowlist/all and extra hosts) and approvalTimeouts (seconds an optional request waits in auto mode per risk class; 0 never expires). Built-ins cannot be changed; duplicate them.",
    intents: ["make a permission profile for you"],
    schema: z.object({ profile: z.object({ id: z.string().min(1).max(64), name: z.string().min(1).max(80), description: z.string().max(300).optional(),
      rules: z.array(z.object({ kind: z.enum(["command", "fileRead", "fileWrite", "rpc", "url", "app", "secret"]), pattern: z.string().min(1).max(500), action: z.enum(["allow", "ask", "deny"]), note: z.string().max(200).optional(), match: z.array(z.string()).max(20).optional(), not_match: z.array(z.string()).max(20).optional(), scope: z.enum(["sandboxed", "unsandboxed", "privileged"]).optional(), exact: z.boolean().optional(), folder: z.string().max(4096).optional() })).max(500).optional(),
      riskDefaults: z.record(z.string(), z.enum(["allow", "ask", "deny"])).optional(), fallback: z.record(z.string(), z.enum(["allow", "ask", "deny"])).optional(),
      sandbox: z.object({ network: z.enum(["none", "allowlist", "all"]).optional(), hosts: z.array(z.string().max(253)).max(200).optional() }).optional(),
      approvalTimeouts: z.record(z.string(), z.number().int().min(0).max(86400)).optional(),
      useSavedPasswords: z.boolean().optional(),
      memory: z.object({ crossConversation: z.enum(["inherit", "on", "off"]) }).optional(),
      web: z.object({ enabled: z.boolean() }).optional() }) }),
  })
  async savePermissionProfile({ profile }) {
    return (await this.appServer.getService("AIAgentService")).savePermissionProfile(profile);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    asksPerson: { own: true, says: ask.copyProfile },
    sensitive: true,
    description: "Copy a permission profile (built-in or own) under a new id and name, to edit it.",
    intents: ["copy a permission profile"],
    schema: z.object({ id: z.string().min(1), newId: z.string().max(64).optional(), name: z.string().max(80).optional() }),
  })
  async duplicatePermissionProfile({ id, newId, name }) {
    return (await this.appServer.getService("AIAgentService")).duplicatePermissionProfile(id, { newId, name });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only", pageOnly: true,
    asksPerson: { own: true, says: ask.deleteProfile },
    sensitive: true,
    description: "Delete one of the user's own permission profiles; threads keep their copies.",
    intents: ["delete a permission profile"],
    schema: z.object({ id: z.string().min(1) }),
  })
  async deletePermissionProfile({ id }) {
    return (await this.appServer.getService("AIAgentService")).deletePermissionProfile(id);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only", pageOnly: true,
    asksPerson: { own: true, says: ask.defaultProfile },
    sensitive: true,
    risk: "local-write",
    description: "Choose the permission profile new Assistant threads start with.",
    intents: ["which permission profile new conversations start with"],
    schema: z.object({ id: z.string().min(1) }),
  })
  async setDefaultPermissionProfile({ id }) {
    return (await this.appServer.getService("AIAgentService")).setDefaultPermissionProfile(id);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "A thread's permission state: its profile copy, run mode (assisted, auto, locked), the auto-mode reviewer, whether auto mode fell back to asking, and whether its source profile has changed since (updateAvailable).",
    schema: z.object({ threadId: z.string() }),
  })
  async getThreadPermissionState({ threadId }) {
    return (await this.appServer.getService("AIAgentService")).getThreadPermissionState(threadId);
  }

  @rpcMethod({ permission: "system-only", pageOnly: true,
    asksPerson: { own: true, says: ask.conversationProfile },
    sensitive: true, risk: "local-write", check: "AiAgentRpc.getThreadPermissionState",
    intents: ["use another permission profile in this conversation"],
    example: { threadId: "this", profileId: "default" },
    description: "Give a conversation (threadId \"this\" for this one) a fresh copy of a permission profile (also applies 'profile changed — update?').",
    schema: z.object({ threadId: z.string(), profileId: z.string().min(1) }),
  })
  async setThreadPermissionProfile({ threadId, profileId }) {
    return (await this.appServer.getService("AIAgentService")).setThreadPermissionProfile(threadId, profileId);
  }

  @rpcMethod({ permission: "system-only", pageOnly: ({ mode }) => mode !== "locked",
    asksPerson: { own: true, says: ask.conversationMode },
    sensitive: true, risk: "local-write", check: "AiAgentRpc.getThreadPermissionState",
    intents: ["switch this conversation to auto mode", "ask me first in this conversation", "lock this conversation"],
    example: { threadId: "this", mode: "assisted" },
    description: "Set the run mode of a conversation (threadId \"this\" for this one): assisted (unmatched actions ask), auto (a reviewer model decides unmatched actions; risky ones still ask) or locked (unmatched actions are refused).",
    schema: z.object({ threadId: z.string(), mode: z.enum(["assisted", "auto", "locked"]) }),
  })
  async setThreadRunMode({ threadId, mode }) {
    return (await this.appServer.getService("AIAgentService")).setThreadRunMode(threadId, mode);
  }

  @rpcMethod({ permission: "system-only", pageOnly: ({ value }) => value !== "approval",
    sensitive: true,
    description: "Override one permission category for one of the current user's own threads (never affects the global default or any other user's threads). Pass value: null to clear the override and revert to inheriting the global default.",
    schema: z.object({
      threadId: z.string(),
      category: z.enum(["shell", "fileWrite", "fileDelete", "osCfg", "avatarControl"]),
      value: z.enum(["approval", "auto"]).nullable(),
    }),
  })
  async saveThreadPermissionOverride({ threadId, category, value }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.saveThreadPermissionOverride(threadId, category, value);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List available skills (general_task plus any file-based ones) for the chat UI's 'run a skill' picker.",
    schema: z.object({}).optional(),
  })
  async listSkills() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listSkills();
  }

  @rpcMethod({ permission: "system-only",
    description: "Run a skill's instruction on a thread. background: true returns immediately with { jobId, status: 'running' } and the result arrives later as a persisted message + desktop notification (listen for the 'agent:skill-completed' broadcast for a live update); background: false (default) blocks until the skill finishes or itself pauses on an in-chat approval, same as chat().",
    schema: z.object({
      threadId: z.string(),
      skillId: z.string(),
      instruction: z.string(),
      background: z.boolean().optional(),
    }),
  })
  async runSkill({ threadId, skillId, instruction, background }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.runSkill(threadId, skillId, instruction, Boolean(background));
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "List the current user's own conversation threads (newest-updated first), for a thread list/switcher UI.",
    schema: z.object({}).optional(),
  })
  async listThreads() {
    const service = await this.appServer.getService("AIAgentService");
    return service.listThreads();
  }

  @rpcMethod({ permission: "system-only",
    risk: "read",
    description: "One page of the current user's conversation threads (pinned first, then newest), with the total -- for a long thread list drawn a page at a time.",
    agent: false,
    schema: z.object({
      limit: z.number().int().min(1).max(1000).optional(),
      offset: z.number().int().min(0).optional(),
      filter: z.enum(["any", "all", "pinned", "unread", "starred", "archived"]).optional(),
      query: z.string().max(200).optional(),
      include: z.array(z.string().max(200)).max(20).optional(),
    }).optional(),
  })
  async listThreadPage(params = {}) {
    const service = await this.appServer.getService("AIAgentService");
    return service.listThreadPage(params || {});
  }

  @rpcMethod({ permission: "system-only",
    description: "Set/change a thread's display title.",
    schema: z.object({ threadId: z.string(), title: z.string() }),
  })
  async renameThread({ threadId, title }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.renameThread(threadId, title);
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "Permanently delete a conversation thread (history, compaction archive, and any per-thread permission overrides).",
    schema: z.object({ threadId: z.string() }),
  })
  async deleteThread({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.deleteThread(threadId);
  }

  @rpcMethod({ permission: "system-only",
    description: "Pin/star/archive a thread, or mark it \"don't remember\" (noMemory: not used in other conversations), or clear that flag.",
    schema: z.object({
      threadId: z.string(),
      flag: z.enum(["pinned", "starred", "archived", "noMemory"]),
      value: z.boolean(),
    }),
  })
  async setThreadFlag({ threadId, flag, value }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.setThreadFlag(threadId, flag, value);
  }

  @rpcMethod({ permission: "system-only",
    description: "Mark a thread as read (clears its unread badge) -- call when the user actually views it.",
    schema: z.object({ threadId: z.string() }),
  })
  async markThreadRead({ threadId }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.markThreadRead(threadId);
  }

  @rpcMethod({ private: "calls", risk: "read", permission: "system-only",
    description: "Full-message-content search across the current user's own threads (not just titles), for the sidebar's search overlay.",
    schema: z.object({ query: z.string() }),
  })
  async searchThreadMessages({ query }) {
    const service = await this.appServer.getService("AIAgentService");
    return service.searchThreadMessages(query);
  }

  @rpcMethod({ ownerApps: ["org.appmage.Agent", "org.appmage.Settings"], permission: "system-only",
    risk: "local-write",
    description: "Broadcast an avatar control action (gesture, emotion, speak, show, hide, goAway, moveTo) to active desktop sessions. moveTo glides the avatar's centre to x,y given as fractions of the desktop (0..1) over durationMs, and holds the spot for holdMs (wandering paused). gesture point points at the screen's side (left|right), else at the target x (fraction of the desktop) from where the avatar stands, else toward the middle of the screen; point_left and point_right name the side directly.",
    schema: z.object({
      action: z.enum(["speak", "gesture", "emotion", "expression", "show", "hide", "goAway", "moveTo"]),
      x: z.number().min(0).max(1).optional().describe("moveTo: where the centre goes; gesture point: the target's x (fractions of the desktop)"),
      y: z.number().min(0).max(1).optional(),
      side: z.enum(["left", "right"]).optional().describe("gesture point: the side of the screen to point to"),
      durationMs: z.number().int().min(100).max(20000).optional(),
      holdMs: z.number().int().min(0).max(600000).optional(),
      text: z.string().optional(),
      voice: z.string().optional(),
      gesture: z.string().optional(),
      emotion: z.string().optional(),
      name: z.string().optional(),
      value: z.number().optional(),
      wait: z.boolean().optional().describe("Return when the desktop avatar has finished the action (speech played, move done), not when it was sent"),
      timeoutMs: z.number().int().min(500).max(120000).optional().describe("Longest wait with wait: true (default 30000)"),
    }),
  })
  async controlAvatar(params) {
    const payload = {
      action: params.action,
      text: params.text,
      voice: params.voice,
      gesture: params.gesture || params.name,
      emotion: params.emotion || params.name,
      expression: params.name,
      value: params.value,
      ...(params.action === "moveTo" ? { x: params.x, y: params.y, durationMs: params.durationMs, holdMs: params.holdMs } : {}),
      ...(params.action === "gesture" && (params.side || params.x !== undefined) ? { ...(params.side ? { side: params.side } : {}), ...(params.x !== undefined ? { x: params.x, y: params.y } : {}) } : {}),
    };
    if (params.action === "moveTo" && (params.x === undefined || params.y === undefined)) throw new Error("moveTo needs x and y (fractions of the desktop, 0..1)");
    if (!this.appServer?.io) return { ok: true };
    if (!params.wait) {
      this.appServer.io.emit("agent:avatar-control", payload);
      return { ok: true };
    }
    // Awaited: the avatar layer reports back through avatarActionDone with the same request id.
    const requestId = randomUUID();
    const started = Date.now();
    let timer;
    const done = new Promise(resolve => {
      AVATAR_WAITERS.set(requestId, resolve);
      timer = setTimeout(() => resolve({ timedOut: true }), params.timeoutMs ?? 30000);
    });
    this.appServer.io.emit("agent:avatar-control", { ...payload, requestId });
    const result = await done;
    clearTimeout(timer);
    AVATAR_WAITERS.delete(requestId);
    return { ok: true, done: !result.timedOut, ms: Date.now() - started, ...(result.error ? { error: result.error } : {}) };
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Called by the desktop avatar when an awaited controlAvatar action has finished.",
    schema: z.object({ requestId: z.string().min(1).max(100), error: z.string().max(500).optional() }),
  })
  async avatarActionDone({ requestId, error }) {
    const resolve = AVATAR_WAITERS.get(requestId);
    if (resolve) resolve({ error });
    return { ok: Boolean(resolve) };
  }
}
