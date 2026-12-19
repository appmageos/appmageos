import { createLatestCommandQueue } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";

export const quickAudioTargetSchema = { type: "object", additionalProperties: false, required: ["requestId", "generation"], properties: {
  requestId: { type: "string", maxLength: 256 }, generation: { type: "integer", minimum: 1 }
} };

export function projectQuickAudio(controls) {
  const number = value => Number.isFinite(value) ? value : null;
  const boolean = value => typeof value === "boolean" ? value : null;
  return { output: { volume: number(controls?.volume), muted: boolean(controls?.isMuted) },
    input: { volume: number(controls?.micVolume), muted: boolean(controls?.isMicMuted) },
    categories: Object.fromEntries(["media", "notification", "communication", "voice"].map(channel => [channel, number(controls?.categoryVolumes?.[channel])])) };
}

export function bindQuickAudioControls(owner, root) {
  if (!owner.applicationContract || !owner.config?.readTransientTarget || !root) return null;
  const cleanups = [];
  const queue = createLatestCommandQueue(async (job, { signal }) => {
    let value = job.value;
    if (job.toggle) {
      const read = await owner.applicationContract.execute("desktop.quick.audio.read", { target: job.target }, { signal });
      const current = read.result.values[job.channel]?.muted;
      if (current === null || current === undefined) throw contractError("TARGET_NOT_READY", "Mute state is unavailable");
      value = !current;
    }
    return owner.applicationContract.execute(job.commandId, { target: job.target, channel: job.channel, value }, { signal });
  }, { onError: error => owner.log.warn("Quick Settings audio command failed", { code: error.code, message: error.message }) });
  function bind(selector, channel, kind, name) {
    const element = root.querySelector(selector);
    if (!element) return;
    const commandId = `desktop.quick.audio.${kind}.set`;
    const id = `desktop.quick.audio.${channel}.${kind}`;
    const dispatch = () => queue.enqueue(id, { commandId, channel, target: owner.config.readTransientTarget(),
      ...(kind === "mute" ? { toggle: true } : { value: Number(element.value) }) });
    const events = kind === "mute" ? ["click"] : ["input", "change"];
    for (const event of events) { element.addEventListener(event, dispatch); cleanups.push(() => element.removeEventListener(event, dispatch)); }
    cleanups.push(owner.registerAgentControl(element, { id, role: kind === "mute" ? "button" : "slider", accessibleName: owner.t(name), operation: "set", view: "quick",
      commandId, valueSchema: { type: "object", additionalProperties: false, required: ["target", "value"], properties: {
        target: quickAudioTargetSchema, value: kind === "mute" ? { type: "boolean" } : { type: "integer", minimum: 0, maximum: 100 }
      } },
      run: input => owner.applicationContract.execute(commandId, { ...input, channel }),
      stateReader: () => ({ active: Boolean(owner.active), value: kind === "mute" ? owner._quickAudioSnapshot?.values?.[channel]?.muted ?? null :
        ["output", "input"].includes(channel) ? owner._quickAudioSnapshot?.values?.[channel]?.volume ?? null : owner._quickAudioSnapshot?.values?.categories?.[channel] ?? null }),
      verifier: (_value, outcome) => outcome.verification
    }));
  }
  try {
    bind("#volume-slider", "output", "volume", "Volume");
    bind("#mic-slider", "input", "volume", "Microphone volume");
    bind("#category-media-slider", "media", "volume", "Media");
    bind("#category-notification-slider", "notification", "volume", "Notifications");
    bind("#category-comm-slider", "communication", "volume", "Communication");
    bind("#category-voice-slider", "voice", "volume", "Voice assistant");
    bind("#quick-volume-icon", "output", "mute", "Mute speakers");
    bind("#quick-mic-icon", "input", "mute", "Mute microphone");
  } catch (error) { queue.dispose(); for (const cleanup of cleanups.reverse()) cleanup(); throw error; }
  return { flush: queue.flush, dispose() { queue.dispose(); for (const cleanup of cleanups.reverse()) cleanup(); } };
}
