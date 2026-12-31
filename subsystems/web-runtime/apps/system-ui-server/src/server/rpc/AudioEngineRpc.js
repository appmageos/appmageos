import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class AudioEngineRpc extends BaseRpc {
  static agentScope = "global";
  static ownerApps = ["org.appmage.Media"];
  @rpcMethod({ permission: "system-only", description: "Seek native background playback and acknowledge decoder position.",
    schema: z.object({ position: z.number().min(0).max(86400) }) })
  async seekTrack({ position }) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.seekTrack({ position });
  }

  @rpcMethod({ permission: "system-only", description: "Set native background playback rate with decoder acknowledgement.",
    schema: z.object({ rate: z.number().min(0.5).max(2) }) })
  async setPlaybackRate({ rate }) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.setPlaybackRate({ rate });
  }
  @rpcMethod({ permission: "system-only",
    description: "Play a named sound effect or notification sound with PipeWire role attribution.",
    schema: z.object({
      sound: z.string(),
      role: z.enum(["Notification", "Alert", "Voice", "Music", "Communication"]).optional(),
      volume: z.number().min(0).max(1.5).optional(),
      loop: z.boolean().optional()
    })
  })
  async playSound({ sound, role = "Notification", volume = 1.0, loop = false } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.playSound({ sound, role, volume, loop });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Media", "org.appmage.Settings"], permission: "system-only",
    description: "Play a system sound by event name (freedesktop sound naming: message-new-instant, screen-capture, camera-shutter, audio-volume-change, dialog-error ...; ours start with appmage-). It comes from the desktop style's sounds, else the default AppMage set, and follows the category volume, mute, the focus mode and Settings › Sound. preview: play it for Settings › Sound even when those sounds are off. Returns played or the reason it did not.",
    schema: z.object({
      event: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u).max(80),
      category: z.enum(["notification", "communication", "voice", "media"]).optional(),
      volume: z.number().min(0).max(1.5).optional(),
      preview: z.boolean().optional()
    })
  })
  async playEvent({ event, category, volume = 1.0, preview = false } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.playEvent(event, { category, volume, preview });
  }

  @rpcMethod({ ownerApps: ["org.appmage.Media", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "List the system sound events with the file each plays now (theme or default set), its kind (alert, event, feedback) and the Settings › Sound choices.",
    schema: z.object({}).optional()
  })
  async listEventSounds() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.listEventSounds();
  }

  @rpcMethod({ permission: "system-only",
    description: "Play synthesized voice/speech audio (base64) with native Voice role ducking. waitForEnd: return when playback has finished, not when it starts.",
    schema: z.object({
      audioBase64: z.string(),
      mimeType: z.string().optional(),
      volume: z.number().min(0).max(1.5).optional(),
      waitForEnd: z.boolean().optional()
    })
  })
  async playVoice({ audioBase64, mimeType = "audio/wav", volume = 1.0, waitForEnd = false } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.playVoice({ audioBase64, mimeType, volume, waitForEnd });
  }

  @rpcMethod({ paths: { filePath: "read" }, permission: "system-only",
    description: "Play an audio file in the background with PipeWire role attribution.",
    schema: z.object({
      filePath: z.string(),
      role: z.enum(["Notification", "Alert", "Voice", "Music", "Communication"]).optional(),
      volume: z.number().min(0).max(1.5).optional(),
      loop: z.boolean().optional(),
      nodeName: z.string().optional()
    })
  })
  async playFile({ filePath, role = "Music", volume = 1.0, loop = false, nodeName } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.playFile({ filePath, role, volume, loop, nodeName });
  }

  @rpcMethod({ destinations: { track: "fetch", streamUrl: "fetch" }, permission: "system-only",
    description: "Play an internet radio stream or media track in the background decoupled from WebKit surfaces.",
    schema: z.object({
      track: z.any().optional(),
      streamUrl: z.string().optional(),
      volume: z.number().min(0).max(1.5).optional()
    })
  })
  async playTrack({ track, streamUrl, volume = 1.0 } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.playTrack({ track, streamUrl, volume });
  }

  @rpcMethod({ permission: "system-only",
    description: "Pause the background media track.",
    schema: z.object({}).optional()
  })
  async pauseTrack() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.pauseTrack();
  }

  @rpcMethod({ permission: "system-only",
    description: "Resume the background media track.",
    schema: z.object({}).optional()
  })
  async resumeTrack() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.resumeTrack();
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop the background media track.",
    schema: z.object({}).optional()
  })
  async stopTrack() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.stopTrack();
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get the current background media track playback state.",
    schema: z.object({}).optional()
  })
  async getPlaybackState() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.getPlaybackState();
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop an active audio playback session.",
    schema: z.object({
      sessionId: z.string()
    })
  })
  async stopPlay({ sessionId }) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.stopPlay({ sessionId });
  }

  @rpcMethod({ permission: "system-only",
    description: "Stop all active audio playback sessions, optionally by role.",
    schema: z.object({
      role: z.enum(["Notification", "Alert", "Voice", "Music", "Communication"]).optional()
    }).optional()
  })
  async stopAll({ role } = {}) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.stopAll({ role });
  }

  @rpcMethod({ risk: "read", permission: "system-only",
    description: "Get active audio sessions and sound presets.",
    schema: z.object({}).optional()
  })
  async getStatus() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.getStatus();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Media", "org.appmage.Settings"], risk: "read", permission: "system-only",
    description: "Get volume levels for all audio categories (media, notification, communication, voice).",
    schema: z.object({}).optional()
  })
  async getCategoryVolumes() {
    const service = await this.appServer.getService("AudioEngineService");
    return service.getCategoryVolumes();
  }

  @rpcMethod({ ownerApps: ["org.appmage.Media", "org.appmage.Settings"], permission: "system-only",
    description: "Set volume level for a specific audio category (media, notification, communication, voice). Notification and call sounds are separate from the main volume (controls set volume).",
    intents: ["notification sounds volume", "make notifications quieter", "call volume", "alert sound volume", "voice volume"],
    schema: z.object({
      category: z.enum(["media", "notification", "communication", "voice"]),
      value: z.number().min(0).max(100)
    })
  })
  async setCategoryVolume({ category, value }) {
    const service = await this.appServer.getService("AudioEngineService");
    return service.setCategoryVolume(category, value);
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Duck background media playback volume for a specific reason.",
    schema: z.object({
      reason: z.string(),
      duckRatio: z.number().min(0.0).max(1.0).default(0.25)
    })
  })
  async duckMedia({ reason, duckRatio }) {
    const service = await this.appServer.getService("AudioEngineService");
    service.duckMedia(reason, duckRatio);
    return { success: true };
  }

  @rpcMethod({ permission: "system-only",
    risk: "local-write",
    description: "Restore background media playback volume after ducking.",
    schema: z.object({
      reason: z.string()
    })
  })
  async unduckMedia({ reason }) {
    const service = await this.appServer.getService("AudioEngineService");
    service.unduckMedia(reason);
    return { success: true };
  }
}
