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
import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";

export default class Workspaces extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "workspaces";
  }

  async onInitialize(service) {
    // Initial setup if needed
  }

  async onSettingsChanged(settings) {
    const wayfireConfigPath = this.service.getCurrentUserPath(".config", "wayfire.ini");
    if (!settings || !(await fileExistsSafe(wayfireConfigPath))) return;

    // Read current wayfire.ini
    let content = await readFile(wayfireConfigPath, "utf8");
    const lines = content.split("\n");
    const newLines = [];
    let inCoreSection = false;

    // Default values if unspecified
    const columns = settings.mode === "dynamic" ? 2 : (Number(settings.columns) || 2);
    const rows = settings.mode === "dynamic" ? 1 : (Number(settings.rows) || 1);

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "[core]") {
        inCoreSection = true;
        newLines.push(line);
        continue;
      } else if (inCoreSection && trimmed.startsWith("[") && trimmed.endsWith("]")) {
        inCoreSection = false;
      }

      if (inCoreSection) {
        if (trimmed.startsWith("vwidth")) {
          newLines.push(`vwidth = ${columns}`);
          continue;
        } else if (trimmed.startsWith("vheight")) {
          newLines.push(`vheight = ${rows}`);
          continue;
        }
      }
      newLines.push(line);
    }

    await writeFile(wayfireConfigPath, newLines.join("\n"), "utf8");
    this.log.info(`Successfully rewrote wayfire.ini. Columns: ${columns}, Rows: ${rows}`);
  }
}
