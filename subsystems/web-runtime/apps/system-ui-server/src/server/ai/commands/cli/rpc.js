// `rpc`: one OS RPC method, exactly. `rpc call` is shared: the Assistant's goes through os_rpc_call
// (risk-checked per method, its approval); os-cfg's talks to a session's transport socket directly,
// with its own --uid, context and elevation flags (its action in os-cfg.js). Streams, the REPL and
// transpiling server code are os-cfg's alone.
import { z } from "zod";
import { defineCliGroup } from "./CliGroup.js";

// No default value here: the generated catalogue must not record the UID of whoever generated it.
const callUid = { flag: "--uid <uid>", description: "Target session UID (default: current user)" };
const uid = { flag: "--uid <uid>", description: "Target session UID (default: current user)" };
const DEBUGGER = "A terminal debugger on a session's transport socket (a live stream or a REPL); the Assistant calls one method at a time with rpc call.";

export const RPC_CLI = defineCliGroup({
  namespace: "rpc",
  description: "Directly call RPCs and stream events on the OS session runtime",
  commands: {
    call: {
      evidence: "result",
      description: "Call RpcClass.method with params", risk: "privileged", effect: "destructive",
      args: z.object({ method: z.string().regex(/^[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/u, "RpcClass.method"), params: z.record(z.any()).optional() }),
      positional: ["method", "params"],
      examples: [{ args: { method: "WallpaperRpc.getWallpapers", params: {} } }],
      cliOptions: [callUid, { flag: "--timeout <ms>", description: "Response timeout in milliseconds", default: "10000" },
        { flag: "--context <json>", description: "Typed RPC context JSON", default: "{}" },
        { flag: "--app-id <appId>", description: "Calling application identity", default: "user-session-server" },
        { flag: "--elevation-token <token>", description: "App-scoped elevation token (sent only in RPC context)" },
        { flag: "--elevate <scopes>", description: "Request comma-separated app-scoped elevation before the call" },
        { flag: "--password-stdin", description: "Read the elevation password from stdin (never argv)" },
        { flag: "--elevation-reason <reason>", description: "Reason shown for elevation", default: "Privileged os-cfg operation" },
        { flag: "--params-base64 <base64url>", description: "Base64url-encoded JSON params for shell-safe automation" },
        { flag: "--params-stdin", description: "Read the JSON params from standard input (for secrets such as a joining key: never argv)" }],
      noJson: true,
      to: (a) => ({ rpc: a.method, params: a.params || {} }),
    },
    events: { surface: "cli-only", reason: DEBUGGER, noJson: true, description: "Stream live events from the session runtime (Ctrl+C to stop)", risk: "read",
      options: [uid, { flag: "--filter <topic>", description: "Only show events matching this topic prefix" }, { flag: "--subscribe <topic>", description: "Send a subscribe request for this topic" }] },
    shell: { surface: "cli-only", reason: DEBUGGER, noJson: true, description: "Open an interactive RPC shell on the session runtime", risk: "privileged", options: [uid] },
    transpile: { surface: "cli-only", reason: "Rewrites the server's transpiled RPC files and reloads the runtime: a developer's build step, never an Assistant action.", noJson: true,
      description: "Transpile RPC source files to .transpiled.mjs (required for production mode)", risk: "privileged", args: [{ name: "[paths...]", path: "write" }],
      options: [{ flag: "--all", description: "Transpile all known RPC files in the OS runtime apps" }, { flag: "--reload", description: "Restart the session service after transpiling" }] },
  },
});
