// `record`: record the screen or a voice (SystemRpc screencasts), one definition for os-cfg and the
// Assistant's `os` tool (CliGroup.js). stop/pause/resume act on the current recording.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";
import { monitorName } from "./monitors.js";

export const RECORD_CLI = defineCliGroup({
  namespace: "record",
  description: "Record the screen or your voice",
  docs: "agent.desktop",
  commands: {
    start: { allowance: asksAgain("records the screen or the microphone"),
      risk: "local-write", effect: { effect: "change", target: () => "record:screen" }, quick: true,
      description: "Start recording the screen (or only the voice)",
      intents: ["record my screen", "screen recording", "record my voice", "capture video", "record the second screen"],
      args: z.object({ voice: z.boolean().default(false).describe("Voice only, no video"), mic: z.boolean().default(false), desktopSound: z.boolean().default(false),
        monitor: z.string().max(256).optional().describe("the display to record: second, laptop or its name; without it the main one") }),
      examples: [{ cmd: "record start --voice" }, { cmd: "record start --monitor second" }],
      to: async (a, ctx) => {
        const { name, error } = a.monitor && !a.voice ? await monitorName(ctx, a.monitor) : {};
        if (error) return { result: { ok: false, code: "DISPLAY_NOT_FOUND", error } };
        const audio = [...(a.voice || a.mic ? ["mic"] : []), ...(a.desktopSound ? ["desktop"] : [])];
        return { rpc: "SystemRpc.startScreencast", params: { ...(a.voice ? { video: "none" } : {}), ...(name ? { output: name } : {}), ...(audio.length ? { audio } : {}) } };
      },
    },
    stop: { allowance: asksAgain("records the screen or the microphone"),
      risk: "local-write", effect: { effect: "change", target: () => "record:screen" }, quick: true,
      description: "Stop the recording (running or paused) and return the saved file",
      intents: ["stop recording", "stop the recording", "finish the recording"],
      to: async (_a, ctx) => {
        const status = await ctx.readRpc("SystemRpc.getScreencastStatus", {});
        if (!["recording", "paused"].includes(status?.state) || !status.recordingId) return { result: { ok: false, error: "Nothing is recording." } };
        return { rpc: "SystemRpc.stopScreencast", params: { recordingId: status.recordingId } };
      },
    },
    // A pause leaves the recording going; it is not a stop ("pause it" ran stop and
    // said "paused", 2026-12-06).
    pause: { allowance: asksAgain("records the screen or the microphone"),
      risk: "local-write", effect: { effect: "change", target: () => "record:screen" },
      description: "Pause the recording; nothing is recorded until resume, and the pause is not in the video",
      intents: ["pause the recording", "pause my screen recording", "hold the recording", "pause recording for a moment"],
      to: async (_a, ctx) => {
        const status = await ctx.readRpc("SystemRpc.getScreencastStatus", {});
        if (status?.state === "paused") return { result: { ok: true, verified: true, already: true, state: "paused" } };
        if (status?.state !== "recording" || !status.recordingId) return { result: { ok: false, error: "Nothing is recording." } };
        return { rpc: "SystemRpc.pauseScreencast", params: { recordingId: status.recordingId } };
      },
    },
    resume: { allowance: asksAgain("records the screen or the microphone"),
      risk: "local-write", effect: { effect: "change", target: () => "record:screen" },
      description: "Go on with a paused recording, in the same video",
      intents: ["resume the recording", "continue recording", "unpause", "keep recording"],
      to: async (_a, ctx) => {
        const status = await ctx.readRpc("SystemRpc.getScreencastStatus", {});
        if (status?.state === "recording") return { result: { ok: true, verified: true, already: true, state: "recording" } };
        if (status?.state !== "paused" || !status.recordingId) return { result: { ok: false, error: "No recording is paused." } };
        return { rpc: "SystemRpc.resumeScreencast", params: { recordingId: status.recordingId } };
      },
    },
    status: { description: "Whether something is recording, and where it is saving", risk: "read", effect: "read", to: () => ({ rpc: "SystemRpc.getScreencastStatus", params: {} }) },
  },
});
