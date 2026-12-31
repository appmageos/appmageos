import { access, readFile } from "node:fs/promises";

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
import { applyToWayfireIni, changeWayfireIni } from "../../desktop/WayfireIni.js";
import { currentMonitors, displayMode, DISPLAY_MODES, followsWindow, isOwnScreen, isWindow, mainMonitorName, tidy, withDisplayMode, withLidClosed } from "../../../client/core/DisplayArrangement.js";
import { applicable, isMirrored, layoutFor, matchesLive, monitorsFromDisplays, realDisplays, setKey, withLayout } from "../../desktop/DisplayLayouts.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { sessionCommand } from "../session-command.js";
import { notInForce } from "../settings-apply.js";

const execFileAsync = promisify(execFile);
/** For the log and the Assistant; Settings has its own translated text for each code. */
const REFUSED = Object.freeze({
  TOO_MANY_DISPLAYS: "The graphics card cannot run one more display. Turn another one off first.",
  DISPLAY_MODE_REFUSED: "The graphics card cannot show this resolution and refresh rate with the displays that are on.",
});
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
    // Saved settings that can't be read say nothing about a chosen size: every size stays then. No file: nobody chose one.
    const saved = await this.service.getSettingsStrict("display", user).catch((error) => {
      this.service.log.warn("Display Helper: the saved display settings can't be read, sizes stay as they are:", error?.message);
      return null;
    });
    if (await changeWayfireIni(this.service, user, (content) => (saved ? withoutPastWindowSizes(withReadableModes(content), saved.monitors) : withReadableModes(content))))
      this.service.log.info("Display Helper: resolutions of an earlier version are repaired");
    const { stdout } = await (this.execFile || execFileAsync)("python3", ["-I", SCALE_HELPER, "--recommend"], { timeout: 5000 });
    const recommended = JSON.parse(String(stdout || "{}"));
    if (await changeWayfireIni(this.service, user, (content) => withRecommendedScales(content, recommended)))
      this.service.log.info("Display Helper: recommended scale written for new screens");
  }

  async onSettingsChanged(settings, context) {
    const user = context?.user || this.service.identity.requireCurrentUser();
    const wayfireConfigPath = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (!settings) return;
    if (!(await fileExistsSafe(wayfireConfigPath))) throw notInForce("DISPLAY_NOT_CHANGED", "There is no wayfire.ini");

    // 1. Show it, unless beforeSettingsSaved has just done that
    if (!this.shown || this.shown.of !== JSON.stringify(settings.monitors)) this.shown = await this.show(settings, user);
    const { displays, monitors, mirrored } = this.shown;

    // 2. Persist to wayfire.ini: only the outputs this save names (withOutputSections).
    // wlr-randr sets every monitor, so a mirrored one is itself again after it. Writing the file, changed or
    // not, makes the compositor read `mode = mirror` again.
    try {
      if (await applyToWayfireIni(this.service, user, (content) => withOutputSections(content, monitors), { always: mirrored.length > 0 }))
        this.service.log.info("Display Helper: Persisted displays to wayfire.ini");
    } catch (error) {
      // It would be gone at the next start: the screens go back to what they had, as the settings do.
      await this.settingsNotSaved().catch((failed) => this.service.log.warn("Display Helper: not kept, and still shown", { error: failed?.message }));
      throw error;
    }
    this.shown = null;
    if (monitors.length && displays.length) await this.rememberLayout(user, displays, { monitors, mainMonitor: settings.mainMonitor });
  }

  /** Whether the compositor's settings mirror a monitor. */
  async hasMirror(user) {
    const text = await readFile(this.service.getCurrentUserPath(user, ".config", "wayfire.ini"), "utf8").catch(() => "");
    return /^\s*mode\s*=\s*mirror\b/mu.test(text);
  }

  /** Shown before it is saved: what the graphics card refuses never reaches the settings, and the save fails with why. */
  async beforeSettingsSaved(settings, { user }) {
    const file = this.service.getCurrentUserPath(user, ".config", "wayfire.ini");
    if (settings && await fileExistsSafe(file)) this.shown = await this.show(settings, user);
  }

  /** The save failed after its arrangement was shown: the monitors go back to what they had. */
  async settingsNotSaved() {
    const { applied, displays } = this.shown || {};
    this.shown = null;
    if (applied && displays.length) await this.applyNow(monitorsFromDisplays(displays));
  }

  async show(settings, user) {
    // A saved list can name monitors that are not here now (another desk): wlr-randr refuses the whole
    // command for one unknown name, so only connected ones are applied.
    const displays = this.service.getDisplays ? realDisplays(await this.service.getDisplays()) : [];
    const monitors = applicable(settings.monitors, displays);
    const mirrored = monitors.filter(isMirrored);
    // A save that leaves every monitor off is not sleep: the next display event lights one (_displaysChanged).
    const staysOn = (d) => (monitors.find((m) => m.name === d.name) || d).enabled !== false;
    if (displays.length && !displays.some(staysOn)) this.wasLit = false;
    // Never skipped around a mirror: a mirrored monitor's own values are not what it shows.
    const hadMirror = await this.hasMirror(user);
    const shown = this.lidHides(displays) ? withLidClosed(monitors) : monitors;
    let applied = false;
    if (monitors.length && (!displays.length || mirrored.length || hadMirror || !matchesLive(shown, displays))) {
      const code = await this.refusal(shown, displays);
      if (code) throw Object.assign(new Error(REFUSED[code]), { code });
      await this.applyNow(shown);
      applied = true;
    }
    return { of: JSON.stringify(settings.monitors), displays, monitors, mirrored, applied };
  }

  /**
   * Why the graphics driver would not show this, or null. Asked first, because the compositor applies an arrangement
   * without checking and says it worked. There is no limit of our own: the driver's answer decides.
   */
  async refusal(monitors, displays) {
    if (!monitors.some((m) => m.enabled !== false)) return null;
    const ask = async (modeOf) => {
      try {
        const compositor = await this.service.appServer?.getService?.("AppMageCompositorService");
        const answer = await compositor?.call("appmage/test-arrangement", { outputs: monitors.map((m) => {
          const [, width, height, rate] = /^(\d+)x(\d+)(?:@([\d.]+))?/u.exec(modeOf(m) || "") || [];
          return { name: m.name, enabled: m.enabled !== false, ...(width ? { width: Number(width), height: Number(height), refresh: Math.round(Number(rate || 0) * 1000) } : {}) };
        }) });
        return answer?.ok !== false;
      } catch (error) {
        this.service.log.warn("Display Helper: the graphics driver was not asked", { error: error?.message });
        return true;
      }
    };
    if (await ask((m) => m.mode)) return null;
    // The same monitors, each at its smallest: is it the number of them, or what they should show?
    const area = (mode) => mode.split("x").reduce((a, b) => a * Number(b), 1);
    const smallest = (m) => (displays.find((d) => d.name === m.name)?.modes || []).map((o) => o.mode).sort((a, b) => area(a) - area(b))[0] || m.mode;
    return monitors.filter((m) => m.enabled !== false).length > 1 && !(await ask(smallest)) ? "TOO_MANY_DISPLAYS" : "DISPLAY_MODE_REFUSED";
  }

  /** An arrangement the driver takes: the monitors just connected step back, first to 1920x1080 or less, then off. */
  async fitting(monitors, displays, added) {
    let list = monitors;
    for (const step of ["smaller", "off"]) {
      for (const name of [...added].reverse()) {
        if (!(await this.refusal(list, displays))) return list;
        const pick = list.find((m) => m.name === name);
        if (!pick || pick.enabled === false || list.filter((m) => m.enabled !== false).length < 2) continue;
        const size = (o) => o.mode.split("x").map(Number);
        const mode = (displays.find((d) => d.name === name)?.modes || []).filter((o) => size(o)[0] <= 1920 && size(o)[1] <= 1080 && o.refresh <= 60.5)
          .sort((a, b) => size(b)[0] * size(b)[1] - size(a)[0] * size(a)[1] || b.refresh - a.refresh)[0];
        if (step === "smaller" && !mode) continue;
        list = tidy(list.map((m) => (m !== pick ? m : step === "off" ? { ...m, enabled: false } : { ...m, mode: `${mode.mode}@${mode.refresh}` })));
      }
    }
    return list;
  }

  /** Shows an arrangement now, without saving it. */
  async applyNow(monitors) {
    const args = [];
    for (const mon of monitors) {
      if (isMirrored(mon)) continue; // only wayfire.ini can say it (below)
      args.push("--output", String(mon.name));
      if (mon.enabled !== false) {
        // Said, not implied: with a mode alone wlr-randr keeps a monitor that is off as it is, and the compositor
        // then takes it for switched off by a person, so no key or mouse wakes it any more.
        args.push("--on");
        // The compositor gives a window's size itself; it isn't one of the modes that wlr-randr knows.
        if (!followsWindow(mon)) {
          const modeParts = mon.mode ? mon.mode.split("@") : [];
          const resolution = modeParts[0] || "1280x720";
          const rate = modeParts[1] ? parseFloat(modeParts[1]) : null;
          args.push("--mode", rate ? `${resolution}@${rate}Hz` : resolution);
        }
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
        throw notInForce("DISPLAY_NOT_CHANGED", `Failed to apply display mode: ${error.stderr?.trim() || error.message}`, error);
      }
    }
  }

  /** The lid is closed and another monitor is connected: the laptop's own screen stays off, whatever is saved for it. */
  lidHides(displays) {
    return Boolean(this.lidClosed) && displays.some(isOwnScreen) && displays.some((d) => !isOwnScreen(d));
  }

  /**
   * The lid was opened or closed (PowerService). Closed, the own screen is only switched off, not saved as off: a
   * restart with the lid open must not come up dark. Opened, everything is back where it was.
   */
  lidChanged(closed, user) {
    if (Boolean(this.lidClosed) === closed) return Promise.resolve();
    this.lidClosed = closed;
    return this.queued(async () => {
      const displays = realDisplays(await this.service.getDisplays());
      const settings = await this.service.getSettings("display", user) || {};
      // Asleep, every monitor reads as off: nothing is applied or saved until they are on again (_displaysChanged).
      if (this.wasLit && displays.every((d) => d.enabled === false)) { this.lidWaits = true; return; }
      if (closed) {
        this.beforeLid = { key: setKey(displays), monitors: currentMonitors(displays, settings.monitors || []) };
        return this.hideOwnScreen(displays, settings);
      }
      return this.restoreOwnScreen(displays, settings, user);
    });
  }

  /** The lid is open again: every monitor back where it was. */
  async restoreOwnScreen(displays, settings, user) {
    const before = this.beforeLid?.key === setKey(displays) ? this.beforeLid.monitors : settings.monitors || [];
    this.beforeLid = null;
    if (displays.length < 2 || !displays.some(isOwnScreen)) return;
    const monitors = tidy(currentMonitors(displays, settings.monitors || []).map((now) => {
      const was = before.find((m) => m.name === now.name);
      if (!was) return { ...now, enabled: true };
      // What was changed on the other monitor meanwhile (its scale, for example) stays.
      return isOwnScreen(now) || was.enabled === false ? was : { ...now, enabled: true, position: was.position, ...(was.mirror ? { mirror: was.mirror } : {}) };
    }));
    if (!matchesLive(monitors, displays) || monitors.some(isMirrored)) await this.service.saveSettings("display", { ...settings, monitors }, user);
  }

  async hideOwnScreen(displays, settings) {
    if (!this.lidHides(displays)) return;
    const monitors = withLidClosed(currentMonitors(displays, settings.monitors || []));
    if (!matchesLive(monitors, displays)) await this.applyNow(monitors);
  }

  /** One change of the arrangement at a time. */
  queued(run) {
    const next = (this._changing || Promise.resolve()).then(run);
    this._changing = next.catch(() => {});
    return next;
  }

  /** The monitors as they are saved for now, which one is the first, and the mode they are in (Super+P). */
  async displayModes(user) {
    const displays = realDisplays(await this.service.getDisplays());
    const settings = await this.service.getSettings("display", user) || {};
    const monitors = currentMonitors(displays, settings.monitors || []);
    // The laptop's own screen is the first one also while it is off; without one, the main monitor.
    const first = monitors.find(isOwnScreen)?.name || mainMonitorName(monitors.map((m) => ({ ...m, enabled: true, mirror: undefined })), settings.mainMonitor);
    return { settings, monitors, first, mode: displayMode(monitors, first), modes: monitors.length > 1 ? [...DISPLAY_MODES] : [], lidClosed: this.lidHides(displays) };
  }

  async setDisplayMode(mode, user) {
    const now = await this.displayModes(user);
    if (!now.modes.length) return { ok: false, code: "NOT_AVAILABLE_HERE", error: "Only one display is connected." };
    if (now.lidClosed && mode !== "second") return { ok: false, code: "NOT_AVAILABLE_HERE", error: "The lid is closed: the laptop's own screen stays off until it is opened." };
    this.beforeLid = null; // chosen for after the lid opens too
    try {
      await this.service.saveSettings("display", { ...now.settings, monitors: withDisplayMode(now.monitors, now.first, mode) }, user);
    } catch (error) {
      if (!REFUSED[error?.code] && error?.code !== "DISPLAYS_ASLEEP") throw error;
      return { ok: false, code: error.code, error: error.message };
    }
    const after = await this.displayModes(user);
    return { ok: after.mode === mode, verified: after.mode === mode, mode: after.mode, displays: after.monitors.filter((m) => m.enabled !== false).map((m) => m.name) };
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
    return this.queued(() => this._displaysChanged(user));
  }

  async _displaysChanged(user) {
    const displays = realDisplays(await this.service.getDisplays());
    if (!displays.length) return { changed: false };
    const key = setKey(displays);
    const first = this.lastSet === undefined;
    // The session server was started again while the monitors sleep: the first look is taken when they are lit.
    if (first && displays.every((d) => d.enabled === false)) return { changed: false };
    const changed = this.lastSet !== key;
    this.lastSet = key;
    const before = this.lastScreens || new Map();
    this.lastScreens = new Map(displays.map((d) => [d.name, d.description || ""]));
    // Monitors that were lit and are all off now are asleep: they read as off, at 0,0 and 100 %, so nothing is
    // applied or saved. A set that has not been lit yet (the only lit monitor was unplugged) is still lit below.
    const dark = displays.every((d) => d.enabled === false);
    this.wasLit = !dark || (!changed && this.wasLit);
    if (!changed && (!dark || this.wasLit)) {
      if (dark) return { changed: false };
      const settings = await this.service.getSettings("display", user) || {};
      const opened = this.lidWaits && !this.lidClosed;
      this.lidWaits = false;
      if (opened) await this.restoreOwnScreen(displays, settings, user);
      // The compositor may have read its file again and lit the own screen under a closed lid.
      else await this.hideOwnScreen(displays, settings);
      return { changed: false };
    }
    this.lidWaits = false;
    this.beforeLid = null; // another set: what is saved for it holds when the lid opens
    // Under a closed lid the own screen is off for now only: the arrangement has it on.
    const live = this.lidHides(displays) ? withDisplayMode(currentMonitors(displays, []), null, "extend") : monitorsFromDisplays(displays);
    const layout = layoutFor(displays, await this.readLayouts(user), live);
    // A monitor that was just connected and is not lit was not switched off by anybody: the graphics card, or a line
    // left in wayfire.ini by the last monitor on this port. It is wanted, as far as the driver can.
    const added = first ? [] : displays.filter((d) => before.get(d.name) !== (d.description || "")).map((d) => d.name);
    const wanted = layout.remembered ? layout.monitors : tidy(layout.monitors.map((m) => (added.includes(m.name) && m.enabled === false && !isMirrored(m)
      ? { ...currentMonitors(displays.filter((d) => d.name === m.name))[0], enabled: true } : m)));
    layout.monitors = added.length ? await this.fitting(wanted, displays, added) : layout.monitors;
    const unlit = wanted.filter((m) => m.enabled !== false && layout.monitors.find((o) => o.name === m.name)?.enabled === false)
      .map((m) => displays.find((d) => d.name === m.name)?.description || m.name);
    // At sign-in the compositor has read the mirrors from wayfire.ini itself.
    const apply = !matchesLive(layout.monitors, displays) || (!first && layout.monitors.some(isMirrored));
    // A mirror written into wayfire.ini by hand reads like a monitor on top of another: the file has the say.
    if (first && !layout.remembered && await this.hasMirror(user)) return { changed: true, remembered: false };
    const settings = await this.service.getSettings("display", user) || {};
    const mainMonitor = layout.mainMonitor ?? settings.mainMonitor;
    // Saved also when nothing moves: the settings then name these monitors, not the last desk's.
    if (apply || changed && !first) {
      // Nobody chose this just now: a screen that does not accept it keeps what it shows, and windows are still brought back.
      await this.service.saveSettings("display", { ...settings, monitors: layout.monitors, ...(mainMonitor === undefined ? {} : { mainMonitor }) }, user)
        .catch((error) => { if (error?.code !== "SETTINGS_NOT_APPLIED") throw error; });
      this.service.log.info("Display Helper: monitors changed", { monitors: displays.map((d) => d.name).join(" "), remembered: layout.remembered });
    } else if (!layout.remembered && displays.every((d) => d.enabled !== false)) {
      // Kept from the first look on, not only after a change in Settings: a monitor that drops out while it wakes
      // makes the compositor move the others, and the arrangement would be lost.
      await this.rememberLayout(user, displays, { monitors: layout.monitors, mainMonitor });
    } else await this.hideOwnScreen(displays, settings);
    return { changed: true, remembered: layout.remembered, ...(unlit.length ? { unlit } : {}) };
  }
}

/**
 * wayfire.ini with one [output:<name>] section per monitor in a display save, every other line kept as it is.
 *
 * Only the outputs a save names are replaced. A save without monitors (another setting changed, or a Settings
 * page that never loaded the displays) leaves the layout alone: it used to delete every output section, and
 * Wayfire, which reloads the file, dropped the live scale back to its default (2026-12-17 on a test VM: 125% to
 * 100%). A screen that follows its window gets no mode. A switched-off monitor is written as `mode = off`, so it stays off after a restart instead of coming back.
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
    const picture = [...(mon.vrr === true ? ["vrr = true"] : []), ...(mon.tenBit === true ? ["depth = 10"] : [])];
    const lines = mon.enabled === false
      ? ["mode = off"]
      : isMirrored(mon) ? [`mode = mirror ${mon.mirror}`, ...picture]
      : [...(followsWindow(mon) ? [] : [`mode = ${readableMode(mon.mode || "auto")}`]), `position = ${mon.position || "0,0"}`, `transform = ${mon.transform || "normal"}`,
          `scale = ${(scale > 0 ? scale : 1).toFixed(6)}`, ...picture];
    return [`[output:${mon.name}]`, ...lines].join("\n");
  });
  return `${kept.join("\n").replace(/\n+$/u, "")}\n\n${sections.join("\n\n")}\n`;
}

/**
 * A mode as the compositor's settings can read it: whole numbers only, a rate from 1000 on is in thousandths of a
 * hertz. With "1440x900@59.887" it drops the whole line and shows the monitor's default resolution.
 * @param {string} mode
 * @returns {string}
 */
export function readableMode(mode) {
  return String(mode).replace(/^(\d+x\d+)@(\d+\.\d+)$/u, (_, size, rate) => `${size}@${Math.round(Number(rate) * 1000)}`);
}

/** wayfire.ini with every resolution in a form the compositor reads; 0.3.1 and earlier wrote the rate with decimals. */
export function withReadableModes(content) {
  return String(content || "").replace(/^([ \t]*mode[ \t]*=[ \t]*)(\d+x\d+@\d+\.\d+)(?=[ \t]*$)/gmu, (_, key, mode) => key + readableMode(mode));
}

/**
 * wayfire.ini without a size for a virtual machine's screen that nobody chose. 0.3.1 and earlier wrote one at every
 * save; it would hold the desktop at the size of a past window. A chosen size has `ownSize` in the saved display settings.
 * @param {string} content the current wayfire.ini
 * @param {Array<{name: string, ownSize?: boolean}>} monitors the saved ones
 */
export function withoutPastWindowSizes(content, monitors) {
  const chosen = new Set((Array.isArray(monitors) ? monitors : []).filter((m) => m?.ownSize === true).map((m) => m.name));
  let follows = false;
  return String(content || "").split("\n").filter((line) => {
    const head = line.trim().match(/^\[(.+)\]$/u);
    if (head) follows = head[1].startsWith("output:") && isWindow({ name: head[1].slice(7) }) && !chosen.has(head[1].slice(7));
    return !(follows && /^\s*mode\s*=\s*\d+x\d+/u.test(line));
  }).join("\n");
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
