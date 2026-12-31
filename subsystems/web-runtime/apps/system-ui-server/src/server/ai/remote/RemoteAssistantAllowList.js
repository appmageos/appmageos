// What a device may do with the Assistant over its channel (design §7.1): the Assistant
// window's own methods and events, nothing else. Each method keeps AiAgentRpc's name and
// parameter shape and calls the same AIAgentService function the RPC calls, so a phone talks to
// the same Assistant and the same threads. Anything not listed here is refused.
import { z } from "../../../../../user-session-server/src/runtime-kit/index.js";

const threadId = z.string().min(1).max(200);

// Approvals: the approval envelope signed by the device's presence key; the bridge checks it.
const approval = z.object({ v: z.literal(1), kind: z.literal("appmage-device-approval"), payload: z.string().min(2).max(8192), signature: z.string().min(1).max(200) });

// What is written and not sent stays on this computer: a device learns only that there is a draft.
const withoutDraftWords = (threads) => (threads || []).map((thread) => (thread?.draft ? { ...thread, draft: true } : thread));

export const REMOTE_METHODS = Object.freeze({
  "AiAgentRpc.listThreads": {
    schema: z.object({}).optional(),
    run: async (svc) => withoutDraftWords(await svc.listThreads()),
  },
  "AiAgentRpc.listThreadPage": {
    schema: z.object({
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
      filter: z.enum(["any", "all", "pinned", "unread", "starred", "archived"]).optional(),
      query: z.string().max(200).optional(),
    }).optional(),
    run: async (svc, p) => {
      const page = await svc.listThreadPage(p || {});
      return { ...page, threads: withoutDraftWords(page?.threads) };
    },
  },
  "AiAgentRpc.getHistoryPage": {
    schema: z.object({ threadId, beforeSeq: z.number().int().nonnegative().nullable().optional(), limit: z.number().int().min(1).max(200).optional() }),
    run: (svc, { threadId: t, beforeSeq = null, limit = 60 }) => svc.getHistoryPage(t, { beforeSeq, limit }),
  },
  "AiAgentRpc.getActiveTurnStatus": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.getActiveTurnStatus(t),
  },
  "AiAgentRpc.listApprovalRequests": {
    schema: z.object({ threadId: threadId.optional(), status: z.enum(["pending", "approved", "denied", "expired", "interrupted"]).optional() }).optional(),
    run: (svc, p = {}) => svc.listApprovalRequests({ threadId: p?.threadId, status: p?.status }),
  },
  // converse; steer joins a running turn at its next step, as in the Assistant window.
  "AiAgentRpc.chat": {
    schema: z.object({ threadId, message: z.string().min(1).max(20000), steer: z.boolean().optional() }),
    run: async (svc, { threadId: t, message, steer }, { origin } = {}) => {
      await svc.startAgain(t);
      return svc.converse(t, message, { ...(steer ? { steer: true } : {}), origin });
    },
    long: true,
  },
  "AiAgentRpc.stopTurn": {
    schema: z.object({ threadId, all: z.boolean().optional() }),
    run: (svc, { threadId: t, all }) => (all ? svc.stopAll(t) : svc.stopTurn(t)),
  },
  "AiAgentRpc.interruptTool": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.interruptTool(t),
  },
  // ---- the Assistant window's thread menu, search and header (MageLink Chat
  // mirrors the Assistant app). Same AIAgentService calls as AiAgentRpc.
  "AiAgentRpc.renameThread": {
    schema: z.object({ threadId, title: z.string().min(1).max(200) }),
    run: (svc, { threadId: t, title }) => svc.renameThread(t, title),
  },
  "AiAgentRpc.deleteThread": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.deleteThread(t),
  },
  "AiAgentRpc.setThreadFlag": {
    schema: z.object({ threadId, flag: z.enum(["pinned", "starred", "archived", "noMemory"]), value: z.boolean() }),
    run: (svc, { threadId: t, flag, value }) => svc.setThreadFlag(t, flag, value),
  },
  "AiAgentRpc.markThreadRead": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.markThreadRead(t),
  },
  // What the device shows, so that nothing is sent to it, or to the computer's screen, about a conversation the person
  // looks at there. It counts for the channel it came over and that channel's device, whatever the request says.
  "AiAgentRpc.reportViewing": {
    schema: z.object({ threadId: threadId.nullable().optional(), visible: z.boolean(), focused: z.boolean() }).strict(),
    run: (svc, { threadId: t = null, visible, focused }, { origin, deviceId }) => svc.reportViewing(`device:${origin}`, { threadId: t, visible, focused, deviceId }),
    viewing: true,
  },
  "AiAgentRpc.searchThreadMessages": {
    schema: z.object({ query: z.string().min(1).max(200) }),
    run: (svc, { query }) => svc.searchThreadMessages(query),
  },
  "AiAgentRpc.getThreadModelOptions": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.getThreadModelOptions(t),
  },
  "AiAgentRpc.setThreadModel": {
    schema: z.object({
      threadId,
      backendId: z.string().max(200).nullable().optional(),
      model: z.string().max(200).nullable().optional(),
      thinkingLevel: z.enum(["default", "low", "medium", "high", "max"]).optional(),
      useDefault: z.boolean().optional(),
    }),
    run: (svc, { threadId: t, backendId, model, thinkingLevel, useDefault }) => svc.setThreadModel(t, { backendId, model, thinkingLevel, useDefault }),
  },
  "AiAgentRpc.getContextUsage": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.getContextUsage(t),
  },
  "AiAgentRpc.compactThread": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.compactThread(t),
    long: true,
  },
  // Permissions: reading is open; choosing a profile or the "auto" run mode widens what the
  // Assistant may do unasked, so only a device whose portal ticket verified may (verified: true).
  "AiAgentRpc.getThreadPermissionState": {
    schema: z.object({ threadId }),
    run: (svc, { threadId: t }) => svc.getThreadPermissionState(t),
  },
  "AiAgentRpc.listPermissionProfiles": {
    schema: z.object({}).optional(),
    run: (svc) => svc.listPermissionProfiles(),
  },
  "AiAgentRpc.setThreadRunMode": {
    schema: z.object({ threadId, mode: z.enum(["assisted", "auto", "locked"]) }),
    run: (svc, { threadId: t, mode }) => svc.setThreadRunMode(t, mode),
    verified: (p) => p.mode === "auto",
  },
  "AiAgentRpc.setThreadPermissionProfile": {
    schema: z.object({ threadId, profileId: z.string().min(1).max(100) }),
    run: (svc, { threadId: t, profileId }) => svc.setThreadPermissionProfile(t, profileId),
    verified: () => true,
  },
  "AiAgentRpc.listSubAgents": {
    schema: z.object({ threadId: threadId.optional(), includeClosed: z.boolean().optional() }).optional(),
    run: (svc, p = {}) => svc.listSubAgents({ threadId: p?.threadId || null, includeClosed: p?.includeClosed !== false }),
  },
  "AiAgentRpc.controlSubAgent": {
    schema: z.object({ agentId: z.string().min(1).max(200), action: z.enum(["stop", "resume", "close", "message"]), text: z.string().max(20000).optional() }),
    run: (svc, { agentId, action, text }) => svc.controlSubAgent({ agentId, action, text: text || "" }),
  },
  // What the device needs to draw its controls; never the settings themselves (keys, accounts).
  "AiAgentRpc.getAgentCapabilities": {
    schema: z.object({}).optional(),
    run: async (svc) => {
      const c = await svc.getAgentConfig();
      return {
        assistantAvailable: c.assistantAvailable === true,
        chatAvailable: c.chatAvailable === true,
        voiceMode: { available: c.voiceMode?.available === true, missing: Array.isArray(c.voiceMode?.missing) ? c.voiceMode.missing.map(String) : [] },
        sttAvailable: c.sttAvailable === true,
        remoteVoice: c.voiceMode?.available === true,
        attachments: true,
      };
    },
  },
  "AiAgentRpc.transcribeAudio": {
    schema: z.object({ audioBase64: z.string().min(1).max(8 * 1024 * 1024), mimeType: z.string().max(100).optional(), filename: z.string().max(200).optional() }),
    run: (svc, { audioBase64, mimeType, filename }) => svc.transcribeAudio({ audioBase64, mimeType, filename }),
    long: true,
  },
  // A file from the device, in pieces, into ~/Assistant/Uploads; the last piece returns its path,
  // which the message names as [File: <path>] like an attachment in the Assistant window.
  "AiAgentRpc.uploadAttachment": {
    schema: z.object({
      uploadId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
      name: z.string().min(1).max(200),
      index: z.number().int().min(0).max(4096),
      total: z.number().int().min(1).max(4096),
      size: z.number().int().min(0).max(25 * 1024 * 1024),
      dataBase64: z.string().max(700 * 1024),
    }),
    upload: true,
  },
  // Voice mode: the machine's own voice pipeline (SocketVoiceSession). Audio goes both ways as
  // {t:"audio"} / {t:"voice"} records on the same encrypted channel (see RemoteVoice.js).
  "RemoteVoice.start": {
    schema: z.object({ threadId: threadId.optional() }).optional(),
    voice: "start",
  },
  "RemoteVoice.stop": { schema: z.object({}).optional(), voice: "stop" },
  "RemoteVoice.interrupt": { schema: z.object({}).optional(), voice: "interrupt" },
  "RemoteVoice.mute": { schema: z.object({ muted: z.boolean() }), voice: "mute" },
  // Both approval answers go through the approval router as channel "device" (first answer wins).
  "AiAgentRpc.answerApproval": {
    schema: z.object({ approvalId: z.string().min(1).max(128), approval }),
    approval: true,
  },
  "AiAgentRpc.resumeToolApproval": {
    schema: z.object({ threadId: threadId.optional(), approvalId: z.string().min(1).max(128), approval }),
    approval: true,
  },
});

// The Assistant window's events (AIAgentService / ApprovalChannels emit them on the session io).
export const REMOTE_EVENTS = Object.freeze([
  "agent:stream-delta",
  "agent:tool-activity",
  "agent:model-status",
  "agent:turn-outcome",
  "agent:steer-accepted",
  "agent:steer-delivered",
  "agent:approval-request",
  "agent:approval-resolved",
  "agent:approval-withdrawn",
  "agent:context-changed",
  "agent:thread-model-changed",
  "agent:thread-deleted",
  "agent:quality-warning",
  "agent:permission-changed",
  "agent:subagent-update",
  "assistant:action",
  "agentResponse",
]);

export const MAX_PENDING_CALLS = 16;
