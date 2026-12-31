// `avatar`: Spark, the 3D desktop avatar, one definition for os-cfg and the Assistant's `os` tool
// (CliGroup.js). Each command is one AiAgentRpc.controlAvatar action; the Assistant runs it through
// its own avatar_control tool (viaTool), os-cfg calls the RPC (with --wait, its action in os-cfg.js).
import { defineCliGroup, defined, num, asksAgain } from "./CliGroup.js";

const fraction = (v, name) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw new Error(`${name} is a fraction of the desktop, 0..1`); return n; };
const wait = [{ flag: "--wait", description: "Return when it has finished", assistant: false }, { flag: "--timeout <ms>", description: "Longest wait (default 60000)", assistant: false }];
/** One avatar action: the RPC's params, and the same params to the Assistant's avatar_control tool. */
const act = (spec) => ({ risk: "local-write", evidence: "result", allowance: asksAgain("speaks or moves in front of the person"), effect: "change", rpc: "controlAvatar", viaTool: (params) => ({ tool: "avatar_control", args: params }), ...spec });

export const AVATAR_CLI = defineCliGroup({
  namespace: "avatar",
  rpcClass: "AiAgentRpc",
  description: "Spark, the 3D desktop avatar (full control)",
  docs: "agent.avatar",
  reference: "summary",
  samples: { text: "Hello!", name: "wave", x: "0.5", y: "0.5" },
  commands: {
    say: act({ description: "Speak a line (lip-synced, with a bubble)", quick: true, args: ["text..."], rest: "text",
      options: [{ flag: "--voice <voice>", description: "Voice override" }, ...wait],
      params: (a) => defined({ action: "speak", text: Array.isArray(a.text) ? a.text.join(" ") : a.text, voice: a.voice }) }),
    move: act({ description: "Glide so the avatar's centre is at x,y (fractions of the desktop, 0..1), and hold there", args: ["x", "y"],
      options: [{ flag: "--duration <ms>", description: "Glide time in ms (default: walking speed)" }, { flag: "--hold <ms>", description: "Stay there this long (default 60000)" }, ...wait],
      params: (a) => defined({ action: "moveTo", x: fraction(a.x, "x"), y: fraction(a.y, "y"), durationMs: num(a.duration), holdMs: num(a.hold) }) }),
    gesture: act({ description: "Play a gesture: wave, cheer, point, shrug, dance, ... (point: --side or --at aims it)", quick: true, args: ["name"],
      options: [{ flag: "--side <side>", description: "point: left or right of the screen" },
        { flag: "--at <x,y>", description: "point: at this spot (fractions of the desktop, 0..1), from where the avatar stands" }, ...wait],
      params: (a) => {
        if (a.side && !["left", "right"].includes(a.side)) throw new Error("--side is left or right");
        const at = a.at ? String(a.at).split(",") : null;
        if (at && at.length !== 2) throw new Error("--at is x,y (fractions of the desktop)");
        return defined({ action: "gesture", gesture: a.name, side: a.side, ...(at ? { x: fraction(at[0], "x"), y: fraction(at[1], "y") } : {}) });
      } }),
    emotion: act({ description: "Show an emotion, e.g. happy, surprised, thinking", quick: true, args: ["name"], params: (a) => ({ action: "emotion", emotion: a.name }) }),
    expression: act({ description: "Set one raw face morph target (0..1)", args: ["name"], options: [{ flag: "--value <n>", description: "Weight 0..1", type: "number" }],
      params: (a) => defined({ action: "expression", expression: a.name, value: num(a.value) }) }),
    show: act({ description: "Show the avatar", params: () => ({ action: "show" }) }),
    hide: act({ description: "Hide the avatar", params: () => ({ action: "hide" }) }),
    away: act({ description: "Pop out for a while, then come back on its own", params: () => ({ action: "goAway" }) }),
  },
});
