import { contractError } from "@appmage/app-sdk";

const text = (value, max) => String(value ?? "").slice(0, max);
const MICROPHONE_LIMIT = 16;
/** What is playing on a speaker is listed beside the microphones; it is not one. */
const SPEAKER_SOURCE = /monitor of|\.monitor$/iu;

/** A name the browser hides ("" until a microphone was open once in this window) says nothing about the device. */
const listedMicrophone = device => device?.kind === "audioinput" && Boolean(device.deviceId) && !SPEAKER_SOURCE.test(String(device.label || ""));
/**
 * During a remote desktop session the viewer's microphone is a source of its own (appmage-streamd, shadow.rs), also
 * when the viewer sends no sound. It gets a name a person can read, and a recording that uses it shows that.
 */
const REMOTE_RELAY = /^AppMage[_ ]Remote[_ ]Microphone$/iu;
export const REMOTE_MICROPHONE = "Microphone of the remote viewer";
export const microphoneLabel = device => {
  const label = String(device?.label || "").replace(/^default:\s*/u, "");
  return REMOTE_RELAY.test(label) ? REMOTE_MICROPHONE : text(label, 128);
};

/** What a microphone failure means for the person, and what they can do. Codes are stable; messages are translation keys. */
export function describeMicrophoneError(error) {
  const name = typeof error?.code === "string" ? error.code : (error?.name || "");
  if (name === "NotAllowedError" || name === "SecurityError") {
    return { code: "MICROPHONE_PERMISSION_DENIED", message: "The microphone was blocked, so nothing was recorded. Turn off any microphone privacy switch, or choose No sound in the microphone menu." };
  }
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "MICROPHONE_NOT_FOUND") {
    return { code: "MICROPHONE_NOT_FOUND", message: "The chosen microphone is not connected, so nothing was recorded. Connect it, or choose another one or No sound in the microphone menu." };
  }
  return { code: "MICROPHONE_BUSY", message: "The microphone is in use or not responding, so nothing was recorded. Try again, or choose another one or No sound in the microphone menu." };
}

/**
 * The sound of a recording. The choice is "auto" (the microphone chosen in Settings > Sound), "off", or one microphone.
 * A microphone is on only while recording, and for a moment when Video mode is chosen, because the browser hides the
 * microphones' names until one was open. A recording is never silent without a word: without any microphone the window
 * shows it, and a microphone that is there but can't be used stops the recording from starting.
 *
 * `host`: mediaDevices(), rpc(method, params), optional openTimeoutMs, settleMs, MediaStream. `onLost()` is called when the
 * microphone goes away during a recording.
 */
export class CameraSound {
  constructor({ host, onLost = () => {}, onChange = () => {}, log = () => null }) {
    this.host = host;
    this.onLost = onLost;
    this.onChange = onChange;
    this.log = log;
    this.choice = { use: "auto", id: null, label: null };
    this.devices = [];
    this.connected = false;    // a microphone is there, whether or not its name can be read
    this.stream = null;        // open while recording
    this.state = null;         // "on" | "remote" | "muted" | "none" | "off" | "lost": the sound of the running recording
    this.naming = null;
  }

  restore(value) {
    const use = value?.use;
    if (use === "auto" || use === "off") this.choice = { use, id: null, label: null };
    else if (use === "device" && (value.id || value.label)) this.choice = { use, id: text(value.id, 256) || null, label: text(value.label, 128) || null };
  }

  remembered() { return { ...this.choice }; }

  snapshot() {
    return {
      choice: this.choice.use, selectedId: this.choice.id, selectedLabel: this.choice.label,
      connected: this.connected, devices: this.devices.slice(0, MICROPHONE_LIMIT).map(device => ({ id: text(device.deviceId, 256), label: microphoneLabel(device) }))
    };
  }

  /** The microphones that can be chosen; `connected` also counts those whose names are still hidden. */
  async list() {
    const inputs = (await this.host.mediaDevices().enumerateDevices()).filter(device => device.kind === "audioinput");
    this.connected = inputs.some(device => !SPEAKER_SOURCE.test(String(device.label || "")));
    this.devices = inputs.filter(listedMicrophone);
    // An ID can change between openings; the name finds the same microphone again.
    if (this.choice.use === "device" && !this.devices.some(device => device.deviceId === this.choice.id)) {
      const same = this.choice.label && this.devices.find(device => microphoneLabel(device) === this.choice.label);
      if (same) this.choice = { ...this.choice, id: same.deviceId };
    }
    this.onChange();
    return this.devices;
  }

  /** The list with names: opens a microphone for a moment when the browser still hides them. */
  async names() {
    await this.list();
    if (!this.connected || this.devices.some(device => device.label) || this.stream) return this.devices;
    this.naming ||= (async () => {
      const stream = await this.acquire({ audio: true, video: false });
      try {
        // Not closed at once: closing a device that has not started yet can hold up the window (see CameraCloser).
        await new Promise(resolve => setTimeout(resolve, this.host.settleMs ?? 300));
        await this.list();
      } finally { stream.getTracks().forEach(track => track.stop()); }
    })().finally(() => { this.naming = null; });
    await this.naming;
    return this.devices;
  }

  async choose(microphone) {
    if (microphone === "auto" || microphone === "off") this.choice = { use: microphone, id: null, label: null };
    else {
      const device = (await this.names()).find(item => item.deviceId === microphone);
      if (!device) throw contractError("MICROPHONE_NOT_FOUND", "That microphone is not connected");
      this.choice = { use: "device", id: device.deviceId, label: microphoneLabel(device) || null };
    }
    this.onChange();
    return this.remembered();
  }

  /** getUserMedia with a deadline; a microphone that answers later is turned off again. */
  async acquire(constraints) {
    const request = this.host.mediaDevices().getUserMedia(constraints);
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        request.then(stream => stream.getTracks().forEach(track => track.stop()), () => { /* it failed late: nothing to turn off */ });
        reject(contractError("MICROPHONE_BUSY", "The microphone did not answer"));
      }, this.host.openTimeoutMs ?? 10_000);
    });
    try { return await Promise.race([request, expired]); } finally { clearTimeout(timer); }
  }

  /** Turns the chosen microphone on for a recording. Throws the described error when it is there but can't be used. */
  async open() {
    this.close();
    if (this.choice.use === "off") { this.state = "off"; return this.state; }
    await this.naming?.catch(() => {});
    await this.list();
    if (this.choice.use === "auto" && !this.connected) { this.state = "none"; return this.state; }
    const chosen = this.choice.use === "device";
    try {
      if (chosen && !this.devices.some(device => device.deviceId === this.choice.id)) {
        await this.names();
        if (!this.devices.some(device => device.deviceId === this.choice.id)) throw contractError("MICROPHONE_NOT_FOUND", "The chosen microphone is not connected");
      }
      this.stream = await this.acquire({ audio: chosen ? { deviceId: { exact: this.choice.id } } : true, video: false });
    } catch (error) {
      const said = describeMicrophoneError(error);
      this.log()?.warn?.("Microphone unavailable", { name: error?.name, code: error?.code, message: error?.message });
      throw contractError(said.code, said.message);
    }
    this.state = "on";
    const stream = this.stream;
    stream.getAudioTracks()[0]?.addEventListener?.("ended", () => {
      if (this.stream !== stream) return;
      this.state = "lost";
      this.onLost();
    }, { once: true });
    if (microphoneLabel(stream.getAudioTracks()[0]) === REMOTE_MICROPHONE) this.state = "remote";
    if (!chosen && await this.mutedInSettings()) this.state = "muted";
    // Names can be read now; the menu gets them for the next time.
    this.list().catch(error => this.log()?.debug?.("Microphones not listed", { message: error?.message }));
    return this.state;
  }

  /** The system's own microphone switch gives silence, not an error. */
  async mutedInSettings() {
    try { return (await this.host.rpc("OSConfigurationRpc.getAudioState", {}))?.inputMuted === true; }
    catch (error) { this.log()?.debug?.("Microphone switch not read", { message: error?.message }); return false; }
  }

  /** The picture with the sound, for the recorder. */
  mix(video) {
    if (!this.stream) return video;
    const Stream = this.host.MediaStream || globalThis.MediaStream;
    return new Stream([...video.getVideoTracks(), ...this.stream.getAudioTracks()]);
  }

  close() {
    const stream = this.stream;
    this.stream = null;
    this.state = null;
    stream?.getTracks().forEach(track => track.stop());
  }
}
