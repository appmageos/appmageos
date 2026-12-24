import { command } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { shellSurfaceId } from "../../ShellSurface.js";

function nativeWindow(windows, args) {
  if (!Array.isArray(windows)) throw contractError("STATE_UNAVAILABLE", "Native window inventory unavailable");
  const matches = windows.filter(win => (win.compositorId || win.id) === args.windowId);
  if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Native window identity is ambiguous");
  if (matches[0] && matches[0].nativeIncarnation !== args.nativeIncarnation) throw contractError("STALE_TARGET", "Native window was replaced");
  return matches[0];
}

export class WindowControlsApplet extends DesktopComponentBase {
  performWindowAction = command({
    id: "desktop.panel.window.action", risk: "local-write",
    description: "Act on the exact window shown by an existing controls applet; verify compositor state, not dispatch acknowledgement.",
    inputSchema: { type: "object", additionalProperties: false, required: ["appletId", "appletInstanceId", "windowId", "nativeIncarnation", "action"], properties: {
        appletId: { type: "string", maxLength: 128 }, appletInstanceId: { type: "string", maxLength: 128 },
        windowId: { type: "string", maxLength: 256 }, nativeIncarnation: { type: "string", maxLength: 128 }, action: { type: "string", enum: ["close", "minimize", "toggle-maximize"] }
      } },
    timeoutMs: 6000,
    verify: async function (args, result, { signal }) {
        const deadline = Date.now() + 3000;
        do {
          if (signal.aborted) throw contractError("CANCELLED", "Window verification cancelled"); this.assertWindowApplet(args);
          const actual = nativeWindow(await this.rpc("DesktopWindowRpc.listWindows"), args);
          if (signal.aborted) throw contractError("CANCELLED", "Window verification cancelled"); this.assertWindowApplet(args);
          if (!actual && args.action !== "close") throw contractError("TARGET_NOT_FOUND", "Native window disappeared during verification");
          const passed = args.action === "close" ? !actual : !!actual && (args.action === "minimize" ? actual.minimized === true : actual.maximized === result.expectedMaximized);
          if (passed) return { passed: true, scope: "exact-native-window-post-state", action: args.action };
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (Date.now() < deadline);
        return { passed: false, scope: "exact-native-window-post-state", reason: "state-not-observed" };
      }
  }, async function (args, { signal }) {
        if (!args.windowId || !args.nativeIncarnation) throw contractError("INVALID_COMMAND_INPUT", "Native window identity and incarnation are required");
        const instance = this.assertWindowApplet(args);
        const shown = instance.agentWindowTarget;
        if (!shown || shown.windowId !== args.windowId || shown.nativeIncarnation !== args.nativeIncarnation) throw contractError("STALE_TARGET", "The displayed window target changed");
        instance.setAgentWindowError?.(null);
        const assertLive = () => { if (signal.aborted) throw contractError("CANCELLED", "Window action cancelled"); if (this.assertWindowApplet(args) !== instance) throw contractError("STALE_TARGET", "Window controls changed"); };
        assertLive(); const before = nativeWindow(await this.rpc("DesktopWindowRpc.listWindows"), args); assertLive();
        if (!before) throw contractError("TARGET_NOT_FOUND", "Native window no longer exists");
        if (args.action === "toggle-maximize" && typeof before.maximized !== "boolean") throw contractError("STATE_UNAVAILABLE", "Native maximized state is unavailable");
        if (instance.agentWindowTarget?.windowId !== args.windowId || instance.agentWindowTarget?.nativeIncarnation !== args.nativeIncarnation) throw contractError("STALE_TARGET", "The displayed target changed during lookup");
        const dispatched = await this.rpc("DesktopWindowRpc.performAction", { id: args.windowId, expectedIncarnation: args.nativeIncarnation, action: args.action });
        assertLive();
        if (dispatched?.phase !== "dispatched") throw contractError("DISPATCH_NOT_CONFIRMED", "Native action dispatch was not confirmed");
        return { ...args, expectedMaximized: !Boolean(before.maximized) };
      });

  assertWindowApplet(args) {
    const instance = this.panel.applets.get(args.appletId);
    if (!this.element?.isConnected || !instance?.element?.isConnected || !instance.agentWindowControlsInstanceId) throw contractError("TARGET_NOT_FOUND", "Mounted window controls not found");
    if (instance.agentWindowControlsInstanceId !== args.appletInstanceId || this.agentWindowControlsInstanceId !== args.appletInstanceId || instance.element !== this.element) throw contractError("STALE_TARGET", "Window controls were remounted");
    return instance;
  }

  constructor(config = {}) {
    super(config);
    this.panel = config.panel;
    this.agentWindowControlsInstanceId = crypto.randomUUID();
    this.agentWindowTarget = null;
    this.agentWindowError = null;
  }

  async render() {
    this.element = this.el("div", "os-window-controls-pill inactive");
    this.element.style.setProperty("order", "40");
    this.element.style.setProperty("display", "flex", "important");
    this.element.style.setProperty("opacity", "1", "important");
    this.element.id = "panel-win-controls";
    this.element.innerHTML = `
      <button class="os-win-btn close" data-action="win-close" data-i18n-title="Close Window" title="${this.t("Close Window")}"><i class="bi bi-x-circle-fill"></i></button>
      <button class="os-win-btn minimize" data-action="win-minimize" data-i18n-title="Minimize Window" title="${this.t("Minimize Window")}"><i class="bi bi-dash-circle-fill"></i></button>
      <button class="os-win-btn maximize" data-action="win-maximize" data-i18n-title="Maximize Window" title="${this.t("Maximize Window")}"><i class="bi bi-plus-circle-fill"></i></button>
      <span class="pill-text"></span>
      <span class="window-control-error" role="alert" style="max-width:160px;overflow:hidden;text-overflow:ellipsis"></span>
    `;

    const closeBtn = this.element.querySelector("[data-action='win-close']");
    const minimizeBtn = this.element.querySelector("[data-action='win-minimize']");
    const maximizeBtn = this.element.querySelector("[data-action='win-maximize']");

    // Window buttons never keep focus after a click, so no focus ring stays on them.
    for (const button of [closeBtn, minimizeBtn, maximizeBtn]) {
      if (!button) continue;
      button.tabIndex = -1;
      button.addEventListener?.("mousedown", (event) => event.preventDefault());
    }
    for (const [button, action] of [[closeBtn, "close"], [minimizeBtn, "minimize"], [maximizeBtn, "toggle-maximize"]]) if (button) this.bindCommand(button, {
      commandId: "desktop.panel.window.action", input: () => {
        // Managed components are hot-reload proxies, not the raw `this` used by render callbacks.
        const matches = [...this.panel.applets].filter(([, instance]) => instance.agentWindowControlsInstanceId === this.agentWindowControlsInstanceId && instance.element === this.element);
        if (matches.length !== 1 || !this.agentWindowTarget) throw Object.assign(new Error("Displayed window target unavailable"), { code: "TARGET_NOT_READY" });
        return { appletId: matches[0][0], appletInstanceId: this.agentWindowControlsInstanceId, ...this.agentWindowTarget, action };
      }, onError: error => this.setAgentWindowError(error)
    });

    this.element.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.panel.activeWindowId) {
        this.panel.rpc("DesktopWindowRpc.requestContextMenu", {
          type: "window",
          winId: this.panel.activeWindowId,
          surface: shellSurfaceId(),
          x: e.clientX,
          y: e.clientY,
          anchor: this.panel.anchorFor?.({ x: e.clientX, y: e.clientY }),
          sourceEdge: this.panelContext?.position || this.panel.panelContext?.position
        }).catch(() => {});
      }
    });

    this.updateWindowState(this.panel.lastWindowStates || []);
    return this.element;
  }

  isControllableWindow(windowState) {
    if (!windowState || windowState.minimized) return false;
    const type = String(windowState.type || "").toLowerCase();
    const appId = String(windowState.appId || windowState.nativeAppId || "").toLowerCase();
    const title = String(windowState.title || "").toLowerCase();
    if (type === "component" || type === "desktop" || type === "shell" || type === "background") return false;
    if (appId === "com.appmage.shell" || appId === "com.appmage.shell.desktop" || appId === "org.appmage.desktop") return false;
    if (title.startsWith("appmageos-") || title.includes("appmage-live") || title === "wayfire" || title === "desktop") return false;
    return true;
  }

  setAgentWindowError(error) {
    const code = error ? (typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code) ? error.code : "WINDOW_ACTION_FAILED") : null;
    this.agentWindowError = code;
    const region = this.element?.querySelector(".window-control-error");
    if (region) region.textContent = code || "";
    this.panel?.applicationContract?.notify("desktop.panel.state");
  }

  update(type, data) {
    if (type === "window-state") {
      this.updateWindowState(data);
    }
  }

  updateWindowState(windowStates) {
    if (!this.element) return;
    const activeWindow = windowStates.find(w => w.active && this.isControllableWindow(w));
    if (activeWindow) {
      this.agentWindowTarget = typeof activeWindow.nativeIncarnation === "string" && activeWindow.nativeIncarnation
        ? { windowId: activeWindow.compositorId || activeWindow.id, nativeIncarnation: activeWindow.nativeIncarnation } : null;
      this.panel.activeWindowId = activeWindow.compositorId || activeWindow.id;
      this.panel.activeWindowTitle = activeWindow.title || "Window";
      this.element.style.setProperty("display", "flex", "important");
      this.element.classList.remove("hidden");
      this.element.classList.remove("inactive");
      this.element.querySelectorAll("button").forEach(button => { button.disabled = !this.agentWindowTarget; button.setAttribute("aria-disabled", String(button.disabled)); });
      const textSpan = this.element.querySelector(".pill-text");
      if (textSpan) textSpan.textContent = this.panel.activeWindowTitle;
      // Reflect maximized vs restore state on the maximize button
      const maxBtn = this.element.querySelector("[data-action='win-maximize'] i");
      if (maxBtn) {
        maxBtn.className = activeWindow.maximized
          ? "bi bi-fullscreen-exit"
          : "bi bi-plus-circle-fill";
      }
    } else {
      this.agentWindowTarget = null;
      this.panel.activeWindowId = null;
      this.panel.activeWindowTitle = "AppMageOS";
      this.element.style.setProperty("display", "none", "important");
      this.element.classList.add("hidden");
      this.element.classList.add("inactive");
      this.element.querySelectorAll("button").forEach(button => { button.disabled = true; });
      const textSpan = this.element.querySelector(".pill-text");
      if (textSpan) textSpan.textContent = "";
    }
  }

}
