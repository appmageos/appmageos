// `wallpaper`: the desktop background (WallpaperRpc), one definition for os-cfg and the Assistant's
// `os` tool (CliGroup.js). The person's words pick a picture by its measured look.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

export const WALLPAPER_CLI = defineCliGroup({
  namespace: "wallpaper",
  description: "Desktop background",
  docs: "agent.desktop",
  commands: {
    change: { allowance: asksAgain("a choice of taste, seen at once and not repeated"),
      risk: "local-write", effect: { effect: "change", target: () => "settings:wallpaper.desktop" }, quick: true, rest: "match",
      description: "Switch to another wallpaper; add the person's words (calm dark) for one that looks that way",
      intents: ["new background", "different wallpaper", "change background", "dark wallpaper", "calm background", "colourful wallpaper", "nature wallpaper"],
      args: z.object({ match: z.string().max(200).optional().describe("the person's words for the picture: dark/light/bright, calm/colourful, a colour, nature/space/city/ocean/abstract. Pictures are measured from their pixels; only one meeting every trait is chosen, else changed is false with the closest look") }),
      positional: ["match"],
      examples: [{ cmd: "wallpaper change" }, { cmd: "wallpaper change calm dark" }, { cmd: "wallpaper change bright colourful" }],
      to: (a) => ({ rpc: "WallpaperRpc.changeDesktopWallpaper", params: a.match ? { match: a.match } : {} }),
    },
    show: { description: "The current wallpapers (and the current picture's look, when measured)", risk: "read", effect: "read", to: () => ({ rpc: "WallpaperRpc.getWallpapers", params: {} }) },
    find: {
      description: "The wallpapers to choose from, with their measured look; words (dark, calm blue) keep matching ones", risk: "read", effect: "read", rest: "match",
      args: z.object({ match: z.string().max(200).optional().describe("the person's words for the picture"), online: z.boolean().default(false).describe("Include a page of the online collection"),
        limit: z.number().int().positive().max(200).default(24) }),
      positional: ["match"],
      to: (a) => ({ rpc: "WallpaperRpc.findWallpapers", params: { ...(a.match ? { match: a.match } : {}), online: a.online, limit: a.limit } }),
    },
  },
});
