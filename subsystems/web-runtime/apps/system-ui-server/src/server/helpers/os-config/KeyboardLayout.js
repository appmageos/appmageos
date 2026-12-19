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
import { exec } from "child_process";

export default class KeyboardLayout {
  constructor(service) {
    this.service = service;
    this.boundSettingsName = "keyboard-layout";
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  async onSettingsChanged(settings, context) {
    if (!settings || !settings.layout) return;
    const layout = settings.layout.toLowerCase().replace(/[^a-z0-9_-]/g, "");

    // The keyboard is the person's own: only their compositor config changes.
    // The system keymap (localectl) is the greeter's and new users' default; the installer sets it
    // at install time and nothing changes it at runtime.
    const user = context?.user || this.service.identity.requireCurrentUser();
    // Persist to wayfire.ini [input] section for instant compositor reloading
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (await fileExistsSafe(wayfireConfigPath)) {
      let content = await readFile(wayfireConfigPath, "utf8");
      const lines = content.split("\n");
      const newLines = [];
      let inInputSection = false;
      let hasXkbLayout = false;

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === "[input]") {
          inInputSection = true;
          newLines.push(line);
          continue;
        } else if (inInputSection && trimmed.startsWith("[") && trimmed.endsWith("]")) {
          inInputSection = false;
          if (!hasXkbLayout) {
            // Append xkb_layout before the next section
            newLines.splice(newLines.length - 1, 0, `xkb_layout = ${layout}`);
          }
        }

        if (inInputSection && trimmed.startsWith("xkb_layout")) {
          newLines.push(`xkb_layout = ${layout}`);
          hasXkbLayout = true;
          continue;
        }
        newLines.push(line);
      }

      // If at end of file and still in input section
      if (inInputSection && !hasXkbLayout) {
        newLines.push(`xkb_layout = ${layout}`);
      }

      await writeFile(wayfireConfigPath, newLines.join("\n"), "utf8");
      this.service.log.info(`KeyboardLayout Helper: Persisted xkb_layout = ${layout} to wayfire.ini`);
    }
  }

  /** The person's own layout (their "keyboard-layout" settings), else the system default. */
  async getKeyboardState() {
    const own = await Promise.resolve(this.service.getSettings?.("keyboard-layout")).catch(() => null);
    const layout = typeof own?.layout === "string" && own.layout ? own.layout : null;
    return layout ? this.layoutState(layout) : this.systemKeyboardState();
  }

  systemKeyboardState() {
    return new Promise((resolve) => {
      exec("localectl status", (err, stdout) => {
        let currentLayout = "us";
        if (!err && stdout) {
          const match = stdout.match(/X11 Layout:\s+(\S+)/);
          if (match) {
            currentLayout = match[1];
          }
        }
        resolve(this.layoutState(currentLayout));
      });
    });
  }

  /** The layout and a curated list of popular layouts. */
  layoutState(currentLayout) {
    const layoutsList = [
      { code: "us", name: "English (US)" },
      { code: "gb", name: "English (UK)" },
      { code: "fr", name: "French" },
      { code: "de", name: "German" },
      { code: "in", name: "Indian (English)" },
      { code: "jp", name: "Japanese" },
      { code: "es", name: "Spanish" },
      { code: "it", name: "Italian" }
    ];
    return { layout: currentLayout, layoutsList };
  }
}
