// The Assistant's one tool, `os`. Files, the terminal, the voice and phone calls and
// every OS command are commands behind it (../commands); a profile decides which ones an agent
// may run. Each call translates into the operations the tool loop already decides and runs
// (sandbox, file scope, approvals and events are unchanged). If a command does not perform
// behind `os`, it can come out as a tool of its own here.
import { parseLooseObject } from "../commands/CommandRegistry.js";

const VIEW = {
  type: "object",
  description: "Keep the result small",
  properties: {
    limit: { type: "integer" },
    fields: { type: "array", items: { type: "string" } },
    search: { type: "string" },
  },
};

export const OS_TOOL = {
  type: "function",
  function: {
    name: "os",
    description: "Run an AppMageOS command in-process (milliseconds). cmd is the command, optionally CLI-style (\"calendar search dentist --limit 3\"); args holds structured or long values. \"help\", \"<namespace> --help\", \"<command> --help\" and \"search <words>\" discover commands.",
    parameters: {
      type: "object",
      properties: {
        cmd: { type: "string" },
        args: { type: "object", description: "The command's or entry's inputs as an object, e.g. {\"app\":\"files\",\"slot\":\"left\"}" },
        view: VIEW,
      },
      required: ["cmd"],
    },
  },
};

export const DIRECT_TOOLS = Object.freeze({ os: OS_TOOL });
export const DIRECT_TOOL_NAMES = new Set(Object.keys(DIRECT_TOOLS));

/**
 * Translates one `os` call. Returns `{ result }` (answered without an operation; `own`: only in our own words),
 * `{ ops: [{tool, args}], command, view }` (operations for the tool loop, in order), or
 * `{ run, ... }` from a native command.
 */
export async function resolveDirect(name, args = {}, { commands, grants, threadId, readRpc, notGrantedHint, appTarget } = {}) {
  let a = osCallInputs(args);
  // A view written inside args ({"args":{"search":"media","view":{...}}}) was sent to
  // the RPC, which ignored it, and the whole list came back too large to read. It is the call's view.
  if (!a.view && a.args && typeof a.args === "object" && a.args.view && typeof a.args.view === "object") {
    const { view, ...rest } = a.args;
    a = { ...a, args: rest, view };
  }
  if (name !== "os") return { result: { ok: false, code: "UNKNOWN_TOOL", error: `Unknown tool ${name}; use os.` } };
  const out = await commands.resolve({ cmd: a.cmd, args: a.args, view: a.view }, { grants, threadId, readRpc, notGrantedHint, appTarget });
  if (out.result) return { result: out.result, command: out.command, ...(out.own ? { own: true } : {}) };
  if (out.run) return { run: out.run, args: out.args, command: out.command, view: a.view };
  return { ops: out.ops, command: out.command, view: a.view, ...(out.readBack ? { readBack: out.readBack } : {}), ...(out.note ? { note: out.note } : {}),
    ...(typeof out.shown === "boolean" ? { shown: out.shown, app: out.app } : {}) };
}

const OS_KEYS = new Set(["cmd", "args", "view", "approval"]);
// Names a model wraps the inputs in. Not `input`: it is a real input of many entries (taskCreate).
const WRAPPERS = ["params", "parameters", "arguments", "inputs"];
const plainObject = (v) => v && typeof v === "object" && !Array.isArray(v);
const unwrap = (o) => {
  const keys = Object.keys(o);
  return keys.length === 1 && WRAPPERS.includes(keys[0]) && plainObject(o[keys[0]]) ? o[keys[0]] : o;
};

/**
 * An os call's inputs wherever the model put them. Voice turns sent
 * `do rpc:DesktopAppRegistryRpc.launchApp` and `do rpc:DesktopWindowRpc.placeWindow` with empty
 * params (2026-12-07 test laptop, g.pair.*, g.snap.*): inputs written as a JSON string in args, beside
 * cmd instead of inside args, or wrapped in {params: {...}} reached the entry as {}. All of them
 * are the same call.
 */
export function osCallInputs(call) {
  if (!plainObject(call)) return {};
  let inner = call.args;
  if (typeof inner === "string") inner = inner.trim() ? parseLooseObject(inner.trim()) || {} : {};
  inner = plainObject(inner) ? unwrap(inner) : {};
  let beside = Object.fromEntries(Object.entries(call).filter(([k]) => !OS_KEYS.has(k)));
  for (const key of WRAPPERS) {
    if (plainObject(beside[key])) { const { [key]: wrapped, ...rest } = beside; beside = { ...rest, ...wrapped }; }
  }
  if (!Object.keys(beside).length && inner === call.args) return call;
  const kept = Object.fromEntries(Object.entries(call).filter(([k]) => OS_KEYS.has(k) && k !== "args"));
  return { ...kept, args: { ...beside, ...inner } };
}
