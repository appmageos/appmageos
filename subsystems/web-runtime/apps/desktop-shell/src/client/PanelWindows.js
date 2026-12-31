/**
 * The panel windows of every monitor (project/docs/architecture/design/ui/monitors.md, "Panels on each monitor"):
 * makes the ones there should be and closes the others. Used by the desktop page only, which owns the shell's windows.
 */
import { OsWindowManager, savePageCopy } from "@appmage/app-sdk/hosting";
import { OUTPUTS_KEY, panelWindowId, panelWindows, panelsOn } from "@appmage/app-sdk/presets";

const EDGES = ["top", "bottom", "left", "right"];

/** What the shell needs to place a panel's window. */
export function panelSurface(panel) {
  const edge = EDGES.includes(panel.position) ? panel.position : "top";
  const thickness = panel.height ?? 48;
  const upright = edge === "left" || edge === "right";
  return { anchors: upright ? `${edge},top,bottom` : `${edge},left,right`, upright, thickness, exclusiveZone: panel.autoHide ? 0 : thickness };
}

/** What a change of makes the windows of a monitor new ones: their order at an edge is the order they were made in. */
const signature = windows => JSON.stringify(windows.map(({ id, panel }) => [id, panelSurface(panel), panel.visualStyle || "bar", Number(panel.maxWidth) || 0]));

export class PanelWindows {
  /** @param {() => {settings: object, presetMode: string}} read the panel settings as saved, and the preset in use */
  constructor(read, manager = OsWindowManager) {
    this.read = read;
    this.manager = manager;
    /** monitor name ("" is the main one) -> { signature, ids } */
    this.shown = new Map();
    this.onOutputs = () => this.sync();
    window.addEventListener("appmage-outputs", this.onOutputs);
  }

  outputs() {
    return window.__appmageOutputs || [];
  }

  sync() {
    const outputs = this.outputs();
    if (outputs.length) savePageCopy(OUTPUTS_KEY, outputs.map(({ name, description, main, width, height }) => ({ name, description, main, width, height })));
    const { settings, presetMode } = this.read();
    const wanted = new Map([["", []]]);
    for (const item of panelWindows(settings, presetMode, outputs)) {
      const monitor = item.output?.name || "";
      if (!wanted.has(monitor)) wanted.set(monitor, []);
      wanted.get(monitor).push(item);
    }
    const mainPanels = panelsOn(settings, presetMode, null);
    const changed = monitor => this.shown.get(monitor)?.signature !== signature(wanted.get(monitor) || []);
    const monitors = new Set([...this.shown.keys(), ...wanted.keys()]);
    const mainChanged = changed("");
    // The copies are made in the main panels' web processes, so they are new when those are.
    const renew = [...monitors].filter(monitor => mainChanged || changed(monitor));
    for (const monitor of renew.toReversed()) {
      for (const id of this.shown.get(monitor)?.ids || []) this.manager.destroyWindow(id);
      this.shown.delete(monitor);
    }
    for (const [monitor, windows] of wanted) {
      if (!renew.includes(monitor) || (monitor && !windows.length)) continue;
      windows.forEach((item, index) => this.create(item, mainPanels[index % mainPanels.length]));
      this.shown.set(monitor, { signature: signature(windows), ids: windows.map(({ id }) => id) });
    }
  }

  create({ id, panel, output }, mainPanel) {
    const { anchors, upright, thickness, exclusiveZone } = panelSurface(panel);
    const query = new URLSearchParams({ overlay: "panel", panelId: panel.id, ...(output ? { output: output.name } : {}) });
    this.manager.createWindow({
      id,
      title: `AppMageOS Panel (${panel.id})`,
      layer: "top",
      anchors,
      width: upright ? thickness : undefined,
      height: upright ? undefined : thickness,
      exclusiveZone,
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      backgroundColor: "transparent",
      visible: true,
      url: `http://localhost:7070/desktop?${query}`,
      ...(output ? { output: output.name, ...(mainPanel ? { sharePageWith: panelWindowId(mainPanel.id, null) } : {}) } : {})
    });
  }

  destroy() {
    window.removeEventListener("appmage-outputs", this.onOutputs);
  }
}
