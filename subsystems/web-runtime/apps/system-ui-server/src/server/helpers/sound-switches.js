// The computer's two sound switches: sound on or off, microphone on or off. They are separate facts. Whoever has to
// know them while something runs (a conversation with the Assistant, a phone call) follows them here, whatever turned
// them: a key, Quick Settings, Settings, the Assistant or another program.
// Spec: project/docs/architecture/design/ui/level-keys-and-display.md, "During a call"
export const SINK = "@DEFAULT_AUDIO_SINK@", SOURCE = "@DEFAULT_AUDIO_SOURCE@";
const TIMEOUT_MS = 5000;

/** wpctl's answer: { percent, muted }, or null. */
export function parseVolume(text) {
  const now = /Volume:\s+([\d.]+)/iu.exec(String(text || ""))?.[1];
  return now === undefined ? null : { percent: Math.round(Number(now) * 100), muted: /\[MUTED\]/iu.test(text) };
}

async function wpctl(appServer, ...args) {
  const processes = await appServer.getService("OSProcessService");
  const answer = await processes.runUserCommand(["wpctl", ...args], { timeout: TIMEOUT_MS });
  return answer?.success ? answer.stdout || "" : null;
}

/** Tells the server's own followers; what the pages get is the caller's. */
export const tellSwitch = (appServer, type, value) => appServer?.getEventManager?.()?.fireLocal?.("system-controls-changed", { type, value });

/** Turns the computer's microphone on or off, and tells everybody. */
export async function switchMicrophone(appServer, on) {
  if (await wpctl(appServer, "set-mute", SOURCE, on ? "0" : "1") === null) throw new Error("The computer's microphone could not be switched");
  tellSwitch(appServer, "micMute", !on);
  appServer.io?.emit("system-controls-changed", { type: "micMute", value: !on });
}

export class SoundSwitches {
  /** @param {object} appServer
   *  @param {(now: { microphoneOff: boolean, soundOff: boolean }, before: object) => void} onChange */
  constructor(appServer, onChange) {
    Object.assign(this, { appServer, onChange, microphoneOff: false, soundOff: false });
    this.told = 0; // a switch turned while it is being read is newer than the reading
    this._onControls = (data) => {
      if (data?.type === "micMute") this._set({ microphoneOff: Boolean(data.value) });
      else if (data?.type === "mute") this._set({ soundOff: Boolean(data.value) });
    };
    // Every change of the sound server, also another program's and another device's. No devices: it could not be read.
    this._onAudioState = (state) => this._set({
      ...(state?.sources?.length ? { microphoneOff: Boolean(state.inputMuted) } : {}),
      ...(state?.sinks?.length ? { soundOff: Boolean(state.muted) } : {}),
    });
  }

  get now() { return { microphoneOff: this.microphoneOff, soundOff: this.soundOff }; }

  follow() {
    this.bus = this.appServer?.getEventManager?.()?.local || null;
    this.bus?.on("system-controls-changed", this._onControls);
    this.bus?.on("audio-state-changed", this._onAudioState);
    return this;
  }

  /** Reads both now. A switch that can't be read keeps what is known. */
  async read() {
    const told = this.told;
    const [mic, sound] = await Promise.all([SOURCE, SINK].map((device) => wpctl(this.appServer, "get-volume", device).then(parseVolume, () => null)));
    if (told === this.told) this._set({ ...(mic ? { microphoneOff: mic.muted } : {}), ...(sound ? { soundOff: sound.muted } : {}) });
    return this.now;
  }

  stop() {
    this.bus?.off("system-controls-changed", this._onControls);
    this.bus?.off("audio-state-changed", this._onAudioState);
    this.bus = null;
  }

  _set(change) {
    this.told += 1;
    const before = this.now;
    Object.assign(this, change);
    if (before.microphoneOff !== this.microphoneOff || before.soundOff !== this.soundOff) this.onChange(this.now, before);
  }
}
