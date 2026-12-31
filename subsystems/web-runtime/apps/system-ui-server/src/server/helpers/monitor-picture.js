/**
 * The picture of each monitor (project/docs/architecture/design/ui/monitors.md, "Picture settings"): variable refresh
 * rate, 10-bit colour, night light and the brightness of an external monitor. What a monitor cannot do is said, not
 * guessed: the compositor asks the graphics driver, the monitor's own data (EDID) names its colours, and the monitor
 * answers about its brightness over the video cable (Root1 MonitorBrightness).
 *
 * Variable refresh rate and 10-bit colour are part of the display settings (`vrr`, `tenBit` of a monitor), so
 * Settings can undo them like a resolution. Night light is `nightLightOff` in the quick settings: the monitors, by what
 * they are, that keep their colours while it is on.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { monitorKey } from "../../client/core/MonitorPanels.js";
import { applicable, isMirrored, monitorsFromDisplays, realDisplays } from "../desktop/DisplayLayouts.js";
import { byHand, DARK_PERCENT } from "../desktop/DisplayTrial.js";

const CONNECTOR = /^[A-Za-z0-9-]{1,32}$/u;
const OWN_SCREEN = /^(eDP|LVDS|DSI)-/u;
const NIGHT_LIGHT = "wlsunset.service";
const NO = Object.freeze({ supported: false, on: false });

/** Whether the monitor's own data says it shows 10 bits or more per colour. */
export function namesTenBit(edid) {
  if (!edid || edid.length < 128 || !(edid[20] & 0x80)) return false;
  // From version 1.4 on, a digital monitor says its depth: 3 is 10 bits, 6 is 16.
  const depth = (edid[20] >> 4) & 7;
  if ((edid[18] > 1 || edid[19] >= 4) && depth >= 3 && depth <= 6) return true;
  // An HDMI monitor says it in its HDMI block ("deep colour", 30 bits).
  for (let block = 128; block + 128 <= edid.length; block += 128) {
    if (edid[block] !== 0x02) continue;
    const end = Math.min(edid[block + 2], 127);
    for (let at = 4; at < end; at += 1 + (edid[block + at] & 31)) {
      const data = edid.subarray(block + at, block + at + 1 + (edid[block + at] & 31));
      if (data[0] >> 5 === 3 && data.length > 6 && data[1] === 0x03 && data[2] === 0x0c && data[3] === 0x00 && data[6] & 0x10) return true;
    }
  }
  return false;
}

/** The monitors night light is on for: null for all of them, now and later, else their names. */
export function nightLightOutputs(displays, off) {
  const without = new Set(Array.isArray(off) ? off : []);
  const names = realDisplays(displays).filter((d) => CONNECTOR.test(d.name));
  const chosen = names.filter((d) => !without.has(monitorKey(d))).map((d) => d.name);
  return chosen.length === names.length ? null : chosen;
}

export class MonitorPicture {
  /** @param {object} service OSConfigurationService. `run`, `drm` and `runtimeDir` are replaced by tests. */
  constructor(service, { run = promisify(execFile), drm = "/sys/class/drm", runtimeDir = process.env.XDG_RUNTIME_DIR } = {}) {
    Object.assign(this, { service, run, drm, runtimeDir });
  }

  async _edid(name) {
    const folder = (await readdir(this.drm).catch(() => [])).find((entry) => new RegExp(`^card\\d+-${name}$`, "u").test(entry));
    return folder ? readFile(path.join(this.drm, folder, "edid")).catch(() => null) : null;
  }

  /** The monitor's brightness, set first when a percentage is given. */
  async _brightness(output, percent) {
    if (OWN_SCREEN.test(output) || !CONNECTOR.test(output)) return { supported: false };
    try {
      const root1 = await this.service.appServer.getService("Root1ClientService");
      const answer = await root1.run(["monitor-brightness", JSON.stringify({ output, ...(percent === undefined ? {} : { percent }) })], { timeout: 15_000, domain: "Monitor brightness" });
      return answer?.supported ? { supported: true, percent: answer.percent } : { supported: false };
    } catch (error) {
      this.service.log.warn("monitor.brightness.failed", { output, error: error?.message });
      return { supported: false };
    }
  }

  /** Moves a monitor's brightness from what it is now: `next` gives the new percentage. For the keys, which a person presses. */
  async changeBrightness(output, next) {
    const now = await this._brightness(output);
    if (!now.supported || !Number.isFinite(now.percent)) return { supported: false };
    const wanted = next(now.percent);
    return wanted === now.percent ? now : this._brightness(output, wanted);
  }

  /** What each monitor's picture can do and does now; one monitor when named. */
  async get(user, only) {
    const displays = realDisplays(await this.service.getDisplays()).filter((d) => d.enabled !== false && (!only || d.name === only));
    const compositor = await this.service.appServer.getService("AppMageCompositorService");
    const [answer, quick] = await Promise.all([
      compositor.call("appmage/output-picture").catch((error) => { this.service.log.warn("monitor.picture.unknown", { error: error?.message }); return null; }),
      this.service.getSettings("quicksettings", user),
    ]);
    const off = new Set(Array.isArray(quick?.nightLightOff) ? quick.nightLightOff : []);
    return Promise.all(displays.map(async (display) => {
      const { vrr = NO, tenBit = NO } = answer?.outputs?.[display.name] || {};
      const [edid, brightness] = await Promise.all([CONNECTOR.test(display.name) ? this._edid(display.name) : null, this._brightness(display.name)]);
      return { monitor: display.name, ownScreen: OWN_SCREEN.test(display.name), vrr,
        tenBit: { supported: tenBit.on || tenBit.supported && namesTenBit(edid), on: tenBit.on },
        nightLight: !off.has(monitorKey(display)), brightness };
    }));
  }

  /** Changes what is named of one monitor, and reads it back. */
  async set({ monitor, ...change }, user) {
    const refused = (error, code = "NOT_AVAILABLE_HERE") => ({ ok: false, code, error });
    const displays = realDisplays(await this.service.getDisplays()).filter((d) => d.enabled !== false);
    const display = displays.find((d) => d.name === monitor);
    if (!display) return refused(`No display ${monitor}; displays: ${displays.map((d) => d.name).join(", ") || "none"}`, "INVALID_VALUE");
    if (change.vrr !== undefined || change.tenBit !== undefined) {
      const [now] = await this.get(user, monitor);
      if (change.vrr && !now?.vrr.supported) return refused(`${monitor} has no variable refresh rate, or the graphics card cannot use it`);
      if (change.tenBit && !now?.tenBit.supported) return refused(`${monitor} does not show 10 bits per colour, or the graphics card cannot`);
      await this._saveMode(displays, monitor, change, user);
    }
    if (change.nightLight !== undefined) {
      const key = monitorKey(display);
      await this.service.updateSettingsStrict("quicksettings", (current) => {
        const { nightLightOff, ...rest } = current || {};
        const others = (Array.isArray(nightLightOff) ? nightLightOff : []).filter((name) => name !== key);
        const next = change.nightLight ? others : [...others, key];
        return { ...rest, ...(next.length ? { nightLightOff: next } : {}) };
      }, user);
      await this.applyNightLight(user);
    }
    if (change.brightness !== undefined) {
      if (OWN_SCREEN.test(monitor)) return refused("This is the computer's own screen: its brightness is the brightness quick setting");
      const asks = change.brightness < DARK_PERCENT && !byHand();
      const { supported, percent: before } = asks ? await this._brightness(monitor) : {};
      // It goes back unless the person keeps it: without the old value it could not.
      if (supported && !Number.isFinite(before)) return refused(`${monitor} does not tell its brightness now, so it is not made this dark. ${DARK_PERCENT} percent or more works`);
      const set = await this._brightness(monitor, change.brightness);
      if (!set.supported) return refused(`${monitor} does not let the computer change its brightness: use the monitor's own buttons, or allow DDC/CI in its menu`);
      await this.service.displayTrial?.brightness(monitor, before, change.brightness, user);
    }
    const after = await this._readBack(monitor, change, user);
    const verified = ["vrr", "tenBit"].every((key) => change[key] === undefined || after?.[key].on === change[key])
      && (change.nightLight === undefined || after?.nightLight === change.nightLight)
      // Many monitors count in coarser steps than one percent.
      && (change.brightness === undefined || Math.abs((after?.brightness.percent ?? -100) - change.brightness) <= 5);
    return { ok: verified, verified, ...after, ...(verified ? {} : { code: "NOT_APPLIED", error: "Saved, but the monitor does not show it." }) };
  }

  /** The compositor reads its file a moment after it is written. */
  async _readBack(monitor, change, user) {
    for (let attempt = 0; ; attempt++) {
      const [now] = await this.get(user, monitor);
      const there = ["vrr", "tenBit"].every((key) => change[key] === undefined || now?.[key].on === change[key]);
      if (there || attempt >= 5) return now;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  async _saveMode(displays, monitor, change, user) {
    const settings = await this.service.getSettings("display", user) || {};
    const saved = applicable(settings.monitors, displays);
    // What the screens show now, with what only the settings know (a mirror, the picture settings).
    const monitors = monitorsFromDisplays(displays).map((live) => {
      const kept = saved.find((m) => m.name === live.name) || {};
      const own = { ...live, ...(kept.vrr ? { vrr: true } : {}), ...(kept.tenBit ? { tenBit: true } : {}) };
      const next = isMirrored(kept) ? { ...own, mirror: kept.mirror } : own;
      if (live.name !== monitor) return next;
      for (const key of ["vrr", "tenBit"]) if (change[key] !== undefined) next[key] = change[key];
      return next;
    });
    const off = (settings.monitors || []).filter((m) => m?.enabled === false && !monitors.some((n) => n.name === m.name));
    await this.service.saveSettings("display", { ...settings, monitors: [...monitors, ...off] }, user);
  }

  /** Night light as the quick settings say, on the monitors that have it. One call at a time. */
  applyNightLight(user) {
    this._applying = (this._applying || Promise.resolve()).catch(() => {}).then(() => this._applyNightLight(user));
    return this._applying;
  }

  async _applyNightLight(user) {
    const quick = await this.service.getSettings("quicksettings", user) || {};
    const outputs = quick.nightLight ? nightLightOutputs(await this.service.getDisplays(), quick.nightLightOff) : [];
    const systemctl = (verb) => this.run("systemctl", ["--user", verb, NIGHT_LIGHT], { timeout: 10_000 });
    if (outputs && !outputs.length) {
      this._nightLight = undefined;
      await this.run("systemctl", ["--user", "disable", "--now", NIGHT_LIGHT], { timeout: 10_000 });
      return;
    }
    const args = (outputs || []).map((name) => `-o ${name}`).join(" ");
    await writeFile(path.join(this.runtimeDir, "appmage-night-light.env"), `OUTPUTS=${args}\n`);
    await systemctl("enable"); // on again after the next login
    // Started already and nothing to change: a restart would show as a flash of the daylight colours.
    await systemctl(this._nightLight === args ? "start" : "restart");
    this._nightLight = args;
  }
}
