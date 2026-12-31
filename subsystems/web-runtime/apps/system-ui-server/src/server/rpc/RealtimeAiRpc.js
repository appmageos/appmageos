// server/rpc/RealtimeAiRpc.js
// 100% AppBuilder Framework RealtimeAiRpc.
// Manages starting and stopping native full duplex WebSocket voice sessions.

import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";
import { SocketVoiceSession } from "../core/voice/SocketVoiceSession.js";
import { resolveRealtimeVoiceAgentConfig } from "../ai/resolveRealtimeVoiceAgentConfig.js";
import { sessionLocked } from "../desktop/SessionLock.js";
import { holdAssistantEscape, openAssistantVoice, relayVoicePill } from "../desktop/AssistantVoiceSurface.js";

/** Where the panel orb is (overlay coordinates): AssistantIsland's anchor. */
const PILL_ANCHOR = z.object({ x: z.number(), width: z.number(), edge: z.enum(["top", "bottom"]), thickness: z.number(), visible: z.boolean().optional(), at: z.number().optional() });

export default class RealtimeAiRpc extends BaseRpc {
  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Open the Assistant's voice overlay above every window: the compact voice panel with voice on (view panel), or only the small orb (view orb). It always uses the Voice conversation. action toggle closes it when it is open; close ends voice and hides it. The avatar's double-click, the wake word and the voice shortcut use it.",
    intents: ["talk to the assistant", "start voice mode", "open the voice panel", "show the assistant orb", "close the voice panel"],
    schema: z.object({
      source: z.enum(["avatar", "wake-word", "shortcut", "assistant", "launcher", "agent", "panel", "escape"]).optional(),
      view: z.enum(["panel", "orb"]).optional(),
      action: z.enum(["open", "toggle", "close", "cancel"]).optional(),
      requestId: z.string().max(80).optional(),
      anchor: PILL_ANCHOR.optional(),
      // The shell window that was pressed (ShellSurface.js): the pill opens on its monitor.
      surface: z.string().regex(/^[A-Za-z0-9_.:@-]{1,96}$/u).optional(),
    }).optional(),
  })
  async openVoiceCard({ source = "avatar", view = "panel", action = "open", requestId, anchor, surface } = {}) {
    return openAssistantVoice(this.appServer, { action, view, source, requestId, anchor, surface });
  }

  @rpcMethod({ destinations: { value: "none" }, permission: "system-only", agent: false, risk: "local-write",
    description: "Relays the voice pill's state (from the Assistant overlay) or the panel orb's place (from the panel) to every page of the session, so the orb and the pill agree without depending on page storage.",
    schema: z.object({ kind: z.enum(["state", "anchor"]), value: z.record(z.string(), z.any()) }),
  })
  async relayVoicePill({ kind, value }) {
    return relayVoicePill(this.appServer, { kind, value });
  }

  @rpcMethod({ paths: { source: "none" }, permission: "system-only",
    description: "Starts a native WebSocket full-duplex voice session matching AppBuilder framework.",
    schema: z.object({
      agentName: z.string().nullable().optional(),
      threadId: z.string().nullable().optional(),
      transport: z.enum(["pipewire", "webaudio"]).optional(),
      activationId: z.string().nullable().optional(),
      source: z.string().nullable().optional(),
    }).optional(),
  })
  async startVoiceSession({ agentName, threadId, transport = "pipewire", activationId, source } = {}, context = {}) {
    const service = await this.appServer.getService("AIAgentService");
    const settings = service?.settingsStore ? await service.settingsStore.read() : {};
    const agentConfig = await resolveRealtimeVoiceAgentConfig(service, settings, agentName);

    if (settings.localSpeechEnabled === true && transport === "pipewire") {
      agentConfig.localSpeechEnabled = true;
      agentConfig.localSpeechVoice = settings.localSpeechVoice;
    }
    const requestContext = this.appServer.getContextManager?.()?.getStore?.() || null;
    const sessionContext = {
      ...context,
      threadId: threadId || "avatar-live",
      activationId: activationId || context?.activationId || null,
      source: source || context?.source || null,
      requestContext,
    };
    const socket = this.socket;

    if (!socket) {
      throw new Error("No socket connection available for RealtimeAiRpc.startVoiceSession.");
    }

    if (transport === "webaudio" && socket.voiceSession) {
      await socket.voiceSession.stop();
      socket.voiceSession = null;
    }

    let voiceSession;
    if (transport === "pipewire") {
      const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
      const result = await nativeVoice.start(socket, agentConfig, sessionContext);
      if (result && result.success === false) {
        return { success: false, reason: result.reason || "AUDIO_FOCUS_BUSY" };
      }
      return { success: true, message: "Voice session started.", voiceSessionId: result?.voiceSessionId || null };
    }

    // Its microphone is this computer's too (a page's): the same rule as above.
    const focus = await this.appServer.getService("AudioFocusService");
    if (await sessionLocked(this.appServer) !== false || focus?.isSessionLocked?.()) return { success: false, reason: "SESSION_LOCKED" };
    voiceSession = new SocketVoiceSession(this.appServer, socket, agentConfig, sessionContext);
    const windows = await this.appServer.getService("DesktopWindowService");
    const offLock = windows.onSessionLock((locked) => { if (locked !== false) void voiceSession.stop(); });
    socket.voiceSession = voiceSession;

    if (transport === "webaudio" && !socket.hasVoiceListener) {
      socket.on("audio_in", (chunk) => {
        if (socket.voiceSession) {
          socket.voiceSession.receiveAudio(chunk);
        }
      });

      socket.on("disconnect", () => {
        if (socket.voiceSession) {
          socket.voiceSession.stop();
          socket.voiceSession = null;
        }
      });

      socket.hasVoiceListener = true;
    }

    voiceSession.on("finished", () => {
      offLock();
      if (socket.voiceSession === voiceSession) socket.voiceSession = null;
    });

    await voiceSession.start();
    return { success: true, message: "Voice session started." };
  }

  @rpcMethod({ permission: "system-only",
    description: "Stops the active voice session. With voiceSessionId, stops it only if that session is still the one running.",
    schema: z.object({ voiceSessionId: z.string().optional() }).optional(),
  })
  async stopVoiceSession(params = {}, context = {}) {
    const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
    if (nativeVoice.isOtherSession(params?.voiceSessionId)) return { success: true, stopped: false, reason: "NOT_CURRENT_SESSION" };
    await nativeVoice.stop();
    if (this.socket?.voiceSession) {
      await this.socket.voiceSession.stop();
      this.socket.voiceSession = null;
    }
    return { success: true };
  }

  @rpcMethod({ permission: "system-only",
    description: "Mute or unmute native voice capture without changing the OS input device.",
    schema: z.object({ muted: z.boolean(), voiceSessionId: z.string().optional() }),
  })
  async setVoiceMuted({ muted, voiceSessionId }) {
    const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
    if (nativeVoice.isOtherSession(voiceSessionId)) return { muted: Boolean(muted), inactive: true, reason: "NOT_CURRENT_SESSION" };
    if (nativeVoice.session) return nativeVoice.setMuted(muted);
    if (!this.socket?.voiceSession?.setMuted) return { muted: Boolean(muted), inactive: true };
    return this.socket.voiceSession.setMuted(muted);
  }

  @rpcMethod({ permission: "system-only",
    description: "Interrupt the active native voice response while keeping the session listening.",
    schema: z.object({ voiceSessionId: z.string().optional() }).optional(),
  })
  async interruptVoiceSession(params = {}) {
    const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
    if (nativeVoice.isOtherSession(params?.voiceSessionId)) return { success: true, interrupted: false, reason: "NOT_CURRENT_SESSION" };
    nativeVoice.interrupt();
    this.socket?.voiceSession?.interrupt?.();
    return { success: true };
  }

  @rpcMethod({ permission: "system-only",
    description: "Says `text` into the running voice session as if the user spoke it (barge-in first by default): a steer while a turn works, a stop on 'stop'/'cancel that', else a new turn. For automated checks; never answers approvals.",
    risk: "local-write",
    schema: z.object({ text: z.string().min(1).max(2000), bargeIn: z.boolean().optional(), voiceSessionId: z.string().optional() }),
  })
  async simulateUtterance({ text, bargeIn = true, voiceSessionId } = {}) {
    const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
    if (nativeVoice.isOtherSession(voiceSessionId)) return { success: false, reason: "NOT_CURRENT_SESSION" };
    return nativeVoice.simulateUtterance(text, { bargeIn });
  }

  @rpcMethod({ permission: "system-only", agent: false,
    description: "The Assistant's voice pill holds Escape while it is out (a compositor binding, so no app loses keyboard focus) and lets go when it closes, while typing or under a menu. Escape then closes the pill and ends voice.",
    schema: z.object({ on: z.boolean() }),
  })
  async holdVoiceEscape({ on }) {
    return holdAssistantEscape(this.appServer, on);
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Reports the running native voice session (id, owner, thread), or active=false.",
    schema: z.object({}).optional(),
  })
  async getVoiceSessionStatus() {
    const nativeVoice = await this.appServer.getService("RealtimeVoiceService");
    return nativeVoice.status();
  }
}
