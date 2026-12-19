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
import { windowAnimations, switcherOptions } from "../../../client/core/ThemeUx.js";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { activePreset } from "./PanelLayout.js";
import { getEffectivePanelSettings } from "../../../client/core/Presets.js";

/**
 * Where minimized windows go: the edge of the panel that holds the dock (the taskbar), else the
 * first panel, as the style shows it now. Read from the raw settings, a theme-following layout
 * (a bottom taskbar) slid windows to the top.
 */
export function minimizeEdge(panelSettings = {}, themePreset = null) {
  const effective = getEffectivePanelSettings(structuredClone(panelSettings || {}), activePreset(panelSettings, themePreset));
  const panels = effective.panels || [];
  const holds = (p, id) => Object.values(p.layout || {}).some((items) => items?.includes(id));
  const panel = panels.find((p) => holds(p, "dock")) || panels[0];
  return panel?.position || effective.position || "top";
}

/**
 * Set some keys of one wayfire.ini section, keeping every other line as it is. Keys the section
 * lacks are added at its end; a missing section is added at the end of the file.
 */
export function setIniKeys(content, section, values) {
  const lines = content.split("\n");
  const header = `[${section}]`;
  const start = lines.findIndex((l) => l.trim() === header);
  const line = (k) => `${k} = ${values[k]}`;
  if (start < 0) return `${content.replace(/\n*$/u, "")}\n\n${header}\n${Object.keys(values).map(line).join("\n")}\n`;
  let end = lines.findIndex((l, i) => i > start && /^\s*\[.+\]\s*$/u.test(l));
  if (end < 0) end = lines.length;
  const left = new Set(Object.keys(values));
  for (let i = start + 1; i < end; i++) {
    const key = lines[i].match(/^\s*([\w-]+)\s*=/u)?.[1];
    if (key && left.has(key)) { lines[i] = line(key); left.delete(key); }
  }
  // New keys go after the section's last non-blank line.
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  lines.splice(at, 0, ...[...left].map(line));
  return lines.join("\n");
}

export default class CompositorAnimations extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    // "appearance": the theme picks the window animations, and reduced motion turns them off.
    this.boundSettingsNames = ["animations", "panel", "appearance"];
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  async onSettingsChanged(settings, info) {
    const wayfireConfigPath = this.service.getCurrentUserPath(".config", "wayfire.ini");
    if (!(await fileExistsSafe(wayfireConfigPath))) return;

    // Load both settings from the service
    let animationsSettings = {};
    let panelSettings = {};
    let appearance = {};
    try {
      animationsSettings = await this.service.getSettings("animations") || {};
      panelSettings = await this.service.getSettings("panel") || {};
      appearance = await this.service.getSettings("appearance") || {};
    } catch (err) {
      this.log.warn("Failed to fetch settings:", err.message);
    }

    // The person's own choices win, then the theme's (its ux.motion.window), then the defaults.
    const chosen = windowAnimations(appearance.themeTokens || {}, animationsSettings, { reducedMotion: Boolean(appearance.reducedMotion) });
    const openAnim = chosen.open;
    const closeAnim = chosen.close;
    const minimizeAnim = chosen.minimize;
    const duration = Number.isFinite(chosen.duration) ? chosen.duration : 300;

    // If minimize animation is slide, align its direction with the panel position
    const panelPosition = minimizeEdge(panelSettings, await this.service._themePreset?.().catch?.(() => null));
    let slideDirection = "auto";
    if (panelPosition === "top") slideDirection = "top";
    else if (panelPosition === "bottom") slideDirection = "bottom";
    else if (panelPosition === "left") slideDirection = "left";
    else if (panelPosition === "right") slideDirection = "right";

    // Read current wayfire.ini
    let content = await readFile(wayfireConfigPath, "utf8");
    const lines = content.split("\n");
    const newLines = [];
    let inAnimateSection = false;
    let hasAnimateSection = content.includes("[animate]");

    // Track which keys we have written in the [animate] section
    let writtenKeys = new Set();

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "[animate]") {
        inAnimateSection = true;
        newLines.push(line);
        continue;
      } else if (inAnimateSection && trimmed.startsWith("[") && trimmed.endsWith("]")) {
        // We are leaving the [animate] section. If we missed any keys, append them before leaving.
        if (!writtenKeys.has("open_animation")) newLines.push(`open_animation = ${openAnim}`);
        if (!writtenKeys.has("close_animation")) newLines.push(`close_animation = ${closeAnim}`);
        if (!writtenKeys.has("minimize_animation")) newLines.push(`minimize_animation = ${minimizeAnim}`);
        if (!writtenKeys.has("duration")) newLines.push(`duration = ${duration}`);
        if (minimizeAnim === "slide" && !writtenKeys.has("minimize_slide_direction")) {
          newLines.push(`minimize_slide_direction = ${slideDirection}`);
        }
        inAnimateSection = false;
      }

      if (inAnimateSection) {
        if (trimmed.startsWith("open_animation")) {
          newLines.push(`open_animation = ${openAnim}`);
          writtenKeys.add("open_animation");
          continue;
        } else if (trimmed.startsWith("close_animation")) {
          newLines.push(`close_animation = ${closeAnim}`);
          writtenKeys.add("close_animation");
          continue;
        } else if (trimmed.startsWith("minimize_animation")) {
          newLines.push(`minimize_animation = ${minimizeAnim}`);
          writtenKeys.add("minimize_animation");
          continue;
        } else if (trimmed.startsWith("duration")) {
          newLines.push(`duration = ${duration}`);
          writtenKeys.add("duration");
          continue;
        } else if (trimmed.startsWith("minimize_slide_direction")) {
          newLines.push(`minimize_slide_direction = ${slideDirection}`);
          writtenKeys.add("minimize_slide_direction");
          continue;
        }
      }
      newLines.push(line);
    }

    // If [animate] section was at the end of the file and never closed
    if (inAnimateSection) {
      if (!writtenKeys.has("open_animation")) newLines.push(`open_animation = ${openAnim}`);
      if (!writtenKeys.has("close_animation")) newLines.push(`close_animation = ${closeAnim}`);
      if (!writtenKeys.has("minimize_animation")) newLines.push(`minimize_animation = ${minimizeAnim}`);
      if (!writtenKeys.has("duration")) newLines.push(`duration = ${duration}`);
      if (minimizeAnim === "slide" && !writtenKeys.has("minimize_slide_direction")) {
        newLines.push(`minimize_slide_direction = ${slideDirection}`);
      }
    }

    if (!hasAnimateSection) {
      newLines.push("");
      newLines.push("[animate]");
      newLines.push(`open_animation = ${openAnim}`);
      newLines.push(`close_animation = ${closeAnim}`);
      newLines.push(`minimize_animation = ${minimizeAnim}`);
      newLines.push(`duration = ${duration}`);
      if (minimizeAnim === "slide") {
        newLines.push(`minimize_slide_direction = ${slideDirection}`);
      }
    }

    // The theme's Alt+Tab switcher look.
    const next = setIniKeys(newLines.join("\n"), "switcher", switcherOptions(appearance.themeTokens || {}));
    // Wayfire reloads wayfire.ini on every change; an appearance save that changes nothing here
    // (an accent colour, say) must not touch it.
    if (next === content) return;
    await writeFile(wayfireConfigPath, next, "utf8");
    this.log.info(`Successfully updated wayfire.ini animations. Open: ${openAnim}, Close: ${closeAnim}, Minimize: ${minimizeAnim}, Slide: ${slideDirection}`);
  }
}
