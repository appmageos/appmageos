import { notAppliedText, escapeHtml, ownPicture } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsWindowManager, savePageCopy } from "@appmage/app-sdk/hosting";
import { AgentTriggerController } from "./AgentTriggerController.js";
import { bindQuickAudioControls, projectQuickAudio, quickAudioTargetSchema } from "../../DesktopQuickAudioControls.js";
import { contractError } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { joinWifi, readWifi, WIFI_UNREAD_WORDS, wifiLinkState, wifiLinkWords } from "@appmage/app-sdk/component";
import { controlChannelText, controlChannelCanRetry } from "@appmage/app-sdk/component";
import { OverlayKeyboardNav } from "./overlayKeyboardNav.js";
import { applyMeshTile, meshTileHtml, meshTileState, quickMeshWord, sameMeshTile } from "./QuickMeshTile.js";
import { accountStateSentence, accountStateShort, accountTileSubtitle, devicesSectionHtml, devicesStyles } from "./QuickAccountDevices.js";

export class OsQuickSettings extends DesktopComponentBase {
  quickState = state({
    id: "desktop.quick.state", description: "Quick Settings visibility and internal view, without private account/network content."
  }, function () { return this.readAgentView(); });

  selectView = command({
    id: "desktop.quick.view.select", risk: "local-write", description: "Navigate visible Quick Settings internal panels; does not change hardware or perform a power action.",
    inputSchema: { type: "object", additionalProperties: false, required: ["view"], properties: { view: { type: "string", enum: ["main", "power", "wifi", "bluetooth", "audio", "language", "pro-account", "focus"] } } },
    enabled() { return Boolean(this.active && this.container?.isConnected && this.showPowerView); },
    verify({ view }) { return { passed: this.readAgentView().view === view && this.readAgentView().active, scope: "ui" }; }
  }, async function ({ view }, { signal }) {
    if (!this.active || !this.container?.isConnected || !this.showPowerView) throw contractError("TARGET_NOT_READY", "Quick Settings is not active");
    await this.selectQuickView(view, signal);
    this.applicationContract.notify("desktop.quick.state");
    return this.readAgentView();
  });

  // The AppMage Account tile's devices (AppMageAccountRpc.devices), for the Assistant too.
  accountDevicesState = state({
    id: "desktop.quick.account.devices.state", description: "The devices on the AppMage Account as Quick Settings shows them: each one's name, kind (computer, phone), whether it is this computer, online, link (direct or relayed), battery when reported, last seen and the actions it offers (remote-desktop). No token, address or e-mail."
  }, function () { return this.readAccountDevicesView(); });

  refreshAccountDevices = command({
    id: "desktop.quick.account.devices.refresh", risk: "read", description: "Ask the AppMage Account again which devices are online (skips the 15-second cache) and return the list.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    enabled() { return Boolean(this.container?.isConnected); },
    verify() { return { passed: Boolean(this._accountDevices), scope: "backend-read" }; }
  }, async function () {
    await this.loadAccountDevices({ fresh: true });
    return this.readAccountDevicesView();
  });

  openDeviceRemote = command({
    id: "desktop.quick.account.device.remote.open", risk: "outward", description: "Open remote desktop to another online computer on the AppMage Account: its AppMage Link remote page opens in the browser. Only for a device whose actions include remote-desktop.",
    inputSchema: { type: "object", additionalProperties: false, required: ["deviceId"], properties: { deviceId: { type: "string", maxLength: 128 } } },
    enabled() { return Boolean(this._accountDevices?.devices?.some((d) => d.actions?.includes("remote-desktop"))); },
    verify({ deviceId }, result) { return { passed: result?.opened === true && result.deviceId === deviceId, scope: "browser-open" }; }
  }, async function ({ deviceId }) {
    const device = this._accountDevices?.devices?.find((d) => d.id === deviceId);
    if (!device) throw contractError("TARGET_NOT_FOUND", "No such device on the AppMage Account");
    if (!device.actions?.includes("remote-desktop") || !device.remoteUrl) throw contractError("CONTROL_NOT_ACTIONABLE", "Remote desktop is not available for this device now");
    await this.rpc("DesktopAppRegistryRpc.openUrl", { url: device.remoteUrl });
    this._quickCloseOverlay?.();
    return { opened: true, deviceId: device.id, name: device.name };
  });

  manageAccountDevices = command({
    id: "desktop.quick.account.devices.manage", risk: "local-write", description: "Open Settings › AppMage Account, where the devices on the account are managed.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    enabled() { return Boolean(this.container?.isConnected); },
    verify(_input, result) { return { passed: result?.opened === "settings:proaccount", scope: "app-launch" }; }
  }, async function () {
    await this.openSettingsPanel("proaccount", this._quickCloseOverlay || (() => {}));
    return { opened: "settings:proaccount" };
  });

  // "Try again" beside the control channel (SupernetRpc.retryConnection), for the Assistant too.
  retryControlChannel = command({
    id: "desktop.quick.account.link.retry", risk: "local-write", description: "Try the control channel (this computer's link to its AppMage Account) again now. Checks the internet first and tries nothing without it; safe to repeat.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    enabled() { return Boolean(this.container?.isConnected && controlChannelCanRetry(this.proStatus)); },
    verify(_input, result) { return { passed: typeof result?.result === "string", scope: "backend-read" }; }
  }, async function () { return this.retryAccountLink(); });

  audioState = state({
    id: "desktop.quick.audio.state", description: "Current popup identity and last bounded audio backend snapshot; no network/account content."
  }, function () {
    return { active: this.isQuickAudioReady(), target: this.config?.readTransientTarget?.() || null, snapshot: this._quickAudioSnapshot || null };
  });

  readAudio = command({
    id: "desktop.quick.audio.read", risk: "read", description: "Read fresh system audio values for one exact Quick Settings popup.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target"], properties: { target: quickAudioTargetSchema } },
    enabled() { return this.isQuickAudioReady(); },
    verify({ target }, _result, { signal } = {}) { this.assertQuickAudioTarget(target, signal); return { passed: true, scope: "backend-read" }; }
  }, async function ({ target }, { signal }) { return { target, values: await this.readQuickAudio(target, signal) }; });

  setAudioVolume = command({
    id: "desktop.quick.audio.volume.set", risk: "local-write", description: "Set bounded output/input/category volume percent and verify backend state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "channel", "value"], properties: {
      target: quickAudioTargetSchema, channel: { type: "string", enum: ["output", "input", "media", "notification", "communication", "voice"] }, value: { type: "integer", minimum: 0, maximum: 100 }
    } },
    enabled() { return this.isQuickAudioReady(); },
    verify(args, result, context) { return this.verifyQuickAudio(args, result, context); }
  }, async function ({ target, channel, value }, { signal }) {
    this.assertQuickAudioTarget(target, signal);
    const payload = channel === "output" ? { type: "volume", value } : channel === "input" ? { type: "micVolume", value } : { type: "categoryVolume", category: channel, value };
    const result = await this.rpc("SystemRpc.setSystemControl", payload);
    if (result === false || result?.success === false) throw contractError("CONTROL_FAILED", "Audio backend rejected volume change");
    this.assertQuickAudioTarget(target, signal);
    return { kind: "volume", channel, value };
  });

  setAudioMuted = command({
    id: "desktop.quick.audio.mute.set", risk: "local-write", description: "Set output/input mute explicitly; does not start microphone capture or change wakeword.",
    inputSchema: { type: "object", additionalProperties: false, required: ["target", "channel", "value"], properties: {
      target: quickAudioTargetSchema, channel: { type: "string", enum: ["output", "input"] }, value: { type: "boolean" }
    } },
    enabled() { return this.isQuickAudioReady(); },
    verify(args, result, context) { return this.verifyQuickAudio(args, result, context); }
  }, async function ({ target, channel, value }, { signal }) {
    this.assertQuickAudioTarget(target, signal);
    const result = await this.rpc("SystemRpc.setSystemControl", { type: channel === "output" ? "mute" : "micMute", value });
    if (result === false || result?.success === false) throw contractError("CONTROL_FAILED", "Audio backend rejected mute change");
    this.assertQuickAudioTarget(target, signal);
    return { kind: "mute", channel, value };
  });

  isQuickAudioReady() { return Boolean(this.active && this.container?.isConnected && this.config?.readTransientTarget?.()); }

  assertQuickAudioTarget(target, signal) {
    const current = this.config?.readTransientTarget?.();
    if (signal?.aborted) throw contractError("CANCELLED", "Audio operation cancelled");
    if (!this.isQuickAudioReady()) throw contractError("TARGET_NOT_READY", "Quick Settings is not active");
    if (!current || current.requestId !== target.requestId || current.generation !== target.generation) throw contractError("STALE_TARGET", "Quick Settings popup changed");
  }

  async readQuickAudio(target, signal) {
    this.assertQuickAudioTarget(target, signal);
    const values = projectQuickAudio(await this.rpc("SystemRpc.getSystemControls"));
    this.assertQuickAudioTarget(target, signal);
    this._quickAudioSnapshot = { values, sampledAt: Date.now() };
    this.applicationContract.notify("desktop.quick.audio.state");
    return values;
  }

  async verifyQuickAudio(args, result, { signal } = {}) {
    const deadline = Date.now() + 3000;
    let actual;
    do {
      const values = await this.readQuickAudio(args.target, signal);
      actual = result.kind === "mute" ? values[args.channel]?.muted :
        ["output", "input"].includes(args.channel) ? values[args.channel]?.volume : values.categories[args.channel];
      if (actual === args.value) return { passed: true, scope: "system-audio-readback", actual };
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return { passed: false, scope: "system-audio-readback", actual: actual ?? null };
  }

  async initialize() {
    await super.initialize();

    // AI Agent trigger applet: hotkey-only, zero chat UI (the chat window lives in
    // OsAgentApp.js / org.appmage.Agent). Independent of this panel's activate()/
    // deactivate() lifecycle so the hotkey works whether or not quick settings is open.
    this.agentTrigger = new AgentTriggerController({ rpc: (method, params) => this.rpc(method, params) });
    this.agentTrigger.start();

    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this.settingsChangedHandler = (data) => {
        if (data.name === "quicksettings" && data.settings && this.container) {
          // The saved settings know neither the network's name nor the mode the power service runs: read what is true now.
          this.systemControlsChangedHandler({ type: "settings" });
        }
      };
      socket.on("SETTINGS_CHANGED", this.settingsChangedHandler);
      this.proStatusChangedHandler = (status) => {
        this.proStatus = status;
        if (this.container) this.updateProAccountTile(this.container, status);
      };
      socket.on("pro-status-changed", this.proStatusChangedHandler);
      // A sign-in, a sign-out or a MageLink device connecting changes the devices list.
      this.accountDevicesChangedHandler = () => { if (this.container) this.loadAccountDevices({ fresh: true }); };
      socket.on("appmage-account-changed", this.accountDevicesChangedHandler);
      socket.on("devices-trust-changed", this.accountDevicesChangedHandler);
      // A schedule, an automatic rule or the Assistant changed the focus mode.
      this.focusChangedHandler = (view) => {
        this.focusState = { ...(this.focusState || {}), ...(view || {}) };
        if (this.container) this.updateFocusTile(this.container);
      };
      socket.on("focus-changed", this.focusChangedHandler);

      // A volume drag emits an event per step. Coalesce them into one
      // refresh; audio-only events refresh only the audio controls, so the
      // Wi-Fi/Bluetooth toggles are never re-derived while you drag.
      const AUDIO_TYPES = new Set(["volume", "micVolume", "categoryVolume", "mute", "micMute"]);
      this.systemControlsChangedHandler = (data) => {
        if (!data) return;
        const audioOnly = AUDIO_TYPES.has(data.type);
        this._pendingFullRefresh = this._pendingFullRefresh || !audioOnly;
        clearTimeout(this._liveRefreshTimer);
        this._liveRefreshTimer = setTimeout(() => {
          const audioOnlyRefresh = !this._pendingFullRefresh;
          this._pendingFullRefresh = false;
          this.refreshLiveControls({ audioOnly: audioOnlyRefresh });
        }, 120);
      };
      socket.on("system-controls-changed", this.systemControlsChangedHandler);
      // The Wi-Fi tile's "no internet" / "sign in" line: the one connectivity signal.
      this.onConnectivity(() => this.systemControlsChangedHandler({ type: "connectivity" }));
      socket.on("bluetooth-state-changed", this.systemControlsChangedHandler);
    }
    this._initMediaPlaybackSync();
  }

  _initMediaPlaybackSync() {
    if (this._mediaPlaybackInitialized) return;
    this._mediaPlaybackInitialized = true;

    if (this.appClient?.socket) {
      this._mediaPlaybackSocket = this.appClient.socket;
      this.mediaStateChangedHandler = (data) => {
        if (this._componentDisposed || !data) return;
        this.mediaPlaybackState = {
          ...(this.mediaPlaybackState || {}),
          status: data.status,
          track: data.track,
          title: data.track?.title || "",
          artist: data.track?.artist || data.track?.album || "",
          album: data.track?.album || "",
          artworkUri: data.track?.artworkUri || data.track?.artwork_uri || "",
          isLive: Boolean(data.track?.isLive || data.track?.sourceType === "radio"),
          position: data.position || 0,
          duration: data.duration || 0,
          volume: data.volume ?? 1.0
        };
        this._updateMediaWidget();
      };
      this._mediaPlaybackSocket.on("media-state-changed", this.mediaStateChangedHandler);
    }

    this.rpc("AudioEngineRpc.getPlaybackState").then((data) => {
      if (this._componentDisposed) return;
      if (data && data.track) {
        this.mediaPlaybackState = {
          status: data.status,
          track: data.track,
          title: data.track?.title || "",
          artist: data.track?.artist || data.track?.album || "",
          album: data.track?.album || "",
          artworkUri: data.track?.artworkUri || "",
          isLive: Boolean(data.track?.isLive || data.track?.sourceType === "radio"),
          position: data.position || 0,
          volume: data.volume ?? 1.0
        };
        this._updateMediaWidget();
      }
    }).catch(() => {});

    try {
      this.mediaChannel = new BroadcastChannel("appmage_media_bus");
      this.mediaChannel.onmessage = (e) => {
        if (this._componentDisposed) return;
        const { type, ...data } = e.data || {};
        if (type === "state") {
          this.mediaPlaybackState = { ...(this.mediaPlaybackState || {}), ...data };
          this._updateMediaWidget();
        }
      };
      this.mediaChannel.postMessage({ type: "cmd:query_state" });
    } catch (e) {
      this.log.warn("Media BroadcastChannel error:", e);
    }
  }


  _formatMediaTime(sec) {
    if (!sec || isNaN(sec) || !isFinite(sec)) return "0:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem.toString().padStart(2, "0")}`;
  }

  _updateMediaWidget() {
    if (!this.container) return;
    const card = this.container.querySelector("#quick-media-widget");
    if (!card) return;

    const state = this.mediaPlaybackState || {};
    const hasMedia = Boolean(state.title);

    if (!hasMedia || state.status === "idle") {
      card.classList.add("hidden");
      return;
    }

    card.classList.remove("hidden");
    const artEl = card.querySelector(".quick-media-art");
    const titleEl = card.querySelector(".quick-media-title");
    const artistEl = card.querySelector(".quick-media-artist");
    const playBtnIcon = card.querySelector(".quick-media-btn-play i");
    const seekRow = card.querySelector(".quick-media-seek-row");
    const seekSlider = card.querySelector(".quick-media-seek-slider");
    const posEl = card.querySelector(".quick-media-time-pos");
    const durEl = card.querySelector(".quick-media-time-dur");

    if (artEl) {
      artEl.innerHTML = ownPicture(state.artworkUri) ? `<img src="${escapeHtml(ownPicture(state.artworkUri))}" alt="Art">` : `<i class="bi ${state.isLive ? 'bi-broadcast' : 'bi-music-note-beamed'}"></i>`;
    }
    if (titleEl) {
      titleEl.textContent = state.title || this.t("AppMageOS Media");
      titleEl.title = state.title || "";
    }
    if (artistEl) {
      artistEl.textContent = state.artist || this.t("Media Player"); artistEl.toggleAttribute("data-i18n-skip", Boolean(state.artist));
      artistEl.title = state.artist || "";
    }
    if (playBtnIcon) {
      playBtnIcon.className = `bi ${state.status === "playing" || state.status === "loading" ? "bi-pause-fill" : "bi-play-fill"}`;
    }

    if (seekRow) {
      if (state.isLive) {
        seekRow.classList.add("hidden");
      } else {
        seekRow.classList.remove("hidden");
        const dur = (typeof state.duration === "number" && isFinite(state.duration)) ? state.duration : 0;
        const pos = (typeof state.position === "number" && isFinite(state.position)) ? state.position : 0;

        if (seekSlider && !this._isUserScrubbingMedia) {
          seekSlider.max = dur > 0 ? dur.toString() : "100";
          seekSlider.value = pos.toString();
        }
        if (posEl) posEl.textContent = this._formatMediaTime(pos);
        if (durEl) durEl.textContent = this._formatMediaTime(dur);
      }
    }

    const prevBtn = card.querySelector(".quick-media-btn-prev");
    const nextBtn = card.querySelector(".quick-media-btn-next");
    const disableNav = Boolean(state.isLive && (!state.queue || state.queue.length <= 1));
    if (prevBtn) {
      prevBtn.disabled = disableNav;
      prevBtn.style.opacity = disableNav ? "0.35" : "1";
      prevBtn.style.pointerEvents = disableNav ? "none" : "auto";
      prevBtn.title = this.t(disableNav ? "Not Available for Live Radio" : "Previous");
    }
    if (nextBtn) {
      nextBtn.disabled = disableNav;
      nextBtn.style.opacity = disableNav ? "0.35" : "1";
      nextBtn.style.pointerEvents = disableNav ? "none" : "auto";
      nextBtn.title = this.t(disableNav ? "Not Available for Live Radio" : "Next");
    }
  }

  /** The card shows the Media app's player, so its buttons act on that one. */
  async _mediaControl(action, extra = {}) {
    try {
      const result = await this.rpc("MediaPlaybackRpc.control", { action, player: "org.appmage.Media", ...extra });
      if (result && !result.ok) this.log.info("Media control had no effect", { action, code: result.code });
    } catch (error) { this.log.warn("Media control failed", { action, error: error?.message }); }
  }

  _openMediaApp() {
    this._quickCloseOverlay?.();
    this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Media" }).catch(() => {});
  }

  // ComponentBase calls this automatically on every socket (re)connect. See
  // its comment for the full rationale -- this component's toggle buttons
  // (wifi/bluetooth/power-mode/night-light/airplane) reflect whatever state
  // was fetched once at render() time; after a user-session-server restart
  // that display goes stale (confirmed live 2026-08-19: toggles visually
  // flipped on click but had no real effect). Reuses the same handler
  // SETTINGS_CHANGED already drives, so this is the exact same code path as
  // a normal live settings update, not a separate one-off refresh.
  async onReconnect() {
    if (!this.container) return;
    try {
      const controls = await this.rpc("SystemRpc.getSystemControls");
      this.settingsChangedHandler?.({ name: "quicksettings", settings: controls });
    } catch (err) {
      this.log.warn("Failed to refresh system controls on reconnect:", err);
    }
    try {
      const proStatus = await this.rpc("SupernetRpc.getStatus");
      this.proStatus = proStatus;
      this.updateProAccountTile(this.container, proStatus);
    } catch (err) {
      this.log.warn("Failed to refresh pro status on reconnect:", err);
    }
    this.loadAccountDevices({ fresh: true });
  }

  onLanguageChanged() {
    if (!this.container) return;
    const root = this.container;
    const tx = this.appClient?.tx || window.translationManager;
    if (tx?.applyTranslations) {
      tx.applyTranslations(root);
    }

    // Update dynamic button titles
    const screenshot = root.querySelector("#quick-screenshot");
    if (screenshot) screenshot.title = this.t("Screenshot");
    const settingsBtn = root.querySelector("#quick-settings-trigger");
    if (settingsBtn) settingsBtn.title = this.t("Settings");
    const lockBtn = root.querySelector("#quick-lock");
    if (lockBtn) lockBtn.title = this.t("Lock Screen");
    const powerBtn = root.querySelector("#quick-power");
    if (powerBtn) powerBtn.title = this.t("Session & Power");

    // Update Sliders aria-labels
    const volSlider = root.querySelector("#volume-slider");
    if (volSlider) volSlider.setAttribute("aria-label", this.t("Volume"));
    const micSlider = root.querySelector("#mic-slider");
    if (micSlider) micSlider.setAttribute("aria-label", this.t("Microphone"));
    const briSlider = root.querySelector("#brightness-slider");
    if (briSlider) briSlider.setAttribute("aria-label", this.t("Brightness"));

    // Update Toggle Labels
    const wifiLabel = root.querySelector("#toggle-wifi .toggle-label");
    if (wifiLabel) {
      const small = wifiLabel.querySelector("small");
      const sub = small ? small.outerHTML : "";
      wifiLabel.innerHTML = `${this.t("Wi-Fi")}<br>${sub}`;
    }
    const btLabel = root.querySelector("#toggle-bluetooth .toggle-label");
    if (btLabel) {
      const small = btLabel.querySelector("small");
      const sub = small ? small.outerHTML : "";
      btLabel.innerHTML = `${this.t("Bluetooth")}<br>${sub}`;
    }
    const pmLabel = root.querySelector("#toggle-power-mode .toggle-label");
    if (pmLabel) {
      pmLabel.innerHTML = `${this.t("Power Mode")}<br><small>${this.powerModeName(this._powerMode)}</small>`;
    }
    const nlLabel = root.querySelector("#toggle-night-light .toggle-label");
    if (nlLabel) nlLabel.innerHTML = `${this.t("Night Light")}<br>${nlLabel.querySelector("small")?.outerHTML || ""}`;
    const themeLabel = root.querySelector("#toggle-theme .toggle-label");
    if (themeLabel) {
      themeLabel.textContent = this.t("Dark Style");
    }
    const langLabel = root.querySelector("#quick-language .toggle-label");
    if (langLabel) {
      langLabel.innerHTML = `${this.t("Language")}<br><small>${this.escapeHtml((document.documentElement.lang || "en").toUpperCase())}</small>`;
    }
    const apLabel = root.querySelector("#toggle-airplane .toggle-label");
    if (apLabel) apLabel.textContent = this.t("Airplane Mode");
    this.updateProAccountTile(root, this.proStatus || {});
  }

  resetToMainView() {
    this._quickViewGeneration = (this._quickViewGeneration || 0) + 1;
    if (!this.container) return;
    const detail = this.container.querySelector("#quick-detail");
    if (detail) {
      this.releaseCommandBindings(detail);
      detail.classList.add("hidden");
      detail.dataset.kind = "";
      detail.innerHTML = "";
    }
    const sliders = this.container.querySelector(".os-sliders-container");
    if (sliders) sliders.classList.remove("hidden");
    const grid = this.container.querySelector(".os-quick-grid");
    if (grid) grid.classList.remove("hidden");
    this.applicationContract?.notify("desktop.quick.state");
  }

  readAgentView() {
    const detail = this.container?.querySelector("#quick-detail");
    return { active: Boolean(this.active && this.container?.isConnected),
      view: detail && !detail.classList.contains("hidden") ? detail.dataset.kind || "unknown" : "main" };
  }

  async selectQuickView(view, signal) {
    this.resetToMainView();
    const generation = this._quickViewGeneration;
    const assertCurrent = () => {
      if (signal?.aborted || !this.active || generation !== this._quickViewGeneration)
        throw contractError("STALE_TARGET", "Quick Settings navigation was replaced or cancelled");
    };
    assertCurrent();
    if (view === "power") this.showPowerView();
    else if (view === "wifi") await this.showWifiView(assertCurrent);
    else if (view === "bluetooth") await this.showBluetoothView(assertCurrent);
    else if (view === "audio") await this.showAudioOutputView(assertCurrent);
    else if (view === "language") this.showLanguageDetail(this.container, this._quickCloseOverlay);
    else if (view === "pro-account") this.showProAccountDetail(this.container, this.proStatus || {}, this._quickCloseOverlay);
    else if (view === "focus") this.showFocusDetail(this.container);
    else if (view !== "main") throw contractError("INVALID_COMMAND_INPUT", "Unknown Quick Settings view");
    assertCurrent();
  }

  bindQuickNavigation(element, view) {
    if (!element) return;
    if (this.applicationContract) this.bindCommand(element, { commandId: "desktop.quick.view.select",
      input: () => ({ view: this.readAgentView().view === view ? "main" : view }),
      control: { id: `desktop.quick.view.${view}`, role: "button", operation: "activate",
        accessibleName: element.title || element.textContent?.trim() || this.t(view), view: "quick",
        stateReader: () => ({ selected: this.readAgentView().view === view }) } });
    else element.addEventListener("click", () => this.selectQuickView(this.readAgentView().view === view ? "main" : view).catch(error => this.log.warn("Quick Settings navigation failed", { code: error.code })));
  }

  activate() {
    this.active = true;
    this.resetToMainView();
    this.bindQuickAudioControls(this.container);
    this.registerActiveListeners();
    this.onLanguageChanged();
    this.refreshLiveControls();
    this.refreshMeshTile();
    this.loadAccountDevices();
    this.accountLinkOpened();
    // Opened from the keyboard (Super+S): start on the first control, so Tab and the arrows work at once.
    requestAnimationFrame(() => { if (this.active) this.keyboardNav?.focusFirst(); });
  }

  /**
   * The mesh tile again on each opening (render() runs once per page). A changed tile is
   * updated in place; one that appears (the mesh started) or goes (meshd stopped) re-renders.
   */
  async refreshMeshTile() {
    const next = meshTileState(await this.rpc("MeshRpc.status").catch(() => null), (k, r) => this.t(k, r));
    if (!this.active || sameMeshTile(next, this.meshTile)) return;
    const button = this.container?.querySelector("#quick-mesh");
    if (next && button) {
      this.meshTile = next;
      applyMeshTile(button, next);
      return;
    }
    await this.redraw();
  }

  /**
   * A redraw of the panel the page already shows. render() only builds a panel; the new one must take
   * the old one's place, or the old one stays on screen while everything (the power page, the mesh tile)
   * goes to the unseen new one (0.3.0 test laptop, 2026-12-19: on the first login the mesh joined while the
   * panel was drawn, and the power button and mesh tile stayed dead until the next login).
   */
  async redraw() {
    const previous = this.container;
    const next = await this.render();
    if (previous && previous !== next && previous.isConnected) previous.replaceWith(next);
    if (this.active) {
      this.bindQuickAudioControls(next);
      this.refreshLiveControls();
    }
    return next;
  }

  batteryPillHtml(controls) {
    if (!controls?.battery?.available && !controls?.externalPower?.available) return `<div class="os-quick-battery-pill hidden"></div>`;
    if (controls.battery?.available) {
      const pct = Number(controls.battery.percentage) || 0;
      const charging = Boolean(controls.battery.charging);
      let icon = "bi-battery-full";
      let cls = "";
      if (charging) { icon = "bi-battery-charging"; cls = "os-battery-charging"; }
      else if (pct <= 15) { icon = "bi-battery"; cls = "os-battery-low"; }
      else if (pct <= 45) { icon = "bi-battery-half"; }
      else if (pct <= 80) { icon = "bi-battery-half"; }
      else { icon = "bi-battery-full"; }
      const stateLabel = charging ? this.t("Charging") : "";
      return `
        <div class="os-quick-battery-pill">
          <i class="bi ${icon} ${cls}"></i>
          <span>${pct}%${stateLabel ? ` • ${stateLabel}` : ""}</span>
        </div>
      `;
    }
    return `
      <div class="os-quick-battery-pill">
        <i class="bi bi-plug-fill os-power-online"></i>
        <span>${controls.externalPower?.online ? this.t('Plugged in') : this.t('On battery')}</span>
      </div>
    `;
  }

  applyAudioControls(controls) {
    const volSlider = this.container.querySelector("#volume-slider");
    if (volSlider && controls.volume !== undefined && document.activeElement !== volSlider) volSlider.value = controls.volume;
    const micSlider = this.container.querySelector("#mic-slider");
    if (micSlider && controls.micVolume !== undefined && document.activeElement !== micSlider) micSlider.value = controls.micVolume;
    const volIcon = this.container.querySelector("#quick-volume-icon");
    if (volIcon) {
      const vol = Number(controls.volume) || 0;
      if (controls.isMuted) volIcon.className = "bi bi-volume-mute-fill os-vol-muted";
      else if (vol === 0) volIcon.className = "bi bi-volume-off-fill os-vol-off";
      else if (vol <= 50) volIcon.className = "bi bi-volume-down-fill os-vol-low";
      else volIcon.className = "bi bi-volume-up-fill os-vol-high";
    }
    const micIcon = this.container.querySelector("#quick-mic-icon");
    if (micIcon) micIcon.className = `bi ${controls.isMicMuted ? "bi-mic-mute-fill os-mic-muted" : "bi-mic-fill"}`;
  }

  /**
   * The power page shows Suspend from the latest controls, not the ones read when Quick
   * Settings was drawn (turning Allow suspend off left Suspend here). Redrawn when it is open.
   */
  applyPowerControls(controls) {
    const before = this.quickControls?.canSuspend;
    this.quickControls = { ...(this.quickControls || {}), ...controls };
    const detail = this.container?.querySelector?.("#quick-detail");
    if (before !== controls.canSuspend && detail?.dataset.kind === "power" && !detail.classList.contains("hidden")) this.showPowerView?.();
  }

  /** True when the network needs a sign-in page (the one connectivity signal says "blocked"). */
  needsNetworkSignIn(controls) {
    return controls?.connectivity?.state === "blocked";
  }

  /** Shows or hides "Sign in to this network" on every controls refresh (connectivity changes included). */
  applyNetworkSignIn(controls) {
    this.container?.querySelector?.("#quick-network-sign-in")?.classList.toggle("hidden", !this.needsNetworkSignIn(controls));
    this.container?.querySelector?.("#quick-no-internet")?.classList.toggle("hidden", !this.hasNoInternet(controls));
  }

  /** Connected to a network that does not reach the internet, by the one connectivity signal. */
  hasNoInternet(controls) {
    return controls?.connectivity?.state === "unavailable" && Boolean(controls.wiredConnected || controls.wifiStatus?.connected);
  }

  /** Opens the portal's sign-in page in the Browser; the server takes the address from the signal. */
  async openNetworkSignIn() {
    try {
      return await this.rpc("PlatformRpc.openNetworkSignIn");
    } catch (error) {
      this.log.warn("Network sign-in page not opened", { code: error?.code, message: error?.message });
      return null;
    }
  }

  /** A page of Quick Settings that could not be read: the reason in words, and Try again. */
  showDetailProblem(detail, kind, message, error, retry) {
    this.log.warn("A page of Quick Settings could not be read", { kind, error: error?.message });
    if (detail.dataset.kind !== kind || detail.classList.contains("hidden")) return;
    const line = detail.querySelector(".quick-detail-loading");
    if (!line) return;
    line.setAttribute("role", "alert");
    line.textContent = this.t(message);
    line.after(this.button("quick-detail-footer quick-detail-retry", escapeHtml(this.t("Try again")), () => { retry(); }));
  }

  /** Connect or disconnect one device: its row says what is going on, and how it ended. */
  async toggleBluetoothDevice(button) {
    if (button.disabled) return;
    const status = button.querySelector(".quick-bt-status"), connected = button.dataset.connected === "true";
    button.disabled = true;
    status.textContent = this.t(connected ? "Disconnecting…" : "Connecting…");
    try {
      const result = await this.rpc(connected ? "SystemRpc.disconnectBluetoothDevice" : "SystemRpc.connectBluetoothDevice", { address: button.dataset.btAddress });
      if (result === false || result?.success === false) throw new Error(result?.error || "Refused");
      button.dataset.connected = String(!connected);
      button.classList.toggle("active", !connected);
      status.textContent = this.t(connected ? "Connect" : "Connected");
    } catch (error) {
      this.log.warn("Bluetooth device action failed", { connected, error: error?.message });
      status.textContent = this.t(connected ? "Couldn't disconnect" : "Couldn't connect");
    } finally {
      button.disabled = false;
    }
  }

  async switchPowerMode(button) {
    const show = (mode) => {
      button.classList.toggle("active", mode === "power-saver");
      button.querySelector("small").textContent = this.powerModeName(mode);
    };
    const mode = button.classList.contains("active") ? "balanced" : "power-saver", before = this._powerMode;
    show(mode);
    const answer = await this.rpc("SystemRpc.setSystemControl", { type: "powerMode", value: mode }).catch(() => null);
    if (answer?.ok) return;
    show(answer?.observed?.powerMode || before); // what the computer has
    this.refreshLiveControls();
  }

  /** The words for a power mode; the last one is remembered for a change of language. */
  powerModeName(mode) {
    this._powerMode = mode;
    return this.t({ "power-saver": "Power Saver", performance: "Performance" }[mode] || "Balanced");
  }

  /** Refused: the reason stands under the slider, which goes back to the real level. */
  async changeBrightness(value, slider) {
    const problem = this.container?.querySelector("#brightness-problem");
    try {
      await this.rpc("SystemRpc.setSystemControl", { type: "brightness", value });
      if (problem) problem.hidden = true;
    } catch (error) {
      if (problem) { problem.textContent = this.t(error?.message || "That didn't work. Try again."); problem.hidden = false; }
      const controls = await this.rpc("SystemRpc.getSystemControls").catch(() => null);
      if (Number.isFinite(controls?.brightness)) slider.value = controls.brightness;
    }
  }

  /** On by times or the sunset does nothing visible at noon, so the tile says when it starts. */
  nightLightState({ nightLight, nightLightStarts } = {}) {
    if (!nightLight) return this.t("Off");
    if (nightLightStarts === "sunset") return this.t("From sunset");
    return nightLightStarts ? this.t("From {time}", { time: nightLightStarts }) : this.t("On");
  }

  async refreshLiveControls({ audioOnly = false } = {}) {
    try {
      const controls = await this.rpc("SystemRpc.getSystemControls");
      if (controls && this.container && audioOnly) {
        this._quickAudioSnapshot = { values: projectQuickAudio(controls), sampledAt: Date.now() };
        this.applicationContract?.notify("desktop.quick.audio.state");
        this.applyAudioControls(controls);
        return;
      }
      if (controls && this.container) {
        this._quickAudioSnapshot = { values: projectQuickAudio(controls), sampledAt: Date.now() };
        this.applicationContract?.notify("desktop.quick.audio.state");
        this.applyPowerControls(controls);
        this.applyNetworkSignIn(controls);
        const volSlider = this.container.querySelector("#volume-slider");
        if (volSlider && controls.volume !== undefined && document.activeElement !== volSlider) volSlider.value = controls.volume;
        const micSlider = this.container.querySelector("#mic-slider");
        if (micSlider && controls.micVolume !== undefined && document.activeElement !== micSlider) micSlider.value = controls.micVolume;
        const briSlider = this.container.querySelector("#brightness-slider");
        if (briSlider && controls.brightness !== undefined && document.activeElement !== briSlider) briSlider.value = controls.brightness;

        const volIcon = this.container.querySelector("#quick-volume-icon");
        if (volIcon) {
          const vol = Number(controls.volume) || 0;
          if (controls.isMuted) volIcon.className = "bi bi-volume-mute-fill os-vol-muted";
          else if (vol === 0) volIcon.className = "bi bi-volume-off-fill os-vol-off";
          else if (vol <= 50) volIcon.className = "bi bi-volume-down-fill os-vol-low";
          else volIcon.className = "bi bi-volume-up-fill os-vol-high";
        }

        const micIcon = this.container.querySelector("#quick-mic-icon");
        if (micIcon) {
          micIcon.className = `bi ${controls.isMicMuted ? 'bi-mic-mute-fill os-mic-muted' : 'bi-mic-fill'}`;
        }

        const battHost = this.container.querySelector(".os-quick-battery-pill");
        if (battHost) {
          battHost.outerHTML = this.batteryPillHtml(controls);
        }

        const wifiBtn = this.container.querySelector("#toggle-wifi");
        if (wifiBtn) {
          wifiBtn.classList.toggle("active", !!controls.wifi);
          const icon = wifiBtn.querySelector(".toggle-icon i");
          if (icon) icon.className = `bi ${this.wifiSignalIconClass(controls.wifiStatus)}`;
          const sub = wifiBtn.querySelector(".toggle-label small");
          if (sub) sub.textContent = this.wifiSubtitle(controls);
        }
        this.applyWifiRows(controls.wifiStatus);

        const btBtn = this.container.querySelector("#toggle-bluetooth");
        if (btBtn) {
          btBtn.classList.toggle("active", !!controls.bluetooth);
          const sub = btBtn.querySelector(".toggle-label small");
          if (sub) sub.textContent = controls.bluetooth ? this.t("Active") : this.t("Off");
        }

        const nlBtn = this.container.querySelector("#toggle-night-light");
        if (nlBtn) {
          nlBtn.classList.toggle("active", !!controls.nightLight);
          const sub = nlBtn.querySelector(".toggle-label small");
          if (sub) sub.textContent = this.nightLightState(controls);
        }

        const pmBtn = this.container.querySelector("#toggle-power-mode");
        if (pmBtn) {
          pmBtn.classList.toggle("active", controls.powerMode === "power-saver");
          const sub = pmBtn.querySelector(".toggle-label small");
          if (sub) sub.textContent = this.powerModeName(controls.powerMode);
        }

        const apBtn = this.container.querySelector("#toggle-airplane");
        if (apBtn) {
          apBtn.classList.toggle("active", !!controls.airplane);
        }

        const cats = controls.categoryVolumes || {};
        const mediaSl = this.container.querySelector("#category-media-slider");
        if (mediaSl && cats.media !== undefined && document.activeElement !== mediaSl) mediaSl.value = cats.media;
        const notifSl = this.container.querySelector("#category-notification-slider");
        if (notifSl && cats.notification !== undefined && document.activeElement !== notifSl) notifSl.value = cats.notification;
        const commSl = this.container.querySelector("#category-comm-slider");
        if (commSl && cats.communication !== undefined && document.activeElement !== commSl) commSl.value = cats.communication;
        const voiceSl = this.container.querySelector("#category-voice-slider");
        if (voiceSl && cats.voice !== undefined && document.activeElement !== voiceSl) voiceSl.value = cats.voice;
      }
    } catch {}
  }

  deactivate() {
    clearTimeout(this._linkRefresh);
    this.active = false;
    this._quickAudioBindings?.dispose();
    this._quickAudioBindings = null;
    this.resetToMainView();
    this.unregisterActiveListeners();
  }

  bindQuickAudioControls(root) {
    this._quickAudioBindings?.dispose();
    this._quickAudioBindings = bindQuickAudioControls(this, root);
    return Boolean(this._quickAudioBindings);
  }

  registerActiveListeners() {
    this.requestClose = () => {
      window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
    };
  }

  unregisterActiveListeners() {
    this.requestClose = null;
  }

  /** The agent controls registered for elements inside `root` (an old panel being replaced). */
  releaseControlsIn(root) {
    if (!root) return;
    for (const [id, element] of [...(this._agentControlElements || [])]) if (root.contains?.(element)) this.unregisterAgentControl(id);
  }

  async render() {
    this.applyStyles();

    // A redraw (the mesh tile appearing while the panel is drawn, refreshMeshTile) builds the new panel
    // while the old one is still on screen: release the old panel's controls first, or the new buttons'
    // ids collide and the redraw stops half-done (0.3.0 test laptop: power button dead, mesh tile stale).
    this.releaseControlsIn(this.container);
    const root = this.el("section", "os-quick-settings glass");
    this.container = root;
    // Arrow keys move between the toggles and controls; Enter/Space press them.
    this.keyboardNav?.detach();
    this.keyboardNav = new OverlayKeyboardNav(root).attach();
    root.addEventListener("click", (e) => {
      if (e.target === root) {
        if (this.requestClose) this.requestClose();
      }
    });

    const activeTheme = document.documentElement.getAttribute("data-bs-theme") || "dark";

    let controls = { volume: 50, micVolume: 50, brightness: 70, isMuted: false, isMicMuted: false, wifi: true, bluetooth: false, powerMode: "balanced", nightLight: false };
    // The focus mode tile; asked in parallel with the controls, never on its own.
    const focusPromise = this.rpc("NotificationRpc.getFocus").catch(() => null);
    // The mesh tile (§7.6 status object), asked in parallel too.
    const meshPromise = this.rpc("MeshRpc.status").catch(() => null);
    try {
      controls = await this.rpc("SystemRpc.getSystemControls");
    } catch (err) {
      this.log.warn("Failed to fetch system controls:", err);
    }
    this.quickControls = controls;
    const proStatus = await this.rpc("SupernetRpc.getStatus").catch(() => ({
      enrolled: false,
      agentConnected: false,
      remoteAccessEnabled: false,
      supernet: { ok: false, code: "MESH_UNAVAILABLE" }
    }));
    this.proStatus = proStatus;
    this.focusState = await focusPromise;
    this.meshTile = meshTileState(await meshPromise, (k, r) => this.t(k, r));
    const proTileState = this.getProTileState(proStatus);

    root.innerHTML = `
      <div class="os-quick-row">
        ${this.batteryPillHtml(controls)}
        <!-- Session controls always pushed to the right -->
        <div class="os-quick-session-controls">
          <button class="icon-control-btn" id="quick-screenshot" title="${this.t('Screenshot')}"><i class="bi bi-crop"></i></button>
          <button class="icon-control-btn" id="quick-settings-trigger" title="${this.t('Settings')}"><i class="bi bi-gear"></i></button>
          <button class="icon-control-btn" id="quick-lock" title="${this.t('Lock Screen')}"><i class="bi bi-lock"></i></button>
          <button class="icon-control-btn" id="quick-power" title="${this.t('Session & Power')}"><i class="bi bi-power"></i></button>
        </div>
      </div>

      <!-- The network needs a sign-in (captive portal); opens its page in the Browser -->
      <button type="button" class="os-quick-network-sign-in ${this.needsNetworkSignIn(controls) ? '' : 'hidden'}" id="quick-network-sign-in">
        <i class="bi bi-box-arrow-in-right"></i>
        <span><strong>${this.t('Sign in to this network')}</strong><small>${this.t('Open sign-in page')}</small></span>
        <i class="bi bi-chevron-right"></i>
      </button>

      <!-- Connected, but the internet can't be reached -->
      <div class="os-quick-network-sign-in os-quick-no-internet ${this.hasNoInternet(controls) ? '' : 'hidden'}" id="quick-no-internet" role="status">
        <i class="bi bi-exclamation-triangle"></i>
        <span><strong>${this.t('No internet')}</strong><small>${this.t('You are connected to the network, but the internet cannot be reached. This is checked again by itself.')}</small></span>
      </div>

      <!-- Now Playing Media Widget (macOS Control Center / Windows 11 Action Center style) -->
      <div class="os-quick-media-card ${this.mediaPlaybackState?.title && this.mediaPlaybackState?.status !== 'idle' ? '' : 'hidden'}" id="quick-media-widget">
        <div class="quick-media-top-row">
          <div class="quick-media-art" title="${this.t('Open Media Player')}">
            ${ownPicture(this.mediaPlaybackState?.artworkUri) ? `<img src="${escapeHtml(ownPicture(this.mediaPlaybackState.artworkUri))}" alt="Art">` : `<i class="bi ${this.mediaPlaybackState?.isLive ? 'bi-broadcast' : 'bi-music-note-beamed'}"></i>`}
          </div>
          <div class="quick-media-info" role="button" tabindex="0" title="${this.t('Open Media Player')}" aria-label="${this.t('Open Media Player')}">
            <div class="quick-media-title" title="${this.escapeHtml(this.mediaPlaybackState?.title || '')}">${this.escapeHtml(this.mediaPlaybackState?.title || 'No Media Playing')}</div>
            <div class="quick-media-artist" title="${this.escapeHtml(this.mediaPlaybackState?.artist || '')}" ${this.mediaPlaybackState?.artist ? "data-i18n-skip" : ""}>${this.escapeHtml(this.mediaPlaybackState?.artist || 'AppMageOS Media')}</div>
          </div>
          <div class="quick-media-controls">
            <button type="button" class="icon-control-btn quick-media-btn-prev" title="${this.t('Previous')}">
              <i class="bi bi-skip-start-fill"></i>
            </button>
            <button type="button" class="icon-control-btn quick-media-btn-play" title="${this.t('Play / Pause')}">
              <i class="bi ${this.mediaPlaybackState?.status === 'playing' || this.mediaPlaybackState?.status === 'loading' ? 'bi-pause-fill' : 'bi-play-fill'}"></i>
            </button>
            <button type="button" class="icon-control-btn quick-media-btn-next" title="${this.t('Next')}">
              <i class="bi bi-skip-end-fill"></i>
            </button>
          </div>
        </div>

        <!-- Seek Progress Bar (hidden for live broadcast) -->
        <div class="quick-media-seek-row ${this.mediaPlaybackState?.isLive ? 'hidden' : ''}">
          <span class="quick-media-time quick-media-time-pos">${this._formatMediaTime(this.mediaPlaybackState?.position)}</span>
          <input type="range" class="quick-media-seek-slider" min="0" max="${escapeHtml((this.mediaPlaybackState?.duration && isFinite(this.mediaPlaybackState.duration)) ? this.mediaPlaybackState.duration : 100)}" value="${escapeHtml(this.mediaPlaybackState?.position || 0)}" step="0.1" aria-label="${this.t('Seek')}">
          <span class="quick-media-time quick-media-time-dur">${this._formatMediaTime(this.mediaPlaybackState?.duration)}</span>
        </div>
      </div>

      <!-- Power sub-view — shown via #quick-detail, not inline -->

      <div class="os-sliders-container">
        <div class="slider-row">
          <i class="bi ${controls.isMuted ? 'bi-volume-mute-fill' : 'bi-volume-up-fill'}" style="cursor: pointer;" id="quick-volume-icon"></i>
          <input type="range" class="quick-slider" id="volume-slider" value="${controls.volume}" aria-label="${this.t('Volume')}">
          <button type="button" class="win-btn" id="toggle-volume-categories" title="${this.t('Category Volumes')}" style="background: transparent; border: none; color: inherit; padding: 2px 6px; cursor: pointer; opacity: 0.75; display: flex; align-items: center;">
            <i class="bi bi-sliders"></i>
          </button>
          <button type="button" class="quick-audio-outputs" id="quick-audio-outputs" title="${this.t('Sound Output')}" aria-label="${this.t('Sound Output')}">
            <i class="bi bi-chevron-right"></i>
          </button>
        </div>
        <div class="os-volume-categories hidden" id="quick-volume-categories" style="display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; background: color-mix(in srgb, var(--os-text-primary) 4%, transparent); border-radius: var(--os-radius-sm); margin: 4px 0 8px 0; border: 1px solid color-mix(in srgb, var(--os-text-primary) 6%, transparent);">
          <div class="slider-row" style="margin: 0;">
            <i class="bi bi-music-note-beamed" title="${this.t('Media')}"></i>
            <input type="range" class="quick-slider" id="category-media-slider" value="${controls.categoryVolumes?.media ?? controls.volume}" aria-label="${this.t('Media')}">
          </div>
          <div class="slider-row" style="margin: 0;">
            <i class="bi bi-bell-fill" title="${this.t('Notifications & Ring')}"></i>
            <input type="range" class="quick-slider" id="category-notification-slider" value="${controls.categoryVolumes?.notification ?? 80}" aria-label="${this.t('Notifications & Ring')}">
          </div>
          <div class="slider-row" style="margin: 0;">
            <i class="bi bi-telephone-fill" title="${this.t('Calls')}"></i>
            <input type="range" class="quick-slider" id="category-comm-slider" value="${controls.categoryVolumes?.communication ?? 90}" aria-label="${this.t('Calls')}">
          </div>
          <div class="slider-row" style="margin: 0;">
            <i class="bi bi-chat-quote-fill" title="${this.t('Voice Assistant')}"></i>
            <input type="range" class="quick-slider" id="category-voice-slider" value="${controls.categoryVolumes?.voice ?? 85}" aria-label="${this.t('Voice Assistant')}">
          </div>
        </div>
        <div class="slider-row">
          <i class="bi ${controls.isMicMuted ? 'bi-mic-mute-fill' : 'bi-mic-fill'}" style="cursor: pointer;" id="quick-mic-icon"></i>
          <input type="range" class="quick-slider" id="mic-slider" value="${controls.micVolume}" aria-label="${this.t('Microphone')}">
        </div>
        <div class="slider-row ${controls.brightnessAvailable ? '' : 'hidden'}">
          <i class="bi bi-brightness-high-fill"></i>
          <input type="range" class="quick-slider" id="brightness-slider" value="${controls.brightness}" aria-label="${this.t('Brightness')}">
        </div>
        <p class="quick-slider-problem" id="brightness-problem" role="status" hidden></p>
      </div>

      <div class="os-quick-grid">
        <!-- Wi-Fi split toggle -->
        <div class="grid-split-btn ${controls.wifi ? 'active' : ''} ${controls.wifiAvailable ? '' : 'hidden'}" id="toggle-wifi">
          <button class="split-main">
            <div class="toggle-icon"><i class="bi ${this.wifiSignalIconClass(controls.wifiStatus)}"></i></div>
            <div class="toggle-label">${this.t('Wi-Fi')}<br><small>${this.escapeHtml(this.wifiSubtitle(controls))}</small></div>
          </button>
          <div class="split-divider"></div>
          <button aria-label="Wi-Fi networks" data-i18n-aria-label="Wi-Fi networks" class="split-arrow"><i class="bi bi-chevron-right"></i></button>
        </div>

        <!-- Bluetooth split toggle -->
        <div class="grid-split-btn ${controls.bluetooth ? 'active' : ''} ${controls.bluetoothAvailable ? '' : 'hidden'}" id="toggle-bluetooth">
          <button class="split-main">
            <div class="toggle-icon"><i class="bi bi-bluetooth"></i></div>
            <div class="toggle-label">${this.t('Bluetooth')}<br><small>${controls.bluetooth ? this.t('Active') : this.t('Off')}</small></div>
          </button>
          <div class="split-divider"></div>
          <button aria-label="Bluetooth Settings" data-i18n-aria-label="Bluetooth Settings" class="split-arrow"><i class="bi bi-chevron-right"></i></button>
        </div>

        <!-- Power Mode -->
        <button class="grid-toggle-btn ${controls.powerMode === 'power-saver' ? 'active' : ''}" id="toggle-power-mode">
          <div class="toggle-icon"><i class="bi bi-speedometer2"></i></div>
          <div class="toggle-label">${this.t('Power Mode')}<br><small>${this.powerModeName(controls.powerMode)}</small></div>
        </button>

        <!-- Night Light -->
        <button class="grid-toggle-btn ${controls.nightLight ? 'active' : ''}" id="toggle-night-light">
          <div class="toggle-icon"><i class="bi bi-brightness-low-fill"></i></div>
          <div class="toggle-label">${this.t('Night Light')}<br><small>${this.escapeHtml(this.nightLightState(controls))}</small></div>
        </button>

        <!-- Dark Style theme switcher -->
        <button class="grid-toggle-btn ${activeTheme === 'dark' ? 'active' : ''}" id="toggle-theme">
          <div class="toggle-icon"><i class="bi bi-circle-half"></i></div>
          <div class="toggle-label" data-i18n="Dark Style">${this.t("Dark Style")}</div>
        </button>

        <button class="grid-toggle-btn" id="quick-language">
          <div class="toggle-icon"><i class="bi bi-translate"></i></div>
          <div class="toggle-label">${this.t('Language')}<br><small>${this.escapeHtml((document.documentElement.lang || "en").toUpperCase())}</small></div>
        </button>

        <button class="grid-toggle-btn ${proTileState.active ? 'active' : ''} ${proTileState.warning ? 'warning' : ''}" id="quick-pro-account">
          <div class="toggle-icon"><i class="bi bi-person-circle"></i></div>
          <div class="toggle-label"><span data-i18n="AppMage" title="${this.escapeHtml(this.t("AppMage Account"))}">AppMage</span><br><small>${this.escapeHtml(this.accountTileLabel(proTileState))}</small></div>
        </button>

        ${meshTileHtml(this.meshTile, (k, r) => this.t(k, r), (v) => this.escapeHtml(v))}

        <!-- Focus mode: the main half turns the last mode on or off, the arrow picks one -->
        <div class="grid-split-btn ${this.focusState?.active ? 'active' : ''}" id="toggle-focus">
          <button class="split-main" type="button">
            <div class="toggle-icon"><i class="bi ${this.escapeHtml(this.focusState?.active?.icon || 'bi-moon-fill')}"></i></div>
            <div class="toggle-label">${this.t('Focus')}<br><small>${this.escapeHtml(this.focusTileLabel(this.focusState))}</small></div>
          </button>
          <div class="split-divider"></div>
          <button class="split-arrow" type="button" title="${this.t('Focus modes')}"><i class="bi bi-chevron-right"></i></button>
        </div>

        <!-- Airplane Mode -->
        <button class="grid-toggle-btn ${controls.airplane ? 'active' : ''}" id="toggle-airplane">
          <div class="toggle-icon"><i class="bi bi-airplane-fill"></i></div>
          <div class="toggle-label">${this.t('Airplane Mode')}</div>
        </button>
      </div>
      <div class="os-quick-detail hidden" id="quick-detail" data-testid="quick-settings-detail"></div>
    `;

    // Toggle overlay helper
    const closeOverlay = () => {
      window.dispatchEvent(new CustomEvent("desktop-close-overlays"));
    };
    this._quickCloseOverlay = closeOverlay;

    // Media card events
    const mediaWidget = root.querySelector("#quick-media-widget");
    if (mediaWidget) {
      mediaWidget.querySelector(".quick-media-art")?.addEventListener("click", () => this._openMediaApp());
      mediaWidget.querySelector(".quick-media-info")?.addEventListener("click", () => this._openMediaApp());
      mediaWidget.querySelector(".quick-media-btn-play")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this._mediaControl("toggle");
      });
      mediaWidget.querySelector(".quick-media-btn-prev")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this._mediaControl("previous");
      });
      mediaWidget.querySelector(".quick-media-btn-next")?.addEventListener("click", (e) => {
        e.stopPropagation();
        this._mediaControl("next");
      });

      const seekSlider = mediaWidget.querySelector(".quick-media-seek-slider");
      if (seekSlider) {
        seekSlider.addEventListener("mousedown", () => { this._isUserScrubbingMedia = true; });
        seekSlider.addEventListener("touchstart", () => { this._isUserScrubbingMedia = true; }, { passive: true });
        seekSlider.addEventListener("input", () => {
          const pos = parseFloat(seekSlider.value);
          const posEl = mediaWidget.querySelector(".quick-media-time-pos");
          if (posEl) posEl.textContent = this._formatMediaTime(pos);
        });
        seekSlider.addEventListener("change", () => {
          this._isUserScrubbingMedia = false;
          const pos = parseFloat(seekSlider.value);
          this._mediaControl("seek", { seconds: pos - (Number(this.mediaPlaybackState?.position) || 0) });
        });
        seekSlider.addEventListener("mouseup", () => { this._isUserScrubbingMedia = false; });
        seekSlider.addEventListener("touchend", () => { this._isUserScrubbingMedia = false; });
      }
    }

    root.querySelector("#quick-network-sign-in")?.addEventListener("click", () => {
      closeOverlay();
      this.openNetworkSignIn();
    });

    // Screenshot tool trigger
    root.querySelector("#quick-screenshot").addEventListener("click", async () => {
      try {
        await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Screenshot" });
      } catch (err) {
        this.log.error("Failed to launch screenshot tool from quick panel:", err);
      }
    });

    // Settings icon trigger
    root.querySelector("#quick-settings-trigger").addEventListener("click", async () => {
      closeOverlay();
      try {
        await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings" });
      } catch (err) {
        this.log.error("Failed to launch settings from quick panel:", err);
      }
    });

    // Lock shortcut trigger
    root.querySelector("#quick-lock").addEventListener("click", async () => {
      closeOverlay();
      try {
        await this.rpc("DesktopSessionRpc.requestAction", { action: "lock" });
      } catch (err) {
        this.log.error("Lock action failed:", err);
      }
    });

    // Power button — opens power sub-view (consistent with Wi-Fi / BT detail)
    this.showPowerView = () => {
      const detail = root.querySelector("#quick-detail");
      this.releaseCommandBindings(detail);
      root.querySelector(".os-sliders-container").classList.add("hidden");
      root.querySelector(".os-quick-grid").classList.add("hidden");
      detail.dataset.kind = "power";
      detail.classList.remove("hidden");
      const current = this.quickControls || controls;
      const canSuspend = current.canSuspend === true;
      const canHibernate = current.canHibernate === true;
      detail.innerHTML = `
        <div class="quick-detail-header">
          <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
          <span class="quick-detail-title-text">${this.t('Session')}</span>
          <i class="quick-detail-title-icon bi bi-power"></i>
        </div>
        <div class="quick-detail-list">
          ${canSuspend ? `<button class="power-action-row" id="power-suspend">
            <div class="power-action-icon"><i class="bi bi-moon-fill"></i></div><span>${this.t('Suspend')}</span>
          </button>` : ""}
          ${canHibernate ? `<button class="power-action-row" id="power-hibernate">
            <div class="power-action-icon"><i class="bi bi-snow2"></i></div><span>${this.t('Hibernate')}</span>
          </button>` : ""}
          <button class="power-action-row" id="power-reboot">
            <div class="power-action-icon"><i class="bi bi-arrow-repeat"></i></div><span>${this.t('Restart')}</span>
          </button>
          <button class="power-action-row" id="power-logout">
            <div class="power-action-icon"><i class="bi bi-box-arrow-right"></i></div><span>${this.t('Log Out')}</span>
          </button>
          <button class="power-action-row danger" id="power-poweroff">
            <div class="power-action-icon"><i class="bi bi-power"></i></div><span>${this.t('Power Off')}</span>
          </button>
        </div>
      `;
      this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
      detail.querySelector("#power-suspend")?.addEventListener("click", async () => { closeOverlay(); await this.requestSessionAction("suspend"); });
      detail.querySelector("#power-hibernate")?.addEventListener("click", async () => { closeOverlay(); await this.requestSessionAction("hibernate"); });
      detail.querySelector("#power-logout").addEventListener("click", async () => {
        closeOverlay();
        const result = await this.confirmSessionEnd("logout", "Your open apps will close. Save your work first.", "Log out?", "Log out");
        if (result?.accepted !== false && result !== null) this.appClient.layoutEngine.navigate("/login");
      });
      detail.querySelector("#power-reboot").addEventListener("click", async () => {
        closeOverlay();
        await this.confirmSessionEnd("reboot", "Your open apps will close and the computer will restart. Save your work first.", "Restart?", "Restart");
      });
      detail.querySelector("#power-poweroff").addEventListener("click", async () => {
        closeOverlay();
        await this.confirmSessionEnd("poweroff", "Your open apps will close and the computer will turn off. Save your work first.", "Shut down?", "Shut down");
      });
    };
    this.bindQuickNavigation(root.querySelector("#quick-power"), "power");

    // Sliders live interaction with 50ms trailing throttle to prevent RPC floods
    const createThrottle = (fn, delayMs = 50) => {
      let timer = null;
      let lastVal = null;
      return (val) => {
        lastVal = val;
        if (!timer) {
          fn(val);
          timer = setTimeout(() => {
            timer = null;
            if (lastVal !== null) fn(lastVal);
          }, delayMs);
        }
      };
    };

    const volSlider = root.querySelector("#volume-slider");
    const audioBound = this.bindQuickAudioControls(root);
    const setVolThrottled = createThrottle((val) => {
      this.rpc("SystemRpc.setSystemControl", { type: "volume", value: val }).catch(() => {});
    }, 50);
    if (!audioBound) volSlider.addEventListener("input", (e) => setVolThrottled(parseInt(e.target.value, 10)));
    if (!audioBound) volSlider.addEventListener("change", (e) => {
      this.rpc("SystemRpc.setSystemControl", { type: "volume", value: parseInt(e.target.value, 10) }).catch(() => {});
    });

    const toggleCatBtn = root.querySelector("#toggle-volume-categories");
    const catContainer = root.querySelector("#quick-volume-categories");
    if (toggleCatBtn && catContainer) {
      toggleCatBtn.addEventListener("click", () => {
        catContainer.classList.toggle("hidden");
      });
    }

    const bindCatSlider = (id, category) => {
      if (audioBound) return;
      const slider = root.querySelector(id);
      if (!slider) return;
      const throttled = createThrottle((val) => {
        this.rpc("SystemRpc.setSystemControl", { type: "categoryVolume", category, value: val }).catch(() => {});
      }, 50);
      slider.addEventListener("input", (e) => throttled(parseInt(e.target.value, 10)));
      slider.addEventListener("change", (e) => {
        this.rpc("SystemRpc.setSystemControl", { type: "categoryVolume", category, value: parseInt(e.target.value, 10) }).catch(() => {});
      });
    };

    bindCatSlider("#category-media-slider", "media");
    bindCatSlider("#category-notification-slider", "notification");
    bindCatSlider("#category-comm-slider", "communication");
    bindCatSlider("#category-voice-slider", "voice");

    const micSlider = root.querySelector("#mic-slider");
    const setMicThrottled = createThrottle((val) => {
      this.rpc("SystemRpc.setSystemControl", { type: "micVolume", value: val }).catch(() => {});
    }, 50);
    if (!audioBound) micSlider.addEventListener("input", (e) => setMicThrottled(parseInt(e.target.value, 10)));
    if (!audioBound) micSlider.addEventListener("change", (e) => {
      this.rpc("SystemRpc.setSystemControl", { type: "micVolume", value: parseInt(e.target.value, 10) }).catch(() => {});
    });

    const briSlider = root.querySelector("#brightness-slider");
    const setBriThrottled = createThrottle((val) => {
      void this.changeBrightness(val, briSlider);
    }, 50);
    briSlider.addEventListener("input", (e) => setBriThrottled(parseInt(e.target.value, 10)));
    briSlider.addEventListener("change", (e) => {
      void this.changeBrightness(parseInt(e.target.value, 10), briSlider);
    });


    // Mute/Unmute toggle buttons
    let isMuted = controls.isMuted;
    if (!audioBound) root.querySelector("#quick-volume-icon").addEventListener("click", async () => {
      isMuted = !isMuted;
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "mute", value: isMuted }).catch(() => false);
      if (success) {
        const icon = root.querySelector("#quick-volume-icon");
        icon.className = isMuted ? "bi bi-volume-mute-fill" : "bi bi-volume-up-fill";
      }
    });

    let isMicMuted = controls.isMicMuted;
    if (!audioBound) root.querySelector("#quick-mic-icon").addEventListener("click", async () => {
      isMicMuted = !isMicMuted;
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "micMute", value: isMicMuted }).catch(() => false);
      if (success) {
        const icon = root.querySelector("#quick-mic-icon");
        icon.className = isMicMuted ? "bi bi-mic-mute-fill" : "bi bi-mic-fill";
      }
    });

    // Split buttons (Wi-Fi, Bluetooth) and other toggle handlers
    const wifiBtn = root.querySelector("#toggle-wifi");
    wifiBtn.querySelector(".split-main").addEventListener("click", async () => {
      const nextState = !wifiBtn.classList.contains("active");
      wifiBtn.classList.toggle("active", nextState);
      wifiBtn.querySelector("small").textContent = nextState ? this.t("Active") : this.t("Off");
      const icon = wifiBtn.querySelector(".toggle-icon i");
      if (icon && !nextState) icon.className = "bi bi-wifi-off";
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "wifi", value: nextState }).catch(() => false);
      if (!success) {
        wifiBtn.classList.toggle("active", !nextState);
        this.refreshLiveControls();
      }
    });
    this.showWifiView = async (assertCurrent = () => {}) => {
      const detail = root.querySelector("#quick-detail");
      const showMain = () => this.resetToMainView();
      root.querySelector(".os-sliders-container").classList.add("hidden"); root.querySelector(".os-quick-grid").classList.add("hidden");
      detail.dataset.kind = "wifi";
      detail.classList.remove("hidden");
      detail.innerHTML = `
        <div class="quick-detail-header">
          <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
          <span class="quick-detail-title-text">${this.t('Wi-Fi')}</span>
          <i class="quick-detail-title-icon bi bi-wifi"></i>
        </div>
        <p class="quick-detail-loading">${this.t('Scanning networks…')}</p>
      `;
      this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
      const { status: wifiStatus, networks, unread } = await readWifi({ rpc: (method, params) => this.rpc(method, params) });
      assertCurrent();
      if (detail.dataset.kind !== "wifi" || detail.classList.contains("hidden")) return;
      if (unread && !networks.length) return this.showDetailProblem(detail, "wifi", WIFI_UNREAD_WORDS, null, () => this.showWifiView());
      const signalClass = sig => sig >= 65 ? "bi-wifi" : sig >= 35 ? "bi-wifi-2" : sig > 0 ? "bi-wifi-1" : "bi-wifi-off";
      detail.innerHTML = `
        <div class="quick-detail-header">
          <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
          <span class="quick-detail-title-text">${this.t('Wi-Fi')}</span>
          <i class="quick-detail-title-icon bi bi-wifi"></i>
        </div>
        <p class="quick-wifi-link hidden" data-wifi-link role="status" aria-live="polite"></p>
        <div class="quick-detail-list">
          ${networks.map(network => `
            <button class="quick-detail-row ${network.connected ? 'active' : ''}" data-wifi-ssid="${this.escapeHtml(network.ssid)}" data-connected="${escapeHtml(network.connected)}" data-signal="${Number(network.signal) || 0}">
              <div class="quick-row-left">
                <i class="bi ${network.connected ? 'bi-check-lg text-primary' : signalClass(network.signal)}"></i>
                <span class="quick-row-ssid">${this.escapeHtml(network.ssid)}</span>
              </div>
              <small class="quick-network-status" data-wifi-row-status></small>
              <div class="quick-row-meta">
                <span class="quick-signal-badge">${escapeHtml(network.signal)}%</span>
                ${network.secured ? '<i class="bi bi-lock-fill quick-lock-icon" title="' + this.t('Secured') + '"></i>' : ''}
              </div>
            </button>
          `).join("") || `<p class="quick-detail-loading" role="status">${this.t('No networks found')}</p>`}
        </div>
        <button class="quick-detail-footer" data-open-settings="wifi">${this.t('All Networks')} <i class="bi bi-chevron-right"></i></button>
      `;
      this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
      this.applyWifiRows(wifiStatus);

      detail.querySelectorAll("[data-wifi-ssid]").forEach(button => button.addEventListener("click", async () => {
        const network = networks.find(item => item.ssid === button.dataset.wifiSsid);
        if (!network || button.disabled) return;
        button.disabled = true;
        try {
          if (network.connected) {
            await this.rpc("SystemRpc.disconnectWifi");
          } else {
            // Connecting / wrong password / too slow come from NetworkService's state (wifi-link
            // events): the tile, the panel icon and this row follow it; a password is asked in the
            // trusted dialog, which stays open and says "Wrong password for <name>." until it works.
            const outcome = await joinWifi({
              rpc: (method, params) => this.rpc(method, params), t: (key, values) => this.t(key, values), network,
              prompt: (message, options) => { closeOverlay(); return this.promptDialog(message, options); }
            });
            if (outcome.result === "failed" && outcome.words) this.showWifiRowProblem(button, outcome.words);
          }
        } catch (error) {
          this.log.warn("Wi-Fi action failed", { code: error?.code });
          this.showWifiRowProblem(button, this.t("Couldn't change the Wi-Fi connection. Try again."));
        } finally {
          button.disabled = false;
          this.refreshLiveControls();
        }
      }));
      detail.querySelector("[data-open-settings]")?.addEventListener("click", () => this.openSettingsPanel("wifi", closeOverlay));
    };
    this.bindQuickNavigation(wifiBtn.querySelector(".split-arrow"), "wifi");

    const bluetoothBtn = root.querySelector("#toggle-bluetooth");
    bluetoothBtn.querySelector(".split-main").addEventListener("click", async () => {
      const nextState = !bluetoothBtn.classList.contains("active");
      bluetoothBtn.classList.toggle("active", nextState);
      bluetoothBtn.querySelector("small").textContent = nextState ? this.t("Active") : this.t("Off");
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "bluetooth", value: nextState }).catch(() => false);
      if (!success) {
        bluetoothBtn.classList.toggle("active", !nextState);
        this.refreshLiveControls();
      }
    });
    this.showBluetoothView = async (assertCurrent = () => {}) => {
      const detail = root.querySelector("#quick-detail");
      const showMain = () => this.resetToMainView();
      root.querySelector(".os-sliders-container").classList.add("hidden"); root.querySelector(".os-quick-grid").classList.add("hidden");
      detail.dataset.kind = "bluetooth"; detail.classList.remove("hidden");
      detail.innerHTML = `
        <div class="quick-detail-header">
          <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
          <span class="quick-detail-title-text">${this.t('Bluetooth')}</span>
          <i class="quick-detail-title-icon bi bi-bluetooth"></i>
        </div>
        <p class="quick-detail-loading">${this.t('Loading…')}</p>
      `;
      this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
      let devices;
      try {
        devices = await this.rpc("SystemRpc.getBluetoothDevices");
        if (!Array.isArray(devices)) throw new Error("No list of devices");
      } catch (error) {
        assertCurrent();
        return this.showDetailProblem(detail, "bluetooth", "Couldn't read the Bluetooth devices.", error, () => this.showBluetoothView());
      }
      assertCurrent();
      if (detail.dataset.kind !== "bluetooth" || detail.classList.contains("hidden")) return;
      const visible = devices.filter(device => device.paired || device.connected);
      const getBtIcon = name => {
        const n = (name || "").toLowerCase();
        if (n.includes("headphone") || n.includes("airpod") || n.includes("buds") || n.includes("audio") || n.includes("speaker")) return "bi-headphones";
        if (n.includes("mouse") || n.includes("trackpad")) return "bi-mouse";
        if (n.includes("keyboard") || n.includes("keychron")) return "bi-keyboard";
        if (n.includes("phone") || n.includes("iphone") || n.includes("galaxy") || n.includes("pixel")) return "bi-phone";
        return "bi-bluetooth";
      };
      detail.innerHTML = `
        <div class="quick-detail-header">
          <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
          <span class="quick-detail-title-text">${this.t('Bluetooth')}</span>
          <i class="quick-detail-title-icon bi bi-bluetooth"></i>
        </div>
        <div class="quick-detail-list">
          ${visible.map(device => `
            <button class="quick-detail-row ${device.connected ? 'active' : ''}" data-bt-address="${escapeHtml(device.address)}" data-connected="${escapeHtml(device.connected)}">
              <div class="quick-row-left">
                <i class="bi ${device.connected ? 'bi-check-lg text-primary' : getBtIcon(device.name)}"></i>
                <span data-i18n-skip>${this.escapeHtml(device.name)}</span>
              </div>
              <small class="quick-bt-status" role="status">${this.t(device.connected ? 'Connected' : 'Connect')}</small>
            </button>
          `).join("") || `<p class="quick-detail-loading">${this.t('No paired devices')}</p>`}
        </div>
        <button class="quick-detail-footer" data-open-settings="bluetooth">${this.t('Bluetooth Settings')} <i class="bi bi-chevron-right"></i></button>
      `;
      this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
      detail.querySelectorAll("[data-bt-address]").forEach(button => button.addEventListener("click", () => this.toggleBluetoothDevice(button)));
      detail.querySelector("[data-open-settings]")?.addEventListener("click", () => this.openSettingsPanel("bluetooth", closeOverlay));
    };
    this.bindQuickNavigation(bluetoothBtn.querySelector(".split-arrow"), "bluetooth");
    this.bindQuickNavigation(root.querySelector("#quick-audio-outputs"), "audio");

    const powerModeBtn = root.querySelector("#toggle-power-mode");
    powerModeBtn.addEventListener("click", () => this.switchPowerMode(powerModeBtn));

    const nightLightBtn = root.querySelector("#toggle-night-light");
    nightLightBtn.addEventListener("click", async () => {
      const nextState = !nightLightBtn.classList.contains("active");
      nightLightBtn.classList.toggle("active", nextState);
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "nightLight", value: nextState }).catch(() => false);
      if (!success) {
        nightLightBtn.classList.toggle("active", !nextState);
      }
      this.refreshLiveControls();
    });

    const focusTile = root.querySelector("#toggle-focus");
    focusTile?.querySelector(".split-main")?.addEventListener("click", async () => {
      const on = Boolean(this.focusState?.active);
      const mode = on ? "off" : (localStorage.getItem("appmage.focus.last") || "dnd");
      await this.setFocusFromQuick(mode, root);
    });
    this.bindQuickNavigation(focusTile?.querySelector(".split-arrow"), "focus");

    const airplaneBtn = root.querySelector("#toggle-airplane");
    airplaneBtn.addEventListener("click", async () => {
      const nextState = !airplaneBtn.classList.contains("active");
      airplaneBtn.classList.toggle("active", nextState);
      const success = await this.rpc("SystemRpc.setSystemControl", { type: "airplane", value: nextState }).catch(() => false);
      if (!success) {
        airplaneBtn.classList.toggle("active", !nextState);
      }
    });

    // Dark Style / Theme Toggling handler
    const themeBtn = root.querySelector("#toggle-theme");
    this.bindQuickNavigation(root.querySelector("#quick-language"), "language");
    this.bindQuickNavigation(root.querySelector("#quick-pro-account"), "pro-account");
    root.querySelector("#quick-mesh")?.addEventListener("click", () => this.openSettingsPanel("mesh", closeOverlay));
    const updateThemeButton = (theme) => {
      const label = themeBtn.querySelector(".toggle-label");
      themeBtn.classList.toggle("active", theme === "dark");
      if (label) label.textContent = this.t("Dark Style");
    };

    updateThemeButton(activeTheme);

    themeBtn.addEventListener("click", async () => {
      const currentTheme = document.documentElement.getAttribute("data-bs-theme") || "dark";
      const newTheme = currentTheme === "dark" ? "light" : "dark";

      let appearance = {};
      try {
        appearance = await this.rpc("OSConfigurationRpc.getSettings", { name: "appearance" });
      } catch (err) {
        this.log.warn("Failed to fetch appearance settings:", err);
      }

      appearance.theme = newTheme;

      try {
        await this.rpc("OSConfigurationRpc.saveSettings", {
          name: "appearance",
          settings: appearance
        });
      } catch (err) {
        this.log.error("Failed to save theme via RPC:", err);
        document.documentElement.setAttribute("data-bs-theme", newTheme);
        savePageCopy("theme", newTheme);
        updateThemeButton(newTheme);
      }
    });

    // Sync theme updates from other components or settings app
    this._handleThemeChange = (e) => {
      const theme = e.detail?.theme || document.documentElement.getAttribute("data-bs-theme") || "dark";
      updateThemeButton(theme);
    };
    window.addEventListener("themeChanged", this._handleThemeChange);
    window.addEventListener("desktop-theme-updated", this._handleThemeChange);

    return root;
  }

  /**
   * One dialog. When work is still busy the session-end dialog (shown by the desktop)
   * replaces this plain confirmation; otherwise the plain one is asked. Returns the action's
   * result, or null when the person said no here.
   */
  async confirmSessionEnd(action, message, title, primary) {
    let busy = false;
    try {
      const listed = await Promise.race([this.rpc("SessionEndRpc.list", {}), new Promise((resolve) => setTimeout(() => resolve(null), 600))]);
      busy = Boolean(listed?.groups?.length);
    } catch (error) { this.log.warn("Could not check for busy work:", error?.message || error); }
    if (!busy && !(await this.confirmDialog(this.t(message), { title: this.t(title), labels: { primary: this.t(primary), secondary: this.t("Cancel") } }))) return null;
    return this.requestSessionAction(action);
  }

  async requestSessionAction(action) {
    try {
      return await this.rpc("DesktopSessionRpc.requestAction", { action });
    } catch (err) {
      this.log.error(`${action} action failed:`, err);
      return { accepted: false, action, reason: err.message };
    }
  }

  escapeHtml(value) { return escapeHtml(value); }

  // NetworkService.getWifiStatus()'s signal is a 0-100 percentage. The
  // toggle button previously always showed a fixed full-strength bi-wifi
  // glyph regardless of actual signal -- this was never wired up at all.
  /** The Wi-Fi tile's second line: the network's name, and whether it reaches the internet from the
   *  one connectivity signal, never from the Wi-Fi link alone. Plain text. */
  wifiSubtitle(controls) {
    // Connecting to a network, or the join that just failed (WifiJoin.js, NetworkService state).
    const linkWords = wifiLinkWords(wifiLinkState(controls.wifiStatus), (key, values) => this.t(key, values));
    if (linkWords) return linkWords;
    if (!controls.wifiStatus?.connected) return controls.wifi ? this.t("Disconnected") : this.t("Off");
    const ssid = controls.wifiStatus.ssid || this.t("Wi-Fi");
    const state = controls.connectivity?.state;
    if (state === "blocked") return `${ssid} · ${this.t("Sign in to this network")}`;
    if (state === "unavailable") return `${ssid} · ${this.t("No internet")}`;
    return ssid;
  }

  wifiSignalIconClass(wifiStatus) {
    // themes.css animates os-wifi-connecting; with reduced motion it is a still "connecting" glyph.
    if (wifiLinkState(wifiStatus).phase === "connecting") return "bi-wifi os-wifi-connecting";
    if (!wifiStatus?.connected) return "bi-wifi";
    const signal = Number(wifiStatus.signal) || 0;
    if (signal >= 65) return "bi-wifi";
    if (signal >= 35) return "bi-wifi-2";
    if (signal > 0) return "bi-wifi-1";
    return "bi-wifi-off";
  }

  /** The open Wi-Fi list follows NetworkService's state: the row being joined says "Connecting…",
   *  the network that is connected is ticked, and the line above the list says what is happening. */
  applyWifiRows(wifiStatus) {
    const detail = this.container?.querySelector?.("#quick-detail");
    if (!detail || detail.dataset.kind !== "wifi" || !wifiStatus) return;
    const link = wifiLinkState(wifiStatus);
    const line = detail.querySelector("[data-wifi-link]");
    const words = wifiLinkWords(link, (key, values) => this.t(key, values));
    if (line) {
      line.textContent = words || "";
      line.classList.toggle("hidden", !words);
      line.classList.toggle("error", link.phase === "failed");
    }
    const signalClass = sig => sig >= 65 ? "bi-wifi" : sig >= 35 ? "bi-wifi-2" : sig > 0 ? "bi-wifi-1" : "bi-wifi-off";
    detail.querySelectorAll("[data-wifi-ssid]").forEach(row => {
      const ssid = row.dataset.wifiSsid;
      const connected = link.phase === "connected" && ssid === wifiStatus.ssid;
      const connecting = link.phase === "connecting" && ssid === link.ssid;
      row.dataset.connected = String(connected);
      row.classList.toggle("active", connected);
      row.classList.toggle("connecting", connecting);
      const icon = row.querySelector(".quick-row-left i");
      if (icon) icon.className = `bi ${connected ? "bi-check-lg text-primary" : connecting ? "bi-wifi os-wifi-connecting" : signalClass(Number(row.dataset.signal) || 0)}`;
      const status = row.querySelector("[data-wifi-row-status]");
      if (status && !status.classList.contains("error")) status.textContent = connecting ? this.t("Connecting…") : "";
    });
  }

  showWifiRowProblem(row, words) {
    const status = row?.querySelector?.("[data-wifi-row-status]");
    if (!status) return;
    status.textContent = words;
    status.classList.add("error");
    clearTimeout(this._wifiRowProblemTimer);
    this._wifiRowProblemTimer = setTimeout(() => { status.classList.remove("error"); status.textContent = ""; }, 8000);
  }

  /**
   * Sound output list: every output device, the current one ticked; picking one makes
   * it the default output the same way Settings > Sound does, then reads the state back.
   */
  async showAudioOutputView(assertCurrent = () => {}) {
    const root = this.container;
    const detail = root.querySelector("#quick-detail");
    root.querySelector(".os-sliders-container")?.classList.add("hidden");
    root.querySelector(".os-quick-grid")?.classList.add("hidden");
    detail.dataset.kind = "audio"; detail.classList.remove("hidden");
    const state = await this.rpc("OSConfigurationRpc.getAudioState").catch(() => null) || {};
    assertCurrent();
    const sinks = Array.isArray(state.sinks) ? state.sinks : [];
    const icon = (name = "") => /head|buds|airpod/iu.test(name) ? "bi-headphones" : /hdmi|display|tv|monitor/iu.test(name) ? "bi-display" : "bi-speaker";
    detail.innerHTML = `
      <div class="quick-detail-header">
        <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
        <span class="quick-detail-title-text">${this.t('Sound Output')}</span>
        <i class="quick-detail-title-icon bi bi-volume-up-fill"></i>
      </div>
      <div class="quick-detail-list">
        ${sinks.map((sink) => `
          <button class="quick-detail-row ${sink.id === state.defaultSinkId ? 'active' : ''}" data-sink-id="${Number(sink.id)}">
            <div class="quick-row-left">
              <i class="bi ${sink.id === state.defaultSinkId ? 'bi-check-lg text-primary' : icon(sink.name)}"></i>
              <span data-i18n-skip>${this.escapeHtml(sink.name || '')}</span>
            </div>
          </button>`).join("") || `<p class="quick-detail-loading">${this.t('No Output Devices Found')}</p>`}
      </div>
      <button class="quick-detail-footer" data-open-settings="audio">${this.t('Sound Settings')} <i class="bi bi-chevron-right"></i></button>
    `;
    this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
    detail.querySelectorAll("[data-sink-id]").forEach((button) => button.addEventListener("click", async () => {
      const id = Number(button.dataset.sinkId);
      if (id === state.defaultSinkId) return;
      button.disabled = true;
      try {
        await this.rpc("OSConfigurationRpc.saveSettings", { name: "audio", settings: { ...state, defaultSinkId: id } });
        await this.showAudioOutputView(assertCurrent);
      } catch (error) {
        button.disabled = false;
        this.log.warn("Sound output switch failed", { error: error?.message });
        this.sayNotInForce(detail, error);
      }
    }));
    detail.querySelector("[data-open-settings]")?.addEventListener("click", () => this.openSettingsPanel("audio", this._quickCloseOverlay));
  }

  /** A choice in this view that is not, or not everywhere, in force: said in the view itself, in the words Settings uses. */
  sayNotInForce(view, error) {
    const list = view?.querySelector?.(".quick-detail-list");
    if (!list) return;
    list.parentElement.querySelector(".quick-detail-problem")?.remove();
    const line = document.createElement("p");
    line.className = "quick-detail-loading quick-detail-problem";
    line.setAttribute("role", "alert");
    line.textContent = error?.code === "SETTINGS_NOT_APPLIED" ? notAppliedText(error.details, (key, params) => this.t(key, params)) : this.t("Could not save that change.");
    list.after(line);
  }

  // ---- Focus modes -------------------------------------------------------------
  focusTileLabel(focus) {
    const mode = focus?.active;
    if (!mode) return this.t("Off");
    return ["dnd", "work", "gaming"].includes(mode.id) ? this.t(mode.name) : mode.name;
  }

  updateFocusTile(root) {
    const tile = root?.querySelector?.("#toggle-focus");
    if (!tile) return;
    tile.classList.toggle("active", Boolean(this.focusState?.active));
    const small = tile.querySelector(".toggle-label small");
    if (small) small.textContent = this.focusTileLabel(this.focusState);
    const icon = tile.querySelector(".toggle-icon i");
    if (icon) icon.className = `bi ${this.focusState?.active?.icon || "bi-moon-fill"}`;
    const detail = root.querySelector("#quick-detail");
    if (detail?.dataset.kind === "focus" && !detail.classList.contains("hidden")) this.renderFocusDetail(root);
  }

  async setFocusFromQuick(mode, root) {
    try {
      const result = await this.rpc("NotificationRpc.setFocusMode", { mode });
      if (mode !== "off") localStorage.setItem("appmage.focus.last", mode);
      this.focusState = { ...(this.focusState || {}), active: result?.active || null, source: result?.source || null, until: result?.until || null };
      this.updateFocusTile(root);
    } catch (error) {
      this.log.warn("Focus mode switch failed", { error: error?.message });
    }
  }

  showFocusDetail(root) {
    const detail = root.querySelector("#quick-detail");
    if (!detail) return;
    root.querySelector(".os-sliders-container")?.classList.add("hidden");
    root.querySelector(".os-quick-grid")?.classList.add("hidden");
    detail.dataset.kind = "focus";
    detail.classList.remove("hidden");
    this.renderFocusDetail(root);
  }

  renderFocusDetail(root) {
    const detail = root.querySelector("#quick-detail");
    if (!detail) return;
    this.releaseCommandBindings(detail);
    const modes = Array.isArray(this.focusState?.modes) ? this.focusState.modes : [];
    const activeId = this.focusState?.active?.id || "off";
    const row = (id, icon, name, own = false) => `
      <button class="quick-detail-row ${id === activeId ? "active" : ""}" data-focus-mode="${this.escapeHtml(id)}" type="button">
        <i class="bi ${id === activeId ? "bi-check-lg" : this.escapeHtml(icon)}"></i><span ${own ? "data-i18n-skip" : ""}>${this.escapeHtml(name)}</span>
      </button>`;
    detail.innerHTML = `
      <div class="quick-detail-header">
        <button class="quick-detail-back" title="${this.t("Back")}"><i class="bi bi-chevron-left"></i></button>
        <span class="quick-detail-title-text">${this.t("Focus")}</span>
        <i class="quick-detail-title-icon bi bi-moon-fill"></i>
      </div>
      <div class="quick-detail-list">
        ${row("off", "bi-bell", this.t("Off"))}
        ${modes.map((m) => row(m.id, m.icon || "bi-bullseye", m.builtin ? this.t(m.name) : m.name, !m.builtin)).join("")}
      </div>
      <button class="quick-detail-footer" data-open-settings="notifications" type="button">${this.t("Focus settings")} <i class="bi bi-chevron-right"></i></button>`;
    this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
    detail.querySelectorAll("[data-focus-mode]").forEach((btn) => btn.addEventListener("click", () => this.setFocusFromQuick(btn.dataset.focusMode, root)));
    detail.querySelector("[data-open-settings]")?.addEventListener("click", () => this.openSettingsPanel("notifications", this._quickCloseOverlay));
  }

  async openSettingsPanel(tab, closeOverlay) {
    localStorage.setItem("settings.activeTab", tab);
    closeOverlay();
    return this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab });
  }

  getProTileState(status) {
    if (!status.enrolled) return { active: false, warning: false, label: "Not joined" };
    // Connected means the portal acknowledges this computer, never just "joined" (2026-12-07).
    if (status.agentConnected !== true) {
      return { active: false, warning: true, label: status.agentLink?.label || "Joined, can't reach the portal" };
    }
    if (status.remoteAccessEnabled) return { active: true, warning: false, label: "Remote ready" };
    return { active: true, warning: true, label: "Remote access off" };
  }

  /** The tile's second line: the devices online once they are known, else the link's own state. */
  accountTileLabel(proTileState) {
    return accountTileSubtitle(this._accountDevices, this.t.bind(this)) || this.t(proTileState.label);
  }

  /** The devices list, for the tile, the detail view and the Assistant (desktop.quick.account.devices.state). */
  readAccountDevicesView() {
    const view = this._accountDevices;
    if (!view) return { loaded: false, error: this._accountDevicesError || null };
    return { loaded: true, signedIn: Boolean(view.signedIn), joined: Boolean(view.joined), total: Number(view.total) || 0, online: Number(view.online) || 0,
      sources: { computers: view.sources?.computers || "none", devices: view.sources?.devices || "none" },
      devices: (view.devices || []).map((d) => ({ id: String(d.id), kind: d.kind || "device", name: String(d.name || ""), current: Boolean(d.current), online: Boolean(d.online),
        link: d.link || null, connectedHere: Boolean(d.connectedHere), battery: d.battery || null, lastSeen: d.lastSeen || null, actions: Array.isArray(d.actions) ? d.actions : [], ref: d.ref || null })) };
  }

  /** AppMageAccountRpc.devices (cached 15 s by the server unless fresh); one load at a time. */
  async loadAccountDevices({ fresh = false } = {}) {
    if (this._accountDevicesLoad) return this._accountDevicesLoad;
    this._accountDevicesLoad = (async () => {
      try {
        const view = await this.rpc("AppMageAccountRpc.devices", fresh ? { fresh: true } : {});
        if (view?.ok === false) throw Object.assign(new Error(view.error || "Devices unavailable"), { code: view.code });
        this._accountDevices = view;
        this._accountDevicesError = null;
      } catch (error) {
        this._accountDevicesError = error?.code || "DEVICES_UNAVAILABLE";
        this.log.warn("AppMage Account devices unavailable", { code: this._accountDevicesError });
      } finally {
        this._accountDevicesLoad = null;
      }
      this.applicationContract?.notify("desktop.quick.account.devices.state");
      if (this.container) this.updateProAccountTile(this.container, this.proStatus || {});
      return this._accountDevices || null;
    })();
    return this._accountDevicesLoad;
  }

  /** Each account row from its own source: enrolment, the acknowledged link, the mesh, remote access. */
  getProStatusRows(status = {}) {
    // The mesh row reads the §7.6 status object (appmage-mesh-network.md, PAR-6).
    const mesh = status.supernet || { ok: false, code: "MESH_UNAVAILABLE" };
    const link = status.agentLink || {};
    const linkUp = status.agentConnected === true;
    const meshUp = mesh.ok !== false && mesh.state === "connected";
    const carries = mesh.ok !== false && (mesh.state === "connected" || mesh.state === "degraded");
    return [
      // Joined and signed in/out from the account's own state once loaded (one wording with Settings).
      { label: "AppMage Account", value: accountStateShort(this._accountDevices?.accountState, (s) => s) || (this._accountDevices?.accountState?.state === "joined-signed-in" || this._accountDevices?.accountState?.state === "joined-signed-in-other" ? "Joined · signed in" : (status.enrolled ? "Joined" : "Not joined")), ok: !!status.enrolled },
      { label: "Control channel", value: linkUp ? "Connected" : (link.label || "Offline"), ok: linkUp,
        detail: linkUp || !status.enrolled ? "" : this._linkRetrying ? this.t("Trying to connect…") : controlChannelText(link, this.t.bind(this), { lang: this.uiLanguage() }),
        ...(controlChannelCanRetry(status) ? { action: "retry-link" } : {}) },
      { label: "Mesh", value: quickMeshWord(mesh), ok: meshUp, extra: carries ? (mesh.addresses?.[0] || "") : "", detail: meshUp ? "" : (mesh.ok === false ? "" : (mesh.error || "")) },
      { label: "Remote access", value: status.remoteAccessEnabled === true && linkUp ? "Enabled" : "Disabled", ok: status.remoteAccessEnabled === true && linkUp }
    ];
  }

  uiLanguage() { return globalThis.document?.documentElement?.lang || "en"; }

  /** Try the control channel again; the row shows trying, then connected or why not. One at a time. */
  retryAccountLink() {
    this._linkRetrying ||= (async () => {
      clearTimeout(this._linkRefresh);
      try {
        const answer = await this.rpc("SupernetRpc.retryConnection");
        if (answer?.status) this.proStatus = answer.status;
        return { result: answer?.result || "failed" };
      } catch (error) {
        this.log.warn("Control channel retry failed", { code: error?.code });
        return { result: "failed" };
      } finally {
        this._linkRetrying = null;
        if (this.container) this.updateProAccountTile(this.container, this.proStatus || {});
      }
    })();
    if (this.container) this.updateProAccountTile(this.container, this.proStatus || {});
    return this._linkRetrying;
  }

  /** Opened while the link is down: one try now. The connection's owner allows one every 15 s. */
  async accountLinkOpened() {
    if (this._linkRetrying || !controlChannelCanRetry(this.proStatus)) return;
    const answer = await Promise.resolve(this.rpc("SupernetRpc.retryConnection", { opened: true })).catch((error) => {
      this.log.warn("Control channel try on opening failed", { code: error?.code });
      return null;
    });
    if (!answer?.status || this._linkRetrying) return;
    this.proStatus = answer.status;
    if (this.container) this.updateProAccountTile(this.container, answer.status);
  }

  updateProAccountTile(root, status) {
    const tile = root.querySelector("#quick-pro-account");
    if (!tile) return;
    const state = this.getProTileState(status || {});
    tile.classList.toggle("active", !!state.active);
    tile.classList.toggle("warning", !!state.warning);
    const label = tile.querySelector(".toggle-label small");
    if (label) label.textContent = this.accountTileLabel(state);
    const detail = root.querySelector("#quick-detail");
    if (detail?.dataset.kind === "pro-account" && !detail.classList.contains("hidden")) {
      this.renderProAccountDetail(root, status || {}, this._quickCloseOverlay);
    }
  }

  showProAccountDetail(root, status, closeOverlay) {
    const detail = root.querySelector("#quick-detail");
    const showMain = () => {
      detail.classList.add("hidden");
      root.querySelector(".os-sliders-container").classList.remove("hidden");
      root.querySelector(".os-quick-grid").classList.remove("hidden");
    };
    if (detail.dataset.kind === "pro-account" && !detail.classList.contains("hidden")) {
      showMain();
      return;
    }
    root.querySelector(".os-sliders-container").classList.add("hidden");
    root.querySelector(".os-quick-grid").classList.add("hidden");
    detail.dataset.kind = "pro-account";
    detail.classList.remove("hidden");
    this.renderProAccountDetail(root, status, closeOverlay, showMain);
    // The cached status can be from a brief drop of the account's link: ask again (2026-12-04).
    Promise.resolve(this.rpc?.("SupernetRpc.getStatus")).then((fresh) => {
      if (!fresh) return;
      this.proStatus = fresh;
      this.updateProAccountTile(root, fresh);
    }).catch((err) => this.log?.warn?.("Failed to refresh account status:", err));
    this.loadAccountDevices({ fresh: true });
  }

  renderProAccountDetail(root, status = {}, closeOverlay = this._quickCloseOverlay, showMain = null) {
    const detail = root.querySelector("#quick-detail");
    if (!detail) return;
    this.releaseCommandBindings(detail);
    const backToMain = showMain || (() => {
      detail.classList.add("hidden");
      root.querySelector(".os-sliders-container")?.classList.remove("hidden");
      root.querySelector(".os-quick-grid")?.classList.remove("hidden");
    });
    detail.innerHTML = `
      <div class="quick-detail-header">
        <button class="quick-detail-back" title="${this.t("Back")}"><i class="bi bi-chevron-left"></i></button>
        <span class="quick-detail-title-text">${this.t("AppMage Account")}</span>
        <i class="quick-detail-title-icon bi bi-person-circle"></i>
      </div>
      <div class="quick-detail-list">
        ${this._accountDevices?.accountState ? `<div class="quick-devices-note" data-testid="quick-account-state">${this.escapeHtml(accountStateSentence(this._accountDevices.accountState, this.t.bind(this)))}</div>` : ""}
        ${this.getProStatusRows(status).map(row => this.quickStatusRow(this.t(row.label), this.t(row.value), row.ok, row.extra, row.detail, row.action)).join("")}
        <div class="quick-detail-row quick-status-row">
          <i class="bi bi-globe2"></i>
          <span>${this.t("Portal")}</span>
          <small>${this.escapeHtml(status.portalUrl || '-')}</small>
        </div>
        <div class="quick-devices" data-testid="quick-account-devices">
          ${devicesSectionHtml(this._accountDevices || null, { t: this.t.bind(this), esc: (v) => this.escapeHtml(v), loading: Boolean(this._accountDevicesLoad), error: this._accountDevicesError, lang: document.documentElement.lang || "en" })}
        </div>
      </div>
      <button class="quick-detail-footer" data-open-settings="appmage-account" type="button">${this.t("AppMage Account")} <i class="bi bi-chevron-right"></i></button>
      <button class="quick-detail-footer" data-manage-devices type="button">${this.t("Manage devices")} <i class="bi bi-chevron-right"></i></button>
    `;
    if (this.applicationContract) this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
    else detail.querySelector(".quick-detail-back")?.addEventListener("click", backToMain);
    detail.querySelectorAll("[data-open-settings]")?.forEach(btn =>
      btn.addEventListener("click", () => this.openSettingsPanel(btn.dataset.openSettings, closeOverlay || (() => {})))
    );
    const retry = detail.querySelector("[data-account-retry]");
    if (retry && this.applicationContract) this.bindCommand(retry, { commandId: "desktop.quick.account.link.retry",
      control: { id: "desktop.quick.account.link.retry", role: "button", operation: "activate", accessibleName: this.t("Try again"), view: "quick" } });
    else retry?.addEventListener("click", () => this.retryAccountLink());
    this.bindAccountDeviceControls(detail, closeOverlay);
    this.watchAccountLink(root, status);
  }

  /** While the open view shows the link down, read its state every 10 s: it reconnects by itself, and
   *  no event says so when the machine agent holds it. Redrawn only when it changed. */
  watchAccountLink(root, status) {
    clearTimeout(this._linkRefresh);
    if (!this.active || !controlChannelCanRetry(status)) return;
    this._linkRefresh = setTimeout(async () => {
      const detail = root.querySelector("#quick-detail");
      if (!this.active || !root.isConnected || detail?.dataset.kind !== "pro-account" || detail.classList.contains("hidden")) return;
      const fresh = this._linkRetrying ? null : await this.rpc("SupernetRpc.getStatus").catch(() => null);
      const shown = (s) => JSON.stringify([s?.enrolled, s?.agentConnected, s?.agentLink?.state, s?.agentLink?.code, s?.agentLink?.nextAttemptAt]);
      if (fresh && shown(fresh) !== shown(this.proStatus)) { this.proStatus = fresh; this.updateProAccountTile(root, fresh); }
      else this.watchAccountLink(root, status);
    }, 10_000);
  }

  /** "Manage devices" and each device's actions go through their commands (the Assistant's path too). */
  bindAccountDeviceControls(detail, closeOverlay) {
    const manage = detail.querySelector("[data-manage-devices]");
    if (manage && this.applicationContract) this.bindCommand(manage, { commandId: "desktop.quick.account.devices.manage",
      control: { id: "desktop.quick.account.devices.manage", role: "button", operation: "activate", accessibleName: this.t("Manage devices"), view: "quick" } });
    else manage?.addEventListener("click", () => this.openSettingsPanel("proaccount", closeOverlay || (() => {})));
    detail.querySelectorAll("[data-device-action=\"remote-desktop\"]").forEach((btn) => {
      const deviceId = btn.dataset.deviceId;
      if (this.applicationContract) this.bindCommand(btn, { commandId: "desktop.quick.account.device.remote.open", input: { deviceId },
        control: { id: `desktop.quick.account.device.remote.${deviceId}`, role: "button", operation: "activate", accessibleName: btn.getAttribute("aria-label") || this.t("Remote desktop"), view: "quick" } });
      else btn.addEventListener("click", () => this.openDeviceRemote({ deviceId }).catch((error) => this.log.warn("Remote desktop failed", { code: error?.code })));
    });
  }

  quickStatusRow(label, value, ok, extra = "", detail = "", action = "") {
    // Labels and values arrive translated (renderProAccountDetail), and so does the control channel's
    // detail; the mesh's detail text comes from the server.
    const retrying = Boolean(this._linkRetrying);
    const button = action === "retry-link"
      ? `<button class="quick-device-action" type="button" data-account-retry ${retrying ? 'disabled aria-busy="true"' : ""} title="${this.escapeHtml(this.t("Try again"))}" aria-label="${this.escapeHtml(this.t("Try again"))}"><i class="bi bi-arrow-clockwise" aria-hidden="true"></i></button>` : "";
    return `<div class="quick-detail-row quick-status-row" data-ok="${ok ? "true" : "false"}"${detail ? ` title="${this.escapeHtml(detail)}"` : ""}>
      <i class="bi ${ok ? 'bi-check-circle-fill' : 'bi-slash-circle'}"></i>
      <span>${this.escapeHtml(label)}</span>
      <small${action ? ' role="status"' : ""}>${this.escapeHtml(extra || value)}${detail ? `<br>${this.escapeHtml(detail)}` : ""}</small>
      ${button}
    </div>`;
  }

  showLanguageDetail(root, closeOverlay) {
    const detail = root.querySelector("#quick-detail");
    const showMain = () => {
      detail.classList.add("hidden");
      root.querySelector(".os-sliders-container")?.classList.remove("hidden");
      root.querySelector(".os-quick-grid")?.classList.remove("hidden");
    };
    if (detail.dataset.kind === "language" && !detail.classList.contains("hidden")) {
      showMain();
      return;
    }
    root.querySelector(".os-sliders-container")?.classList.add("hidden");
    root.querySelector(".os-quick-grid")?.classList.add("hidden");
    detail.dataset.kind = "language";
    detail.classList.remove("hidden");
    this.renderLanguageDetail(root, closeOverlay, showMain);
  }

  renderLanguageDetail(root, closeOverlay = this._quickCloseOverlay, showMain = null) {
    const detail = root.querySelector("#quick-detail");
    if (!detail) return;
    this.releaseCommandBindings(detail);
    const backToMain = showMain || (() => {
      detail.classList.add("hidden");
      root.querySelector(".os-sliders-container")?.classList.remove("hidden");
      root.querySelector(".os-quick-grid")?.classList.remove("hidden");
    });
    const availableLanguages = [
      { code: "en", name: "English", dir: "ltr" },
      { code: "es", name: "Español", dir: "ltr" },
      { code: "ar", name: "العربية", dir: "rtl" },
      { code: "ta", name: "தமிழ்", dir: "ltr" },
      { code: "hi", name: "हिन्दी", dir: "ltr" }
    ];
    const currentLang = document.documentElement.lang || localStorage.getItem("userLanguage") || "en";
    detail.innerHTML = `
      <div class="quick-detail-header">
        <button class="quick-detail-back" title="${this.t('Back')}"><i class="bi bi-chevron-left"></i></button>
        <span class="quick-detail-title-text">${this.t('Language')}</span>
        <i class="quick-detail-title-icon bi bi-translate"></i>
      </div>
      <div class="quick-detail-list">
        ${availableLanguages.map(lang => `
          <button class="quick-detail-row ${lang.code === currentLang ? 'active' : ''}" data-lang-code="${lang.code}">
            <i class="bi ${lang.code === currentLang ? 'bi-check-lg' : 'bi-translate'}"></i>
            <span><span data-i18n-skip>${lang.name}</span> <small style="opacity:0.7">(${lang.code}) ${lang.dir === 'rtl' ? '— RTL' : ''}</small></span>
          </button>
        `).join("")}
      </div>
      <button class="quick-detail-footer" data-open-settings="language">${this.t('Language Settings')} <i class="bi bi-chevron-right"></i></button>
    `;
    if (this.applicationContract) this.bindQuickNavigation(detail.querySelector(".quick-detail-back"), "main");
    else detail.querySelector(".quick-detail-back")?.addEventListener("click", backToMain);
    detail.querySelectorAll("[data-lang-code]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const langCode = btn.dataset.langCode;
        const match = availableLanguages.find(l => l.code === langCode) || { dir: "ltr" };
        localStorage.setItem("userLanguage", langCode);
        localStorage.setItem("appmage.language.change", JSON.stringify({ language: langCode, timestamp: Date.now() }));
        document.documentElement.setAttribute("lang", langCode);
        document.documentElement.setAttribute("dir", match.dir || "ltr");
        if (this.appClient?.tx?.setLanguage) {
          await this.appClient.tx.setLanguage(langCode);
        }
        let failed = null;
        try {
          await this.rpc("OSConfigurationRpc.saveSettings", { name: "locale", settings: { language: langCode } });
        } catch (error) {
          failed = error;
          this.log.warn("Language not saved", { code: error?.code || "SAVE_FAILED" });
        }
        window.dispatchEvent(new CustomEvent("desktop-language-changed", { detail: { language: langCode, dir: match.dir || "ltr" } }));
        const langTile = root.querySelector("#quick-language small");
        if (langTile) langTile.textContent = langCode.toUpperCase();
        await this.renderLanguageDetail(root, closeOverlay, backToMain);
        if (failed) this.sayNotInForce(root.querySelector("#quick-detail"), failed);
      });
    });
    detail.querySelector("[data-open-settings]")?.addEventListener("click", () => this.openSettingsPanel("language", closeOverlay || (() => {})));
  }

  destroy() {
    if (this._componentDisposed) return;
    this.deactivate();
    this.agentTrigger?.stop();
    if (this.mediaStateChangedHandler) this._mediaPlaybackSocket?.off("media-state-changed", this.mediaStateChangedHandler);
    this._mediaPlaybackSocket = null; this.mediaStateChangedHandler = null;
    if (this.mediaChannel) { this.mediaChannel.onmessage = null; this.mediaChannel.close(); this.mediaChannel = null; }
    if (this._onStorage) {
      window.removeEventListener("storage", this._onStorage);
    }
    if (this._handleThemeChange) {
      window.removeEventListener("themeChanged", this._handleThemeChange);
      window.removeEventListener("desktop-theme-updated", this._handleThemeChange);
    }
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket && this.settingsChangedHandler) {
      socket.off("SETTINGS_CHANGED", this.settingsChangedHandler);
    }
    if (socket && this.focusChangedHandler) socket.off("focus-changed", this.focusChangedHandler);
    if (socket && this.proStatusChangedHandler) {
      socket.off("pro-status-changed", this.proStatusChangedHandler);
    }
    if (socket && this.accountDevicesChangedHandler) {
      socket.off("appmage-account-changed", this.accountDevicesChangedHandler);
      socket.off("devices-trust-changed", this.accountDevicesChangedHandler);
    }
    if (socket && this.systemControlsChangedHandler) {
      clearTimeout(this._liveRefreshTimer);
      socket.off("system-controls-changed", this.systemControlsChangedHandler);
      socket.off("bluetooth-state-changed", this.systemControlsChangedHandler);
    }
    super.destroy();
  }

  static styles = `
  .os-quick-settings {
    position: relative;
    width: 100%;
    height: fit-content;
    border-radius: var(--os-radius-lg, 24px);
    padding: 14px 14px 10px;
    background: var(--os-surface-overlay, rgba(20, 22, 32, 0.96)) !important;
    backdrop-filter: blur(28px) saturate(140%);
    -webkit-backdrop-filter: blur(28px) saturate(140%);
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12)) !important;
    color: var(--os-text-primary, #ffffff);
    display: flex;
    flex-direction: column;
    gap: 10px;
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
    font-family: var(--os-font-ui, inherit); /* UI kit: controls use the UI font */
    /* The room its container was given on this monitor (OsSystemOverlay.placePopup). */
    max-height: inherit;
    box-sizing: border-box;
    overflow: hidden auto;
    animation: osOverlayIn var(--os-motion-duration-base) cubic-bezier(0.16, 1, 0.3, 1);
    transform-origin: top right;
  }

  [data-bs-theme="light"] .os-quick-settings {
    background: var(--os-surface-overlay) !important;
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent) !important;
    color: var(--os-text-primary);
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 18%, transparent);
  }

  @keyframes osOverlayIn {
    from {
      opacity: 0;
      transform: scale(0.97) translateY(-4px);
    }
    to {
      opacity: 1;
      transform: scale(1) translateY(0);
    }
  }

  .os-quick-network-sign-in {
    display: flex; align-items: center; gap: 10px; width: 100%;
    padding: 8px 12px; margin: 2px 0 6px;
    border: 1px solid color-mix(in srgb, var(--bs-warning, #f59e0b) 45%, transparent);
    border-radius: var(--os-radius-sm);
    background: color-mix(in srgb, var(--bs-warning, #f59e0b) 12%, transparent);
    color: inherit; text-align: start; cursor: pointer;
    transition: background-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-quick-no-internet { cursor: default; }
  .os-quick-network-sign-in:not(.os-quick-no-internet):hover { background: color-mix(in srgb, var(--bs-warning, #f59e0b) 20%, transparent); }
  .os-quick-network-sign-in:not(.os-quick-no-internet):active { transform: scale(0.99); }
  .os-quick-network-sign-in > i:first-child { color: var(--bs-warning, #f59e0b); font-size: var(--os-text-md, 16px); }
  .os-quick-network-sign-in span { display: flex; flex-direction: column; flex: 1; min-width: 0; }
  .os-quick-network-sign-in small { color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-2xs); }

  /* ── Header row: battery pill + session icon buttons ── */
  .os-quick-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding-bottom: 4px;
    /* No justify: battery pill is optional, controls always go right */
  }

  .os-quick-battery-pill {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    background: color-mix(in srgb, var(--bs-body-color) 8%, transparent);
    border-radius: var(--os-radius-pill, 999px);
    font-size: var(--os-text-2xs);
    font-weight: 600;
    color: var(--os-text-secondary, inherit);
  }

  .os-quick-session-controls {
    display: flex;
    gap: 6px;
    /* Always push to the right regardless of whether battery pill is visible */
    margin-inline-start: auto;
  }

  .icon-control-btn {
    width: 32px;
    height: 32px;
    border: none;
    border-radius: 50%;
    background: color-mix(in srgb, var(--bs-body-color) 7%, transparent);
    color: var(--os-text-primary, var(--bs-body-color));
    display: grid;
    place-items: center;
    cursor: pointer;
    font-size: var(--os-text-base);
    transition: background var(--os-motion-duration-base), transform var(--os-motion-duration-fast), box-shadow var(--os-motion-duration-fast);
    outline: none;
  }

  .icon-control-btn:hover {
    background: color-mix(in srgb, var(--bs-body-color) 16%, transparent) !important;
    transform: scale(1.06);
  }

  .icon-control-btn:active { transform: scale(0.94); }

  .icon-control-btn:focus-visible { outline: none !important; }
  /* Keyboard focus only, never after a click (framework-base.css, data-input-modality). */
  :root:not([data-input-modality="pointer"]) .icon-control-btn:focus-visible {
    box-shadow: inset 0 0 0 2px var(--os-accent, var(--bs-primary)) !important;
  }

  /* ── Now Playing Media Card (macOS / Windows 11 style) ── */
  .os-quick-media-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: color-mix(in srgb, var(--bs-primary, #6366f1) 12%, color-mix(in srgb, var(--bs-body-color) 6%, transparent));
    border: 1px solid color-mix(in srgb, var(--bs-primary, #6366f1) 25%, transparent);
    padding: 10px 12px;
    border-radius: var(--os-radius-md, 16px);
    transition: background var(--os-motion-duration-fast), border-color var(--os-motion-duration-fast);
  }

  .os-quick-media-card.hidden {
    display: none !important;
  }

  .quick-media-top-row {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
  }

  .quick-media-art {
    width: 40px;
    height: 40px;
    border-radius: var(--os-radius-sm);
    overflow: hidden;
    background: color-mix(in srgb, var(--bs-body-color) 10%, transparent);
    display: grid;
    place-items: center;
    flex-shrink: 0;
    cursor: pointer;
  }

  .quick-media-art img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .quick-media-art i {
    font-size: var(--os-text-lg);
    color: var(--os-accent, var(--bs-primary, #6366f1));
  }

  .quick-media-info {
    flex: 1;
    min-width: 0;
    cursor: pointer;
  }

  .quick-media-title {
    font-size: var(--os-text-sm);
    font-weight: 600;
    color: var(--os-text-primary, var(--bs-body-color));
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .quick-media-artist {
    font-size: var(--os-text-2xs);
    color: var(--os-text-secondary, #94a3b8);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 1px;
  }

  .quick-media-controls {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .quick-media-controls .icon-control-btn {
    width: 28px;
    height: 28px;
    font-size: var(--os-text-xs);
  }

  .quick-media-controls .quick-media-btn-play {
    width: 32px;
    height: 32px;
    background: var(--os-accent, var(--bs-primary, #6366f1)) !important;
    color: var(--os-on-color) !important;
    font-size: var(--os-text-base);
  }

  .quick-media-seek-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    padding: 0 2px;
  }

  .quick-media-seek-row.hidden {
    display: none !important;
  }

  .quick-media-time {
    font-size: calc(var(--os-text-base) * 0.714);
    font-weight: 600;
    color: var(--os-text-secondary, #94a3b8);
    font-variant-numeric: tabular-nums;
    min-width: 26px;
    text-align: center;
    flex-shrink: 0;
  }

  .quick-media-seek-slider {
    flex: 1;
    height: 4px;
    border-radius: var(--os-radius-pill);
    accent-color: var(--os-accent, var(--bs-primary, #6366f1));
    background: color-mix(in srgb, var(--bs-body-color) 18%, transparent);
    outline: none;
    cursor: pointer;
  }

  /* ── Sliders ── */
  .os-sliders-container {
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: color-mix(in srgb, var(--bs-body-color) 4%, transparent);
    padding: 8px 12px;
    border-radius: var(--os-radius-md, 18px);
  }

  .slider-row {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: var(--os-text-sm);
    color: var(--os-text-primary, var(--bs-body-color));
  }

  .quick-audio-outputs {
    border: 0; background: transparent; color: inherit; padding: 2px 6px; cursor: pointer; opacity: .75;
    display: flex; align-items: center; border-radius: var(--os-radius-sm);
  }
  .quick-audio-outputs:hover { opacity: 1; background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); }

  .slider-row i {
    width: 18px;
    text-align: center;
    opacity: 0.8;
    flex-shrink: 0;
    cursor: pointer;
  }

  .quick-slider {
    flex: 1;
    height: 4px;
    border-radius: var(--os-radius-pill);
    accent-color: var(--os-accent, var(--bs-primary, #3b82f6));
    background: color-mix(in srgb, var(--bs-body-color) 15%, transparent);
    outline: none;
    cursor: pointer;
  }

  /* ── Toggle Grid ── */
  .os-quick-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }

  .grid-toggle-btn, .grid-split-btn {
    border: none;
    border-radius: var(--os-radius-md, 18px);
    background: color-mix(in srgb, var(--bs-body-color) 6%, transparent);
    color: var(--os-text-primary, var(--bs-body-color));
    padding: 0 10px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 10px;
    text-align: start;
    transition: background var(--os-motion-duration-base), transform var(--os-motion-duration-fast);
    height: 52px;
    outline: none;
  }

  .grid-toggle-btn:hover, .grid-split-btn:hover {
    background: color-mix(in srgb, var(--bs-body-color) 12%, transparent) !important;
  }

  .grid-toggle-btn:active, .grid-split-btn:active { transform: scale(0.97); }

  .grid-toggle-btn:focus-visible, .grid-split-btn:focus-visible { outline: none !important; }
  :root:not([data-input-modality="pointer"]) .grid-toggle-btn:focus-visible, :root:not([data-input-modality="pointer"]) .grid-split-btn:focus-visible {
    box-shadow: inset 0 0 0 1.5px var(--os-accent, var(--bs-primary)) !important;
  }

  .grid-toggle-btn.active {
    background: var(--os-accent, var(--bs-primary, #3b82f6)) !important;
    color: var(--os-on-accent, var(--os-on-color));
    box-shadow: 0 2px 10px color-mix(in srgb, var(--os-accent, #3b82f6) 40%, transparent);
  }

  .grid-toggle-btn.warning:not(.active), .grid-toggle-btn.active.warning {
    background: color-mix(in srgb, var(--bs-warning) 22%, var(--bs-body-bg)) !important;
    color: var(--bs-warning-text-emphasis, #8a5a00);
    box-shadow: none;
  }

  /* Split buttons (Wi-Fi, Bluetooth) */
  .grid-split-btn {
    display: flex;
    align-items: stretch;
    padding: 0;
    overflow: hidden;
  }

  .grid-split-btn.active {
    background: var(--os-accent, var(--bs-primary, #3b82f6)) !important;
    color: var(--os-on-accent, var(--os-on-color));
    box-shadow: 0 2px 10px color-mix(in srgb, var(--os-accent, #3b82f6) 40%, transparent);
  }

  .split-main {
    flex: 1;
    background: transparent;
    border: none;
    color: inherit;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 0 0 12px;
    cursor: pointer;
    text-align: start;
    min-height: 52px;
    outline: none;
  }

  .split-divider {
    width: 1px;
    background: color-mix(in srgb, var(--bs-body-color) 15%, transparent);
    margin: 10px 0;
    flex-shrink: 0;
  }

  .grid-split-btn.active .split-divider { background: color-mix(in srgb, var(--os-on-accent, var(--os-on-color)) 25%, transparent); }

  .split-arrow {
    background: transparent;
    border: none;
    color: inherit;
    padding: 0 12px;
    cursor: pointer;
    display: grid;
    place-items: center;
    font-size: var(--os-text-2xs);
    opacity: 0.75;
    transition: background var(--os-motion-duration-base), opacity var(--os-motion-duration-fast);
    outline: none;
    flex-shrink: 0;
  }

  .split-arrow:hover { background: color-mix(in srgb, var(--bs-body-color) 10%, transparent); opacity: 1; }
  .grid-split-btn.active .split-arrow:hover { background: color-mix(in srgb, var(--os-scrim-color) 15%, transparent); }

  /* Toggle icon: circle container sized properly */
  .toggle-icon {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--bs-body-color) 8%, transparent);
    display: grid;
    place-items: center;
    font-size: calc(var(--os-text-base) * 1.071);
    flex-shrink: 0;
    transition: background var(--os-motion-duration-base);
  }

  .grid-toggle-btn.active .toggle-icon,
  .grid-split-btn.active .toggle-icon {
    background: color-mix(in srgb, var(--os-on-accent, var(--os-on-color)) 20%, transparent);
  }

  .toggle-label {
    font-size: var(--os-text-xs);
    font-weight: 600;
    line-height: 1.25;
    min-width: 0;
    overflow: hidden;
  }

  .toggle-label small {
    display: block;
    font-size: calc(var(--os-text-base) * 0.714);
    opacity: 0.72;
    font-weight: 400;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* ── Sub-panel (Wi-Fi / Bluetooth / Power) ── */
  .os-quick-detail {
    display: flex;
    flex-direction: column;
    overflow: hidden;
    border-radius: var(--os-radius-md, 18px);
    border: 1px solid var(--os-border-color, var(--bs-border-color));
    background: color-mix(in srgb, var(--bs-body-color) 4%, transparent);
    animation: qs-slide-in var(--os-motion-duration-open) cubic-bezier(0.16, 1, 0.3, 1);
    min-height: 160px;
  }

  @keyframes qs-slide-in {
    from { opacity: 0; transform: translateX(12px); }
    to   { opacity: 1; transform: translateX(0); }
  }

  .quick-detail-header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--os-border-color, var(--bs-border-color));
  }

  .quick-detail-back {
    width: 28px;
    height: 28px;
    border: none;
    border-radius: 50%;
    background: color-mix(in srgb, var(--bs-body-color) 8%, transparent);
    color: inherit;
    display: grid;
    place-items: center;
    cursor: pointer;
    font-size: var(--os-text-sm);
    flex-shrink: 0;
    transition: background var(--os-motion-duration-fast);
    outline: none;
  }

  .quick-detail-back:hover { background: color-mix(in srgb, var(--bs-body-color) 16%, transparent) !important; }
  :root:not([data-input-modality="pointer"]) .quick-detail-back:focus-visible { box-shadow: inset 0 0 0 2px var(--os-accent, var(--bs-primary)); }

  .quick-detail-title-text {
    font-size: var(--os-text-sm);
    font-weight: 700;
    flex: 1;
  }

  .quick-detail-title-icon {
    font-size: calc(var(--os-text-base) * 1.071);
    opacity: 0.6;
  }

  .quick-detail-list {
    overflow-y: auto;
    flex: 1;
  }

  .quick-detail-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 10px 16px;
    border: none;
    background: transparent;
    color: inherit;
    text-align: start;
    cursor: pointer;
    width: 100%;
    font-size: var(--os-text-sm);
    font-weight: 500;
    transition: background var(--os-motion-duration-fast);
    outline: none;
  }

  .quick-detail-row:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
  .quick-detail-row.active { background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 12%, transparent); }
  :root:not([data-input-modality="pointer"]) .quick-detail-row:focus-visible { box-shadow: inset 0 0 0 1.5px var(--os-accent, var(--bs-primary)); }

  .quick-row-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
  }
  .quick-row-ssid {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .quick-row-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .quick-signal-badge {
    font-size: var(--os-text-2xs);
    font-weight: 600;
    padding: 2px 6px;
    border-radius: var(--os-radius-sm);
    background: color-mix(in srgb, var(--bs-body-color) 8%, transparent);
    color: var(--os-text-secondary, var(--bs-secondary-color));
    font-variant-numeric: tabular-nums;
  }
  .quick-lock-icon {
    font-size: var(--os-text-2xs);
    opacity: 0.65;
  }
  .quick-bt-status {
    color: var(--os-text-muted, var(--bs-secondary-color));
    font-size: var(--os-text-2xs);
  }

  .os-vol-muted { color: var(--bs-danger, #ef4444) !important; }
  .os-mic-muted { color: var(--bs-danger, #ef4444) !important; }
  .os-battery-charging { color: var(--bs-success, #10b981) !important; }
  .os-battery-low { color: var(--bs-danger, #ef4444) !important; }
  .os-power-online { color: var(--bs-warning, #f59e0b) !important; }
  .os-wifi-connected { color: var(--os-accent, var(--bs-primary)) !important; }
  .os-bluetooth-connected { color: var(--os-accent, var(--bs-primary)) !important; }
  .os-net-no-internet, .os-net-sign-in { color: var(--bs-warning, #f59e0b) !important; }

  .quick-detail-row span { flex: 1; }
  .quick-detail-row small { color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-2xs); }
  .quick-status-row { cursor: default; }
  .quick-status-row:hover { background: transparent; }
  .quick-status-row .bi-check-circle-fill { color: var(--bs-success); }
  .quick-status-row .bi-slash-circle { color: var(--bs-secondary-color); }

  .quick-detail-footer {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 16px;
    border: none;
    border-top: 1px solid var(--os-border-color, var(--bs-border-color));
    background: transparent;
    color: var(--os-accent, var(--bs-primary));
    text-align: start;
    cursor: pointer;
    width: 100%;
    font-size: var(--os-text-sm);
    font-weight: 600;
    transition: background var(--os-motion-duration-fast);
    outline: none;
  }

  .quick-detail-footer:hover { background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 8%, transparent); }
  .quick-detail-footer i { margin-inline-start: auto; font-size: var(--os-text-2xs); }
  .quick-portal-form { display:grid; gap:6px; padding:10px 12px; }
  .quick-portal-form label { font-size:var(--os-text-2xs); font-weight:700; color:var(--os-text-muted,var(--bs-secondary-color)); }
  .quick-portal-form > div { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:6px; }
  .quick-portal-form input,.quick-portal-form button { min-block-size:34px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-sm); background:color-mix(in srgb,var(--bs-body-bg) 70%,transparent); color:inherit; }
  .quick-portal-form input { min-inline-size:0; padding-inline:9px; }
  .quick-portal-form button { padding-inline:11px; cursor:pointer; }
  .quick-portal-form small { color:var(--os-text-muted,var(--bs-secondary-color)); overflow-wrap:anywhere; }
  .quick-portal-form small.error { color:var(--bs-danger); }

  /* Power sub-view actions */
  .power-action-row {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 11px 16px;
    border: none;
    background: transparent;
    color: inherit;
    text-align: start;
    cursor: pointer;
    width: 100%;
    font-size: var(--os-text-sm);
    font-weight: 500;
    transition: background var(--os-motion-duration-fast);
    outline: none;
  }

  .power-action-row:hover { background: color-mix(in srgb, var(--bs-body-color) 8%, transparent); }
  :root:not([data-input-modality="pointer"]) .power-action-row:focus-visible { box-shadow: inset 0 0 0 2px var(--os-accent, var(--bs-primary)); }

  .power-action-icon {
    width: 30px;
    height: 30px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--bs-body-color) 8%, transparent);
    display: grid;
    place-items: center;
    font-size: var(--os-text-base);
    flex-shrink: 0;
  }

  .power-action-row.danger { color: var(--bs-danger, #ef4444); }
  .power-action-row.danger .power-action-icon { background: color-mix(in srgb, var(--bs-danger, #ef4444) 12%, transparent); }
  .power-action-row.danger:hover { background: color-mix(in srgb, var(--bs-danger, #ef4444) 8%, transparent); }

  .quick-detail-loading {
    padding: 16px;
    margin: 0;
    color: var(--os-text-muted, var(--bs-secondary-color));
    font-size: var(--os-text-xs);
    text-align: center;
  }

  .quick-network-status { margin-inline-start: auto; color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-2xs); }
  .quick-network-status.error { color: var(--bs-danger); white-space: normal; }
  .quick-wifi-link { margin: 0 0 6px; padding-inline: 10px; color: var(--os-text-muted, var(--bs-secondary-color)); font-size: var(--os-text-xs); }
  .quick-wifi-link.error { color: var(--bs-danger); }
  .quick-slider-problem { margin: 0; padding-inline: 10px; color: var(--bs-danger); font-size: var(--os-text-xs); }
  .quick-detail-row.connecting { background: color-mix(in srgb, var(--os-accent, var(--bs-primary)) 8%, transparent); }

  .hidden { display: none !important; }
${devicesStyles}
`;
}
