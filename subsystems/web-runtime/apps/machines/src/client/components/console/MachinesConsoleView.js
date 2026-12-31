import { escapeHtml } from "@appmage/app-sdk";
import { MachinesCapabilityBar } from "./MachinesCapabilityBar.js";
import { SurfaceHostController } from "@appmage/app-sdk/surfaces";

/** Its screen is gone in these states. "unknown" isn't one: then only the engine doesn't answer. */
/** What the page keeps of the whole screen's top edge, to hear the mouse there. */
const EDGE_PX = 3;
const DOWN = new Set(["stopped", "stopping", "starting", "creating", "error"]);

/**
 * MachinesConsoleView — Native Embedded SurfaceHost & WebRTC Fallback VM Graphical Console
 *
 * Local Native Path:
 *  Incus VM -> SPICE socket -> appmage-spice-viewer -> Wayland -> SurfaceHost -> DOM slot
 *
 * Remote WebRTC Fallback:
 *  Incus VM -> spice_webrtc_bridge.py -> WebRTC -> <video>
 */
export class MachinesConsoleView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : console);
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.component = null;
    this.peerConnection = null;
    this.dataChannel = null;
    this.videoEl = null;
    this.slotEl = null;
    this.surfaceHostController = null;
    this.nativeSession = null;
    this.isNativeMode = false;
    this.cursorMode = "local"; // "local" | "captured"
    this.isPointerLocked = false;
    this.capabilityBar = null;
    this.candidatePollTimer = null;
    this.autoScale = true;
    try {
      const saved = localStorage.getItem("appmage.machines.autoscale");
      if (saved !== null) this.autoScale = saved === "true";
    } catch {}
    this.isPinned = false;
    this._statusText = "";

    this._fsHandler = () => {
      const isFs = !!document.fullscreenElement;
      if (this.isNativeMode && this.nativeSession?.sessionId) {
        this.host.rpc("MachinesConsoleRpc.setFullscreen", {
          sessionId: this.nativeSession.sessionId,
          enabled: isFs
        }).catch(() => {});
      }
      this.updateCapabilityBar();
    };
  }

  setComponent(component) {
    const same = Boolean(component) && this.component?.id === component.id;
    const shown = `${component?.name} ${component?.live?.health}`;
    this.component = component;
    if (DOWN.has(component?.live?.health)) this._wasDown = true;
    if (same) {
      // News about this machine, or another one: the screen stays. It is connected again only once the machine is back.
      if (shown !== this._shown) this.updateCapabilityBar();
      this._shown = shown;
      if (component.live?.health !== "running" || !this._wasDown) return;
      this._wasDown = false;
      this.connect();
      return;
    }
    this._shown = shown;
    this.render();
    this.connect();
  }

  updateCapabilityBar(statusText) {
    if (statusText !== undefined) this._statusText = statusText;
    this.capabilityBar?.setData(this.component, "display", !!document.fullscreenElement, {
      autoScale: this.autoScale,
      cursorMode: this.cursorMode,
      isPinned: this.isPinned,
      statusText: this._statusText
    });
  }

  mount(parentEl) {
    this.container = document.createElement("div");
    this.container.className = "machines-console-container";
    this.container.style.cssText = "display:flex; flex-direction:column; height:100%; position:relative; background:var(--os-scrim-color);";
    parentEl.appendChild(this.container);
    document.addEventListener("fullscreenchange", this._fsHandler);
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    // 1. Top Capability Switcher & VM Control Bar (Unified, zero wasted vertical space)
    // Each render replaces the bar; the old one must release its document listeners first.
    this.capabilityBar?.destroy();
    this.capabilityBar = null;
    if (this.callbacks.showCapabilityBar !== false) {
      this.capabilityBar = new MachinesCapabilityBar(this.host, {
        onSwitchSurface: (surfaceId) => this.host.drillIntoComponent(this.component.id, surfaceId),
        onToggleFullscreen: () => this.toggleFullscreen(),
        onToggleAutoscale: (enable) => this.toggleAutoscale(enable),
        onSendKeyCombo: (combo) => this.sendKeyCombo(combo),
        onTakeScreenshot: () => this.takeScreenshot(),
        onReconnect: () => this.connect(),
        onToggleCursorMode: (mode) => this.toggleCursorMode(mode),
        onUngrab: () => this.ungrab(),
        onShown: () => this.placePicture(),
        onTogglePin: (pinned) => {
          this.host.runCommand("machines.console.hud-pin.set", { id: this.component.id, pinned });
        }
      });
      this.capabilityBar.mount(this.container);
      this.updateCapabilityBar();
    }

    // 2. Viewport occupying 100% full-bleed height below capability bar
    const viewport = document.createElement("div");
    viewport.className = "machines-console-viewport";
    viewport.style.cssText = "flex:1; display:flex; align-items:center; justify-content:center; position:relative; background:var(--os-scrim-color); overflow:hidden; cursor:default;";

    this.slotEl = document.createElement("div");
    this.slotEl.className = "machines-native-console-slot";
    this.slotEl.style.cssText = "width:100%; height:100%; position:absolute; inset:0; background:var(--os-scrim-color);";
    viewport.appendChild(this.slotEl);

    this.videoEl = document.createElement("video");
    this.videoEl.className = "machines-console-video";
    this.videoEl.autoplay = true;
    this.videoEl.playsInline = true;
    this.videoEl.muted = true;
    this.videoEl.tabIndex = 0;
    this.videoEl.style.cssText = "width:100%; height:100%; object-fit:contain; cursor:default; outline:none; display:none;";
    viewport.appendChild(this.videoEl);

    // Pointer lock indicator
    const hint = document.createElement("div");
    hint.className = "machines-pointer-lock-hint";
    hint.style.cssText = "position:absolute; bottom:16px; background:color-mix(in srgb, var(--os-scrim-color) 70%, transparent); color:var(--os-text-muted); font-size:0.75rem; padding:4px 12px; border-radius:var(--os-radius-sm); pointer-events:none; display:none;";
    hint.textContent = this.host.t("Captured cursor active (Press Esc to release)");
    viewport.appendChild(hint);

    // The view draws itself again: only the newest picture listens.
    if (this._lockHandler) document.removeEventListener("pointerlockchange", this._lockHandler);
    this._lockHandler = () => {
      this.isPointerLocked = document.pointerLockElement === viewport;
      hint.style.display = this.isPointerLocked ? "block" : "none";
      if (!this.isPointerLocked && this.cursorMode === "captured") {
        this.cursorMode = "local";
        this.updateCapabilityBar();
      }
    };
    document.addEventListener("pointerlockchange", this._lockHandler);

    // WebRTC input handlers fallback
    viewport.addEventListener("mousemove", (e) => this.handleMouseMove(e));
    viewport.addEventListener("mousedown", (e) => this.handleMouseButton(e, true));
    viewport.addEventListener("mouseup", (e) => this.handleMouseButton(e, false));
    viewport.addEventListener("keydown", (e) => this.handleKeyDown(e));
    viewport.addEventListener("keyup", (e) => this.handleKeyUp(e));

    this.container.appendChild(viewport);
    this.viewportEl = viewport;
    this.placePicture();
  }

  /**
   * On the whole screen the native picture lies over the page, so whatever the page draws under it can't be seen or
   * clicked. A thin line at the top stays the page's own: the mouse there brings the bar, and the picture moves down
   * below it (moves, so the guest's screen keeps its size). A pinned bar has its own room.
   */
  placePicture() {
    if (!this.viewportEl) return;
    const full = Boolean(document.fullscreenElement), bar = this.capabilityBar?.shownHeight() || 0;
    const room = !full ? 0 : this.isPinned && bar ? bar : EDGE_PX;
    this.viewportEl.style.marginTop = room ? `${room}px` : "";
    this.viewportEl.style.top = full && bar > room ? `${bar - room}px` : "";
    this.surfaceHostController?.scheduleGeometrySync();
  }

  async connect() {
    if (!this.component?.id) return;
    try {
      await this.connectNativeConsole();
    } catch (err) {
      this.log.warn(`Native SurfaceHost console unavailable, falling back to WebRTC: ${err.message}`);
      await this.connectWebRtc();
    }
  }

  async connectNativeConsole() {
    if (!this.slotEl) return;
    this.updateCapabilityBar(this.host.t("Initializing Native 3D Console..."));

    this.disconnect();

    const rect = this.slotEl.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width || 960));
    const height = Math.max(240, Math.round(rect.height || 600));
    const x = Math.round(rect.left || 0);
    const y = Math.round(rect.top || 0);

    const slotId = `slot-machines-${this.component.id}`;

    // Start native session via RPC
    const res = await this.host.rpc("MachinesConsoleRpc.startNativeSession", {
      componentId: this.component.id,
      slotId,
      x,
      y,
      width,
      height
    });

    if (!res || res.mode !== "native") {
      throw new Error("Server did not return native session mode");
    }

    this.nativeSession = res;
    this.isNativeMode = true;

    // Synchronize initial autoscale state with viewer
    this.host.rpc("MachinesConsoleRpc.setAutoscale", {
      sessionId: res.sessionId,
      enabled: this.autoScale
    }).catch(() => {});

    // Attach client-side SurfaceHostController for continuous geometry synchronization
    this.surfaceHostController = new SurfaceHostController(this.host.appClient || this.host, {
      slotId: res.slotId,
      resizeWithHostX: true,
      resizeWithHostY: true,
      onStateChange: (change) => this.log.debug("SurfaceHost slot state change:", change)
    });

    this.surfaceHostController.mount(this.slotEl, res.slotId);
    this.surfaceHostController.focus();

    this.updateCapabilityBar(this.host.t("Connected (Native Direct Scanout · 0% Streamer CPU · Hardware Accel)"));
    if (this.videoEl) {
      this.videoEl.style.display = "none";
    }
  }

  async connectWebRtc() {
    if (!this.component?.id) return;
    this.updateCapabilityBar(this.host.t("Requesting WebRTC fallback session..."));

    try {
      this.disconnect();

      if (this.videoEl) {
        this.videoEl.style.display = "block";
      }

      // Both ends are on this computer: host candidates only, no STUN/TURN (appmage-mesh-network.md P4-TURN T7).
      this.peerConnection = new RTCPeerConnection({ iceServers: [] });

      this.peerConnection.ontrack = (event) => {
        if (this.videoEl && event.streams[0]) {
          this.videoEl.srcObject = event.streams[0];
          this.updateCapabilityBar(this.host.t("Connected (WebRTC Stream · Local Cursor)"));
        }
      };

      this.peerConnection.onicecandidate = (event) => {
        if (event.candidate?.candidate) {
          this.host.rpc("MachinesConsoleRpc.sendCandidate", {
            candidate: event.candidate.candidate,
            sdpMLineIndex: event.candidate.sdpMLineIndex ?? 0
          }).catch(() => {});
        }
      };

      this.peerConnection.addTransceiver("video", { direction: "recvonly" });
      this.dataChannel = this.peerConnection.createDataChannel("input");

      const offer = await this.peerConnection.createOffer();
      await this.peerConnection.setLocalDescription(offer);

      const res = await this.host.rpc("MachinesConsoleRpc.startSession", {
        componentId: this.component.id,
        offerSdp: offer.sdp
      });

      if (res && res.answerSdp) {
        const answer = new RTCSessionDescription({ type: "answer", sdp: res.answerSdp });
        await this.peerConnection.setRemoteDescription(answer);
        this.pollServerCandidates();
        this.updateCapabilityBar(this.host.t("Connected (WebRTC Stream · Local Cursor)"));
      } else {
        this.updateCapabilityBar(this.host.t("The screen could not be connected. Close this tab and open Display again."));
      }
    } catch (err) {
      this.log.error(`WebRTC console connection failed: ${err.message}`);
      this.updateCapabilityBar(this.host.t("The screen could not be connected. Close this tab and open Display again."));
    }
  }

  async pollServerCandidates() {
    clearInterval(this.candidatePollTimer);
    let attempts = 0;
    this.candidatePollTimer = setInterval(async () => {
      attempts++;
      if (attempts > 15 || !this.peerConnection) {
        clearInterval(this.candidatePollTimer);
        return;
      }
      try {
        const candidates = await this.host.rpc("MachinesConsoleRpc.getCandidates").catch(() => []);
        for (const cand of candidates || []) {
          if (cand.candidate && this.peerConnection) {
            await this.peerConnection.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
          }
        }
      } catch {}
    }, 500);
  }

  toggleCursorMode(mode) {
    if (mode) {
      this.cursorMode = mode;
    } else {
      this.cursorMode = this.cursorMode === "local" ? "captured" : "local";
    }
    // Native viewer: the cursor is the viewer's own SPICE grab, controlled and confirmed through the shared command. The browser
    // pointer lock below applies to the WebRTC fallback only.
    if (this.isNativeMode && this.nativeSession?.sessionId) {
      this.host.runCommand("machines.console.cursor-capture.set", { id: this.component.id, captured: this.cursorMode === "captured" });
      this.updateCapabilityBar();
      return;
    }
    const viewport = this.container?.querySelector(".machines-console-viewport");
    if (this.cursorMode === "captured") {
      viewport?.requestPointerLock?.();
    } else {
      document.exitPointerLock?.();
    }
    this.updateCapabilityBar();
  }

  async toggleAutoscale(enable) {
    this.autoScale = (enable !== undefined) ? enable : !this.autoScale;
    try {
      localStorage.setItem("appmage.machines.autoscale", String(this.autoScale));
    } catch {}
    if (this.isNativeMode && this.nativeSession?.sessionId) {
      await this.host.runCommand("machines.console.autoscale.set", { id: this.component.id, enabled: this.autoScale });   // the shared verified command
    }
    this.updateCapabilityBar();
  }

  async ungrab() {
    if (this.isNativeMode && this.nativeSession?.sessionId) {
      await this.host.runCommand("machines.console.cursor-capture.set", { id: this.component.id, captured: false });
    }
  }

  async sendKeyCombo(combo = "ctrl-alt-del") {
    this.log.info(`Sending key combo '${combo}' to VM console`);
    if (this.isNativeMode && this.nativeSession?.sessionId) {
      await this.host.runCommand("machines.console.key.send", { id: this.component.id, combo });
      return;
    }
    const last = { "ctrl-alt-del": 0xffff, "ctrl-alt-backspace": 0xff08 }[combo];
    if (!last || this.dataChannel?.readyState !== "open") {
      await this.host.alertDialog(this.host.t("The display isn't connected, so the keys were not sent."), { title: this.host.t("Machines") });
      return;
    }
    const keys = [0xffe3, 0xffe9, last];
    for (const keyval of keys) this.sendInputEvent({ type: "key", keyval, down: true });
    setTimeout(() => { for (const keyval of [...keys].reverse()) this.sendInputEvent({ type: "key", keyval, down: false }); }, 100);
  }

  toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
    } else {
      this.container?.requestFullscreen?.();
    }
  }

  async sendCtrlAltDel() {
    return this.sendKeyCombo("ctrl-alt-del");
  }

  async takeScreenshot() {
    if (this.isNativeMode && this.nativeSession?.sessionId) {
      const shot = await this.host.runCommand("machines.console.screenshot.take", { id: this.component.id });
      if (shot) {
        await this.host.alertDialog(`${this.host.t("Screenshot saved")}: ${shot.name} (${shot.width}x${shot.height})`, { title: this.host.t("Machines") }).catch(() => {});
      }
      return;
    }
    await this.host.alertDialog(this.host.t("A screenshot isn't possible with this kind of display. Take one of the whole screen instead."), { title: this.host.t("Machines") });
  }

  sendInputEvent(payload) {
    if (this.dataChannel && this.dataChannel.readyState === "open") {
      this.dataChannel.send(JSON.stringify(payload));
    }
  }

  handleMouseMove(e) {
    if (this.isNativeMode || !this.videoEl) return;
    const rect = this.videoEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const targetW = this.videoEl.videoWidth || 1920;
    const targetH = this.videoEl.videoHeight || 1080;
    const normX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const normY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const x = Math.round(normX * targetW);
    const y = Math.round(normY * targetH);

    this.sendInputEvent({
      type: "pointer",
      x,
      y,
      buttons: e.buttons
    });
  }

  handleMouseButton(e, isDown) {
    if (this.isNativeMode) return;
    this.sendInputEvent({
      type: "button",
      button: e.button + 1,
      down: isDown
    });
  }

  toKeyval(e) {
    if (e.key === "Enter") return 0xff0d;
    if (e.key === "Backspace") return 0xff08;
    if (e.key === "Tab") return 0xff09;
    if (e.key === "Escape") return 0xff1b;
    if (e.key === "Delete") return 0xffff;
    if (e.key === "ArrowLeft") return 0xff51;
    if (e.key === "ArrowUp") return 0xff52;
    if (e.key === "ArrowRight") return 0xff53;
    if (e.key === "ArrowDown") return 0xff54;
    if (e.key.length === 1) return e.key.charCodeAt(0);
    return 0;
  }

  handleKeyDown(e) {
    if (this.isNativeMode) return;
    const keyval = this.toKeyval(e);
    if (keyval) {
      this.sendInputEvent({ type: "key", keyval, down: true });
    }
  }

  handleKeyUp(e) {
    if (this.isNativeMode) return;
    const keyval = this.toKeyval(e);
    if (keyval) {
      this.sendInputEvent({ type: "key", keyval, down: false });
    }
  }

  disconnect() {
    if (this.surfaceHostController) {
      this.surfaceHostController.destroy().catch(() => {});
      this.surfaceHostController = null;
    }
    if (this.nativeSession?.sessionId) {
      this.host.rpc("MachinesConsoleRpc.closeSession", {
        sessionId: this.nativeSession.sessionId
      }).catch(() => {});
      this.nativeSession = null;
    }
    this.isNativeMode = false;

    clearInterval(this.candidatePollTimer);
    if (this.dataChannel) {
      this.dataChannel.close();
      this.dataChannel = null;
    }
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
  }

  destroy() {
    document.removeEventListener("fullscreenchange", this._fsHandler);
    if (this._lockHandler) document.removeEventListener("pointerlockchange", this._lockHandler);
    this.disconnect();
    this.capabilityBar?.destroy();
    this.container?.remove();
  }
}
