import { OsWindowManager } from "@appmage/app-sdk/hosting";
import { fullscreenCovers } from "./FullscreenWindows.js";
import { hasStatusArea } from "./statusArea.js";

/** The kinds of Experience that are a surface over the whole monitor, above the panel. The others are windows. */
const COVERING = ["fullscreen", "overlay"];
const SIZE = { width: 200, height: 36 };

/**
 * The monitors that show the sign of an open remote session in a small surface of its own: every one whose own panels do
 * not certainly show it, because the viewer can choose any monitor. A panel is not enough when it has no status area,
 * hides itself, or lies under a full-screen window or an Experience over the whole monitor. Doubt shows the sign:
 * nobody is watched without seeing it. `panels(output)` are the panels of a monitor.
 */
export function signOutputs({ sessions = [], panels = () => [], outputs = [], windows = [], state = null, experience = false }) {
  if (!sessions.length) return [];
  const inPanel = (output) => !experience && (panels(output) || []).some((panel) => !panel.autoHide && hasStatusArea(panel.layout))
    && !fullscreenCovers(windows, { output: output.name, state });
  return outputs.filter((output) => !inPanel(output)).map((output) => output.name);
}

/** Opens and closes those surfaces. They are above every window and take only their own small area. */
export class RemoteSignSurfaces {
  constructor({ rpc, panels, windowManager = OsWindowManager, view = globalThis.window }) {
    Object.assign(this, { rpc, panels, windowManager, view });
    this.shown = new Set();
    this.checked = new Set();
    this.asked = false;
    this.known = { sessions: [], windows: [], state: null, experience: false };
  }

  start(socket) {
    const note = (change) => { Object.assign(this.known, change); this.update(); };
    socket?.on?.("remote-sign-changed", (event) => note({ sessions: event?.sessions || [] }));
    socket?.on?.("desktop-window-state-changed", (windows) => note({ windows }));
    socket?.on?.("compositor-state-changed", (event) => note({ state: event?.state || null }));
    socket?.on?.("experience:create", (event) => {
      // It opens above what is there already: the sign opens again, above it.
      this.closeAll();
      note({ experience: COVERING.includes(event?.surfaceMode) });
    });
    socket?.on?.("experience:destroy", () => note({ experience: false }));
    socket?.on?.("connect", () => this.refresh());
    this.view.addEventListener("appmage-outputs", () => this.update());
    return this.refresh();
  }

  /** Events tell only what changes from now on. */
  async refresh() {
    const ask = (method) => this.rpc(method).catch(() => null);
    const [sign, windows, state, experiences] = await Promise.all([ask("RemoteSignRpc.getSessions"), ask("DesktopWindowRpc.listWindows"), ask("DesktopWindowRpc.getWorkspaceState"), ask("ExperienceRuntimeRpc.listSessions")]);
    if (sign) this.known.sessions = sign.sessions || [];
    if (windows) this.known.windows = windows;
    if (state) this.known.state = state;
    if (experiences?.ok) this.known.experience = experiences.data.some(({ surfaceMode }) => COVERING.includes(surfaceMode));
    this.asked = true;
    this.update();
  }

  update() {
    const wanted = signOutputs({ ...this.known, panels: this.panels, outputs: this.view.__appmageOutputs || [] });
    for (const name of this.shown) if (!wanted.includes(name)) this.close(name);
    for (const name of wanted) if (!this.shown.has(name)) this.open(name);
    if (!this.asked) return;
    // The surfaces outlive a reload of this page: one that is not wanted any more is closed, once per monitor.
    for (const { name } of this.view.__appmageOutputs || []) {
      if (this.checked.has(name)) continue;
      this.checked.add(name);
      if (!this.shown.has(name)) this.close(name);
    }
  }

  open(name) {
    const id = `remote_sign_${name}`;
    this.shown.add(name);
    this.windowManager.createWindow({
      id, title: "AppMageOS Remote Session", layer: "overlay", anchors: "top", ...SIZE, margins: { top: 4 },
      exclusiveZone: 0, backgroundColor: "transparent", visible: false, url: "http://localhost:7070/desktop?overlay=remote_sign",
    });
    // Created on the main monitor: moved before it shows.
    this.windowManager.configureWindow(id, { output: name, visible: true, keyboardMode: "on-demand" });
  }

  close(name) {
    this.shown.delete(name);
    this.windowManager.destroyWindow(`remote_sign_${name}`);
  }

  closeAll() { for (const name of [...this.shown]) this.close(name); }
}
