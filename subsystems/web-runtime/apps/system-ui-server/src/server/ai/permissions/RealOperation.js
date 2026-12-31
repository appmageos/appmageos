// Which operations one call really runs, and with which inputs. Some methods only pass another operation on:
// a semantic app command, an installed app's command, a search result's action, a batch of page steps. Both
// input gates (files: PathGate.js, web addresses: Destinations.js) and the risk class judge the operation
// inside, never the wrapper, whichever way the call is written: a tool, an RPC, an os-cfg line, a program in the
// sandbox. A method that runs another operation is added to WRAPPERS with what it runs;
// tests/real-operation-class.test.js holds every one of them, on every route, to the class of the direct call.
export const RPC_TOOLS = new Set(["os_rpc_call"]);

/** What a session or power action really is. */
const SESSION_ACTIONS = Object.freeze({
  reboot: { id: "rpc:SystemRpc.reboot", params: {} },
  poweroff: { id: "rpc:SystemRpc.powerOff", params: {} },
  shutdown: { id: "rpc:SystemRpc.powerOff", params: {} },
  power_button: { id: "rpc:SystemRpc.powerOff", params: {} }, // what the button does is a setting: the most it may do
  suspend: { id: "rpc:PowerRpc.suspend", params: {} },
  idle_suspend: { id: "rpc:PowerRpc.suspend", params: {} },
  lock: { id: "rpc:SystemRpc.lockSession", params: {} },
  // Ends every program of the person, and has no method of its own.
  logout: { id: null, params: {}, risk: "destructive" },
});
const sessionAction = (action) => (Object.hasOwn(SESSION_ACTIONS, String(action)) ? SESSION_ACTIONS[action] : null);

/** The inputs that hold a program to run. Text that is JSON is looked into: a launch's `tab` is an intent. */
const COMMAND_INPUT = /^(?:command|command_?line|cmd|exec|argv|script)$/iu;
export function commandIn(params, depth = 0) {
  if (!params || typeof params !== "object" || depth > 4) return undefined;
  for (const [name, value] of Object.entries(params)) {
    if (COMMAND_INPUT.test(name) && (typeof value === "string" ? value.trim() : Array.isArray(value) && value.length)) return [value].flat().join(" ");
    let inner = value;
    if (typeof value === "string" && /^\s*[{[]/u.test(value)) try { inner = JSON.parse(value); } catch { continue; }
    const found = commandIn(inner, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A search result's action opens what its payload names; a result without one is named by its id. */
function searchAction(params) {
  const id = String(params.itemId ?? "");
  return { ...params, file: id.replace(/^(?:[\w-]+:)?(?:path:)?/u, "") };
}
const rawId = (params) => String(params?.itemId ?? "").replace(/^[^:]*:/u, "");

/**
 * The app of a command: the target's, or the one its surface names. A target may name neither, and a part of an app
 * shown on the desktop's own surfaces answers under those: then it is ANY_APP, and the command is judged as the strictest
 * one of that name (commandsNamed).
 */
export const ANY_APP = "*";
const appOf = (target) => target?.appId || /^app:([^:]+)$/u.exec(String(target?.surface ?? ""))?.[1] || ANY_APP;
// Reading a state is that state's own operation: what it holds is declared there, not at the reader all states share.
const STATE_READ = "app.state.read";
const semantic = (target, operation) => (operation?.kind === "command" && operation.id === STATE_READ && typeof operation.value?.id === "string"
  ? { id: `app:${appOf(target)}:${operation.value.id}`, params: operation.value.input, target } : operation?.kind === "command"
  ? { id: `app:${appOf(target)}:${operation.id}`, params: operation.value, target }
  : { id: null, control: true, params: { value: operation?.value } });

/** The name of the app command an id is, whatever the app; null for any other operation. */
export const commandNameOf = (id) => /^app:[^:]+:(.+)$/u.exec(id || "")?.[1] ?? null;

/**
 * What a catalogue (id -> anything) holds for an app command: its own entry, or every app's command of that name when
 * the app isn't told or doesn't have it.
 */
export function commandsNamed(id, entries) {
  if (entries.has(id)) return [entries.get(id)];
  const name = commandNameOf(id);
  return name === null ? [] : [...entries].filter(([other]) => commandNameOf(other) === name).map(([, entry]) => entry);
}

/** The methods that run another operation, and which one: [operation], or null when this call runs none. */
export const WRAPPERS = Object.freeze({
  "AppBackendRpc.runCommand": (params) => [{ id: `app:${params?.appId}:${params?.command}`, params: params?.input, own: true }],
  "UiControllerRpc.executeSemantic": (params) => [semantic(params?.target, params?.operation)],
  "UiControllerRpc.runBatch": (params) => {
    return Array.isArray(params?.steps) ? params.steps.map((step) => (step?.action === "semantic" ? semantic({ surface: params.surface }, step)
      : { id: null, control: true, params: step, ...(typeof step?.code === "string" ? { code: step.code } : {}) })) : null;
  },
  "OmniSearchRpc.executeAction": (params) => {
    const found = { id: "rpc:OmniSearchRpc.executeAction", params: searchAction(params || {}) };
    // A result of the command list starts a Terminal with that command.
    if (params?.providerId === "commands") return [{ ...found, code: String(params?.payload?.command || rawId(params)) }];
    const session = params?.providerId === "system" ? sessionAction(params?.payload?.shortcutAction || rawId(params)) || sessionAction(params?.itemId) : null;
    return session ? [found, session] : [found];
  },
  "DesktopWindowRpc.triggerShortcut": (params) => [sessionAction(params?.action)],
  "DesktopSessionRpc.requestAction": (params) => [sessionAction(params?.action)],
  "SessionEndRpc.schedule": (params) => [sessionAction(params?.action)], // later, but it is what finally runs
});

/**
 * @returns {{ id: string|null, params: any, control?: true, code?: string, risk?: string }[]} `id` as the catalogue
 *   names it, null when it can't be told; `control`: a value put into one control of a page; `code`: a script or
 *   command line it runs; `risk`: the class of an operation the catalogue has no entry for
 */
export function realOperations(toolName, args = {}) {
  if (toolName === "os_semantic_ui") return [withCode(semantic(args?.target, args))];
  if (!RPC_TOOLS.has(toolName)) return [];
  const method = String(args?.method ?? "");
  const params = args?.params;
  const inside = Object.hasOwn(WRAPPERS, method) ? WRAPPERS[method](params)?.filter(Boolean) : null;
  return (inside?.length ? inside : [{ id: `rpc:${method}`, params }]).map(withCode);
}

/** An installed app's own command (`own`) means by "command" what it likes; it can't start a program. */
function withCode({ own, ...operation }) {
  const code = operation.code ?? (own ? undefined : commandIn(operation.params));
  return code === undefined ? operation : { ...operation, code };
}

/** Whether a call hands over a program to run, itself or in what it passes on. */
export const startsProgram = (toolName, args) => realOperations(toolName, args).some((operation) => operation.code !== undefined);
