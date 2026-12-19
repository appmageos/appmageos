import { DesktopComponentBase, wifiLinkState, wifiLinkWords } from "@appmage/app-sdk/component";

export class QuickSettingsApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
  }

  async render() {
    this.element = this.el("button", "os-panel-button os-panel-system-button");
    this.element.setAttribute("data-action", "quick");
    this.element.setAttribute("aria-label", (globalThis.translationManager?.t("System menu") ?? "System menu"));
    this.element.setAttribute("title", (globalThis.translationManager?.t("System") ?? "System"));
    this.element.innerHTML = `
      <span data-system-indicators></span>
      <i class="bi bi-chevron-down"></i>
    `;
    this.element.addEventListener("click", (event) => {
      // The camera indicator opens privacy settings, not Quick Settings.
      if (event.target?.closest?.("[data-camera-indicator]")) {
        event.stopPropagation();
        this.openPrivacySettings();
        return;
      }
      this.panel.openShellOverlay("quick");
    });

    if (this.panel.systemControls) {
      this.updateIndicators(this.panel.systemControls);
    }
    return this.element;
  }

  update(type, data) {
    if (type === "hardware" || type === "microphone-privacy" || type === "camera-privacy") {
      this.updateIndicators(data);
    }
  }

  escapeAttr(text) {
    return String(text ?? "").replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  openPrivacySettings() {
    this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "security" })
      .catch(error => this.log.warn("QuickSettingsApplet: could not open privacy settings", { error: error?.message }));
  }

  updateIndicators(controls) {
    if (!this.element || !controls) return;
    const host = this.element.querySelector("[data-system-indicators]");
    if (!host) return;
    const icons = [];
    // Remote session streaming indicator
    if (controls.remoteStreamingActive) {
      icons.push(`<i class="bi bi-cast os-remote-streaming-indicator" title="${this.t("Remote streaming active")}" aria-label="${this.t("Remote streaming active")}"></i>`);
    }

    // Microphone state & level
    if (controls.isMicMuted) {
      icons.push(`<i class="bi bi-mic-mute-fill os-mic-muted" title="${this.t("Microphone: Muted")}" aria-label="${this.t("Microphone muted")}"></i>`);
    } else if (controls.microphoneInUse) {
      const captureSources = controls.microphoneCaptureSources || [];
      const purposes = new Set(captureSources.map(source => source?.purpose));
      const wakeOnly = captureSources.length > 0 && captureSources.every(source => source?.purpose === "wake-word");
      const labels = [];
      if (purposes.has("wake-word")) labels.push(this.t("Wake-word detection (local)"));
      if (purposes.has("assistant")) labels.push(this.t("Assistant voice"));
      if (purposes.has("avatar")) labels.push(this.t("Avatar voice"));
      if (purposes.has("call")) labels.push(this.t("Call"));
      if (purposes.has("recording")) labels.push(this.t("Recording"));
      const appSources = captureSources.filter(s => s?.purpose === "app" || s?.purpose === "unknown");
      for (const app of appSources) {
        if (app?.applicationName && !labels.includes(app.applicationName)) {
          labels.push(app.applicationName);
        }
      }
      if (labels.length === 0 && captureSources.length > 0) {
        labels.push(this.t("Another application"));
      }
      const title = labels.length
        ? `${this.t("Microphone in use")}: ${labels.join(", ")} (${controls.micVolume || 0}%)`
        : `${this.t("Microphone in use")} (${controls.micVolume || 0}%)`;
      const indicatorClass = wakeOnly ? "os-microphone-wake-indicator" : "os-microphone-privacy-indicator";
      icons.push(`<i class="bi bi-mic-fill ${indicatorClass}" title="${title}" aria-label="${title}"></i>`);
    }

    // Camera in use: which apps; a click opens privacy settings.
    if (controls.cameraInUse) {
      const names = [...new Set((controls.cameraUsers || []).map(user => user?.app).filter(Boolean))];
      const title = `${this.t("Camera in use")}: ${names.length ? names.join(", ") : this.t("Another application")}`;
      icons.push(`<i class="bi bi-camera-video-fill os-camera-privacy-indicator" data-camera-indicator title="${this.escapeAttr(title)}" aria-label="${this.escapeAttr(title)}"></i>`);
    }

    // Network: the link from Wi-Fi/wired facts; whether it reaches the internet from the one
    // connectivity signal. "unknown" and "degraded" show as a plain link.
    const netState = controls.connectivity?.state;
    const netNote = netState === "blocked" ? ` · ${this.t("Sign in to this network")}` : netState === "unavailable" ? ` · ${this.t("No internet")}` : "";
    const netClass = netState === "blocked" ? " os-net-sign-in" : netState === "unavailable" ? " os-net-no-internet" : "";
    if (controls.wiredConnected) {
      icons.push(`<i class="bi bi-ethernet os-wired-connected${netClass}" title="${this.escapeAttr(this.t("Wired connected") + netNote)}"></i>`);
    } else if (controls.wifiAvailable) {
      const link = wifiLinkState(controls.wifiStatus);
      if (link.phase === "connecting") {
        // "Connecting to <name>…" while iwd joins (NetworkService state); themes.css animates it,
        // and shows a still glyph with reduced motion.
        const label = wifiLinkWords(link, (key, values) => this.t(key, values));
        icons.push(`<i class="bi bi-wifi os-wifi-connecting" role="img" title="${this.escapeAttr(label)}" aria-label="${this.escapeAttr(label)}"></i>`);
      } else if (controls.wifiStatus?.connected) {
        const sig = Number(controls.wifiStatus?.signal || 0);
        const wifiIcon = sig >= 65 ? "bi-wifi" : sig >= 35 ? "bi-wifi-2" : sig > 0 ? "bi-wifi-1" : "bi-wifi";
        const label = controls.wifiStatus.ssid ? `Wi-Fi: ${controls.wifiStatus.ssid} (${sig}%)` : this.t("Wi-Fi connected");
        icons.push(`<i class="bi ${wifiIcon} os-wifi-connected${netClass}" title="${this.escapeAttr(label + netNote)}"></i>`);
      } else if (controls.wifi) {
        const failed = link.phase === "failed" ? wifiLinkWords(link, (key, values) => this.t(key, values)) : null;
        const label = failed || this.t("Wi-Fi disconnected");
        icons.push(`<i class="bi bi-wifi os-wifi-disconnected" title="${this.escapeAttr(label)}"></i>`);
      } else {
        icons.push(`<i class="bi bi-wifi-off os-wifi-off" title="${this.t("Wi-Fi off")}"></i>`);
      }
    } else if (controls.wiredAvailable) {
      icons.push(`<i class="bi bi-ethernet os-wired-disconnected" title="${this.t("Wired disconnected")}"></i>`);
    }

    // Bluetooth connectivity
    if (controls.bluetoothAvailable && controls.bluetooth) {
      const isConnected = Boolean(controls.bluetoothStatus?.connectedDevices?.length);
      const title = isConnected ? `${this.t("Bluetooth connected")}: ${controls.bluetoothStatus.connectedDevices.join(", ")}` : this.t("Bluetooth on");
      icons.push(`<i class="bi bi-bluetooth ${isConnected ? 'os-bluetooth-connected' : 'os-bluetooth-on'}" title="${title}"></i>`);
    }

    // Volume & Audio level
    let volIcon = "bi-volume-up-fill";
    let volClass = "os-vol-high";
    const vol = Number(controls.volume) || 0;
    if (controls.isMuted) {
      volIcon = "bi-volume-mute-fill";
      volClass = "os-vol-muted";
    } else if (vol === 0) {
      volIcon = "bi-volume-off-fill";
      volClass = "os-vol-off";
    } else if (vol <= 50) {
      volIcon = "bi-volume-down-fill";
      volClass = "os-vol-low";
    } else {
      volIcon = "bi-volume-up-fill";
      volClass = "os-vol-high";
    }
    icons.push(`<i class="bi ${volIcon} ${volClass}" title="${this.t("Volume")}: ${controls.isMuted ? this.t("Muted") : `${vol}%`}"></i>`);

    // Battery & External Power state
    const isPluggedIn = Boolean(controls.externalPower?.online || controls.battery?.charging);
    if (controls.battery?.available) {
      const pct = Number(controls.battery.percentage) || 0;
      const isCharging = Boolean(controls.battery.charging);
      const statusText = controls.battery.status || "";
      
      // Battery glyph always represents the actual charge state (full, half, low, charging)
      let battIcon = "bi-battery-full";
      if (pct <= 15) {
        battIcon = isCharging ? "bi-battery-charging" : "bi-battery";
      } else if (pct <= 45) {
        battIcon = isCharging ? "bi-battery-charging" : "bi-battery-half";
      } else if (pct <= 80) {
        battIcon = isCharging ? "bi-battery-charging" : "bi-battery-half";
      } else {
        battIcon = isCharging ? "bi-battery-charging" : "bi-battery-full";
      }
      
      let battClass = "";
      if (isPluggedIn) {
        if (isCharging) {
          battClass = "os-battery-charging";
        } else if (pct >= 95 || /full/i.test(statusText)) {
          battClass = "os-battery-plugged-full";
        } else {
          battClass = "os-battery-charging";
        }
        const stateLabel = isCharging ? this.t("Charging") : this.t("Plugged in");
        icons.push(`<i class="bi ${battIcon} ${battClass}" title="${this.t("Battery")}: ${pct}% (${stateLabel}${statusText ? ` • ${statusText}` : ""})"></i>`);
      } else {
        // Running on battery (discharging)
        if (pct <= 15) {
          battClass = "os-battery-low";
        } else if (pct <= 45) {
          battClass = "os-battery-med";
        } else if (pct <= 80) {
          battClass = "os-battery-good";
        } else {
          battClass = "os-battery-full";
        }
        icons.push(`<i class="bi ${battIcon} ${battClass}" title="${this.t("Battery")}: ${pct}% (${this.t("On battery")})"></i>`);
      }
    } else if (isPluggedIn) {
      icons.push(`<i class="bi bi-plug-fill os-power-online" title="${this.t("External power (Plugged in)")}"></i>`);
    }

    // Settings > Power > Show the battery percentage in the panel.
    if (controls.battery?.available && controls.showBatteryPercent === true) {
      icons.push(`<span class="os-battery-percent">${Math.round(Number(controls.battery.percentage) || 0)}%</span>`);
    }

    const html = icons.join("");
    if (this._lastRenderedHtml !== html) {
      this._lastRenderedHtml = html;
      host.innerHTML = html;
    }
  }
}
