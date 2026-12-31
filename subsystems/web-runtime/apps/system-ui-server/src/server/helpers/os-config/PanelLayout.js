// Change the desktop panel (where it sits, auto-hide, height, its applets) the way the
// panel itself reads it. A layout preset (or "follow the theme") overrides each panel's own
// position, so a change turns the layout now on screen into a custom one first, then edits that.
import { mainMonitorName } from "../../../client/core/DisplayArrangement.js";
import { monitorChoice, panelsOn, withMonitorChoice } from "../../../client/core/MonitorPanels.js";
import { getEffectivePanelSettings, OS_PRESETS } from "../../../client/core/Presets.js";

export const PANEL_POSITIONS = Object.freeze(["top", "bottom", "left", "right"]);
const AREAS = ["left", "center", "right"];

/** The preset the panel shows now: its own, else the desktop style's (theme osPreset). */
export function activePreset(panelSettings, themePreset) {
  return panelSettings?.presetMode === "custom" ? "custom" : (panelSettings?.presetMode || themePreset || "classic");
}

/** The panel a request means: by id, else the one with the clock or launcher, else the first. */
export function pickPanel(panels, panelId) {
  if (panelId) {
    const exact = panels.find((p) => p.id === panelId);
    if (exact) return exact;
    // Run 19: models name "the panel" as "default" or by where it is ("top").
    const there = panels.filter((p) => p.position === panelId);
    if (there.length === 1) return there[0];
    if (!/^(default|main|primary|panel)$/iu.test(panelId) && panels.length !== 1) return null;
    return pickPanel(panels);
  }
  const has = (p, id) => AREAS.some((a) => (p.layout?.[a] || []).includes(id));
  return panels.find((p) => has(p, "clock")) || panels.find((p) => has(p, "launcher")) || panels[0] || null;
}

/**
 * The new panel settings for a change, or { error }. change: { panelId?, position?, autoHide?,
 * height?, removeApplet?, addApplet?: { id, area? } }. output: the monitor whose panels change, which then
 * has panels of its own; the main one, and so the ones that show the same, when absent.
 */
export function changePanel(panelSettings, themePreset, change, output = null) {
  const preset = activePreset(panelSettings, themePreset);
  const own = output && !output.main;
  const panels = structuredClone(panelsOn(panelSettings, preset, output));
  if (!panels.length) return { error: `${output?.name || "The display"} has no panels; choose "same" or "own" with setMonitorPanels first` };
  const panel = pickPanel(panels, change.panelId);
  if (!panel) return { error: `No panel ${change.panelId}; panels: ${panels.map((p) => p.id).join(", ")}` };
  if (change.position !== undefined) {
    if (!PANEL_POSITIONS.includes(change.position)) return { error: `position must be one of ${PANEL_POSITIONS.join(", ")}` };
    panel.position = change.position;
  }
  if (change.autoHide !== undefined) panel.autoHide = Boolean(change.autoHide);
  if (change.height !== undefined) {
    if (!Number.isInteger(change.height) || change.height < 24 || change.height > 80) return { error: "height must be 24 to 80" };
    panel.height = change.height;
  }
  panel.layout = { left: [], center: [], right: [], ...(panel.layout || {}) };
  if (change.removeApplet) {
    const before = AREAS.reduce((n, a) => n + panel.layout[a].length, 0);
    for (const a of AREAS) panel.layout[a] = panel.layout[a].filter((id) => id !== change.removeApplet);
    if (AREAS.reduce((n, a) => n + panel.layout[a].length, 0) === before) return { error: `${change.removeApplet} is not on that panel` };
  }
  if (change.addApplet?.id) {
    const area = AREAS.includes(change.addApplet.area) ? change.addApplet.area : "right";
    if (!AREAS.some((a) => panel.layout[a].includes(change.addApplet.id))) panel.layout[area].push(change.addApplet.id);
  }
  if (own) return { settings: withMonitorChoice(panelSettings, preset, output, { panels }), panel, fromPreset: "custom" };
  const next = { ...(panelSettings || {}), presetMode: "custom", panels };
  // The single-panel fields older readers use (as Settings > Dock & Panel writes them).
  Object.assign(next, { position: panels[0].position, height: panels[0].height, autoHide: panels[0].autoHide, layout: panels[0].layout });
  return { settings: next, panel, fromPreset: preset };
}

const describePanel = (p) => ({ id: p.id, position: p.position || "top", autoHide: Boolean(p.autoHide), height: p.height ?? 48,
  applets: AREAS.flatMap((a) => (p.layout?.[a] || []).map((id) => `${a}:${id}`)) });

/** What the panels look like now, for a read-back; with more than one monitor, also what is chosen for each. */
export function describePanels(panelSettings, themePreset, outputs = []) {
  const preset = activePreset(panelSettings, themePreset);
  const effective = getEffectivePanelSettings(structuredClone(panelSettings || {}), preset);
  return { preset, presets: Object.keys(OS_PRESETS), panels: (effective.panels || []).map(describePanel),
    ...(outputs.length > 1 ? { monitors: outputs.map((output) => describeMonitor(panelSettings, preset, output)) } : {}) };
}

function describeMonitor(panelSettings, preset, output) {
  const { panels, dockWindows } = monitorChoice(panelSettings, output);
  const own = !output.main && Array.isArray(panels);
  return { monitor: output.name, main: output.main, panels: output.main ? "main" : own ? "own" : panels, dockWindows, ...(own ? { ownPanels: panelsOn(panelSettings, preset, output).map(describePanel) } : {}) };
}

/** The monitors that have a place on the desktop, with the main one marked, from getDisplays and the display settings. */
export function placedOutputs(displays, displaySettings) {
  const mirrors = new Set((displaySettings?.monitors || []).filter((m) => m?.mirror).map((m) => m.name));
  const on = (displays || []).filter((d) => d?.name && d.enabled !== false && !mirrors.has(d.name))
    .map((d) => ({ ...d, mode: d.currentMode || d.preferredMode }));
  const main = mainMonitorName(on, displaySettings?.mainMonitor);
  return on.map(({ name, description }) => ({ name, description, main: name === main }));
}
