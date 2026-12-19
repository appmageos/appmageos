// `ui`: apps' live UI, one definition for os-cfg and the Assistant's `os` tool (CliGroup.js).
// targets / resolve / act are shared: the Assistant runs them through its own guarded tools
// (os_discover, os_semantic_ui and their approval); os-cfg calls UiControllerRpc on a session
// (--uid), in its actions (os-cfg.js). Selector-level automation, eval, login and the password
// prompt are os-cfg's alone; placing the Assistant's own window is the Assistant's alone.
import { z } from "zod";
import { defineCliGroup, asksAgain } from "./CliGroup.js";

const obj = z.record(z.any());
// No default value here: the generated catalogue must not record the UID of whoever generated it.
const uid = { flag: "--uid <uid>", description: "Target session UID (default: current user)" };

const TERMINAL_AUTOMATION = "Selector-level automation of any session's surfaces (--uid) for scripts and tests; the Assistant acts only through ui act's exact commands and controls.";
const NEVER_ASSISTANT = "Runs arbitrary JavaScript in a surface; never the Assistant's (it acts only through exact app commands and controls).";
const SECRET_GATE = "Types the owner's stored password into the real login screen or password dialog (dev images); a person's gate, never the Assistant's.";

const cliOnly = (reason, spec) => ({ surface: "cli-only", reason, noJson: true, ...spec });

export const UI_CLI = defineCliGroup({
  namespace: "ui",
  description: "Inspect and control registered web-native OS surfaces",
  docs: "agent.desktop",
  commands: {
    arrange: { allowance: asksAgain("rearranges the windows the person is using"),
      // Two of the person's apps side by side is DesktopWindowRpc.tileWindows (or
      // placeWindow per app); this one places the Assistant's own window beside an app.
      description: "Your own window beside an app, so the user can watch (two apps: tileWindows)",
      surface: "assistant-only", reason: "Places the Assistant's own window; a terminal has no Assistant window to place.",
      effect: { effect: "change", target: () => "ui:windows" },
      intents: ["let me watch", "work beside the app", "put yourself next to the app"],
      examples: [{ cmd: "ui arrange side-by-side --app org.appmage.Office" }],
      args: z.object({ layout: z.enum(["side-by-side", "app-focus", "split", "restore"]), app: z.string().optional(), secondApp: z.string().optional() }),
      positional: ["layout"],
      to: (a) => ({ tool: "arrange_windows", args: { layout: a.layout, app: a.app, second_app: a.secondApp } }),
    },
    targets: {
      description: "Live UI targets of open apps", risk: "read", effect: "read", noJson: true,
      args: z.object({ query: z.string().optional(), includeMenus: z.boolean().optional() }),
      cliOptions: [uid],
      to: (a) => ({ tool: "os_discover", args: { operation: "live_list", ...a } }),
    },
    resolve: {
      description: "Resolve one live UI target", risk: "read", effect: "read", noJson: true,
      examples: [{ args: { target: { app: "org.appmage.Office", control: "save" } } }],
      args: z.object({ target: obj.optional().describe("{ app, control | command, view, window }"), includeMenus: z.boolean().optional() }),
      cliOptions: [{ flag: "--app-id <appId>", description: "Stable built-in application ID" }, { flag: "--surface <surface>", description: "Surface kind/name" },
        { flag: "--window <windowInstanceId>", description: "Exact window instance" }, { flag: "--view <view>", description: "Current internal view or panel" },
        { flag: "--control <controlId>", description: "Required semantic control ID" }, { flag: "--command <commandId>", description: "Required semantic app command ID" },
        { flag: "--full", description: "Include the complete diagnostic live registration" }, uid],
      to: (a) => ({ tool: "os_discover", args: { operation: "live_resolve", target: a.target || {}, ...(a.includeMenus !== undefined ? { includeMenus: a.includeMenus } : {}) } }),
    },
    act: { allowance: asksAgain("presses any control of any app"),
      description: "Run one exact app command or control (approval)", risk: "local-write", effect: "destructive", noJson: true,
      cliAliases: ["semantic"],
      examples: [{ args: { target: { app: "org.appmage.Office" }, kind: "command", id: "office.writer.export-pdf", operation: "activate" } }],
      // A target given as an app id string ("org.appmage.Browser") is that app
      // (2026-12-07 run 153529, g.acct.clipboard: refused twice, then shell commands).
      args: z.object({ target: z.preprocess((v) => (typeof v === "string" && v.trim() ? { app: v.trim() } : v), obj), kind: z.enum(["command", "control"]), id: z.string().min(1),
        operation: z.enum(["activate", "set", "select", "toggle", "submit"]).optional(), value: z.any().optional() }),
      positional: ["target", "kind", "id"],
      cliOptions: [uid, { flag: "--timeout <ms>", description: "Operation timeout in milliseconds", default: "30000" }],
      docs: "agent.automation",
      to: (a) => ({ tool: "os_semantic_ui", args: a }),
    },
    surfaces: cliOnly(TERMINAL_AUTOMATION, { description: "List connected installer, login, shell, and app surfaces", risk: "read",
      noJson: false, options: [{ flag: "--compact", description: "List exact live identities and capability counts without full inventories" }, uid] }),
    "wait-ready": cliOnly(TERMINAL_AUTOMATION, { description: "Wait for one unambiguous, operationally ready UI instance; use controllerInstanceId when multiple windows exist", risk: "read",
      args: ["surface"], options: [uid, { flag: "--timeout <ms>", description: "Readiness timeout in milliseconds", default: "30000" }] }),
    batch: cliOnly(TERMINAL_AUTOMATION, { description: "Run a JSON action batch against a connected UI surface", risk: "local-write",
      args: [{ name: "file", path: "read" }], options: [{ flag: "--surface <surface>", description: "Surface or instance ID, such as install or app:settings", required: true }, uid,
        { flag: "--timeout <ms>", description: "Batch timeout in milliseconds (default 30000, at most 600000)", default: "30000" }] }),
    eval: cliOnly(NEVER_ASSISTANT, { description: "Run arbitrary JS in a connected UI surface for troubleshooting/state inspection -- has document/window/app (this surface's ApplicationClient) as locals, and its return value (must be JSON-serializable) is printed", risk: "privileged",
      args: [{ name: "codeOrFile", path: "read-or-key" }], options: [{ flag: "--surface <surface>", description: "Surface or instance ID, such as install, desktop, or app:settings", required: true }, uid,
        { flag: "--timeout <ms>", description: "Eval timeout in milliseconds (default 15000, at most 600000): raise it for code that waits on the person, e.g. an approval", default: "15000" }] }),
    login: cliOnly(SECRET_GATE, { description: "Log a user in through the real login screen (dev tooling; password from stdin, never argv). Idempotent; --switch logs another user out first", risk: "local-write",
      options: [{ flag: "--user <name>", description: "Account to log in", required: true }, { flag: "--password-stdin", description: "Read the password from stdin (required when stdin is not a terminal)" },
        { flag: "--switch", description: "If another user is logged in, log them out first (their unsaved work is lost)" }, { flag: "--timeout <ms>", description: "Overall timeout in milliseconds", default: "90000" }] }),
    "auth-prompt": cliOnly(SECRET_GATE, { description: "Dev images only: answer the open administrator password dialog by typing the password from stdin into it (the dev tooling behind `just instance auth-prompt`; never argv). --list shows open dialogs", risk: "privileged",
      options: [{ flag: "--user <name>", description: "Whose administrator prompt to answer", required: true }, { flag: "--password-stdin", description: "Read the password from stdin" },
        { flag: "--wait <seconds>", description: "How long to wait for the prompt to appear", default: "30" },
        { flag: "--expect <text>", description: "Refuse unless one of the prompt's action ids (elevation scopes) contains this text" },
        { flag: "--list", description: "Only list the dialogs the user's shell processes report (reads no password)" }] }),
  },
});
