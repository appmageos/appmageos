// Live captions (Settings > Accessibility). Turned on and off through the setting
// accessibility.liveCaptions; this reads what they show now, for the desktop overlay.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class LiveCaptionRpc extends BaseRpc {
  @rpcMethod({ ownerApps: ["org.appmage.Settings"], permission: "system-only",
    risk: "read", everyday: true,
    description: "Whether live captions are on, what they listen to (the computer's sound or the microphone), whether audio is being captured now, and the last lines shown. Turn them on or off with the setting accessibility.liveCaptions.",
    intents: ["are live captions on", "what did the captions say", "what was just said"],
    schema: z.object({}).strict().optional()
  })
  async getState() {
    const settingsService = await this.appServer.getService("OSConfigurationService");
    const settings = await settingsService.getSettings("accessibility").catch(() => ({}));
    if (!settings?.liveCaptions) return { enabled: false, listening: false, source: settings?.liveCaptionsSource || "system", lines: [], partial: "" };
    const captions = await this.appServer.getService("LiveCaptionService");
    // The session may have restarted since the setting was turned on: start them again.
    if (!captions.enabled) await captions.configure({ enabled: true, source: settings.liveCaptionsSource });
    return captions.state();
  }
}
