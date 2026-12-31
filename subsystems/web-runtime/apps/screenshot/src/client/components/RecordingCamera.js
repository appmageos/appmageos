import { CameraCloser, Logger, cameraLabel, cameraNamed, isCameraInput } from "@appmage/app-sdk/component";

export const CAMERA_CORNERS = Object.freeze(["bottom-right", "bottom-left", "top-right", "top-left"]);
const OPEN_MS = 10_000, ASK_EVERY_MS = 2000, START_WITHIN_MS = 40_000, TOLD_MS = 6000, ANSWER_MS = 5000, FAILURES = 3;
/** The camera chosen by its name and no other one; without a name the first camera. */
const chosen = (listed, name) => (name ? listed.find(device => isCameraInput(device) && device.deviceId && cameraLabel(device) === name) || null : cameraNamed(listed));

/** The round picture's place inside AREA (CSS px of the overlay): a fifth of the shorter side, 96 to 260 px. */
export function cameraPlace(area, corner) {
  const size = Math.round(Math.min(260, Math.max(96, Math.min(area.width, area.height) * 0.22), area.width, area.height));
  const gap = Math.round(Math.min(24, (Math.min(area.width, area.height) - size) / 2));
  const [side, edge] = String(corner).split("-");
  return { size, x: edge === "left" ? area.x + gap : area.x + area.width - size - gap, y: side === "top" ? area.y + gap : area.y + area.height - size - gap };
}

/**
 * The camera picture in a screen recording. It is drawn on the screen, inside the recorded area, so the recorder takes it
 * with everything else. It lives beside the capture card's other contents: a screenshot's thumbnail or the countdown does
 * not end it. The recording does: it asks for the recording's state itself, so the camera never stays on because a
 * message got lost.
 */
export class RecordingCamera {
  constructor({ host, rpc, t, onEnd = () => {}, media = () => globalThis.navigator?.mediaDevices, createElement = tag => document.createElement(tag), closer = new CameraCloser() }) {
    Object.assign(this, { host, rpc, t, onEnd, media, createElement, closer });
    this.element = null;
  }

  get log() { return this._log || (this._log = new Logger(this.constructor.name)); }
  get shown() { return Boolean(this.element); }

  /** Opens the camera and shows it in AREA; a second call for the same recording only moves it.
   * `during`: the recording has begun already, so without one the camera isn't opened at all. */
  async show({ name = "", corner = CAMERA_CORNERS[0] }, area, { during = false } = {}) {
    if (this.element) return this.place(area, corner);
    const run = this.run = {};
    this.element = this.createElement("div");
    this.element.className = "cc-camera";
    this.element.setAttribute("aria-hidden", "true");
    this.host.appendChild(this.element);
    this.place(area, corner);
    if (during && !this.records(await this.status())) return this.run === run ? this.end() : undefined;
    if (this.run !== run) return;
    void this.follow(run);
    try {
      const stream = await this.open(name);
      if (this.run !== run) return void this.close(stream);
      this.stream = stream;
      const video = this.createElement("video");
      Object.assign(video, { muted: true, playsInline: true, autoplay: true, srcObject: stream });
      stream.getVideoTracks()[0]?.addEventListener?.("ended", () => { if (this.run === run) this.tell(this.t("The camera was disconnected")); });
      video.addEventListener?.("loadeddata", () => this.closer.markStarted(stream));
      this.element.appendChild(video);
      await video.play?.();
    } catch (error) {
      if (this.run !== run) return;
      this.log.warn("The camera picture is not shown", { code: error?.name });
      this.tell(error?.name === "NotFoundError" ? (name ? this.t("The chosen camera isn't connected") : this.t("No camera found")) : this.t("The camera can't be used now"));
    }
  }

  async open(name) {
    const media = this.media(), listed = await media.enumerateDevices();
    let camera = chosen(listed, name);
    // WebKit may tell no names before a camera was open in this page: then open any, and look again. That one is never shown
    // unless it is the chosen one.
    if (!camera && listed.some(device => device.kind === "videoinput" && !device.deviceId)) {
      const any = await this.openOne(media, {});
      let kept = false;
      try {
        camera = chosen(await media.enumerateDevices(), name);
        kept = Boolean(camera) && any.getVideoTracks()[0]?.getSettings?.().deviceId === camera.deviceId;
        if (kept) return any;
      } finally { if (!kept) await this.close(any); }
    }
    if (!camera) throw Object.assign(new Error("No camera"), { name: "NotFoundError" });
    return this.openOne(media, { deviceId: { exact: camera.deviceId } });
  }

  async openOne(media, which) {
    let late = false, timer;
    const opening = media.getUserMedia({ audio: false, video: { ...which, width: { ideal: 1280 }, height: { ideal: 720 } } });
    const expired = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("The camera did not answer"), { name: "AbortError" })), OPEN_MS); });
    // A camera that opens after we gave up is closed again.
    opening.then(stream => { if (late) void this.close(stream); }, () => {});
    try { return await Promise.race([opening, expired]); } catch (error) { late = true; throw error; } finally { clearTimeout(timer); }
  }

  place(area, corner) {
    const { x, y, size } = cameraPlace(area, corner);
    Object.assign(this.element.style, { left: `${x}px`, top: `${y}px`, width: `${size}px`, height: `${size}px` });
  }

  /** Says why there is no picture where it would be, and takes that away again: the recording goes on without it. */
  tell(words) {
    void this.close(this.stream);
    this.stream = null;
    if (!this.element) return;
    this.element.textContent = words;
    this.element.setAttribute("role", "status");
    this.element.removeAttribute("aria-hidden");
    const run = this.run;
    this.telling = setTimeout(() => { if (this.run === run) this.end(); }, TOLD_MS);
  }

  /** The camera is on only from here to the end of the recording, whoever ends it and however. */
  async follow(run) {
    const asked = Date.now();
    let recording = false, failures = 0;
    while (this.run === run) {
      await new Promise(resolve => { run.timer = setTimeout(resolve, ASK_EVERY_MS); run.timer?.unref?.(); });
      if (this.run !== run) return;
      const status = await this.status();
      if (this.run !== run) return;
      // One lost answer is no reason to lose the picture; several are: off is the safe side.
      if (!status && (failures += 1) < FAILURES) continue;
      if (status) failures = 0;
      const now = this.records(status);
      if (recording ? !now : !now && Date.now() - asked > START_WITHIN_MS) return this.end();
      recording ||= now;
    }
  }

  records(status) { return ["recording", "paused"].includes(status?.state) && !status.stopping; }

  /** The recording's state, or null when it can't be told in time. */
  async status() {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, ANSWER_MS, null); timer?.unref?.(); });
    try { return await Promise.race([this.rpc("SystemRpc.getScreencastStatus").catch(() => null), late]) || null; } finally { clearTimeout(timer); }
  }

  /** Not by stopping the tracks here: a camera without its first picture yet would hold up the whole desktop (CameraCloser). */
  close(stream) { return this.closer.close(stream).catch(error => this.log.warn("The camera could not be turned off", { code: error?.name })); }

  end() {
    if (!this.run) return;
    clearTimeout(this.run.timer);
    clearTimeout(this.telling);
    this.run = null;
    void this.close(this.stream);
    this.stream = null;
    this.element?.remove();
    this.element = null;
    this.onEnd();
  }

  static styles = `
  .cc-camera{position:fixed;box-sizing:border-box;border-radius:50%;overflow:hidden;pointer-events:none;display:grid;place-items:center;text-align:center;padding:0;
    background:var(--os-surface-1);color:var(--os-text-primary);font-size:var(--os-text-xs);border:2px solid var(--os-border-color);box-shadow:var(--os-shadow-lg)}
  .cc-camera[role=status]{padding:12px}
  .cc-camera video{inline-size:100%;block-size:100%;object-fit:cover}`;
}
