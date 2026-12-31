// The monitors, one definition for os-cfg and the Assistant's `os` tool (CliGroup.js): how they are arranged and used
// together, their panels and picture, and a window sent to one of them. `<monitor>` everywhere: main, second, laptop,
// external, left, right, or a monitor's name.
import { z } from "zod";
import { findMonitor } from "../../../desktop/MonitorArrangement.js";
import { asksAgain, defineCliGroup } from "./CliGroup.js";

const own = asksAgain("changes what the person's own screens show");
const onOff = z.enum(["on", "off"]).optional();
const given = (values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
const changes = (target) => ({ allowance: own, risk: "local-write", verifies: true, effect: { effect: "change", target: () => target } });

/** The connector name of the monitor somebody means, or { error }. */
export async function monitorName(ctx, wanted) {
  const { monitors } = await ctx.readRpc("OSConfigurationRpc.getMonitors", {});
  return findMonitor(monitors || [], wanted);
}

/** An RPC that takes the connector name. */
const named = (rpc, params) => async (a, ctx) => {
  const { name, error } = await monitorName(ctx, a.monitor);
  return error ? { result: { ok: false, code: "DISPLAY_NOT_FOUND", error } } : { rpc, params: { monitor: name, ...params(a) } };
};

export const MONITORS_CLI = defineCliGroup({
  namespace: "monitors",
  description: "Displays: arrange, mirror, resolution, scale, their panels and picture, windows between them",
  docs: "agent.desktop",
  reference: "summary",
  commands: {
    list: { risk: "read", effect: { effect: "read" },
      description: "Connected displays: name, on or off, main, resolution, refresh, scale, rotation, position",
      intents: ["which monitors are connected", "what resolution is my screen", "how are my screens arranged"],
      to: () => ({ rpc: "OSConfigurationRpc.getMonitors", params: {} }),
    },
    set: { ...changes("settings:display.monitors"), quick: true,
      description: "Change one display: on/off, side of another, resolution, refresh, scale, rotation, main, mirror",
      intents: ["put the second monitor on the left", "turn off the external monitor", "make the big screen the main one", "set the monitor to 1440p", "rotate the second screen"],
      args: z.object({
        monitor: z.string().min(1).max(256).describe("main, second, laptop, external, left, right, or its name"),
        power: onOff.describe("switch the display on or off"),
        side: z.enum(["left", "right", "above", "below"]).optional().describe("where it stands beside another display"),
        of: z.string().max(256).optional().describe("that other display"),
        resolution: z.string().max(32).optional().describe("1920x1080, 1440p, 4k or highest; window: in a virtual machine, always the size of its window"), refresh: z.coerce.number().optional().describe("Hz"),
        scale: z.coerce.number().optional().describe("1.25 is 125%"), rotation: z.coerce.number().optional().describe("0, 90, 180 or 270"),
        main: z.boolean().default(false).describe("panel, dock and icons are there"), mirror: z.string().max(256).optional().describe("show the picture of this display"),
      }),
      positional: ["monitor"],
      examples: [{ cmd: "monitors set second --side left --of main" }, { cmd: "monitors set external --resolution 1440p --scale 1.25" }],
      to: ({ power, main, ...a }) => ({ rpc: "OSConfigurationRpc.setMonitor", params: { ...given(a), ...(power ? { on: power === "on" } : {}), ...(main ? { main: true } : {}) } }),
    },
    mode: { ...changes("settings:display.monitors"),
      description: "All displays together: first (laptop only), mirror, extend, or second (the others only)",
      intents: ["mirror my screen to the projector", "duplicate the display", "extend the desktop", "show only on the external monitor"],
      args: z.object({ mode: z.enum(["first", "mirror", "extend", "second"]) }), positional: ["mode"],
      examples: [{ cmd: "monitors mode mirror" }],
      to: (a) => ({ rpc: "OSConfigurationRpc.setDisplayMode", params: { mode: a.mode } }),
    },
    panels: { ...changes("settings:panel.monitors"),
      description: "Panels of a display that is not the main one: same, none or own",
      intents: ["remove the panel from the second monitor", "no panel on the second screen", "show the panel on both monitors", "only show this monitor's windows in the dock"],
      args: z.object({ monitor: z.string().min(1).max(256), panels: z.enum(["same", "none", "own"]).optional(), dockWindows: z.enum(["all", "monitor"]).optional().describe("whose windows its dock lists") }),
      positional: ["monitor", "panels"],
      examples: [{ cmd: "monitors panels second none" }],
      to: named("OSConfigurationRpc.setMonitorPanels", (a) => given({ panels: a.panels, dockWindows: a.dockWindows })),
    },
    picture: { ...changes("settings:display.monitors"),
      description: "Picture of a display: brightness, night light, variable refresh rate, 10-bit colour",
      intents: ["dim the external monitor", "no night light on the second monitor", "turn on variable refresh rate"],
      args: z.object({ monitor: z.string().min(1).max(256), brightness: z.coerce.number().int().min(0).max(100).optional(), nightLight: onOff, vrr: onOff, tenBit: onOff }),
      positional: ["monitor"],
      examples: [{ cmd: "monitors picture external --brightness 60" }],
      to: named("OSConfigurationRpc.setMonitorPicture", (a) => given({ brightness: a.brightness, ...Object.fromEntries(["nightLight", "vrr", "tenBit"].filter((key) => a[key]).map((key) => [key, a[key] === "on"])) })),
    },
    // For the terminal and `os`; the Assistant's catalogue leads to placeWindow, which also places on this monitor.
    move: { ...changes("desktop:windows"), catalogue: false,
      description: "Send a window to a display; without --app the window in front",
      intents: ["move this to the other screen", "move the window to the other monitor", "put it on the second screen"],
      args: z.object({ monitor: z.string().min(1).max(256), app: z.string().max(256).optional(), slot: z.string().max(32).optional().describe("part of that display, as left or full") }),
      positional: ["monitor"],
      examples: [{ cmd: "monitors move other" }, { cmd: "monitors move main --app files --slot left" }],
      // "left" is the display on that side of the window, which only the compositor knows.
      to: (a) => ({ rpc: "DesktopWindowRpc.placeWindow", params: given(a) }),
    },
  },
});
