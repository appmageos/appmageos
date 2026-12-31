import { escapeHtml } from "@appmage/app-sdk";
import { TerminalSurface } from "@appmage/app-sdk/surfaces";


/** Runtime names the Machines service generates: `am-<id>-<name>` from lowercase letters, digits and hyphens. */
export const RUNTIME_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/**
 * The shell command that opens a terminal inside the component's own instance (docs/usage.md, "Terminal"). Only the
 * server-generated runtime name is used, checked against RUNTIME_NAME_PATTERN and single-quoted; the display name is
 * never used. The command never starts a stopped instance: starting goes through the checked lifecycle.
 */
export function terminalShellCommand(component) {
  const name = component?.runtimeName;
  if (typeof name !== "string" || !RUNTIME_NAME_PATTERN.test(name)) {
    throw new Error("This component has no valid runtime name, so no terminal can be opened for it");
  }
  const q = `'${name}'`;
  if (component.runtimeType === "incus-vm" || component.runtimeType === "incus-container") {
    return `if incus exec ${q} -- which bash >/dev/null 2>&1; then exec incus exec ${q} -- bash; else exec incus exec ${q} -- /bin/sh; fi`;
  }
  if (component.runtimeType === "podman-container") {
    return `unset CONTAINER_HOST; export CONTAINERS_STORAGE_CONF="$HOME/.config/containers/storage.conf"; RUN_PODMAN="podman"; if ! podman inspect ${q} >/dev/null 2>&1 && podman --root "/var/lib/appmage/containers/$(whoami)" --runroot "/run/user/$(id -u)/containers" inspect ${q} >/dev/null 2>&1; then RUN_PODMAN="podman --root /var/lib/appmage/containers/$(whoami) --runroot /run/user/$(id -u)/containers"; fi; if $RUN_PODMAN exec ${q} which bash >/dev/null 2>&1; then exec $RUN_PODMAN exec -it ${q} bash; else exec $RUN_PODMAN exec -it ${q} /bin/sh; fi`;
  }
  throw new Error(`No terminal for runtime '${String(component.runtimeType || "unknown").slice(0, 40)}'`);
}

/**
 * MachinesTerminalView — Real XTerm.js Container & VM Interactive Terminal
 * Powered by AppMage TerminalSurface and Linux PTY engine (PtySessionService).
 */
export class MachinesTerminalView {
  get log() {
    return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : { debug() {}, info() {}, warn() {}, error() {} });
  }

  constructor(host, callbacks = {}) {
    this.host = host;
    this.callbacks = callbacks;
    this.container = null;
    this.component = null;
    this.capabilityBar = null;
    this.terminalSurface = null;
    this.session = null;
    this.termHost = null;
    this.connectedComponentId = null;
    this.isConnecting = false;

    this._fsHandler = () => {
      const fsBtn = this.container?.querySelector(".action-fs");
      if (fsBtn) {
        const isFs = !!document.fullscreenElement;
        fsBtn.title = isFs ? this.host.t("Exit Fullscreen (Esc)") : this.host.t("Fullscreen (F11)");
        fsBtn.innerHTML = `<i class="bi ${isFs ? "bi-fullscreen-exit" : "bi-arrows-fullscreen"}"></i>`;
      }
      this.terminalSurface?.scheduleFit?.();
    };
  }

  setComponent(component) {
    const isSameComp = this.component?.id === component?.id;
    this.component = component;

    if (!isSameComp) {
      this.connectedComponentId = null;
      this.session = null;
      this.render();
    } else {
      const isRunning = this.component?.live?.health === "running";
      const back = this._comeBack;
      this._comeBack = false;
      if (isRunning && !this.session && !this.isConnecting && (back || !this._shownRunning)) this.render();
      else if (this._shownRunning && ["stopped", "error"].includes(this.component?.live?.health)) {
        // Its machine went off: the shell in it is gone.
        this.terminalSurface?.destroy();
        this.terminalSurface = null;
        this.session = null;
        this.connectedComponentId = null;
        this.render();
      }
    }
  }

  mount(parentEl) {
    if (this.container) {
      this._comeBack = true; // the person opened this tab again: a shell that ended is started again
      parentEl.appendChild(this.container);
      this.terminalSurface?.scheduleFit?.();
      setTimeout(() => {
        this.terminalSurface?.scheduleFit?.();
        this.terminalSurface?.focus?.();
      }, 50);
      return;
    }
    this.container = document.createElement("div");
    this.container.className = "machines-terminal-container";
    this.container.style.cssText = "display:flex; flex-direction:column; height:100%; width:100%; background:var(--machines-bg); color:var(--machines-text); position:relative; overflow:hidden;";
    parentEl.appendChild(this.container);
    document.addEventListener("fullscreenchange", this._fsHandler);
    this.render();
  }

  render() {
    if (!this.container) return;
    this.container.innerHTML = "";

    const compName = this.component?.name || "container";
    const isRunning = this.component?.live?.health === "running";
    this._shownRunning = isRunning;

    // 1. Terminal Action Header Bar (Dedicated toolbar for Terminal tab)
    const actionBar = document.createElement("div");
    actionBar.className = "machines-terminal-actionbar";
    actionBar.style.cssText = "display:flex; justify-content:space-between; align-items:center; padding:8px 16px; background:var(--machines-sidebar-bg, var(--os-surface-1)); border-bottom:1px solid var(--machines-border); font-size:0.8125rem; flex-shrink:0;";

    const isFs = !!document.fullscreenElement;
    actionBar.innerHTML = `
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="env-dot ${isRunning ? "running" : ""}"></span>
        <strong style="color:var(--os-text-primary); font-weight:700;" data-i18n-skip>${escapeHtml(compName)}</strong>
        <span style="color:var(--machines-muted); font-size:0.75rem;" data-i18n="(Interactive PTY · XTerm.js)">(Interactive PTY · XTerm.js)</span>
      </div>
      <div style="display:flex; align-items:center; gap:8px;">
        <button type="button" class="machines-btn machines-btn-ghost action-reconnect" title="${escapeHtml(this.host.t("Reconnect Shell Session"))}" style="padding:4px 10px; font-size:0.75rem;" ${!isRunning ? "disabled" : ""}>
          <i class="bi bi-arrow-clockwise"></i> <span>${escapeHtml(this.host.t("Reconnect"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-clear" title="${escapeHtml(this.host.t("Clear Terminal Screen"))}" style="padding:4px 10px; font-size:0.75rem;">
          <i class="bi bi-trash"></i> <span>${escapeHtml(this.host.t("Clear"))}</span>
        </button>
        <button type="button" class="machines-btn machines-btn-ghost action-fs" title="${isFs ? escapeHtml(this.host.t("Exit Fullscreen (Esc)")) : escapeHtml(this.host.t("Fullscreen (F11)"))}" style="padding:4px 8px; font-size:0.8125rem;">
          <i class="bi ${isFs ? "bi-fullscreen-exit" : "bi-arrows-fullscreen"}"></i>
        </button>
      </div>
    `;

    actionBar.querySelector(".action-reconnect")?.addEventListener("click", () => this.connectPty(true));
    actionBar.querySelector(".action-clear")?.addEventListener("click", () => {
      this.terminalSurface?.terminal?.clear();
    });
    actionBar.querySelector(".action-fs")?.addEventListener("click", () => {
      this.toggleFullscreen();
    });

    this.container.appendChild(actionBar);

    // 3. Real XTerm Terminal Surface Host
    this.termHost = document.createElement("div");
    this.termHost.className = "machines-xterm-host";
    this.termHost.style.cssText = "flex:1; min-height:0; position:relative; overflow:hidden; display:flex; flex-direction:column;";
    this.container.appendChild(this.termHost);

    // If instance is NOT running, present an interactive stopped state rather than dropping to host shell
    if (!isRunning) {
      const stoppedEl = document.createElement("div");
      stoppedEl.className = "machines-terminal-stopped";
      stoppedEl.style.cssText = "flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; padding:32px;";

      stoppedEl.innerHTML = `
        <div style="width:52px; height:52px; border-radius:50%; background:var(--os-surface-2, #f1f5f9); display:flex; align-items:center; justify-content:center; margin-bottom:16px;">
          <i class="bi bi-pause-circle" style="font-size:1.75rem; color:var(--machines-muted);"></i>
        </div>
        <div style="font-size:1.0625rem; font-weight:700; color:var(--os-text-primary); margin-bottom:6px;">
          ${escapeHtml(this.host.t("{name} is stopped", { name: compName }))}
        </div>
        <div style="font-size:0.8125rem; color:var(--machines-muted); max-width:360px; margin-bottom:20px; line-height:1.4;">
          ${escapeHtml(this.host.t("Start it to use its terminal."))}
        </div>
        <button type="button" class="machines-btn machines-btn-primary action-start-and-connect" style="padding:6px 18px; font-size:0.8125rem;">
          <i class="bi bi-play-fill"></i> <span>${escapeHtml(this.host.t("Start Instance"))}</span>
        </button>
      `;

      stoppedEl.querySelector(".action-start-and-connect")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner-border spinner-border-sm" style="width:12px; height:12px; border-width:2px; margin-inline-end:6px;"></span> ${escapeHtml(this.host.t("Starting..."))}`;
        // A refusal is said in its own message box. The machine runs when its service says so, not because the button was pressed.
        await this.host.startComponent(this.component.id);
        if (this.container?.isConnected === false || this._shownRunning) return;
        this.component = (this.host.components || []).find(item => item.id === this.component.id) || this.component;
        this.render();
      });

      this.termHost.appendChild(stoppedEl);
      return;
    }

    // When running: Instantiate and mount TerminalSurface
    this.terminalSurface = new TerminalSurface({
      app: this.host,
      appClient: this.host.appClient
    });

    this.terminalSurface.initialize().then(() => {
      if (this.termHost && isRunning) {
        this.termHost.appendChild(this.terminalSurface.container);
        this.terminalSurface.on?.("exit", () => {
          this.session = null;
          this.connectedComponentId = null;
        });
        this.connectPty();
      }
    }).catch(err => {
      this.log.error(`Failed to initialize TerminalSurface: ${err.message}`);
    });
  }

  async connectPty(forceReconnect = false) {
    if (!this.component || !this.terminalSurface) return;
    if (this.isConnecting) return;
    if (!forceReconnect && this.connectedComponentId === this.component.id && this.session) {
      this.terminalSurface.scheduleFit();
      this.terminalSurface.focus();
      return;
    }

    this.isConnecting = true;
    try {
      await this.terminalSurface.prepare();

      const command = terminalShellCommand(this.component);

      const session = await this.host.rpc("TerminalRpc.createSession", {
        command,
        cols: 100,
        rows: 30
      });

      const attached = await this.host.rpc("TerminalRpc.attachSession", { sessionId: session.id });
      Object.assign(session, attached);
      this.session = session;
      this.connectedComponentId = this.component.id;

      await this.terminalSurface.connect(session);
      this.terminalSurface.scheduleFit();
      this.terminalSurface.focus();
    } catch (err) {
      this.log.warn(`Pty session fallback: ${err.message}`);
      this.terminalSurface.terminal?.write(`\r\n\x1b[31m[${this.host.t("Error")}] ${String(err?.message || err).replace(/[\x00-\x1f\x7f]/gu, " ")}\x1b[0m\r\n`);
    } finally {
      this.isConnecting = false;
    }
  }

  toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
    } else {
      this.container?.requestFullscreen?.();
    }
  }

  destroy(force = false) {
    if (!force && this.session && this.component?.live?.health === "running") {
      // Keep session intact for seamless switching back
      this.container?.remove();
      return;
    }
    document.removeEventListener("fullscreenchange", this._fsHandler);
    this.terminalSurface?.destroy();
    this.container?.remove();
    this.session = null;
    this.connectedComponentId = null;
  }
}
