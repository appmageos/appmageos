import { escapeHtml } from "@appmage/app-sdk";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { oneOutputTargets } from "../overlays/WorkspaceOverviewLayout.js";
import { shellSurfaceId } from "../../ShellSurface.js";

/**
 * The panel's workspace indicator. It only ever shows the compositor's own state: every switch, from
 * any source (overview, shortcut, vswitch, a window activated on another workspace, os-cfg or the Assistant),
 * reaches it as `compositor-state-changed`, and it re-reads the state on every server reconnect (onReconnect), so
 * events missed while disconnected cannot leave it on the wrong desktop. A state older than one already shown (by the
 * compositor's event sequence) is ignored. Clicking a workspace switches to it; clicking the current one opens
 * the overview.
 */
export class WorkspacesApplet extends DesktopComponentBase {
  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.panelContext = config.panelContext || this.panel?.panelContext;
    this.state = null;
    this.lastSequence = -1;
    this._socket = null;
    this._stateHandler = ({ state } = {}) => this.applyState(state);
  }

  async render() {
    this.applyStyles();
    this.element = this.el("div", "os-panel-workspaces");
    this.element.style.order = "20";
    this.element.setAttribute("data-action", "workspaces");
    this.element.setAttribute("aria-label", (globalThis.translationManager?.t("Virtual workspaces") ?? "Virtual workspaces"));
    this.element.setAttribute("role", "group");
    this.element.title = (globalThis.translationManager?.t("Open workspace overview (Super+W)") ?? "Open workspace overview (Super+W)");
    this.element.tabIndex = 0;
    this.element.addEventListener("click", event => {
      event.stopPropagation();
      const chip = event.target?.closest?.(".workspace-chip");
      if (chip && !chip.classList.contains("active")) return this.switchTo(Number(chip.dataset.index));
      this.toggleSurface();
    });
    this.element.addEventListener("wheel", event => {
      if (!event.deltaY && !event.deltaX) return;
      event.preventDefault();
      this.switchRelative(event.deltaY > 0 || event.deltaX > 0 ? 1 : -1);
    }, { passive: false });
    // not-a-text-field: the switcher holds no text field
    this.element.addEventListener("keydown", event => {
      if (["ArrowLeft", "ArrowUp"].includes(event.key)) { event.preventDefault(); this.switchRelative(-1); }
      if (["ArrowRight", "ArrowDown"].includes(event.key)) { event.preventDefault(); this.switchRelative(1); }
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); this.toggleSurface(); }
    });
    this.element.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.rpc("DesktopWindowRpc.requestContextMenu", {
        type: "workspaces_switcher",
        surface: shellSurfaceId(),
        x: e.clientX,
        y: e.clientY,
        anchor: this.panel?.anchorFor?.({ x: e.clientX, y: e.clientY }),
        sourcePanelId: this.panelContext?.panelId,
        sourceEdge: this.panelContext?.position,
        sourceThickness: this.panelContext?.thickness
      }).catch(() => {});
    });
    this.attachSocket();
    // Fire-and-forget: don't hold the panel paint on this RPC.
    this.refreshState();
    this.renderState();
    return this.element;
  }

  attachSocket() {
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || null;
    if (socket === this._socket) return;
    this.detachSocket();
    this._socket = socket;
    socket?.on?.("compositor-state-changed", this._stateHandler);
  }

  detachSocket() {
    this._socket?.off?.("compositor-state-changed", this._stateHandler);
    this._socket = null;
  }

  /** Events sent while the socket was down (a server restart, a network blip) are gone: read the state again. */
  async onReconnect() {
    this.attachSocket();
    await this.refreshState();
  }

  refreshState() {
    return this.rpc("DesktopWindowRpc.getWorkspaceState").then(state => this.applyState(state)).catch(() => {});
  }

  /** Shows @state unless it is older than one already shown. */
  applyState(state) {
    if (!Array.isArray(state?.targets)) return false;
    const sequence = Number(state.sequence);
    if (Number.isFinite(sequence)) {
      if (sequence < this.lastSequence) return false;
      this.lastSequence = sequence;
    }
    this.state = state;
    this.renderState();
    return true;
  }

  /** The workspaces shown: one output's (oneOutputTargets), never every output's in a row. */
  get targets() {
    return oneOutputTargets(this.state?.targets, this.state?.activeOutput);
  }

  destroy() {
    this.detachSocket();
    return super.destroy?.();
  }

  toggleSurface() {
    // Opened from this applet: the panel's menu bar may switch from it to a neighbour (PanelMenuBar).
    const owner = this.panel?.appletMenuOwner?.("workspaces", "workspaces");
    this.rpc("DesktopWindowRpc.openTransientSurface", {
      ...(owner ? { owner } : {}),
      component: "workspaces", lane: "interactive", source: { coordinateSpace: "screen", surface: shellSurfaceId() },
      anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true }, props: {}
    }).catch(() => {});
  }

  renderState() {
    if (!this.element) return;
    const targets = this.targets;
    this.element.replaceChildren();
    for (const [index, target] of targets.entries()) {
      const button = this.el("button", `workspace-chip${target.current ? " active" : ""}`);
      button.type = "button";
      button.title = this.t(target.current ? "Current: Workspace {n}" : "Workspace {n}", { n: index + 1 });
      button.setAttribute("aria-label", this.t(target.current ? "Current workspace {n}" : "Workspace {n}", { n: index + 1 }));
      button.setAttribute("aria-pressed", String(Boolean(target.current)));
      button.innerHTML = `<span class="workspace-number">${escapeHtml(index + 1)}</span>`;
      button.dataset.index = String(index);
      button.tabIndex = -1;
      this.element.append(button);
    }
  }

  switchRelative(delta) {
    const targets = this.targets;
    const current = targets.findIndex(target => target.current);
    return this.switchTo(Math.max(0, Math.min(targets.length - 1, current + delta)));
  }

  /** Asks the compositor to switch; the indicator moves when the compositor reports the switch, not before. */
  switchTo(index) {
    const target = this.targets[index];
    if (!target || target.current) return Promise.resolve(false);
    return this.rpc("DesktopWindowRpc.setWorkspace", {
      x: target.workspaceX, y: target.workspaceY, output: target.output
    }).then(() => true, () => false);
  }

  applyStyles() {
    if (document.getElementById("WorkspacesApplet-style")) return;
    const style = document.createElement("style");
    style.id = "WorkspacesApplet-style";
    style.textContent = `
      /* GNOME-style indicator: a wide pill for the current workspace, dots for the rest,
         in the panel's own text colour. The chips are not panel buttons: a style's panel-button
         size (Ubuntu's compact buttons) turned them into squares. */
      .os-panel-workspaces{color:inherit;display:flex;align-items:center;gap:4px;height:28px;padding:4px 7px;border-radius:var(--os-radius-pill);cursor:pointer;background:transparent;transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard)}
      .os-panel-workspaces:hover,.os-panel-workspaces:focus-visible{background:color-mix(in srgb,currentColor 14%,transparent);outline:none}
      .os-panel-workspaces .workspace-chip{position:relative;display:grid;place-items:center;width:6px;height:6px;padding:0;border:0;border-radius:var(--os-radius-pill);min-width:0;min-height:0;flex:0 0 auto;background:color-mix(in srgb,currentColor 45%,transparent);color:inherit;cursor:pointer;transition:width var(--os-motion-duration-base) var(--os-motion-easing-standard),height var(--os-motion-duration-base) var(--os-motion-easing-standard),background var(--os-motion-duration-base) var(--os-motion-easing-standard)}
      .os-panel-workspaces .workspace-chip.active{width:26px;height:8px;background:var(--os-ux-workspace-active, var(--os-icon-accent, var(--os-accent))) !important;box-shadow:none !important}
      :root[data-workspace-indicator="mono"] .os-panel-workspaces .workspace-chip.active{background:currentColor !important}
      .os-panel-workspaces .workspace-chip::after{content:"";position:absolute;inset:-9px -2px}
      .os-panel-workspaces .workspace-chip:not(.active):hover{background:color-mix(in srgb,currentColor 80%,transparent)}
      .workspace-number{display:none}
      .panel-left .os-panel-workspaces,.panel-right .os-panel-workspaces{flex-direction:column}
      .panel-left .os-panel-workspaces,.panel-right .os-panel-workspaces{height:auto;width:28px;padding:7px 4px}
      .panel-left .os-panel-workspaces .workspace-chip.active,.panel-right .os-panel-workspaces .workspace-chip.active{width:8px;height:26px}
    `;
    document.head.append(style);
  }
}
