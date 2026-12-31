// Power, one definition for os-cfg and the Assistant's `os` tool (CliGroup.js): the power
// state, the power mode, Suspend (refused where Allow suspend is off, warned on screen while a
// remote session is connected) and the Settings > Power options (the `power` settings group).
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const SETTINGS = ["allowSuspend", "keepAwakeRemote", "dimWhenIdle", "screenOffMinutes", "lockAfterScreenOff", "suspendOnBatteryMinutes", "suspendOnAcMinutes",
  "lidOnBattery", "lidOnAc", "powerButton", "showBatteryPercent", "lowBatteryWarning", "autoPowerSaver"];

/** A value as typed (os-cfg gives text): on/off and numbers become booleans and numbers. */
export function settingValue(raw) {
  const text = String(raw).trim().toLowerCase();
  if (["on", "true", "yes"].includes(text)) return true;
  if (["off", "false", "no"].includes(text)) return false;
  if (/^\d+$/u.test(text)) return Number(text);
  return String(raw).trim();
}

export const POWER_CLI = defineCliGroup({
  namespace: "power",
  description: "Power: power mode, suspend, screen and idle timers, lid, power button, battery",
  docs: "agent.desktop",
  commands: {
    status: { risk: "read", effect: { effect: "read" },
      description: "Power mode and modes offered, battery, lid, whether Suspend is allowed, power settings",
      intents: ["what power mode am i in", "is suspend allowed", "what does the lid do", "what does the power button do", "power settings", "will this computer sleep", "is it kept awake for remote"],
      to: () => ({ rpc: "PowerRpc.getState", params: {} }),
    },
    mode: { allowance: asksAgain("changes how the computer runs, or puts it to sleep"), risk: "local-write", verifies: true, effect: { effect: "change", target: () => "settings:control.powerMode" },
      description: "Set the power mode: performance, balanced or power-saver (power-profiles-daemon)",
      intents: ["performance mode", "balanced mode", "power saver mode", "battery saver", "switch to performance"],
      args: z.object({ mode: z.enum(["performance", "balanced", "power-saver"]) }), positional: ["mode"],
      examples: [{ cmd: "power mode power-saver" }],
      to: (a) => ({ rpc: "PowerRpc.setPowerMode", params: { mode: a.mode } }),
    },
    present: { allowance: asksAgain("changes how the computer runs, or puts it to sleep"), risk: "local-write", verifies: true, effect: { effect: "change", target: () => "settings:control.presentation" },
      description: "Presentation mode: screen stays on, no lock or notifications; 2 hours if no other display",
      intents: ["presentation mode", "i am presenting", "keep the screen on while i present", "stop presentation mode"],
      args: z.object({ state: z.enum(["on", "off"]) }), positional: ["state"],
      examples: [{ cmd: "power present on" }],
      to: (a) => ({ rpc: "PowerRpc.setPresentation", params: { on: a.state === "on" } }),
    },
    suspend: { allowance: asksAgain("changes how the computer runs, or puts it to sleep"), risk: "local-write", evidence: "result", effect: { effect: "change", target: () => "session:suspend" },
      description: "Suspend this computer; refused if not allowed, asks on screen during a remote session",
      intents: ["suspend", "put the computer to sleep", "sleep now", "suspend the computer"],
      to: () => ({ rpc: "PowerRpc.suspend", params: {} }),
    },
    set: { allowance: asksAgain("changes how the computer runs, or puts it to sleep"), risk: "local-write", effect: { effect: "change", target: (a) => (a?.setting ? `settings:power.${a.setting}` : null) },
      description: "Change one power setting (Settings > Power), e.g. screenOffMinutes 10 or lidOnAc nothing",
      intents: ["turn the screen off after", "suspend after", "when i close the lid", "power button does", "keep awake during remote sessions", "allow suspend", "show battery percentage"],
      args: z.object({
        setting: z.enum(SETTINGS),
        value: z.string().min(1).describe("on/off, a number of minutes (0 = never), or suspend/lock/nothing (lid), ask/suspend/poweroff/nothing (power button)"),
      }),
      positional: ["setting", "value"],
      examples: [{ cmd: "power set screenOffMinutes 10" }, { cmd: "power set lidOnAc nothing" }, { cmd: "power set allowSuspend off" }],
      to: (a) => ({ rpc: "OSConfigurationRpc.setSetting", params: { group: "power", key: a.setting, value: settingValue(a.value) } }),
    },
  },
});
