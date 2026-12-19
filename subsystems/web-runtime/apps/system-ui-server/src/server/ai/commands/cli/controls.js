// The quick settings (volume, brightness, switches, power mode), one definition for os-cfg
// and the Assistant's `os` tool (CliGroup.js): each is one SystemRpc call.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const CONTROL_TYPES = ["volume", "micVolume", "brightness", "mic", "sound", "mute", "micMute", "wifi", "bluetooth", "airplane", "nightLight", "powerMode"];
// "mic off" / "sound off" name the device itself; mute/micMute name the mute switch, so
// "micMute off" unmutes. 2026-12-06: "turn my mic off" became micMute off (unmuted).
const DEVICE_SWITCHES = Object.freeze({ mic: "micMute", sound: "mute" });
// The power modes, and the words people use for them ("power saver", "battery saver", "high performance").
const POWER_MODES = Object.freeze({
  "balanced": "balanced", "normal": "balanced", "default": "balanced",
  "power-saver": "power-saver", "powersaver": "power-saver", "power-save": "power-saver", "powersave": "power-saver", "saver": "power-saver",
  "battery-saver": "power-saver", "low-power": "power-saver", "eco": "power-saver", "power-saving": "power-saver",
  "performance": "performance", "high-performance": "performance", "max": "performance", "maximum-performance": "performance",
});
const BOOLEAN_CONTROLS = new Set(["mic", "sound", "mute", "micMute", "wifi", "bluetooth", "airplane", "nightLight"]);

const LEVEL_OF_SWITCH = Object.freeze({ sound: "volume", mute: "volume", mic: "micVolume", micMute: "micVolume" });
const UP = /^(up|louder|higher|brighter|more|increase|raise)$/u;
const DOWN = /^(down|quieter|lower|dimmer|less|decrease|reduce)$/u;
/**
 * The type and value as the model wrote them, as meant: "sound 40" is the volume at 40,
 * "volume up" is +10, "micMute unmute" is off. Each was refused and cost a model call (2026-12-07
 * run 160108: g.ctl.volume-40 "make the sound 40 percent", g.ctl.volume-up1, g.ctl.volume-down2,
 * g.ctl.mic-unmute1).
 */
export function normalizeControl({ type, value } = {}) {
  const text = String(value ?? "").trim().toLowerCase();
  const number = Number(text.replace(/\s*(%|percent|per cent)$/u, ""));
  // "1"/"0" stay a switch's on/off; a larger number or a percentage is a level.
  if (LEVEL_OF_SWITCH[type] && text && Number.isFinite(number) && (number > 1 || /%|percent/u.test(text))) return { type: LEVEL_OF_SWITCH[type], value: String(value).trim() };
  if (LEVEL_CONTROLS.has(type) && UP.test(text)) return { type, value: "+10" };
  if (LEVEL_CONTROLS.has(type) && DOWN.test(text)) return { type, value: "-10" };
  const muted = /^(mute|muted|silence|silent)$/u.test(text) ? true : /^(unmute|unmuted)$/u.test(text) ? false : null;
  if (muted !== null && (type === "mute" || type === "micMute")) return { type, value: muted ? "on" : "off" };
  if (muted !== null && (type === "sound" || type === "mic")) return { type, value: muted ? "off" : "on" };
  return { type, value };
}

/** "on"/"off"/"true"/"40" into the value SystemRpc.setSystemControl expects for the type. */
export function controlValue(type, raw) {
  const text = String(raw).trim().toLowerCase();
  if (BOOLEAN_CONTROLS.has(type)) {
    if (["on", "true", "yes", "1", "enable", "enabled"].includes(text)) return true;
    if (["off", "false", "no", "0", "disable", "disabled"].includes(text)) return false;
    return undefined;
  }
  if (type === "powerMode") return POWER_MODES[text.replace(/[\s_]+/gu, "-").replace(/-mode$/u, "")];
  const n = Number(text.replace(/\s*(%|percent|per cent)$/u, ""));
  if (!Number.isFinite(n)) return undefined;
  // A level given as a share ("0.65" for 65 percent) is the percentage.
  return LEVEL_CONTROLS.has(type) && n > 0 && n < 1 ? Math.round(n * 100) : n;
}
const LEVEL_CONTROLS = new Set(["volume", "micVolume", "brightness"]);

export const CONTROLS_CLI = defineCliGroup({
  namespace: "controls",
  description: "Quick settings: volume, brightness, mute, Wi-Fi, Bluetooth, night light, power mode",
  commands: {
    status: { risk: "read", effect: { effect: "read" },
      description: "Volume, mic, brightness, network, battery, power; camera or microphone in use now (which apps)",
      intents: ["how bright", "what is the volume", "battery level", "is wifi on", "is bluetooth on", "is my camera on", "is the webcam in use", "which app is using my camera", "is anything using my microphone", "is anything listening through my mic"],
      to: () => ({ rpc: "SystemRpc.getSystemControls", params: {} }),
    },
    set: { allowance: asksAgain("changes how the computer behaves around the person"), risk: "local-write", effect: { effect: "change", target: (a) => (a?.type ? `settings:control.${a.type}` : null) },
      description: "Change a quick setting: a level in percent, or a switch on/off (mic off mutes the mic)",
      intents: ["turn up the volume", "turn down the volume", "set brightness", "volume level", "set the volume to", "brightness level", "screen brightness to", "make the screen bright", "make the sound quieter", "dim the screen", "mute", "unmute", "mute the sound", "silence the computer", "mute my mic", "turn my mic back on", "unmute the microphone", "turn off wifi", "turn on bluetooth", "night light", "power saver", "make the screen warmer", "warm screen colours", "screen colours back to normal"],
      args: z.object({
        type: z.enum(CONTROL_TYPES),
        value: z.string().min(1).describe("A number 0-100 (volume up to 150), +10/-10 to change it from where it is now, on/off, or balanced/power-saver/performance"),
      }).refine((a) => { const n = normalizeControl(a); return controlValue(n.type, n.value) !== undefined; }, "value does not fit the type: a number for volume/brightness, on/off for switches, or balanced, power-saver or performance for powerMode"),
      positional: ["type", "value"],
      examples: [{ cmd: "controls set brightness 60" }, { cmd: "controls set wifi off" }, { cmd: "controls set mic off" }],
      // "+10" / "-10": a change from where it is now, not a level (it set the volume to 10).
      to: (raw) => ((a) => (DEVICE_SWITCHES[a.type]
        ? { rpc: "SystemRpc.setSystemControl", params: { type: DEVICE_SWITCHES[a.type], value: !controlValue(a.type, a.value) } }
        : /^[+-]\d/u.test(String(a.value).trim()) && ["volume", "micVolume", "brightness"].includes(a.type)
        ? { rpc: "SystemRpc.adjustSystemControl", params: { type: a.type, by: Number(String(a.value).trim().replace(/%$/u, "")) } }
        // A level for volume, mic or brightness is set and read back (2026-12-06: "65 percent"
        // set 70 and was reported as done); switches and modes go straight through.
        : LEVEL_CONTROLS.has(a.type) ? { rpc: "SystemRpc.adjustSystemControl", params: { type: a.type, value: controlValue(a.type, a.value) } }
        : { rpc: "SystemRpc.setSystemControl", params: { type: a.type, value: controlValue(a.type, a.value) } }))(normalizeControl(raw)),
    },
  },
});
