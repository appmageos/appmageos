import fs from "node:fs";
import { access, readFile, writeFile, mkdir } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}
import path from "path";

/**
 * Touchpad gestures. Three fingers left/right switch workspaces (Wayfire's vswipe, smooth,
 * following the fingers); three or four fingers up open the workspace overview (an activator added
 * to the existing overview command binding). Turning gestures off unloads vswipe and removes the
 * swipe activators; keyboard bindings are never touched.
 */
export const GESTURE_PLUGIN = "vswipe";
export const OVERVIEW_SWIPES = ["swipe up 3", "swipe up 4"];
export const VSWIPE_SECTION = { fingers: "3", enable_horizontal: "true", enable_vertical: "false", enable_smooth_transition: "true" };

/** The plugin names in [core]'s (possibly backslash-continued) plugins line, and where it is. */
export function readPlugins(coreLines) {
  const start = coreLines.findIndex((l) => /^\s*plugins\s*=/u.test(l));
  if (start < 0) return { start: -1, end: -1, names: [] };
  let end = start;
  while (end < coreLines.length - 1 && /\\\s*$/u.test(coreLines[end])) end += 1;
  const text = coreLines.slice(start, end + 1).join(" ").replace(/^\s*plugins\s*=/u, "").replace(/\\/gu, " ");
  return { start, end, names: text.split(/\s+/u).filter(Boolean) };
}

export function setPlugin(coreLines, name, enabled) {
  const { start, end, names } = readPlugins(coreLines);
  if (start < 0) return false;
  const has = names.includes(name);
  if (has === enabled) return false;
  const next = enabled ? [...names, name] : names.filter((n) => n !== name);
  const lines = ["plugins = \\", ...next.map((n, i) => `  ${n}${i < next.length - 1 ? " \\" : ""}`)];
  coreLines.splice(start, end - start + 1, ...lines);
  return true;
}

/** Add or remove the overview swipes on the existing overview binding, keeping its keys. */
export function setOverviewSwipes(commandLines, enabled) {
  const idx = commandLines.findIndex((l) => /^\s*binding_workspace_overview\s*=/u.test(l));
  if (idx < 0) return false;
  const value = commandLines[idx].replace(/^\s*binding_workspace_overview\s*=\s*/u, "");
  const parts = value.split("|").map((p) => p.trim()).filter((p) => p && p !== "none" && !/^swipe\b/u.test(p));
  const next = enabled ? [...parts, ...OVERVIEW_SWIPES] : parts;
  const line = `binding_workspace_overview = ${next.length ? next.join(" | ") : "none"}`;
  if (line === commandLines[idx]) return false;
  commandLines[idx] = line;
  return true;
}

export default class InputDevices {
  constructor(service) {
    this.service = service;
    this.boundSettingsName = "input-devices";
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  async onSettingsChanged(settings, context) {
    const user = context?.user || this.service.identity.requireCurrentUser();
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (!settings || !(await fileExistsSafe(wayfireConfigPath))) return;

    let content = await readFile(wayfireConfigPath, "utf8");
    const sections = {};
    let currentSection = "";
    let currentLines = [];

    const lines = content.split("\n");
    for (let line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        if (currentSection) {
          sections[currentSection] = currentLines;
        }
        currentSection = trimmed.slice(1, -1);
        currentLines = [];
      } else {
        currentLines.push(line);
      }
    }
    if (currentSection) {
      sections[currentSection] = currentLines;
    }

    if (!sections["input"]) {
      sections["input"] = [];
    }

    const inputLines = sections["input"];
    const updateInputKey = (key, val) => {
      const idx = inputLines.findIndex(l => l.trim().startsWith(`${key} =`) || l.trim().startsWith(`${key}=`));
      if (idx !== -1) {
        if (val === undefined || val === null) {
          inputLines.splice(idx, 1);
        } else {
          inputLines[idx] = `${key} = ${val}`;
        }
      } else if (val !== undefined && val !== null) {
        inputLines.push(`${key} = ${val}`);
      }
    };

    if (settings.mouse_cursor_speed !== undefined) {
      updateInputKey("mouse_cursor_speed", parseFloat(settings.mouse_cursor_speed).toFixed(6));
    }
    if (settings.touchpad_cursor_speed !== undefined) {
      updateInputKey("touchpad_cursor_speed", parseFloat(settings.touchpad_cursor_speed).toFixed(6));
    }
    if (settings.touchpad_tap_to_click !== undefined) {
      updateInputKey("tap_to_click", settings.touchpad_tap_to_click ? "true" : "false");
    }
    if (settings.touchpad_natural_scroll !== undefined) {
      updateInputKey("natural_scroll", settings.touchpad_natural_scroll ? "true" : "false");
    }
    if (settings.left_handed_mode !== undefined) {
      updateInputKey("left_handed_mode", settings.left_handed_mode ? "true" : "false");
    }
    if (settings.touchpad_gestures !== undefined) {
      const on = Boolean(settings.touchpad_gestures);
      setPlugin(sections["core"] || [], GESTURE_PLUGIN, on);
      if (sections["command"]) setOverviewSwipes(sections["command"], on);
      if (on) {
        const vswipe = sections[GESTURE_PLUGIN] || (sections[GESTURE_PLUGIN] = []);
        for (const [key, val] of Object.entries(VSWIPE_SECTION)) {
          const i = vswipe.findIndex((l) => l.trim().startsWith(`${key} =`) || l.trim().startsWith(`${key}=`));
          if (i < 0) vswipe.push(`${key} = ${val}`);
        }
      }
    }

    // Reconstruct content
    let newContent = "";
    for (const [sectionName, sectionLines] of Object.entries(sections)) {
      // Each section ends with exactly one blank line: before, every save added another.
      const body = [...sectionLines];
      while (body.length && !body[body.length - 1].trim()) body.pop();
      newContent += `[${sectionName}]\n` + body.join("\n") + "\n\n";
    }

    await writeFile(wayfireConfigPath, newContent.trim() + "\n", "utf8");
    this.service.log.info("InputDevices Helper: Persisted input settings to wayfire.ini");
  }

  async getInputDevicesState(user) {
    const targetUser = user || this.service.identity.requireCurrentUser();
    const wayfireConfigPath = this.service.getCurrentUserPath(targetUser, ".config", "wayfire.ini");
    const defaults = {
      mouse_cursor_speed: 0.0,
      touchpad_cursor_speed: 0.0,
      touchpad_tap_to_click: true,
      touchpad_natural_scroll: true,
      left_handed_mode: false,
      touchpad_gestures: false
    };

    if (!(await fileExistsSafe(wayfireConfigPath))) return defaults;

    try {
      const content = await readFile(wayfireConfigPath, "utf8");
      const lines = content.split("\n");
      let inInputSection = false;
      const state = { ...defaults };
      // Gestures are on when the swipe plugin is loaded (the file is the truth, whoever wrote it).
      const core = [];
      let inCore = false;
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith("[") && t.endsWith("]")) { inCore = t === "[core]"; continue; }
        if (inCore) core.push(line);
      }
      state.touchpad_gestures = readPlugins(core).names.includes(GESTURE_PLUGIN);

      for (let line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          inInputSection = trimmed === "[input]";
          continue;
        }

        if (inInputSection && trimmed.includes("=")) {
          const [key, val] = trimmed.split("=").map(s => s.trim());
          if (key === "mouse_cursor_speed") state.mouse_cursor_speed = parseFloat(val) || 0.0;
          else if (key === "touchpad_cursor_speed") state.touchpad_cursor_speed = parseFloat(val) || 0.0;
          else if (key === "tap_to_click") state.touchpad_tap_to_click = val === "true";
          else if (key === "natural_scroll") state.touchpad_natural_scroll = val === "true";
          else if (key === "left_handed_mode") state.left_handed_mode = val === "true";
        }
      }

      return state;
    } catch (err) {
      this.service.log.error(`InputDevices Helper: Failed to read wayfire.ini: ${err.message}`);
      return defaults;
    }
  }
}
