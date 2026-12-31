// SandboxBlock -- says when a sandboxed command failed because of the sandbox, and names the
// narrowest escalation that would let it work (design §20.2), so the model asks for
// exactly that instead of retrying, guessing or asking for broad access.
//
//   write outside the writable folders  -> request_sandbox_access {kind:"write", target:<folder>}
//   read of a hidden path               -> request_sandbox_access {kind:"read",  target:<path>}
//   host refused by the network proxy   -> request_sandbox_access {kind:"host",  target:<host>}
//   session bus / display / devices     -> run_shell_command with unsandboxed: true
//   system calls the sandbox refuses     -> run_shell_command with unsandboxed: true
//   system files outside the home       -> run_privileged (root, the user's password)
import path from "node:path";
import { within, OUTSIDE_HOME_ROOTS } from "./AgentSandbox.js";
import { UNKNOWN_CALL_STATUS } from "./seccomp.js";
const PATH_ERROR = /(?:^|[\s'"`‘])(\/[^\s'"`’:]+)['"`’]?:?\s*(?:[^\n]*?:\s*)?(Read-only file system|Permission denied|No such file or directory|Operation not permitted)/gu;
const DESKTOP = /(?:Failed to connect to (?:the )?bus|Could not connect to (?:the )?(?:session )?bus|DBUS_SESSION_BUS_ADDRESS|cannot open display|Cannot open display|Failed to connect to Wayland display|WAYLAND_DISPLAY|XDG_RUNTIME_DIR not set|Failed to open \/dev\/|No such device)/u;

// The shell's own line about a program that ended this way, never the words inside a program's output.
const CALL_FILTER_LINE = /^(?:\S+: line \d+:\s+\d+ Bad system call\s.*|Bad system call(?:\s+\(core dumped\))?\s*)$/mu;

/** Whether the sandbox's call filter ended a program of this command, also when a later part of it succeeded. */
export function endedByCallFilter({ output = "", exitCode = null }) {
  return exitCode === UNKNOWN_CALL_STATUS || CALL_FILTER_LINE.test(String(output || ""));
}

/**
 * @param {{ output: string, plan: object, refusals?: Array<{host:string, reason?:string}>, command?: string, exitCode?: number }} input
 * @returns {null | { cause: string, kind: string, target?: string, reason: string, escalation: object }}
 */
export function detectSandboxBlock({ output = "", plan, refusals = [], command = "", exitCode = null }) {
  const text = String(output || "");
  // An os-cfg call that needs administrator rights: a shell cannot carry the user's password
  // grant, os_rpc_call can (one password per 5-minute window). Sandboxed or not.
  if (/\bos-cfg\b/u.test(command) && /(?:Administrator )?elevation is required|needs administrator rights/iu.test(text)) {
    const method = (command.match(/\bos-cfg\s+rpc\s+call\s+([A-Za-z][\w]*\.[A-Za-z][\w]*)/u) || [])[1] || null;
    return {
      cause: "administrator", kind: "administrator", ...(method ? { target: method } : {}),
      reason: "This os-cfg operation needs administrator rights, which a shell command cannot carry.",
      escalation: method ? { tool: "os_rpc_call", args: { method } } : { tool: "os_discover", args: { query: command.replace(/^.*?\bos-cfg\s+/u, "").slice(0, 80) } },
    };
  }
  if (!plan) return null;
  if (endedByCallFilter({ output: text, exitCode })) {
    return {
      cause: "program", kind: "unsandboxed",
      reason: "The Assistant's sandbox stopped this program: it uses system calls the sandbox doesn't know, as 32-bit programs do. A 64-bit version of the program works.",
      escalation: { tool: "run_shell_command", args: { command, unsandboxed: true } },
    };
  }
  const refused = refusals.find((r) => r?.host);
  if (refused || /Blocked by the Assistant sandbox:/u.test(text)) {
    const host = refused?.host || (text.match(/Blocked by the Assistant sandbox: [^\n]*?\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/iu) || [])[1];
    if (host) {
      return {
        cause: "network", kind: "host", target: host,
        reason: `The sandbox's network refused ${host}${refused?.reason ? ` (${refused.reason})` : ""}.`,
        escalation: { tool: "request_sandbox_access", args: { kind: "host", target: host } },
      };
    }
  }
  const home = plan.homeDir || "/";
  const hiddenHit = (p) => (plan.hidden || []).find((h) => within(p, h.path));
  for (const match of text.matchAll(PATH_ERROR)) {
    const p = path.normalize(match[1]);
    const error = match[2];
    const hidden = hiddenHit(p);
    if (hidden && !(plan.lifted || []).some((l) => within(p, l.path))) {
      return {
        cause: "hidden", kind: "read", target: hidden.path,
        reason: `${hidden.path} is hidden inside the sandbox (credentials, or a read rule of the profile).`,
        escalation: { tool: "request_sandbox_access", args: { kind: "read", target: hidden.path } },
      };
    }
    if (error === "No such file or directory") continue;
    if ((plan.writable || []).some((w) => within(p, w)) && !(plan.protectedPaths || []).some((q) => within(p, q))) continue;
    if ((plan.protectedPaths || []).some((q) => within(p, q))) {
      return {
        cause: "protected", kind: "unsandboxed", target: p,
        reason: `${p} stays read-only in the sandbox: it runs later outside it (shell startup files, git hooks/config, autostart).`,
        escalation: { tool: "run_shell_command", args: { command, unsandboxed: true } },
      };
    }
    if (within(p, home) || OUTSIDE_HOME_ROOTS.some((root) => within(p, root) && p !== root)) {
      const folder = /\.[^/]+$/u.test(path.basename(p)) || error !== "Read-only file system" ? path.dirname(p) : p;
      return {
        cause: "write", kind: "write", target: folder,
        reason: `${folder} is not writable in the sandbox (only ~/Assistant and the profile's writable folders are).`,
        escalation: { tool: "request_sandbox_access", args: { kind: "write", target: folder } },
      };
    }
    if (error === "Read-only file system" || error === "Permission denied") {
      return {
        cause: "system", kind: "root", target: p,
        reason: `${p} is a system path; changing it needs root.`,
        escalation: { tool: "run_privileged", args: { argv: ["…"] } },
      };
    }
  }
  if (DESKTOP.test(text)) {
    return {
      cause: "desktop", kind: "unsandboxed",
      reason: "The sandbox has no session bus, display or devices.",
      escalation: { tool: "run_shell_command", args: { command, unsandboxed: true } },
    };
  }
  return null;
}

/** One line for the tool result: what blocked it and the exact escalation to request. */
export function sandboxBlockAdvice(block) {
  if (!block) return null;
  if (block.cause === "administrator") {
    return `${block.reason} To proceed, ${block.escalation.tool === "os_rpc_call" ? `call os_rpc_call with method ${block.target} and the same parameters` : "find the matching RPC with os_discover and call it with os_rpc_call"}: it asks for the user's password once (a 5-minute window).`;
  }
  const how = block.escalation.tool === "request_sandbox_access"
    ? `call request_sandbox_access with ${JSON.stringify(block.escalation.args)} (the user or reviewer decides), then run the command again`
    : block.escalation.tool === "run_privileged"
      ? "use run_privileged with the exact command (needs the user's password)"
      : "run this same command with unsandboxed: true (the user or reviewer decides)";
  return `${block.reason} To proceed, ${how}. Ask for nothing broader.`;
}

// --- prediction: what a command will need, before it runs, so a plan can ask once ---

const WRITES_ALL_ARGS = new Set(["mkdir", "touch", "rm", "rmdir", "tee", "truncate", "shred"]);
const WRITES_LAST_ARG = new Set(["cp", "mv", "ln", "install", "rsync"]);
const OUTPUT_FLAGS = new Set(["-o", "--output", "-O", "--output-document", "-P", "--directory-prefix", "--output-dir", "-C", "--directory", "-d"]);

/**
 * Folders a command will write outside the sandbox's writable folders and hosts it will reach
 * that the sandbox's network does not allow. Heuristic and conservative: absolute and ~ paths
 * only; a miss is still caught by detectSandboxBlock when the command runs.
 * @returns {Array<{kind: "write"|"host", target: string, escalation: object}>}
 */
export function predictSandboxNeeds({ command = "", plan, builtInHosts = [], hostMatches = () => false }) {
  if (!plan) return [];
  const home = plan.homeDir || "/";
  const needs = new Map();
  const expand = (p) => {
    const v = String(p).replace(/^["']|["']$/gu, "");
    if (v === "~" || v.startsWith("~/")) return path.join(home, v.slice(1));
    if (v.startsWith("$HOME/")) return path.join(home, v.slice(5));
    return v.startsWith("/") ? path.normalize(v) : null;
  };
  const writable = (p) => (plan.writable || []).some((w) => within(p, w)) && !(plan.protectedPaths || []).some((q) => within(p, q));
  const addWrite = (raw, { isDir = false } = {}) => {
    const p = expand(raw);
    if (!p || writable(p)) return;
    if (!within(p, home) && !OUTSIDE_HOME_ROOTS.some((root) => within(p, root) && p !== root)) return; // system paths: run_privileged, not predicted here
    const folder = isDir ? p : path.dirname(p);
    if (folder === home || folder === "/" || writable(folder) && !isDir) return;
    needs.set(`write:${folder}`, { kind: "write", target: folder, escalation: { tool: "request_sandbox_access", args: { kind: "write", target: folder } } });
  };
  for (const match of String(command).matchAll(/(?:^|[^<>&\d])>>?\s*([^\s;&|]+)/gu)) addWrite(match[1]);
  for (const segment of String(command).split(/&&|\|\||[;|\n]/u)) {
    const words = segment.trim().split(/\s+/u).filter(Boolean);
    while (words.length && /^\w+=/u.test(words[0])) words.shift();
    if (words[0] === "sudo" || words[0] === "env" || words[0] === "command") words.shift();
    const name = path.basename(words[0] || "");
    const args = words.slice(1);
    const plain = args.filter((a) => !a.startsWith("-") && !/^[<>]/u.test(a));
    if (WRITES_ALL_ARGS.has(name)) plain.forEach((a) => addWrite(a, { isDir: name === "mkdir" || name === "rmdir" }));
    if (WRITES_LAST_ARG.has(name) && plain.length >= 2) addWrite(plain.at(-1));
    if (name === "git" && args[0] === "clone" && plain.length >= 3) addWrite(plain[2], { isDir: true });
    args.forEach((a, i) => {
      const [flag, inline] = a.includes("=") ? a.split(/=(.*)/su) : [a, null];
      if (!OUTPUT_FLAGS.has(flag)) return;
      const value = inline ?? args[i + 1];
      if (value) addWrite(value, { isDir: ["-P", "--directory-prefix", "--output-dir", "-C", "--directory", "-d"].includes(flag) });
    });
  }
  // Paths the sandbox hides (credentials, the profile's read rules) that the command names.
  for (const match of String(command).matchAll(/(?:^|[\s"'=])((?:~|\$HOME)?\/[^\s"';&|<>]+)/gu)) {
    const p = expand(match[1]);
    if (!p) continue;
    const hidden = (plan.hidden || []).find((h) => within(p, h.path));
    if (!hidden || (plan.lifted || []).some((l) => within(p, l.path))) continue;
    needs.set(`read:${hidden.path}`, { kind: "read", target: hidden.path, escalation: { tool: "request_sandbox_access", args: { kind: "read", target: hidden.path } } });
  }
  if (plan.network !== "all") {
    for (const match of String(command).matchAll(/\b(?:https?|wss?|git|ssh):\/\/(?:[^@/\s]+@)?([a-z0-9.-]+\.[a-z]{2,})/giu)) {
      const host = match[1].toLowerCase();
      if ([...builtInHosts, ...(plan.hosts || [])].some((p) => hostMatches(p, host))) continue;
      needs.set(`host:${host}`, { kind: "host", target: host, escalation: { tool: "request_sandbox_access", args: { kind: "host", target: host } } });
    }
  }
  return [...needs.values()];
}
