import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { applyToWayfireIni } from "../../desktop/WayfireIni.js";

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
    if (!settings) return;
    await this.service.applyWorkspaceMode?.();
    // Default values if unspecified
    const columns = settings.mode === "dynamic" ? 2 : (Number(settings.columns) || 2);
    const rows = settings.mode === "dynamic" ? 1 : (Number(settings.rows) || 1);
    if (await applyToWayfireIni(this.service, null, (content) => withWorkspaceGrid(content, columns, rows))) {
      this.log.info(`Workspaces written to wayfire.ini. Columns: ${columns}, Rows: ${rows}`);
    }
  }
}

/** wayfire.ini text with COLUMNS x ROWS workspaces in [core]. */
function withWorkspaceGrid(content, columns, rows) {
  const lines = content.split("\n");
  const newLines = [];
  let inCoreSection = false;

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

  return newLines.join("\n");
}
