import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { recordedMs } from "./RecordingSession.js";
import { SOUND_ICONS, drawSound, microphoneIsSilent, soundStyles } from "../SoundLevel.js";

/** How long the panel says that a button did nothing. */
const FAILURE_MS = 8000;

/**
 * The panel's recording indicator, like GNOME's and macOS's: a red dot and the recorded time while a
 * screen recording runs, with Pause/Resume and Stop beside it. Clicking the time stops too. Everything is driven by
 * this panel's RecordingSession (the backend's state), so the time leaves pauses out and the indicator is the same
 * whoever started the recording: the toolbar, a shortcut or the Assistant. A recording with sound has a small bar for
 * each source, and says so when nothing comes from the microphone.
 */
export class RecordingIndicatorApplet extends DesktopComponentBase {
  static styles = `
.recording-indicator {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  background: color-mix(in srgb, var(--os-danger) 15%, transparent) !important;
  border: 1px solid color-mix(in srgb, var(--os-danger) 35%, transparent) !important;
  color: var(--os-danger) !important;
  padding: 2px;
  border-radius: var(--os-radius-pill);
  font-size: var(--os-text-sm);
  font-weight: 600;
  margin-inline-end: 8px;
}
.recording-indicator.hidden { display: none !important; }
.recording-indicator.paused {
  background: color-mix(in srgb, var(--os-text-primary) 10%, transparent) !important;
  border-color: color-mix(in srgb, var(--os-text-primary) 22%, transparent) !important;
  color: var(--os-text-primary) !important;
}
.recording-indicator button {
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  border-radius: var(--os-radius-pill);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-block-size: 22px;
  padding: 0 8px;
  transition: background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast);
}
.recording-indicator button.ri-icon { padding: 0; inline-size: 22px; justify-content: center; }
.recording-indicator button:hover { background: color-mix(in srgb, currentColor 16%, transparent); }
.recording-indicator button:active { transform: scale(0.92); }
.recording-indicator button:focus-visible { outline: 2px solid var(--os-accent); outline-offset: 1px; }
.recording-indicator button:disabled { opacity: .5; cursor: default; }
.recording-dot {
  width: 8px;
  height: 8px;
  background: var(--os-danger);
  border-radius: 50%;
  animation: flash-pulse 1s infinite alternate;
}
.recording-indicator.paused .recording-dot { animation: none; background: currentColor; opacity: .6; }
.recording-timer {
  font-family: var(--app-font-terminal);
  font-variant-numeric: tabular-nums;
}
@keyframes flash-pulse {
  0% { opacity: 0.3; transform: scale(0.85); }
  100% { opacity: 1; transform: scale(1.15); }
}
.ri-sound { display: inline-flex; align-items: center; gap: 4px; padding-inline: 4px; }
.ri-sound .sound-bar { inline-size: 28px; }
.ri-silent { padding-inline: 4px 8px; max-inline-size: 24ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ri-silent[hidden] { display: none !important; }
@media (prefers-reduced-motion: reduce) { .recording-dot { animation: none; } }
${soundStyles}`;

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.timer = null;
  }

  static format(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
    const s = String(total % 60).padStart(2, "0");
    return h ? `${h}:${m}:${s}` : `${m}:${s}`;
  }

  async render() {
    this.applyStyles();
    const t = (s) => (globalThis.translationManager?.t(s) ?? s);
    this.element = this.el("div", "recording-indicator hidden");
    this.element.id = "panel-recording-indicator";
    this.element.setAttribute("role", "group");
    this.element.setAttribute("aria-label", t("Screen recording"));
    this.element.innerHTML = `
      <button type="button" class="ri-stop-time" data-command="screenshot.recording.stop" title="${t("Stop Recording")}">
        <span class="recording-dot"></span>
        <span class="recording-timer">00:00</span>
      </button>
      <button type="button" class="ri-icon ri-pause" data-command="screenshot.recording.pause" title="${t("Pause")}" aria-label="${t("Pause")}"><i class="bi bi-pause-fill"></i></button>
      <button type="button" class="ri-icon ri-stop" data-command="screenshot.recording.stop" title="${t("Stop Recording")}" aria-label="${t("Stop Recording")}"><i class="bi bi-stop-fill"></i></button>
      ${Object.entries(SOUND_ICONS).map(([source, icon]) => `<span class="ri-sound" data-sound="${source}" aria-hidden="true" hidden><i class="bi ${icon}"></i><span class="sound-bar"><span class="sound-fill"></span></span></span>`).join("")}
      <span class="ri-silent" role="status" title="${t("No sound from the microphone")}" hidden></span>
    `;

    // Capture this session incarnation: a retired button must not retarget a replacement.
    const session = this.panel.recordingSession;
    if (!session) throw Object.assign(new Error("Recording session unavailable"), { code: "TARGET_NOT_READY" });
    this.session = session;
    this.timerSpan = this.element.querySelector(".recording-timer");
    this.pauseBtn = this.element.querySelector(".ri-pause");
    this.element.dataset.command = "screenshot.recording.stop";

    // One delegated listener: the pressed button's command decides (the dot and time stop, like GNOME).
    this._onPointerDown = (event) => {
      event.stopPropagation();
      event.preventDefault?.();
      const button = event.target?.closest?.("[data-command]");
      if ((!button || button === this.element) && event.target?.closest?.(".ri-sound, .ri-silent")) return; // looking at the bars is not a Stop
      if (button?.disabled || this.element.disabled) return;
      const commandId = button?.dataset?.command || "screenshot.recording.stop";
      const recordingId = session.snapshot().recordingId || "";
      const action = commandId === "screenshot.recording.pause" ? session.pauseRecording({ recordingId })
        : commandId === "screenshot.recording.resume" ? session.resumeRecording({ recordingId })
          : session.stopRecording({ recordingId });
      return action.catch(error => {
        this.log.warn("Recording control failed", { code: error?.code || "RECORDING_CONTROL_FAILED", commandId });
        this.tellFailure(commandId);
      });
    };
    this.element.addEventListener("pointerdown", this._onPointerDown);

    this._recordingStateCleanup = session.subscribe(status => this.show(status));
    this._soundCleanup = session.subscribeSound?.(sound => this.showSound(sound));
    this.show(session.snapshot());
    this.showSound(session.sound || []);
    return this.element;
  }

  /** Visible while recording or paused; the time ticks only while recording. */
  show(status) {
    if (!this.element) return;
    const active = status.state === "recording" || status.state === "paused";
    const paused = status.state === "paused";
    const t = (s) => (globalThis.translationManager?.t(s) ?? s);
    this.element.classList.toggle("hidden", !active);
    this.element.classList.toggle("paused", paused);
    this.element.disabled = !active;
    this.element.querySelectorAll?.("button").forEach(b => { b.disabled = !active; });
    if (this.pauseBtn?.dataset) {
      this.pauseBtn.dataset.command = paused ? "screenshot.recording.resume" : "screenshot.recording.pause";
      this.pauseBtn.title = paused ? t("Resume") : t("Pause");
      this.pauseBtn.setAttribute("aria-label", this.pauseBtn.title);
      this.pauseBtn.innerHTML = `<i class="bi ${paused ? "bi-play-fill" : "bi-pause-fill"}"></i>`;
    }
    this.tick();
    if (status.state === "recording" && !this.timer) this.timer = setInterval(() => this.tick(), 500);
    if (status.state !== "recording" && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** A button did nothing: said beside the buttons, since a card would take the place of the recording's frame and camera. */
  tellFailure(commandId) {
    if (!this.element) return;
    const words = commandId === "screenshot.recording.pause" ? "The recording could not be paused" : commandId === "screenshot.recording.resume" ? "The recording could not be resumed" : "The recording could not be stopped";
    const place = this.element.querySelector(".ri-silent"), text = globalThis.translationManager?.t(words) ?? words;
    clearTimeout(this.failureTimer);
    Object.assign(place, { hidden: false, textContent: text, title: text });
    this.failureTimer = setTimeout(() => {
      this.failureTimer = null;
      Object.assign(place, { hidden: true, textContent: "", title: globalThis.translationManager?.t("No sound from the microphone") ?? "No sound from the microphone" });
      this.showSound(this.session?.sound || []);
    }, FAILURE_MS);
    this.failureTimer.unref?.();
  }

  showSound(sound) {
    drawSound(this.element, sound);
    if (this.failureTimer) return;
    const words = this.element?.querySelector?.(".ri-silent"), silent = microphoneIsSilent(sound);
    if (!words || words.hidden === !silent) return; // said once, not four times a second
    words.hidden = !silent;
    words.textContent = silent ? (globalThis.translationManager?.t("No sound from the microphone") ?? "No sound from the microphone") : "";
  }

  tick() {
    if (this.timerSpan && this.session) this.timerSpan.textContent = RecordingIndicatorApplet.format(recordedMs(this.session.snapshot()));
  }

  // The panel still forwards its start/stop events; the session already carries them.
  update() {
    if (this.session) this.show(this.session.snapshot());
  }

  startScreencast() { this.update(); }
  stopScreencast() { this.update(); }

  destroy() {
    this._recordingStateCleanup?.(); this._recordingStateCleanup = null;
    this._soundCleanup?.(); this._soundCleanup = null;
    if (this.element && this._onPointerDown) this.element.removeEventListener("pointerdown", this._onPointerDown);
    this._onPointerDown = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    clearTimeout(this.failureTimer); this.failureTimer = null;
    this.session = null;
    super.destroy();
  }
}
