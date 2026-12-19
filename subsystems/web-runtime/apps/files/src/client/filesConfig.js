import { VIEW_MODES } from "./FilesModel.js";

const bounded = (value, min, max, fallback) => (Number.isFinite(value) && value >= min && value <= max ? Math.round(value) : fallback);
const isPath = value => typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value);

/**
 * Persisted Files layout is untrusted data: corrupt JSON, wrong types, out-of-range sizes, malformed tabs or unavailable storage
 * fall back to defaults instead of breaking the window at construction.
 */
export function readFilesConfig(storage, key = "appmage.files.config") {
  let raw = null;
  try { raw = storage?.getItem(key) ?? null; } catch { /* storage blocked */ }
  let parsed = {};
  try { const value = raw ? JSON.parse(raw) : {}; if (value && typeof value === "object" && !Array.isArray(value)) parsed = value; } catch { /* corrupt JSON */ }
  const tabs = (Array.isArray(parsed.tabs) ? parsed.tabs : []).slice(0, 32)
    .filter(tab => tab && typeof tab === "object" && isPath(tab.path) && typeof tab.id === "string" && tab.id.length > 0 && tab.id.length <= 128)
    .map(tab => ({ id: tab.id, path: tab.path, customTitle: typeof tab.customTitle === "string" ? tab.customTitle.slice(0, 128) : null }));
  const activeTabId = tabs.some(tab => tab.id === parsed.activeTabId) ? parsed.activeTabId : tabs[0]?.id ?? null;
  return {
    viewMode: VIEW_MODES.includes(parsed.viewMode) ? parsed.viewMode : "icon",
    showHidden: parsed.showHidden === true,
    sidebarExpanded: parsed.sidebarExpanded !== false,
    previewExpanded: parsed.previewExpanded !== false,
    // Widths count only when the user dragged them; older configs saved the shown width on every change.
    columnsSetByUser: parsed.columnsSetByUser === true,
    sidebarWidth: parsed.columnsSetByUser === true ? bounded(parsed.sidebarWidth, 80, 600, null) : null,
    previewWidth: parsed.columnsSetByUser === true ? bounded(parsed.previewWidth, 200, 1600, null) : null,
    previewWide: parsed.previewWide === true,
    activeRightTab: parsed.activeRightTab === "properties" ? "properties" : "preview",
    tabs, activeTabId,
    terminalExpanded: parsed.terminalExpanded === true,
    terminalHeight: bounded(parsed.terminalHeight, 80, 900, 260)
  };
}
