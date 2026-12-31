// The keys for loudness, the microphone and the screen's brightness, on a keyboard's top row. Each press changes one
// level, and the small display on the screen says the new one (LevelDisplay.js in desktop-shell).
// Spec: project/docs/architecture/design/ui/level-keys-and-display.md
import { parseBacklight, READ_BACKLIGHT } from "../helpers/backlight.js";
import { parseVolume, SINK, SOURCE, tellSwitch } from "../helpers/sound-switches.js";
import { realDisplays } from "./DisplayLayouts.js";
import { DARKEST, setBacklightSteps } from "./ScreenBrightness.js";
import { sessionLocked } from "./SessionLock.js";

const STEP = 5;
const LOUDEST = "1.5";
const TIMEOUT_MS = 5000;
const OWN_SCREEN = /^(eDP|LVDS|DSI)-/u;

export const LEVEL_KEYS = Object.freeze({
  volume_up: { kind: "volume", by: 1 }, volume_down: { kind: "volume", by: -1 }, volume_mute: { kind: "mute", by: 1 }, mic_mute: { kind: "micMute", by: 1 },
  brightness_up: { kind: "brightness", by: 1 }, brightness_down: { kind: "brightness", by: -1 },
});

/** Where a brightness goes from `now` with this change, in percent. One already below the darkest stays where it is. */
export const nextBrightness = (now, by) => Math.min(100, Math.max(Math.min(now, DARKEST), now + by));

export class LevelKeys {
  /** @param {object} appServer
   *  @param {{ log: object, volumeTick?: () => void, setLight?: typeof setBacklightSteps }} options */
  constructor(appServer, { log, volumeTick = () => {}, setLight = setBacklightSteps }) {
    Object.assign(this, { appServer, volumeTick, setLight });
    this.log = log;
    this.waiting = new Map(); // kind -> steps pressed and not done yet
    this.running = new Map(); // kind -> the change under way
  }

  /**
   * One press. A held key repeats faster than a monitor on a cable answers: presses that come meanwhile are added up
   * and done in one step, so the level never runs on after the key is let go.
   */
  press(action) {
    const { kind, by } = LEVEL_KEYS[action];
    this.waiting.set(kind, (this.waiting.get(kind) || 0) + by);
    if (!this.running.has(kind)) this.running.set(kind, this._work(kind).finally(() => this.running.delete(kind)));
    return this.running.get(kind);
  }

  async _work(kind) {
    let level = null;
    while (this.waiting.has(kind)) {
      const steps = this.waiting.get(kind);
      this.waiting.delete(kind);
      try {
        level = await this._change(kind, steps);
      } catch (error) {
        this.log.warn("level.key.failed", { kind, error: error?.message });
        level = { kind, unavailable: true };
      }
      await this._tell(level);
    }
    return level;
  }

  _change(kind, steps) {
    if (kind === "brightness") return this._brightness(steps * STEP);
    return this._sound(kind, steps);
  }

  async _run(argv) {
    const processes = await this.appServer.getService("OSProcessService");
    const answer = await processes.runUserCommand(argv, { timeout: TIMEOUT_MS });
    return answer?.success ? answer.stdout || "" : null;
  }

  async _sound(kind, steps) {
    const device = kind === "micMute" ? SOURCE : SINK;
    // Behind a lock, or when nobody can say whether there is one, the key only switches the microphone off: whoever
    // stands there must not open it, nor lift the mute of a running call.
    if (kind === "micMute" && await sessionLocked(this.appServer) !== false) await this._run(["wpctl", "set-mute", device, "1"]);
    // Two presses of a mute key that came together are none.
    else if (kind === "volume" && steps) await this._run(["wpctl", "set-volume", "--limit", LOUDEST, device, `${Math.abs(steps) * STEP}%${steps > 0 ? "+" : "-"}`]);
    else if (kind !== "volume" && steps % 2) await this._run(["wpctl", "set-mute", device, "toggle"]);
    const now = parseVolume(await this._run(["wpctl", "get-volume", device]));
    if (kind === "volume" && now) this.volumeTick();
    return now ? { kind, ...now } : { kind, unavailable: true };
  }

  async _brightness(by) {
    const outputs = await this._outputs();
    const own = outputs.names.some((name) => OWN_SCREEN.test(name));
    if (own || !outputs.names.length) {
      const now = parseBacklight(await this._run(READ_BACKLIGHT));
      if (now) return this._ownScreen(now, by);
      return { kind: "brightness", unavailable: true };
    }
    // Only outside monitors are on: the one in use.
    const monitor = outputs.active || outputs.names[0];
    const config = await this.appServer.getService("OSConfigurationService");
    const set = await config.monitorPicture.changeBrightness(monitor, (now) => nextBrightness(now, by));
    return set.supported ? { kind: "brightness", percent: set.percent } : { kind: "brightness", unavailable: true };
  }

  async _ownScreen(now, by) {
    const wanted = nextBrightness(now.percent, by);
    // A screen with few steps moves at least one of them, and never to none.
    const step = Math.max(1, Math.round((Math.abs(wanted - now.percent) * now.max) / 100));
    const raw = wanted === now.percent ? now.raw : Math.min(now.max, Math.max(Math.min(1, now.raw), now.raw + Math.sign(by) * step));
    if (raw === now.raw) return { kind: "brightness", percent: now.percent };
    await this.setLight(now.name, raw);
    const after = parseBacklight(await this._run(READ_BACKLIGHT));
    return after ? { kind: "brightness", percent: after.percent } : { kind: "brightness", unavailable: true };
  }

  /** The monitors that are on, and the one in use. */
  async _outputs() {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const state = await compositor?.call?.("appmage/get-state").catch(() => null) || compositor?.state;
    if (state?.targets?.length) return { names: [...new Set(state.targets.map((target) => target.output))], active: state.activeOutput || null };
    const config = await this.appServer.getService("OSConfigurationService");
    const displays = realDisplays(await config.getDisplays()).filter((display) => display.enabled !== false);
    return { names: displays.map((display) => display.name), active: null };
  }

  /** Tells the pages the new level. Nothing is drawn while the screen is locked. */
  async _tell({ kind, ...level }) {
    const windows = await Promise.resolve(this.appServer.getService("DesktopWindowService")).catch(() => null);
    const locked = await windows?.isSessionLocked?.();
    // The server keeps the levels for a moment, and a call follows the two switches.
    this.appServer.getEventManager?.()?.fireLocal?.("system-levels-changed", { kind });
    if ((kind === "micMute" || kind === "mute") && !level.unavailable) tellSwitch(this.appServer, kind, level.muted);
    this.appServer.io?.emit("system-controls-changed", { type: kind, ...(locked ? {} : { level: { kind, ...level, ...(await this._place()) } }) });
  }

  /** On a computer with several monitors, the one in use now; the overlay is moved there first. */
  async _place() {
    const compositor = await this.appServer.getService("AppMageCompositorService");
    if (new Set(compositor?.state?.targets?.map((target) => target.output)).size < 2) return {};
    const state = await compositor.call("appmage/get-state").catch(() => compositor.state);
    return state?.activeOutput ? { output: state.activeOutput } : {};
  }
}
