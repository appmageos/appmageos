import { PersonError } from "../OperationError.js";
import { escapeHtml } from "@appmage/app-sdk";
// Settings › Sound › System sounds. Each row is one setting of the "sounds" group
// (settings-schema.json); a sample plays through AudioEngineRpc.playEvent with preview.
export const SYSTEM_SOUND_ROWS = Object.freeze([
  { key: "eventSounds", label: "Notification and Assistant sounds", desc: "New messages, the Assistant listening and the camera shutter. Calls and urgent alerts always sound.", sample: "message-new-instant" },
  { key: "feedbackSounds", label: "Feedback sounds", desc: "Sign in and out, volume changes, screenshots, and devices or the charger plugged in or out.", sample: "device-added" },
  { key: "reduceSounds", label: "Reduce sounds", desc: "Only calls and urgent alerts make a sound." }
]);

export default class AudioPanel {
  get log() {
    return this.shell?.log || ((typeof window !== "undefined" && window.appClient?.Logger) ? new window.appClient.Logger("AudioPanel") : (window.Logger ? new window.Logger("AudioPanel") : console));
  }

  static id = "audio";
  static label = "Sound";
  static icon = "bi bi-volume-up-fill";
  static position = 40;
  static adminOnly = false;
  static immediate = false;

  constructor() {
    this.isMonitoringMic = false;
    this._micLevelHandler = null;
  }

  t(key, replacements) {
    if (this.shell?.t) return this.shell.t(key, replacements);
    if (window.desktopApp?.translationManager?.t) return window.desktopApp.translationManager.t(key, replacements);
    if (window.translationManager?.t) return window.translationManager.t(key, replacements);
    return key;
  }

  async render(shell, container) {
    this.shell = shell;
    // Not caught: the shell says the page couldn't be opened. An invented volume would be saved as the real one.
    const [state, categoryVolumes] = await Promise.all([shell.rpc("OSConfigurationRpc.getAudioState"), shell.rpc("AudioEngineRpc.getCategoryVolumes")]);
    shell.settings = state || {};

    const volume = shell.settings.volume !== undefined ? shell.settings.volume : 50;
    const muted = !!shell.settings.muted;
    const inputVolume = shell.settings.inputVolume !== undefined ? shell.settings.inputVolume : 50;
    const inputMuted = !!shell.settings.inputMuted;
    const sinks = shell.settings.sinks || [];
    const sources = shell.settings.sources || [];
    const defaultSinkId = shell.settings.defaultSinkId;
    const defaultSourceId = shell.settings.defaultSourceId;
    // System sounds (settings group "sounds"; the Assistant changes the same settings).
    const sounds = { eventSounds: true, feedbackSounds: false, reduceSounds: false,
      ...(await shell.rpc("OSConfigurationRpc.getSettings", { name: "sounds" }).catch(() => null) || {}) };

    container.innerHTML = `
      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Audio Devices & Volume">${shell.t("Audio Devices & Volume")}</h3>

        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 12px; padding: 16px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span data-i18n="Output Volume">${shell.t("Output Volume")}</span>
            <div style="display: flex; align-items: center; gap: 8px;">
              <button class="win-btn" id="audio-mute-toggle" data-i18n-title="Mute/Unmute Output" title="${shell.t("Mute/Unmute Output")}" style="background: transparent; border: none; color: var(--os-accent, var(--bs-primary)); font-size: var(--os-text-lg); cursor: pointer; padding: 0 4px;">
                <i class="bi ${muted ? 'bi-volume-mute-fill text-danger' : 'bi-volume-up-fill'}"></i>
              </button>
              <span id="output-vol-label" style="font-size: var(--os-text-sm); font-weight: 700; min-width: 36px; text-align: end;">${escapeHtml(volume)}%</span>
            </div>
          </div>
          <input type="range" class="win-range" id="audio-volume-slider" min="0" max="100" value="${escapeHtml(volume)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <div class="settings-row">
          <span data-i18n="Output Device (Sink)">${shell.t("Output Device (Sink)")}</span>
          <select class="settings-select form-select" id="audio-sink-select" style="max-width: 280px;">
            ${sinks.map(s => `<option value="${escapeHtml(s.id)}" ${s.id === defaultSinkId ? 'selected' : ''} data-i18n-skip>${shell.escapeHtml(s.name)}</option>`).join("")}
            ${sinks.length === 0 ? `<option data-i18n="No Output Devices Found">${shell.t("No Output Devices Found")}</option>` : ''}
          </select>
        </div>

        <div class="settings-row">
          <span data-i18n="Input Device (Source)">${shell.t("Input Device (Source)")}</span>
          <select class="settings-select form-select" id="audio-source-select" style="max-width: 280px;">
            ${sources.map(s => `<option value="${escapeHtml(s.id)}" ${s.id === defaultSourceId ? 'selected' : ''} data-i18n-skip>${shell.escapeHtml(s.name)}</option>`).join("")}
            ${sources.length === 0 ? `<option data-i18n="No Input Devices Found">${shell.t("No Input Devices Found")}</option>` : ''}
          </select>
        </div>

        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 12px; padding: 16px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span data-i18n="Input Volume (Microphone)">${shell.t("Input Volume (Microphone)")}</span>
            <div style="display: flex; align-items: center; gap: 8px;">
              <button class="win-btn" id="audio-input-mute-toggle" data-i18n-title="Mute/Unmute Microphone" title="${shell.t("Mute/Unmute Microphone")}" style="background: transparent; border: none; color: var(--os-accent, var(--bs-primary)); font-size: var(--os-text-lg); cursor: pointer; padding: 0 4px;">
                <i class="bi ${inputMuted ? 'bi-mic-mute-fill text-danger' : 'bi-mic-fill'}"></i>
              </button>
              <span id="input-vol-label" style="font-size: var(--os-text-sm); font-weight: 700; min-width: 36px; text-align: end;">${escapeHtml(inputVolume)}%</span>
            </div>
          </div>
          <input type="range" class="win-range" id="audio-input-volume-slider" min="0" max="100" value="${escapeHtml(inputVolume)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Sound Categories & Volumes">${shell.t("Sound Categories & Volumes")}</h3>

        <!-- Media Volume -->
        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span><i class="bi bi-music-note-beamed" style="margin-inline-end: 8px;"></i>${shell.t("Media (Music, Video, Radio)")}</span>
            <span id="cat-media-vol-label" style="font-size: var(--os-text-sm); font-weight: 700;">${escapeHtml(categoryVolumes?.media ?? 75)}%</span>
          </div>
          <input type="range" class="win-range" id="cat-media-slider" min="0" max="100" value="${escapeHtml(categoryVolumes?.media ?? 75)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <!-- Notifications & Ring -->
        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span><i class="bi bi-bell-fill" style="margin-inline-end: 8px;"></i>${shell.t("Notifications & Ring")}</span>
            <span id="cat-notif-vol-label" style="font-size: var(--os-text-sm); font-weight: 700;">${escapeHtml(categoryVolumes?.notification ?? 80)}%</span>
          </div>
          <input type="range" class="win-range" id="cat-notif-slider" min="0" max="100" value="${escapeHtml(categoryVolumes?.notification ?? 80)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <!-- Calls & Communication -->
        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span><i class="bi bi-telephone-fill" style="margin-inline-end: 8px;"></i>${shell.t("Calls & Communication")}</span>
            <span id="cat-comm-vol-label" style="font-size: var(--os-text-sm); font-weight: 700;">${escapeHtml(categoryVolumes?.communication ?? 90)}%</span>
          </div>
          <input type="range" class="win-range" id="cat-comm-slider" min="0" max="100" value="${escapeHtml(categoryVolumes?.communication ?? 90)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>

        <!-- Assistant & Voice -->
        <div class="settings-row" style="flex-direction: column; align-items: stretch; gap: 8px; padding: 12px 20px;">
          <div style="display: flex; justify-content: space-between; align-items: center;">
            <span><i class="bi bi-chat-quote-fill" style="margin-inline-end: 8px;"></i>${shell.t("Voice Assistant & Speech")}</span>
            <span id="cat-voice-vol-label" style="font-size: var(--os-text-sm); font-weight: 700;">${escapeHtml(categoryVolumes?.voice ?? 85)}%</span>
          </div>
          <input type="range" class="win-range" id="cat-voice-slider" min="0" max="100" value="${escapeHtml(categoryVolumes?.voice ?? 85)}" style="width: 100%; accent-color: var(--os-accent, var(--bs-primary)); cursor: pointer;">
        </div>
      </div>

      <div class="settings-group glass" id="system-sounds-group">
        <h3 class="group-title" data-i18n="System sounds">${shell.t("System sounds")}</h3>
        ${SYSTEM_SOUND_ROWS.map(({ key, label, desc, sample }) => `
        <div class="settings-row" data-setting="sounds.${escapeHtml(key)}">
          <div style="display: flex; flex-direction: column; gap: 2px; min-inline-size: 0; flex: 1 1 240px;">
            <span>${escapeHtml(shell.t(label))}</span>
            <span style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color));">${escapeHtml(shell.t(desc))}</span>
          </div>
          <div style="display: flex; align-items: center; gap: 10px;">
            ${sample ? `<button class="settings-btn btn-sound-sample" data-sample-event="${escapeHtml(sample)}" title="${shell.t("Play a sample")}" aria-label="${shell.t("Play a sample")}"><i class="bi bi-play-fill"></i></button>` : ""}
            <label class="settings-switch">
              <input type="checkbox" role="switch" class="system-sound-switch" data-key="${escapeHtml(key)}" ${sounds[key] === true ? "checked" : ""}>
              <span></span>
            </label>
          </div>
        </div>`).join("")}
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Speaker Test">${shell.t("Speaker Test")}</h3>
        <span data-i18n="Test the spatial balance and connection of your speakers." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 12px;">${shell.t("Test the spatial balance and connection of your speakers.")}</span>
        
        <div style="display: flex; gap: 16px; justify-content: center; padding: 8px 0; flex-wrap: wrap;">
          <button class="settings-btn settings-btn-primary btn-speaker-test" data-channel="left" data-i18n="Test Left Speaker" style="padding: 10px 22px; border-radius: var(--os-radius-pill);">
            <i class="bi bi-volume-down-fill"></i> ${shell.t("Test Left Speaker")}
          </button>
          <button class="settings-btn settings-btn-primary btn-speaker-test" data-channel="right" data-i18n="Test Right Speaker" style="padding: 10px 22px; border-radius: var(--os-radius-pill);">
            <i class="bi bi-volume-up-fill"></i> ${shell.t("Test Right Speaker")}
          </button>
        </div>
      </div>

      <div class="settings-group glass">
        <h3 class="group-title" data-i18n="Microphone Test">${shell.t("Microphone Test")}</h3>
        <span data-i18n="Test your microphone with real-time level monitoring and audio capture feedback." style="font-size: var(--os-text-xs); color: var(--os-text-secondary, var(--bs-secondary-color)); margin-bottom: 14px;">${shell.t("Test your microphone with real-time level monitoring and audio capture feedback.")}</span>
        
        <div style="display: flex; flex-direction: column; gap: 14px; align-items: stretch; padding: 8px 0;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 10px;">
              <span id="mic-status-dot" style="display: inline-block; width: 10px; height: 10px; border-radius: 50%; background: var(--os-text-muted, #6c757d); transition: all var(--os-motion-duration-base) var(--os-motion-easing-standard);"></span>
              <span id="mic-status-label" style="font-size: var(--os-text-sm); font-weight: 600; color: var(--os-text-primary, var(--bs-heading-color));" data-i18n="Microphone Ready">${shell.t("Microphone Ready")}</span>
            </div>
            <div style="display: flex; align-items: center; gap: 10px;">
              <span id="mic-level-badge" style="font-size: var(--os-text-xs); font-weight: 700; font-family: var(--app-font-terminal); padding: 2px 8px; border-radius: var(--os-radius-sm); background: var(--os-surface-2, rgba(255,255,255,0.08)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.1)); min-width: 44px; text-align: center;">0%</span>
              <button class="settings-btn" id="btn-toggle-mic-test" data-i18n="Start Test" style="padding: 7px 18px; font-size: var(--os-text-sm); font-weight: 600; border-radius: var(--os-radius-sm); display: flex; align-items: center; gap: 6px;">
                <i class="bi bi-mic-fill"></i> <span class="btn-text">${shell.t("Start Test")}</span>
              </button>
            </div>
          </div>

          <div style="position: relative; height: 18px; width: 100%; background: var(--os-surface-3, rgba(0,0,0,0.25)); border: 1px solid var(--os-border-color, rgba(255,255,255,0.1)); border-radius: var(--os-radius-sm); overflow: hidden; box-shadow: inset 0 2px 4px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);">
            <div id="mic-level-meter-bar" style="height: 100%; width: 0%; background: linear-gradient(90deg, var(--os-success) 0%, #06b6d4 55%, var(--os-warning) 80%, var(--os-danger) 100%); border-radius: var(--os-radius-sm); transition: width var(--os-motion-duration-fast) cubic-bezier(0.1, 0.9, 0.2, 1); box-shadow: 0 0 10px color-mix(in srgb, var(--os-success) 40%, transparent);"></div>
          </div>
          
          <div style="display: flex; justify-content: space-between; font-size: calc(var(--os-text-base) * 0.714); color: var(--os-text-muted, #888); font-family: var(--app-font-terminal); padding: 0 4px;">
            <span>0%</span>
            <span>25%</span>
            <span>50%</span>
            <span>75%</span>
            <span>100%</span>
          </div>
        </div>
      </div>
    `;
  }

  async _saveSoundSetting(shell, input) {
    try {
      const result = await shell.rpc("OSConfigurationRpc.setSetting", { group: "sounds", key: input.dataset.key, value: input.checked });
      if (result?.ok === false) throw new Error(result.error || this.t("Could not save"));
      shell.showStatus?.(this.t("Saved"), "success");
    } catch (err) {
      input.checked = !input.checked;
      this.log.warn("Sound setting not saved", { key: input.dataset.key, error: err?.message });
      shell.showStatus?.(this.t("Could not save"), "error");
    }
  }

  /** Runs a sound the person asked to hear; one that can't be played is said, since silence looks the same. */
  async _play(shell, method, params) {
    try {
      const played = await shell.rpc(method, params);
      if (["muted", "category-silent"].includes(played?.reason)) return void shell.showStatus?.(this.t("Nothing was played: the sound is muted or its volume is 0."), "error");
      if (played === false || played?.played === false || played?.ok === false || played?.success === false) throw new Error(played?.error || played?.reason || "Not played");
    } catch (error) {
      this.log.warn("Sound not played", { method, error: error?.message });
      shell.showStatus?.(this.t("The sound could not be played."), "error");
    }
  }

  async bindEvents(shell, container) {
    container.querySelectorAll(".system-sound-switch").forEach((input) => {
      input.addEventListener("change", () => this._saveSoundSetting(shell, input));
    });
    container.querySelectorAll(".btn-sound-sample").forEach((button) => {
      button.addEventListener("click", () => this._play(shell, "AudioEngineRpc.playEvent", { event: button.dataset.sampleEvent, preview: true }));
    });
    const slider = container.querySelector("#audio-volume-slider");
    if (slider) {
      slider.addEventListener("input", (e) => {
        shell.settings.volume = parseInt(e.target.value, 10);
        const outputLabel = container.querySelector("#output-vol-label");
        if (outputLabel) outputLabel.textContent = `${shell.settings.volume}%`;
      });
      slider.addEventListener("change", () => {
        shell.changed?.(); // Saved at once
      });
    }

    const muteToggle = container.querySelector("#audio-mute-toggle");
    if (muteToggle) {
      muteToggle.addEventListener("click", () => {
        shell.settings.muted = !shell.settings.muted;
        const icon = muteToggle.querySelector("i");
        if (icon) {
          icon.className = `bi ${shell.settings.muted ? 'bi-volume-mute-fill text-danger' : 'bi-volume-up-fill'}`;
        }
        shell.changed?.(); // Saved at once
      });
    }

    const sinkSelect = container.querySelector("#audio-sink-select");
    if (sinkSelect) {
      sinkSelect.addEventListener("change", (e) => {
        shell.settings.defaultSinkId = parseInt(e.target.value, 10);
        shell.changed?.(); // Saved at once
      });
    }

    const srcSelect = container.querySelector("#audio-source-select");
    if (srcSelect) {
      srcSelect.addEventListener("change", (e) => {
        shell.settings.defaultSourceId = parseInt(e.target.value, 10);
        shell.changed?.(); // Saved at once
      });
    }

    const inputSlider = container.querySelector("#audio-input-volume-slider");
    if (inputSlider) {
      inputSlider.addEventListener("input", (e) => {
        shell.settings.inputVolume = parseInt(e.target.value, 10);
        const inputLabel = container.querySelector("#input-vol-label");
        if (inputLabel) inputLabel.textContent = `${shell.settings.inputVolume}%`;
      });
      inputSlider.addEventListener("change", () => {
        shell.changed?.(); // Saved at once
      });
    }

    const inputMuteToggle = container.querySelector("#audio-input-mute-toggle");
    if (inputMuteToggle) {
      inputMuteToggle.addEventListener("click", () => {
        shell.settings.inputMuted = !shell.settings.inputMuted;
        const icon = inputMuteToggle.querySelector("i");
        if (icon) {
          icon.className = `bi ${shell.settings.inputMuted ? 'bi-mic-mute-fill text-danger' : 'bi-mic-fill'}`;
        }
        shell.changed?.(); // Saved at once
      });
    }

    const bindCat = (sliderId, labelId, category) => {
      const slider = container.querySelector(sliderId);
      const label = container.querySelector(labelId);
      if (slider) {
        slider.addEventListener("input", (e) => {
          if (label) label.textContent = `${e.target.value}%`;
        });
        let saved = slider.value;
        slider.addEventListener("change", async () => {
          const wanted = slider.value;
          try {
            await shell.rpc("AudioEngineRpc.setCategoryVolume", { category, value: parseInt(wanted, 10) });
            saved = wanted;
            shell.showStatus?.(this.t("Saved"), "success");
          } catch (error) {
            this.log.warn("Volume not saved", { category, error: error?.message });
            slider.value = saved;
            if (label) label.textContent = `${saved}%`;
            shell.showStatus?.(this.t("Could not save that change."), "error");
          }
        });
      }
    };

    bindCat("#cat-media-slider", "#cat-media-vol-label", "media");
    bindCat("#cat-notif-slider", "#cat-notif-vol-label", "notification");
    bindCat("#cat-comm-slider", "#cat-comm-vol-label", "communication");
    bindCat("#cat-voice-slider", "#cat-voice-vol-label", "voice");

    container.querySelectorAll(".btn-speaker-test").forEach(btn => {
      btn.addEventListener("click", async () => {
        await this._play(shell, "OSConfigurationRpc.testSpeaker", { channel: btn.dataset.channel });
      });
    });

    const toggleMicBtn = container.querySelector("#btn-toggle-mic-test");
    const socket = shell.socket || shell.appClient?.rpcClient?.socket || shell.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket || window.desktopApp?.appClient?.socket) : null);
    
    if (socket) {
      if (AudioPanel._activeMicHandler) {
        socket.off("MIC_LEVEL", AudioPanel._activeMicHandler);
      }
      AudioPanel._activeMicHandler = (data = {}) => {
        if (data.ended && this.isMonitoringMic) {
          this.isMonitoringMic = false;
          this.updateMicUiState(false, shell);
          shell.showStatus?.(this.t("The microphone test stopped by itself."), "error");
          return;
        }
        const bar = document.querySelector("#mic-level-meter-bar");
        const badge = document.querySelector("#mic-level-badge");
        const rawLevel = Number(data.level) || 0;
        const level = Math.min(100, Math.max(0, rawLevel));
        if (bar) bar.style.width = `${level}%`;
        if (badge) badge.textContent = `${level}%`;
      };
      socket.on("MIC_LEVEL", AudioPanel._activeMicHandler);

      // Devices connect and volumes change outside this panel (a Bluetooth
      // headset, hardware keys, Quick Settings): follow them live.
      if (AudioPanel._activeStateHandler) socket.off("audio-state-changed", AudioPanel._activeStateHandler);
      AudioPanel._activeStateHandler = state => {
        if (!container.isConnected) {
          socket.off("audio-state-changed", AudioPanel._activeStateHandler);
          AudioPanel._activeStateHandler = null;
          return;
        }
        this.applyLiveState(shell, container, state);
      };
      socket.on("audio-state-changed", AudioPanel._activeStateHandler);
    }

    // A slider being dragged keeps the value under the pointer.
    for (const id of ["#audio-volume-slider", "#audio-input-volume-slider"]) {
      const input = container.querySelector(id);
      if (!input) continue;
      input.addEventListener("pointerdown", () => { input.dataset.dragging = "true"; });
      for (const type of ["pointerup", "pointercancel", "change"]) {
        input.addEventListener(type, () => { delete input.dataset.dragging; });
      }
    }

    if (toggleMicBtn) {
      toggleMicBtn.addEventListener("click", async () => {
        if (this.isMonitoringMic) {
          await this.stopMicMonitoring(shell);
          this.updateMicUiState(false, shell);
        } else {
          this.isMonitoringMic = true;
          this.updateMicUiState(true, shell);
          try {
            await shell.rpc("OSConfigurationRpc.startMicMonitoring");
          } catch (err) {
            this.log.error("Failed to start mic monitoring:", err);
            this.isMonitoringMic = false;
            this.updateMicUiState(false, shell);
            shell.showStatus?.(this.t("The microphone test could not start."), "error");
          }
        }
      });
    }
  }

  updateMicUiState(active, shell) {
    const btn = document.querySelector("#btn-toggle-mic-test");
    const dot = document.querySelector("#mic-status-dot");
    const label = document.querySelector("#mic-status-label");
    const bar = document.querySelector("#mic-level-meter-bar");
    const badge = document.querySelector("#mic-level-badge");

    if (btn) {
      const btnTextSpan = btn.querySelector(".btn-text") || btn;
      if (active) {
        btn.className = "settings-btn settings-btn-danger";
        btnTextSpan.textContent = shell.t("Stop Test");
      } else {
        btn.className = "settings-btn";
        btnTextSpan.textContent = shell.t("Start Test");
      }
    }

    if (dot) {
      dot.style.background = active ? "#10b981" : "var(--os-text-muted, #6c757d)";
      dot.style.boxShadow = active ? "0 0 10px #10b981" : "none";
    }

    if (label) {
      label.textContent = active ? shell.t("Listening (Recording Input)...") : shell.t("Microphone Ready");
    }

    if (!active) {
      if (bar) bar.style.width = "0%";
      if (badge) badge.textContent = "0%";
    }
  }

  applyLiveState(shell, container, state) {
    if (!state || typeof state !== "object") return;
    Object.assign(shell.settings, {
      volume: state.volume, muted: state.muted, inputVolume: state.inputVolume, inputMuted: state.inputMuted,
      sinks: state.sinks || [], sources: state.sources || [],
      defaultSinkId: state.defaultSinkId, defaultSourceId: state.defaultSourceId
    });
    const fillSelect = (selector, nodes, selectedId, emptyLabel) => {
      const select = container.querySelector(selector);
      if (!select || select.matches(":focus")) return;
      select.innerHTML = nodes.length
        ? nodes.map(node => `<option value="${escapeHtml(node.id)}" ${node.id === selectedId ? "selected" : ""} data-i18n-skip>${shell.escapeHtml(node.name)}</option>`).join("")
        : `<option data-i18n="${emptyLabel}">${shell.t(emptyLabel)}</option>`;
    };
    fillSelect("#audio-sink-select", shell.settings.sinks, state.defaultSinkId, "No Output Devices Found");
    fillSelect("#audio-source-select", shell.settings.sources, state.defaultSourceId, "No Input Devices Found");
    const setLevel = (sliderId, labelId, value) => {
      const slider = container.querySelector(sliderId);
      if (!slider || slider.dataset.dragging || typeof value !== "number") return;
      slider.value = String(value);
      const label = container.querySelector(labelId);
      if (label) label.textContent = `${value}%`;
    };
    setLevel("#audio-volume-slider", "#output-vol-label", state.volume);
    setLevel("#audio-input-volume-slider", "#input-vol-label", state.inputVolume);
    const outIcon = container.querySelector("#audio-mute-toggle i");
    if (outIcon) outIcon.className = `bi ${state.muted ? "bi-volume-mute-fill text-danger" : "bi-volume-up-fill"}`;
    const inIcon = container.querySelector("#audio-input-mute-toggle i");
    if (inIcon) inIcon.className = `bi ${state.inputMuted ? "bi-mic-mute-fill text-danger" : "bi-mic-fill"}`;
  }

  async save(shell) {
    const wanted = { ...shell.settings };
    const before = await shell.rpc("OSConfigurationRpc.getAudioState");
    const result = await shell.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: shell.settings });
    // The sound system applies it after the file is saved, and a refusal is only logged: read what is so now.
    // A new device needs a moment to become the one in use.
    for (let tries = 0; ; tries++) {
      if (AudioPanel.isApplied(wanted, before, await shell.rpc("OSConfigurationRpc.getAudioState"))) return result;
      if (tries === 3) throw new PersonError(this.t("The sound system did not take over the change."));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /** Whether the devices and volumes in use are the wanted ones. A device just chosen keeps its own volume. */
  static isApplied(wanted, before = {}, now = {}) {
    const side = (device, volume, muted) => {
      if (wanted[device] == null) return true; // there is none to change
      if (Number(wanted[device]) !== Number(now[device])) return false;
      if (Number(wanted[device]) !== Number(before[device])) return true;
      return Number(wanted[volume]) === Number(now[volume]) && Boolean(wanted[muted]) === Boolean(now[muted]);
    };
    return side("defaultSinkId", "volume", "muted") && side("defaultSourceId", "inputVolume", "inputMuted");
  }

  /** The page is left, by any way: the microphone does not stay open. */
  destroy() {
    if (this.isMonitoringMic) this.stopMicMonitoring(this.shell);
  }

  async stopMicMonitoring(shell) {
    this.isMonitoringMic = false;
    try {
      await shell.rpc("OSConfigurationRpc.stopMicMonitoring");
    } catch (error) {
      this.log.warn("Microphone test not stopped", { error: error?.message });
    }
  }
}
