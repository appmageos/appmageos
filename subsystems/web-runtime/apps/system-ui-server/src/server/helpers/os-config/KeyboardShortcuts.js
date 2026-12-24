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
import { bindingTakesTextKey } from "../../../client/core/TextFieldKeys.js";
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

const SHORTCUT = (action) => `curl -s --unix-socket /run/appmage/sessions/$(id -u)/runtime.sock -X POST http://localhost/api/shortcut -d action=${action}`;

/**
 * Capture shortcuts added after a person's wayfire.ini was created from the skeleton: Print opens the
 * screenshot toolbar, Shift+Print and Alt+Print capture the screen or the active window at once, Super+Shift+R starts
 * or stops a screen recording. Option names avoid the "binding_screenshot" prefix the settings writer rewrites.
 */
export const CAPTURE_BINDINGS = [
  ["print_screen", "KEY_SYSRQ", "screenshot"],
  ["capture_screen", "<shift> KEY_SYSRQ", "capture_screen"],
  ["capture_window", "<alt> KEY_SYSRQ", "capture_window"],
  ["screen_record", "<super> <shift> KEY_R", "screen_record"],
  // The shortcut sheet: a person's file from before it had no Super+/.
  ["shortcuts", "<super> KEY_SLASH", "shortcuts"],
  // The screen reader on/off (the GNOME key; Super+S alone opens Quick Settings).
  ["screen_reader", "<super> <alt> KEY_S", "screen_reader"],
  // Talk to the Assistant: its voice overlay opens, or closes when pressed again.
  ["voice", "<super> <shift> KEY_A", "voice"]
];

/** Adds any missing capture binding to the [command] section; a binding the person already has is left alone. */
export function ensureCaptureBindings(content) {
  const lines = String(content).split("\n");
  const start = lines.findIndex(line => line.trim() === "[command]");
  if (start < 0) return content;
  let end = lines.findIndex((line, i) => i > start && /^\s*\[.+\]\s*$/.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end).map(line => line.trim());
  const used = new Set(section.filter(line => line.startsWith("binding_")).map(line => line.split("=").slice(1).join("=").trim()));
  const add = [];
  for (const [name, keys, action] of CAPTURE_BINDINGS) {
    if (section.some(line => line.startsWith(`binding_${name} `) || line.startsWith(`binding_${name}=`))) continue;
    if (used.has(keys)) continue; // the person put something else on these keys
    add.push(`binding_${name} = ${keys}`, `command_${name} = ${SHORTCUT(action)}`, `release_binding_${name} = none`, `repeatable_binding_${name} = none`, "");
  }
  if (!add.length) return content;
  lines.splice(start + 1, 0, ...add);
  return lines.join("\n");
}

/** The shortcuts of the settings that may be bound: one on a text editing key is dropped (the default stays). */
export function withoutTextKeys(settings) {
  return Object.fromEntries(Object.entries(settings || {}).filter(([, value]) => typeof value !== "string" || !bindingTakesTextKey(value)));
}

export default class KeyboardShortcuts extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "keyboard";
  }

  async onInitialize(service) {
    try {
      const file = this.service.getCurrentUserPath(".config", "wayfire.ini");
      if (!(await fileExistsSafe(file))) return;
      const content = await readFile(file, "utf8");
      const next = ensureCaptureBindings(content);
      if (next !== content) {
        await writeFile(file, next, "utf8");
        this.log.info("Added the capture shortcuts to wayfire.ini");
      }
    } catch (error) {
      this.log.warn("Capture shortcuts not added", { error: error?.message });
    }
  }

  async onSettingsChanged(settings) {
    const wayfireConfigPath = this.service.getCurrentUserPath(".config", "wayfire.ini");
    if (!settings || !(await fileExistsSafe(wayfireConfigPath))) return;
    settings = withoutTextKeys(settings);

    // Read current wayfire.ini
    let content = await readFile(wayfireConfigPath, "utf8");
    const lines = content.split("\n");
    const newLines = [];
    let inCommandSection = false;

    // We will parse wayfire.ini and dynamically replace the hotkeys inside [command]
    // according to the new settings map!
    // E.g. settings = { "terminal": "<super> KEY_ENTER", "launcher": "<super> KEY_R" }
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "[command]") {
        inCommandSection = true;
        newLines.push(line);
        continue;
      } else if (inCommandSection && trimmed.startsWith("[") && trimmed.endsWith("]")) {
        inCommandSection = false;
      }

      if (inCommandSection) {
        if (trimmed.startsWith("binding_terminal")) {
          newLines.push(`binding_terminal = ${settings.terminal || "<super> KEY_ENTER"}`);
          continue;
        } else if (trimmed.startsWith("binding_dialer")) {
          newLines.push(`binding_dialer = ${settings.dialer || "<super> KEY_P"}`);
          continue;
        } else if (trimmed.startsWith("binding_files")) {
          newLines.push(`binding_files = ${settings.files || "<super> KEY_E"}`);
          continue;
        } else if (trimmed.startsWith("binding_launcher")) {
          newLines.push(`binding_launcher = ${settings.launcher || "<super> KEY_R"}`);
          continue;
        } else if (trimmed.startsWith("binding_quick_settings")) {
          newLines.push(`binding_quick_settings = ${settings.quick_settings || "<super> KEY_S"}`);
          continue;
        } else if (trimmed.startsWith("binding_notifications")) {
          newLines.push(`binding_notifications = ${settings.notifications || "<super> KEY_N"}`);
          continue;
        } else if (trimmed.startsWith("binding_tasks")) {
          newLines.push(`binding_tasks = ${settings.tasks || "<super> <shift> KEY_P"}`);
          continue;
        } else if (trimmed.startsWith("binding_lock")) {
          newLines.push(`binding_lock = ${settings.lock || "<super> KEY_L"}`);
          continue;
        } else if (trimmed.startsWith("binding_logout")) {
          newLines.push(`binding_logout = ${settings.logout || "<super> <shift> KEY_L"}`);
          continue;
        } else if (trimmed.startsWith("binding_screenshot")) {
          newLines.push(`binding_screenshot = ${settings.screenshot || "KEY_SYSRQ"}`);
          continue;
        } else if (trimmed.startsWith("binding_reboot")) {
          newLines.push(`binding_reboot = ${settings.reboot || "<super> <ctrl> KEY_R"}`);
          continue;
        } else if (trimmed.startsWith("binding_shutdown")) {
          newLines.push(`binding_shutdown = ${settings.shutdown || "<super> <ctrl> KEY_Q"}`);
          continue;
        } else if (trimmed.startsWith("binding_show_desktop")) {
          newLines.push(`binding_show_desktop = ${settings.show_desktop || "<super> KEY_D"}`);
          continue;
        } else if (trimmed.startsWith("binding_workspace_left")) {
          newLines.push(`binding_workspace_left = ${settings.workspace_left || "<ctrl> <alt> KEY_LEFT"}`);
          continue;
        } else if (trimmed.startsWith("binding_workspace_right")) {
          newLines.push(`binding_workspace_right = ${settings.workspace_right || "<ctrl> <alt> KEY_RIGHT"}`);
          continue;
        } else if (trimmed.startsWith("binding_workspace_overview")) {
          // Keep the touchpad gesture alternatives (Settings > Mouse & Touchpad owns them).
          const gestures = trimmed.split("=").slice(1).join("=").split("|").map((p) => p.trim()).filter((p) => /^swipe\b/u.test(p));
          const keys = String(settings.workspace_overview || "<super> KEY_W").split("|").map((p) => p.trim()).filter((p) => p && !/^swipe\b/u.test(p));
          newLines.push(`binding_workspace_overview = ${[...keys, ...gestures].join(" | ")}`);
          continue;
        }
      }
      newLines.push(line);
    }

    await writeFile(wayfireConfigPath, newLines.join("\n"), "utf8");
    this.log.info("Successfully rewrote wayfire.ini hotkeys.");
  }
}
