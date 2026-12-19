import { access, readFile, writeFile } from "node:fs/promises";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { setIniKeys } from "./CompositorAnimations.js";

/**
 * Snapping windows to the screen edges and corners (Settings: desktop-behavior
 * snapToEdges). Wayfire's move plugin shows the preview while dragging and its grid plugin does
 * the snap, into the same halves and quarters as WindowSlots. Grid snapping (snapToGrid) is done
 * by the session server (desktop/WindowMemory.js) and needs nothing here.
 *
 * Wayfire reloads wayfire.ini when it changes and loads a newly listed plugin then, so this
 * takes effect at once. The file is written only when something changes.
 */
export function withPlugin(content, plugin) {
  const lines = content.split("\n");
  const start = lines.findIndex((l) => /^\s*plugins\s*=/u.test(l));
  if (start < 0) return content;
  let end = start;
  while (lines[end].trimEnd().endsWith("\\") && end + 1 < lines.length) end++;
  const names = lines.slice(start, end + 1).join(" ").replace(/^\s*plugins\s*=/u, "").replace(/\\/gu, " ").split(/\s+/u).filter(Boolean);
  if (names.includes(plugin)) return content;
  // Continuation lines: put it after the first plugin line, keeping the list's own style.
  if (end > start) {
    const indent = lines[start + 1].match(/^\s*/u)[0] || "  ";
    lines.splice(start + 1, 0, `${indent}${plugin} \\`);
    return lines.join("\n");
  }
  lines[start] = `${lines[start].trimEnd()} ${plugin}`;
  return lines.join("\n");
}

export function snappingIni(content, behavior = {}) {
  const on = behavior?.snapToEdges !== false;
  return setIniKeys(withPlugin(content, "grid"), "move", { enable_snap: on ? "true" : "false" });
}

export default class WindowSnapping extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "desktop-behavior";
  }

  async onInitialize(service) {
    // Existing users' wayfire.ini predates this: apply once when the session starts.
    try {
      // At start there is no request: the session's own user (this server runs as it).
      const user = service.identity.getDaemonUser();
      const behavior = (await service.getSettings("desktop-behavior", user).catch(() => null)) || {};
      await this.onSettingsChanged(behavior, { user });
    } catch (error) {
      this.log.warn(`Window snapping not applied at start: ${error.message}`);
    }
  }

  async onSettingsChanged(settings, { user = null } = {}) {
    const iniPath = user ? this.service.getCurrentUserPath(user, ".config", "wayfire.ini") : this.service.getCurrentUserPath(".config", "wayfire.ini");
    try { await access(iniPath); } catch { return; }
    const content = await readFile(iniPath, "utf8");
    const next = snappingIni(content, settings || {});
    if (next === content) return;
    await writeFile(iniPath, next, "utf8");
    this.log.info(`Window snapping to edges ${settings?.snapToEdges !== false ? "on" : "off"}`);
  }
}
