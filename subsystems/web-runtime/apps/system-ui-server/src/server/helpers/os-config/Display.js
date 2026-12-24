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
import { writeJsonAtomic, childEnvironment } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { applicable, isMirrored, layoutFor, matchesLive, monitorsFromDisplays, realDisplays, setKey, withLayout } from "../../desktop/DisplayLayouts.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { sessionCommand } from "../session-command.js";

const execFileAsync = promisify(execFile);
const SCALE_HELPER = "/usr/lib/appmage/appmage_sign_in_scale.py";

export default class Display {
  constructor(service) {
    this.service = service;
    this.boundSettingsName = "display";
    this.exec = execFileAsync; // Tests replace this.
  }

  async onInitialize(service) {
    // Not awaited: the session never waits for a recommendation.
    this.applyRecommendedScales().catch((error) => this.service.log.warn("Display Helper: recommended scale not applied", { error: error?.message }));
  }

  /**
   * A screen with no [output:<name>] section in the person's wayfire.ini gets its recommended scale once
   * ("so people get to see a proper screen instead of a tiny one"). The rule is the
   * sign-in screen's (appmage_sign_in_scale.py --recommend): from the screen's EDID size, 1.0 when unsure.
   * After that the section is the person's: Settings › Display changes it, this never touches it again.
   */
  async applyRecommendedScales({ waitMs = 30_000, pollMs = 500 } = {}) {
    // At startup there is no request, so no "current user": the session server runs as its account. And
    // the live session writes wayfire.ini a moment after this server starts, so wait for it, with a deadline
    // (0.3.0 test laptop live, 2026-12-19: "Authenticated OS user context is required", the server up at :35 and
    // wayfire.ini at :36.9, so live stayed at 100% while the screen wanted 125%).
    const user = this.service.identity.getDaemonUser();
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    const deadline = Date.now() + waitMs;
    while (!(await fileExistsSafe(wayfireConfigPath))) {
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    const { stdout } = await (this.execFile || execFileAsync)("python3", ["-I", SCALE_HELPER, "--recommend"], { timeout: 5000 });
    const content = await readFile(wayfireConfigPath, "utf8");
    const next = withRecommendedScales(content, JSON.parse(String(stdout || "{}")));
    if (next === content) return;
    await writeFile(wayfireConfigPath, next, "utf8");
    this.service.log.info("Display Helper: recommended scale written for new screens");
  }

  async onSettingsChanged(settings, context) {
    const user = context?.user || this.service.identity.requireCurrentUser();
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (!settings || !(await fileExistsSafe(wayfireConfigPath))) return;

    // A saved list can name monitors that are not here now (another desk): wlr-randr refuses the whole
    // command for one unknown name, so only connected ones are applied.
    const displays = this.service.getDisplays ? realDisplays(await this.service.getDisplays()) : [];
    const monitors = applicable(settings.monitors, displays);
    const mirrored = monitors.filter(isMirrored);
    // A save that leaves every monitor off is not sleep: the next display event lights one (_displaysChanged).
    const staysOn = (d) => (monitors.find((m) => m.name === d.name) || d).enabled !== false;
    if (displays.length && !displays.some(staysOn)) this.wasLit = false;

    // 1. Build and run wlr-randr command
    // Never skipped around a mirror: a mirrored monitor's own values are not what it shows.
    const hadMirror = await this.hasMirror(user);
    if (monitors.length && (!displays.length || mirrored.length || hadMirror || !matchesLive(monitors, displays))) {
      const args = [];
      for (const mon of monitors) {
        if (isMirrored(mon)) continue; // only wayfire.ini can say it (below)
        args.push("--output", String(mon.name));
        if (mon.enabled !== false) {
          const modeParts = mon.mode ? mon.mode.split("@") : [];
          const resolution = modeParts[0] || "1280x720";
          const rate = modeParts[1] ? parseFloat(modeParts[1]) : null;
          args.push("--mode", rate ? `${resolution}@${rate}Hz` : resolution);
          args.push("--pos", String(mon.position || "0,0"));
          args.push("--scale", String(parseFloat(mon.scale) || 1.0));
          args.push("--transform", String(mon.transform || "normal"));
        } else {
          args.push("--off");
        }
      }

      if (args.length > 0) {
        const command = sessionCommand(this.service.identity.requireCurrentUser(), ["wlr-randr", ...args]);
        this.service.log.info(`Display Helper: applying wlr-randr ${args.join(" ")}`);
        // This used to be a fire-and-forget exec(): on a mode wlr-randr
        // rejects (confirmed live 2026-08-19 on real amdgpu hardware --
        // QEMU's virtio-gpu-gl is far more permissive about arbitrary
        // custom modes and accepts things real hardware won't), the
        // failure was only logged server-side while the RPC caller and the
        // settings UI both saw success, AND the code below unconditionally
        // persisted the never-actually-applied mode into wayfire.ini
        // regardless. That meant a failed switch attempt could silently
        // corrupt wayfire.ini with a mode the real output doesn't support,
        // which wayfire then can't satisfy on the next boot either.
        // Awaiting and throwing here makes failures visible (surfaced as a
        // real RPC error instead of swallowed) and stops the persist step
        // below from running when the mode was never actually applied.
        try {
          await this.exec(...command, { env: childEnvironment() });
          this.service.log.info("Display Helper: Dynamic configuration applied successfully.");
        } catch (error) {
          this.service.log.error(`Display Helper wlr-randr failed: ${error.stderr || error.message}`);
          throw new Error(`Failed to apply display mode: ${error.stderr?.trim() || error.message}`);
        }
      }
    }

    // 2. Persist to wayfire.ini: only the outputs this save names (withOutputSections).
    const content = await readFile(wayfireConfigPath, "utf8");
    const newContent = withOutputSections(content, monitors);
    // wlr-randr sets every monitor, so a mirrored one is itself again after it. Writing the file, changed or
    // not, makes the compositor read `mode = mirror` again.
    if (newContent !== content || mirrored.length) {
      await writeFile(wayfireConfigPath, newContent, "utf8");
      this.service.log.info("Display Helper: Persisted displays to wayfire.ini");
    }
    if (monitors.length && displays.length) await this.rememberLayout(user, displays, { monitors, mainMonitor: settings.mainMonitor });
  }

  /** Whether the compositor's settings mirror a monitor. */
  async hasMirror(user) {
    const text = await readFile(this.service.getCurrentUserPath(user, ".config", "wayfire.ini"), "utf8").catch(() => "");
    return /^\s*mode\s*=\s*mirror\b/mu.test(text);
  }

  layoutsFile(user) {
    return path.join(this.service.getCurrentUserConfigDir(user), "display-layouts.json");
  }

  async readLayouts(user) {
    try {
      return JSON.parse(await readFile(this.layoutsFile(user), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") this.service.log.warn("Display Helper: remembered arrangements not readable", { error: error.message });
      return null;
    }
  }

  /** Keeps this arrangement for these monitors, so it comes back when they are connected again. */
  async rememberLayout(user, displays, layout) {
    try {
      const next = withLayout(await this.readLayouts(user), displays, layout, Date.now());
      await writeJsonAtomic(this.layoutsFile(user), next);
      this.service.chownToUser?.(this.layoutsFile(user), user);
    } catch (error) {
      this.service.log.warn("Display Helper: arrangement not remembered", { error: error.message });
    }
  }

  /**
   * The desktop page says the monitors changed (one plugged in or removed, or a size). A new set of monitors
   * gets the arrangement it had last time; a set never seen stays as the compositor placed it. One call at a time.
   */
  displaysChanged(user) {
    const run = (this._changing || Promise.resolve()).then(() => this._displaysChanged(user));
    this._changing = run.catch(() => {});
    return run;
  }

  async _displaysChanged(user) {
    const displays = realDisplays(await this.service.getDisplays());
    if (!displays.length) return { changed: false };
    const key = setKey(displays);
    const first = this.lastSet === undefined;
    const changed = this.lastSet !== key;
    this.lastSet = key;
    // Monitors that were lit and are all off now are asleep: they read as off, at 0,0 and 100 %, so nothing is
    // applied or saved. A set that has not been lit yet (the only lit monitor was unplugged) is still lit below.
    const dark = displays.every((d) => d.enabled === false);
    this.wasLit = !dark || (!changed && this.wasLit);
    if (!changed && (!dark || this.wasLit)) return { changed: false };
    const layout = layoutFor(displays, await this.readLayouts(user), monitorsFromDisplays(displays));
    // At sign-in the compositor has read the mirrors from wayfire.ini itself.
    const apply = !matchesLive(layout.monitors, displays) || (!first && layout.monitors.some(isMirrored));
    // A mirror written into wayfire.ini by hand reads like a monitor on top of another: the file has the say.
    if (first && !layout.remembered && await this.hasMirror(user)) return { changed: true, remembered: false };
    const settings = await this.service.getSettings("display", user) || {};
    const mainMonitor = layout.mainMonitor ?? settings.mainMonitor;
    // Saved also when nothing moves: the settings then name these monitors, not the last desk's.
    if (apply || changed && !first) {
      await this.service.saveSettings("display", { ...settings, monitors: layout.monitors, ...(mainMonitor === undefined ? {} : { mainMonitor }) }, user);
      this.service.log.info("Display Helper: monitors changed", { monitors: displays.map((d) => d.name).join(" "), remembered: layout.remembered });
    } else if (!layout.remembered && displays.every((d) => d.enabled !== false)) {
      // Kept from the first look on, not only after a change in Settings: a monitor that drops out while it wakes
      // makes the compositor move the others, and the arrangement would be lost.
      await this.rememberLayout(user, displays, { monitors: layout.monitors, mainMonitor });
    }
    return { changed: true, remembered: layout.remembered };
  }
}

/**
 * wayfire.ini with one [output:<name>] section per monitor in a display save, every other line kept as it is.
 *
 * Only the outputs a save names are replaced. A save without monitors (another setting changed, or a Settings
 * page that never loaded the displays) leaves the layout alone: it used to delete every output section, and
 * Wayfire, which reloads the file, dropped the live scale back to its default (2026-12-17 on a test VM: 125% to
 * 100%). A switched-off monitor is written as `mode = off`, so it stays off after a restart instead of coming back.
 * @param {string} content the current wayfire.ini
 * @param {Array<{name:string, enabled?:boolean, mode?:string, position?:string, transform?:string, scale?:number}>} monitors
 * @returns {string} the new content (the same string when nothing changes)
 */
export function withOutputSections(content, monitors) {
  const list = (Array.isArray(monitors) ? monitors : []).filter(mon => typeof mon?.name === "string" && /^[^\s\[\]]+$/u.test(mon.name));
  if (!list.length) return content;
  const names = new Set(list.map(mon => `output:${mon.name}`));
  const kept = [];
  let skipping = false;
  for (const line of String(content || "").split("\n")) {
    const head = line.trim().match(/^\[(.+)\]$/u);
    if (head) skipping = names.has(head[1].trim());
    if (!skipping) kept.push(line);
  }
  const sections = list.map(mon => {
    const scale = Number.parseFloat(mon.scale);
    const lines = mon.enabled === false
      ? ["mode = off"]
      : isMirrored(mon) ? [`mode = mirror ${mon.mirror}`]
      : [`mode = ${mon.mode || "auto"}`, `position = ${mon.position || "0,0"}`, `transform = ${mon.transform || "normal"}`,
          `scale = ${(scale > 0 ? scale : 1).toFixed(6)}`];
    return [`[output:${mon.name}]`, ...lines].join("\n");
  });
  return `${kept.join("\n").replace(/\n+$/u, "")}\n\n${sections.join("\n\n")}\n`;
}

/**
 * wayfire.ini with a `scale` section for each recommended screen that has no [output:<name>] section yet.
 * Only `scale` is written: no `mode` (`mode = auto` made the compositor spin). 100 % adds nothing.
 * @param {string} content the current wayfire.ini
 * @param {Record<string, number>} recommended {connector: scale} from the helper
 * @returns {string} the new content (the same string when nothing changes)
 */
export function withRecommendedScales(content, recommended) {
  const text = String(content || "");
  const present = new Set([...text.matchAll(/^\s*\[output:([^\]]+)\]\s*$/gmu)].map((m) => m[1].trim()));
  const added = Object.entries(recommended && typeof recommended === "object" ? recommended : {})
    .filter(([name, scale]) => /^[A-Za-z0-9-]{1,32}$/u.test(name) && !present.has(name)
      && [1.25, 1.5, 1.75, 2].includes(Number(scale)))
    .map(([name, scale]) => `[output:${name}]\nscale = ${Number(scale).toFixed(6)}`);
  return added.length ? `${text.replace(/\n+$/u, "")}\n\n${added.join("\n\n")}\n` : text;
}
