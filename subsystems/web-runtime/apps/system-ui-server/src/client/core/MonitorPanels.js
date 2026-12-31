/**
 * Which panels a monitor has (project/docs/architecture/design/ui/monitors.md, "Panels on each monitor"). The only
 * place that knows; the desktop, the panels, the overlay, Settings and the server ask here.
 *
 * `panel.json` has `monitors`: { "<monitor>": { panels: "same" | "none" | [panel, ...], dockWindows: "all" | "monitor" } }.
 * A monitor is known by what it is (make, model, serial number), so its choice follows it to another port. The main
 * monitor always has the panels of the settings themselves.
 */
import { getEffectivePanelSettings } from "./Presets.js";

/** Where the desktop page keeps the list of monitors for the other pages of the shell (localStorage). */
export const OUTPUTS_KEY = "appmage.outputs";
const MAX_MONITORS = 32;

/** @param {{name?: string, description?: string}} output */
export function monitorKey(output) {
  const name = String(output?.name || "");
  // The compositor ends the description with the port's name: "Make Model Serial (HDMI-A-1)".
  const description = String(output?.description || "").trim();
  const own = name && description.endsWith(`(${name})`) ? description.slice(0, -name.length - 2).trim() : description;
  return (own || name).slice(0, 256);
}

/** What is chosen for a monitor, complete: unknown or damaged values are the defaults. */
export function monitorChoice(panelSettings, output) {
  const monitors = panelSettings?.monitors;
  const key = monitorKey(output);
  const saved = monitors && typeof monitors === "object" && Object.hasOwn(monitors, key) ? monitors[key] : null;
  const own = Array.isArray(saved?.panels) ? saved.panels.filter(panel => panel && typeof panel === "object" && panel.id) : [];
  return {
    panels: own.length ? own : saved?.panels === "none" ? "none" : "same",
    dockWindows: saved?.dockWindows === "monitor" ? "monitor" : "all"
  };
}

/** The panels on a monitor, as they are shown. `output.main` is the main monitor, and so is no output at all. */
export function panelsOn(panelSettings, presetMode, output) {
  const main = getEffectivePanelSettings(panelSettings || {}, presetMode).panels || [];
  if (!output || output.main) return main;
  const { panels } = monitorChoice(panelSettings, output);
  return panels === "none" ? [] : panels === "same" ? main : panels;
}

/** Does the monitor have panels of its own, not the main one's? */
export const hasOwnPanels = (panelSettings, output) => Boolean(output && !output.main && Array.isArray(monitorChoice(panelSettings, output).panels));

/** The shell window of a panel: "panel_<id>" on the main monitor, "panel_<id>@<output>" on another one. */
export const panelWindowId = (panelId, output) => (!output || output.main ? `panel_${panelId}` : `panel_${panelId}@${output.name}`);

/** Every panel window there should be: the main monitor's first, because the copies share their pages' process. */
export function panelWindows(panelSettings, presetMode, outputs) {
  const known = outputs?.length ? outputs : [null];
  return [...known].sort((a, b) => Number(Boolean(b?.main)) - Number(Boolean(a?.main))).flatMap(output =>
    panelsOn(panelSettings, presetMode, output).map(panel => ({ id: panelWindowId(panel.id, output), panel, output: !output || output.main ? null : output })));
}

/**
 * The settings with another choice for a monitor. `panels: "own"` starts with a copy of what the monitor shows now.
 * The default choice is not kept, so the list holds only what a person chose.
 */
export function withMonitorChoice(panelSettings, presetMode, output, { panels, dockWindows } = {}) {
  const now = monitorChoice(panelSettings, output);
  const next = { ...now };
  if (panels === "own") {
    const shown = panelsOn(panelSettings, presetMode, { ...output, main: false });
    next.panels = structuredClone(shown.length ? shown : panelsOn(panelSettings, presetMode, null));
  } else if (panels !== undefined) next.panels = panels;
  if (dockWindows !== undefined) next.dockWindows = dockWindows;
  const { [monitorKey(output)]: _old, ...others } = panelSettings?.monitors || {};
  const isDefault = next.panels === "same" && next.dockWindows === "all";
  const entries = Object.entries(others).slice(-(MAX_MONITORS - 1));
  if (!isDefault) entries.push([monitorKey(output), next]);
  const { monitors: _monitors, ...rest } = panelSettings || {};
  return entries.length ? { ...rest, monitors: Object.fromEntries(entries) } : rest;
}

/** The monitors as the desktop page last wrote them down: [{ name, description, main }]. */
export function knownOutputs(storage = globalThis.localStorage) {
  try {
    const list = JSON.parse(storage?.getItem(OUTPUTS_KEY) || "[]");
    return Array.isArray(list) ? list.filter(output => output?.name) : [];
  } catch {
    return [];
  }
}

/** A monitor by name, or the main one; null when the list is not known yet. */
export const findOutput = (outputs, name) => outputs.find(output => (name ? output.name === name : output.main)) || null;
