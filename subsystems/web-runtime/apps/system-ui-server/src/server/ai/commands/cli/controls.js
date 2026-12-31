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
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/u;
const SWITCH_KEYS = ["super-space", "alt-shift", "ctrl-shift", "caps-lock"];
/** "us,in(tam)" -> [{ layout: "us" }, { layout: "in", variant: "tam" }], or null. */
export function keyboardList(text) {
  const parts = String(text || "").split(",").map((part) => /^\s*([a-z0-9_]{2,20})\s*(?:\(([A-Za-z0-9_-]{1,40})\))?\s*$/u.exec(part));
  return parts.every(Boolean) && parts.length <= 4 ? parts.map(([, layout, variant]) => (variant ? { layout, variant } : { layout })) : null;
}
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
      intents: ["how bright", "what is the volume", "battery level", "how much battery is left", "is wifi on", "am I connected to the internet", "is bluetooth on", "is my camera on", "is the webcam in use", "which app is using my camera", "is anything using my microphone", "is anything listening through my mic"],
      to: () => ({ rpc: "SystemRpc.getSystemControls", params: {} }),
    },
    set: { allowance: asksAgain("changes how the computer behaves around the person"), risk: "local-write", effect: { effect: "change", target: (a) => (a?.type ? `settings:control.${a.type}` : null) },
      description: "Change a quick setting: a level in percent, or a switch on/off (mic off mutes the mic)",
      intents: ["turn up the volume", "make it louder", "turn down the volume", "turn the sound off", "set brightness", "volume level", "set the volume to", "brightness level", "screen brightness to", "make the screen bright", "make the screen brighter", "make the sound quieter", "dim the screen", "mute", "unmute", "mute the sound", "silence the computer", "mute my mic", "turn my mic back on", "unmute the microphone", "turn on wifi", "turn off wifi", "turn on bluetooth", "night light", "power saver", "warm screen colours", "screen colours back to normal"],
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
    "night-light": { allowance: asksAgain("changes how the computer behaves around the person"), risk: "local-write", effect: { effect: "change", target: () => "settings:night-light" },
      description: "Night light's warmth, and when the screen is warm (on or off is controls set nightLight)",
      intents: ["make the screen warmer", "night light less orange", "night light from 9 in the evening", "night light at sunset", "schedule night light", "night light all day"],
      args: z.object({
        warmth: z.coerce.number().int().min(2500).max(5500).optional().describe("Kelvin: 2500 is the warmest, 5500 nearly daylight"),
        schedule: z.enum(["always", "times", "sun"]).optional().describe("always, times (from/until) or sun (sunset to sunrise)"),
        from: z.string().regex(CLOCK).optional().describe("HH:MM in the evening"),
        until: z.string().regex(CLOCK).optional().describe("HH:MM in the morning"),
      }).refine((a) => Object.values(a).some((value) => value !== undefined), "say the warmth, the schedule or the times"),
      examples: [{ cmd: "controls night-light --warmth 3400" }, { cmd: "controls night-light --schedule times --from 21:00 --until 06:30" }],
      // Times alone mean the schedule with times.
      to: (a) => ({ rpc: "SystemRpc.setNightLight", params: { ...a, ...(!a.schedule && (a.from || a.until) ? { schedule: "times" } : {}) } }),
    },
    keyboard: { risk: "read", effect: { effect: "read" },
      description: "The keyboard layouts the person can type with, and the active one",
      intents: ["which keyboard layout is on", "what language does my keyboard type", "why do I get the wrong letters when I type"],
      to: () => ({ rpc: "OSConfigurationRpc.getActiveKeyboard", params: {} }),
    },
    "keyboard-switch": { allowance: asksAgain("changes what the keys of the keyboard type"), risk: "local-write", effect: { effect: "change", target: () => "settings:keyboard-layout.active" },
      description: "Type with another of the person's keyboard layouts now",
      intents: ["switch my keyboard to english", "type in tamil now", "change the keyboard language", "next keyboard layout"],
      args: z.object({ layout: z.string().min(1).max(80).describe("next, latin (the one with a-z), or a layout's code or name from controls keyboard") }),
      positional: ["layout"],
      examples: [{ cmd: "controls keyboard-switch next" }, { cmd: "controls keyboard-switch us" }],
      to: ({ layout }) => ({ rpc: "OSConfigurationRpc.switchKeyboardLayout", params: ["next", "latin"].includes(layout.trim().toLowerCase()) ? { [layout.trim().toLowerCase()]: true } : { layout } }),
    },
    "keyboard-layouts": { allowance: asksAgain("changes what the keys of the keyboard type"), risk: "local-write", effect: { effect: "change", target: () => "settings:keyboard-layout.layouts" },
      description: "Set the full list of keyboard layouts (name the ones to keep too) and the key that switches",
      intents: ["add a tamil keyboard", "add a second keyboard layout", "remove the russian keyboard", "switch keyboard layouts with alt shift", "use a german keyboard"],
      args: z.object({
        layouts: z.string().min(2).max(200).describe("XKB codes, first one first, with a variant in brackets: us,in(tam)"),
        switchKey: z.enum(SWITCH_KEYS).optional().describe("The key that goes to the next layout"),
      }).refine((a) => keyboardList(a.layouts) !== null, "one to four XKB codes such as us,in(tam),ara"),
      positional: ["layouts", "switchKey"],
      examples: [{ cmd: "controls keyboard-layouts us,in(tam)" }, { cmd: "controls keyboard-layouts us,ru alt-shift" }],
      to: ({ layouts, switchKey }) => ({ rpc: "OSConfigurationRpc.setKeyboardLayouts", params: { layouts: keyboardList(layouts), ...(switchKey ? { switchKey } : {}) } }),
    },
  },
});
