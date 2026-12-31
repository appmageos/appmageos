import { BaseClass } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { changeWayfireIni } from "../../desktop/WayfireIni.js";
import CaretFollow from "../../desktop/CaretFollow.js";
import { anyChanged, notInForce } from "../settings-apply.js";

/**
 * Settings > Accessibility. The magnifier (zoom, what it follows, full screen or lens)
 * and colour filters live in the compositor (the appmage-a11y Wayfire plugin, over IPC); the pointer size in wayfire.ini's [input] and
 * the GTK cursor size; live captions in LiveCaptionService; the screen reader is Orca, run as
 * a transient user unit. Settings are applied when they change and again when the session
 * starts, so they survive a login.
 */

export const SCREEN_READER_UNIT = "appmage-screen-reader";
const SCREEN_READER_ON = "command -v orca >/dev/null || exit 3; gsettings set org.gnome.desktop.a11y.applications screen-reader-enabled true; "
  + "gsettings set org.gnome.desktop.interface toolkit-accessibility true; "
  + `systemctl --user is-active -q ${SCREEN_READER_UNIT}.service || systemd-run --user --quiet --collect --unit=${SCREEN_READER_UNIT} `
  + "-p Restart=on-failure -p RestartSec=2 -p RestartPreventExitStatus=SIGKILL /usr/bin/orca --replace";
const SCREEN_READER_OFF = "gsettings set org.gnome.desktop.a11y.applications screen-reader-enabled false; "
  + "gsettings set org.gnome.desktop.interface toolkit-accessibility false; "
  + `systemctl --user stop ${SCREEN_READER_UNIT}.service 2>/dev/null; true`;

/**
 * The user-session shell command that turns the screen reader on or off. Orca reads our
 * WebKitGTK surfaces over the AT-SPI bus; the GNOME a11y keys tell toolkits a reader is there.
 * Exit 3 means Orca is not installed. A crash restarts it; another Orca taking over with
 * --replace (SIGKILL) does not, so two readers never fight over the screen.
 */
export function screenReaderCommand(enabled) {
  return ["sh", "-c", enabled ? SCREEN_READER_ON : SCREEN_READER_OFF];
}

export const CURSOR_SIZES = Object.freeze({ normal: 24, large: 32, larger: 48, largest: 64 });
export const COLOR_FILTERS = Object.freeze(["none", "invert", "grayscale", "grayscale-inverted", "protanopia", "deuteranopia", "tritanopia"]);

export const MAGNIFIER_FOLLOW = Object.freeze(["pointer", "focus"]);
export const MAGNIFIER_MODES = Object.freeze(["full", "lens"]);
export const LENS_SIZE = Object.freeze({ min: 200, max: 800, default: 400 });

/**
 * What the compositor should show for these settings: { zoom, filter, follow, mode, lensSize }.
 * follow "focus" centres a window that gets keyboard focus (and a point sent as {center}) until
 * the pointer moves; mode "lens" magnifies a bordered square of lensSize around the pointer.
 */
export function compositorStateFor(settings = {}) {
  const zoom = Number(settings.magnifierZoom);
  const lens = Number(settings.magnifierLensSize);
  return {
    zoom: settings.magnifier ? Math.min(8, Math.max(2, Number.isFinite(zoom) ? zoom : 2)) : 1,
    filter: COLOR_FILTERS.includes(settings.colorFilter) ? settings.colorFilter : "none",
    follow: MAGNIFIER_FOLLOW.includes(settings.magnifierFollow) ? settings.magnifierFollow : "pointer",
    mode: MAGNIFIER_MODES.includes(settings.magnifierMode) ? settings.magnifierMode : "full",
    lensSize: Number.isFinite(lens) ? Math.min(LENS_SIZE.max, Math.max(LENS_SIZE.min, Math.round(lens))) : LENS_SIZE.default,
  };
}

/** True when the magnifier should follow the text caret (on, and following focus). */
export function followsCaret(settings = {}) {
  const state = compositorStateFor(settings);
  return state.zoom > 1 && state.follow === "focus";
}

export function cursorPixels(size) {
  return CURSOR_SIZES[size] || CURSOR_SIZES.normal;
}

/** wayfire.ini text with [input] cursor_size set, everything else kept as it was. */
export function withCursorSize(text, pixels) {
  const lines = String(text).split("\n");
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const head = /^\s*\[(.+)\]\s*$/u.exec(lines[i]);
    if (!head) continue;
    if (start >= 0) { end = i; break; }
    if (head[1] === "input") start = i + 1;
  }
  const line = `cursor_size = ${pixels}`;
  if (start < 0) return `${String(text).replace(/\s*$/u, "")}\n\n[input]\n${line}\n`;
  for (let i = start; i < end; i += 1) {
    if (/^\s*cursor_size\s*=/u.test(lines[i])) {
      if (lines[i].trim() === line) return text;
      lines[i] = line;
      return lines.join("\n");
    }
  }
  lines.splice(start, 0, line);
  return lines.join("\n");
}

export default class Accessibility extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "accessibility";
    // The text caret, from first-party surfaces to the magnifier (only while it follows focus).
    this.caretFollow = new CaretFollow(service?.appServer);
  }

  async onInitialize() {
    this.caretFollow.attach();
    // The session server can start before Wayfire (and its plugins) are up; try for a while.
    this._startupApply().catch((error) => this.log.warn("Accessibility: startup apply failed", { error: error?.message }));
  }

  async _startupApply() {
    let user;
    try {
      user = this.service.identity.requireCurrentUser();
    } catch {
      return;
    }
    const settings = await this.service.getSettings("accessibility", user).catch(() => null);
    if (!settings) return;
    this.caretFollow.setActive(followsCaret(settings));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (await this.applyCompositor(settings, { quiet: true })) break;
      await new Promise((resolve) => setTimeout(resolve, 3000).unref?.());
    }
    // Loading the captions service costs nothing to skip when they are off.
    if (settings.liveCaptions) await this.applyLiveCaptions(settings);
    if (settings.screenReader) await this.applyScreenReader(settings, user);
  }

  async onSettingsChanged(settings, { user, previous } = {}) {
    if (!settings) return;
    const wanted = JSON.stringify(compositorStateFor(settings));
    // Every part gets the settings; the save fails only for a part whose own setting changed.
    const missed = [];
    if (!(await this.applyCompositor(settings)) && (!previous || wanted !== JSON.stringify(compositorStateFor(previous)))) missed.push("DESKTOP_NOT_CHANGED");
    this.caretFollow.setActive(followsCaret(settings));
    if (user && !(await this.applyCursor(settings, user)) && anyChanged(settings, previous, ["cursorSize"])) missed.push("DESKTOP_NOT_CHANGED");
    if (!(await this.applyLiveCaptions(settings)) && anyChanged(settings, previous, ["liveCaptions", "liveCaptionsSource"])) missed.push("CAPTIONS_NOT_STARTED");
    if (user && !(await this.applyScreenReader(settings, user)) && anyChanged(settings, previous, ["screenReader"])) missed.push(this._noScreenReader ? "SCREEN_READER_MISSING" : "SCREEN_READER_NOT_CHANGED");
    if (missed.length) throw notInForce(missed[0], `Accessibility: ${missed.join(", ")}`);
  }

  /** Starts or stops Orca when the setting differs from what was last applied. */
  async applyScreenReader(settings, user) {
    const enabled = Boolean(settings.screenReader);
    if (this._screenReader === enabled) return true;
    this._noScreenReader = false;
    this._screenReader = undefined; // half done is neither: putting the setting back has to run the other command
    try {
      const processService = await this.service.appServer.getService("OSProcessService");
      const result = await processService.runUserCommand(screenReaderCommand(enabled), { user, timeout: 15_000 });
      if (result && result.success === false) {
        this._noScreenReader = result.code === 3;
        throw new Error(result.code === 3 ? "Orca is not installed" : (result.stderr || result.error || "the command failed").trim());
      }
      this._screenReader = enabled;
      return true;
    } catch (error) {
      this.log.warn("Accessibility: screen reader not switched", { enabled, error: error?.message });
      return false;
    }
  }

  /** Returns true once the compositor took the state. */
  async applyCompositor(settings, { quiet = false } = {}) {
    try {
      const compositor = await this.service.appServer.getService("AppMageCompositorService");
      const result = await compositor.call("appmage-a11y/set", compositorStateFor(settings));
      if (result?.result !== "ok") throw new Error(result?.error || "the compositor did not accept it");
      return true;
    } catch (error) {
      if (!quiet) this.log.warn("Accessibility: magnifier/colour filter not applied", { error: error?.message });
      return false;
    }
  }

  /** Returns true once every program that draws a pointer was told the size. */
  async applyCursor(settings, user) {
    const pixels = cursorPixels(settings.cursorSize);
    let told = true;
    try {
      told = (await changeWayfireIni(this.service, user, (text) => withCursorSize(text, pixels))) !== null;
    } catch (error) {
      told = false;
      this.log.warn("Accessibility: pointer size not written to wayfire.ini", { error: error?.message });
    }
    // GTK apps (and WebKit pages) that draw their own pointer read the GTK setting.
    try {
      const processService = await this.service.appServer.getService("OSProcessService");
      for (const command of [["gsettings", "set", "org.gnome.desktop.interface", "cursor-size", String(pixels)], ["systemctl", "--user", "set-environment", `XCURSOR_SIZE=${pixels}`]]) {
        const result = await processService.runUserCommand(command, { user });
        if (result?.success === false) throw new Error(result.stderr || result.error || command.join(" "));
      }
    } catch (error) {
      told = false;
      this.log.warn("Accessibility: GTK pointer size not set", { error: error?.message });
    }
    return told;
  }

  /** Returns true when captions run, or are off, as the settings say. */
  async applyLiveCaptions(settings) {
    try {
      const captions = await this.service.appServer.getService("LiveCaptionService");
      const state = await captions.configure({ enabled: Boolean(settings.liveCaptions), source: settings.liveCaptionsSource === "microphone" ? "microphone" : "system" });
      if (state?.error) throw new Error(state.error);
      return true;
    } catch (error) {
      this.log.warn("Accessibility: live captions not as chosen", { error: error?.message });
      return false;
    }
  }
}
