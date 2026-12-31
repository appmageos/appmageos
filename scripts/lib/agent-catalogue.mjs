// TASK-640: the agent capability catalogue, built from the generated contracts and the agent's
// command packs. Nothing here is written per capability: every entry comes from the owning code.
//
// Sources:
//   cmd:<path>          a command the agent and os-cfg run (packs; os-cfg joins in a later step)
//   app:<appId>:<id>    a command an app declares (TASK-518 `command(metadata, execute)`)
//   rpc:<Class.method>  a backend method, visible only when no command covers it
//   ui:<appId>:<id>     a semantic UI control; chosen only when the person wants to see it done
//
// The rules (docs: agent-capability-catalogue-and-full-coverage.md §3-§5):
//   - every entry has a description and a risk;
//   - a change verifies itself (`verifies: true`, or an app command's `verify`) or names a `check`
//     (explicit, or a getter paired by name: setX -> getX);
//   - an RPC a command calls is hidden behind that command; `agent: false` hides it outright.
// `problems` lists every entry that breaks a rule; `enforce` turns the listed ids into a hard
// failure (the core slice first, then everything).

import { CLOSED_FOR } from "./closed-for.mjs";
import { claimedMarks, declaredInputs, undeclaredInputs } from "./input-shapes.mjs";
import { classifyRisk } from "../../subsystems/web-runtime/apps/system-ui-server/src/core/agent-risk.js";
import { isPermissionTag, SYSTEM_ONLY } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/permissions/AppPermissions.js";
import { PATH_MODES, pathMode } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/permissions/DeclaredPaths.js";
import { settingParent, settingConditions } from "../../subsystems/web-runtime/apps/system-ui-server/src/server/helpers/os-config/SettingsSchema.js";

/** What an app command may declare as its risk (ComponentCapabilities.js DECLARED_RISKS). */
export const APP_COMMAND_RISKS = Object.freeze(["read", "local-write", "outward", "destructive", "privileged"]);

/**
 * TASK-682 (app-spec §11.3): every app command says what the Assistant needs before running it,
 * as RPC methods name their permission. A missing or unknown risk is a generator error.
 */
export function appCommandRiskProblems(commands = []) {
  const problems = [];
  for (const command of commands) {
    if (command.kind !== "feature-command") continue;
    const where = `${command.id} (${command.source}${command.field ? ` ${command.field}` : ""})`;
    if (command.risk === undefined) problems.push(`${where}: no risk (add risk: "read" | "local-write" | "outward" | "destructive" to its command() metadata)`);
    else if (!APP_COMMAND_RISKS.includes(command.risk)) problems.push(`${where}: unknown risk "${command.risk}" (one of ${APP_COMMAND_RISKS.join(", ")})`);
    else if (command.everyday && command.risk !== "local-write") problems.push(`${where}: an everyday command is a local change, so its risk is "local-write"`);
    if (command.runsCode !== undefined) problems.push(...runsCodeProblems([{ ...command, id: where }]));
  }
  return problems;
}

/** Risks a code-running operation may carry: each one asks before it runs. */
export const RUNS_CODE_RISKS = Object.freeze(["outward", "destructive", "privileged"]);

/**
 * An operation that runs arbitrary code (a terminal's input, exec in a machine, a native
 * command) marks itself `runsCode: true`. It can never be a local write or an everyday control,
 * so the Assistant asks the person for each one (security review 2026-12-07: terminal input was
 * local-write, so Auto mode ran shell commands -- including os-cfg calls closed to the Assistant
 * -- without asking). Returns one line per operation that breaks this.
 */
export function runsCodeProblems(items = []) {
  const problems = [];
  for (const item of items) {
    if (item.runsCode === undefined) continue;
    if (item.runsCode !== true) { problems.push(`${item.id}: runsCode may only be true`); continue; }
    const risk = item.risk ?? item.declaredRisk;
    if (!RUNS_CODE_RISKS.includes(risk)) problems.push(`${item.id}: runs code, so its risk must be one of ${RUNS_CODE_RISKS.join(", ")} (not "${risk ?? "none"}")`);
    if (item.everyday) problems.push(`${item.id}: runs code, so it can't be an everyday control`);
  }
  return problems;
}

/**
 * TASK-682 phase 3: every RPC method names its permission (AppPermissions.js), and a privileged
 * one is system-only. Returns one line per method that breaks this; the generator fails on any.
 */
export function permissionProblems(methods = []) {
  const problems = [];
  for (const method of methods) {
    if (!method.permission) problems.push(`${method.id}: no permission (add permission: "<tag>" to its @rpcMethod; "system-only" when no installed app may call it)`);
    else if (!isPermissionTag(method.permission)) problems.push(`${method.id}: unknown permission "${method.permission}" (see src/server/permissions/AppPermissions.js)`);
    else if (method.risk === "privileged" && method.permission !== SYSTEM_ONLY) problems.push(`${method.id}: privileged, so its permission must be "${SYSTEM_ONLY}", not "${method.permission}"`);
  }
  return problems;
}

const CHANGE = new Set(["local-write", "outward", "destructive", "privileged"]);
const SEVERITY = { read: 0, "local-write": 1, outward: 2, destructive: 3, privileged: 4 };
// The engine's own tools (not capabilities): what each can do at worst, or, for a tool that does several
// things, what each of its actions does. A tool or an action that is not listed fails the build.
const TOOL_RISK = {
  shell_read_output: "read", shell_list_jobs: "read", permissions_status: "read", projects_read: "read",
  read_file: "read", list_directory: "read", search_files: "read", web_search: "read", web_fetch: "read",
  search_memory: "read", search_conversation_history: "read", read_conversation: "read", os_discover: "read",
  check_permission: "read", list_agents: "read", wait_agents: "read", secret_list: "read",
  write_file: "destructive", edit_file: "destructive", delete_file: "destructive", run_shell_command: "destructive",
  type_into_job: "destructive", run_privileged: "privileged", os_rpc_call: "destructive", os_semantic_ui: "destructive",
  actions: "destructive", secret_type: "destructive", voip_call: "outward",
  // As the VoipRpc methods: what reaches the other person or line is outward.
  phone_call: { dial: "outward", plan: "outward", replan: "outward", dtmf: "outward", transfer: "outward",
    hangup: "local-write", hold: "local-write", resume: "local-write", "plan-stop": "local-write", wait: "local-write",
    handoff: "local-write", consult: "local-write", report: "local-write", status: "read", "plan-status": "read" },
  // A new trigger may start a program of its own (type "monitor").
  manage_triggers: { create: "destructive", cancel: "local-write", list: "read" },
  // Words for a background agent; the agent of a phone call says them to the other person.
  send_message: "outward", followup_task: "outward", interrupt_agent: "outward",
  // What a background agent then does asks for itself. A stopped or closed one can be resumed.
  spawn_agent: "local-write", stop_agent: "local-write", resume_agent: "local-write", close_agent: "local-write",
  update_agent: "local-write", report_to_parent: "local-write",
  // What a job had not saved is lost; what is typed into one can be any command.
  shell_kill_job: "destructive", shell_write_stdin: "destructive",
  // The yes covers the steps it names, whatever they do; the sandbox's can open a host.
  request_permissions: "destructive", request_sandbox_access: "outward", grant_file_scope: "local-write",
  projects_write: "destructive", creator_context: "read",
  arrange_windows: "local-write", end_voice: "local-write", show: "local-write", avatar_control: "local-write",
  // TASK-691: a filled password is seen by the page's own scripts at once; a generated one is
  // stored; a shown one is on the person's screen only.
  secret_fill: "outward", secret_generate: "local-write", secret_show: "local-write",
};
const EFFECT_RISK = { read: "read", change: "local-write", outward: "outward", destructive: "destructive" };
/** What a command says of itself: its risk, else the class of its effect. */
const declaredRisk = (command) => command.risk || EFFECT_RISK[typeof command.effect === "string" ? command.effect : command.effect?.effect] || null;
/** The class of one tool call; without a readable action, that of the tool's worst one. Undefined when it is not listed. */
function toolRisk({ tool, action }) {
  const listed = Object.hasOwn(TOOL_RISK, tool) ? TOOL_RISK[tool] : undefined;
  if (typeof listed !== "object") return listed;
  if (action === null) return maxRisk(Object.values(listed));
  return Object.hasOwn(listed, action) ? listed[action] : undefined;
}
const VERBS = /^(set|save|update|toggle|enable|disable|change|apply|configure)/u;
// What a change's result proves when nothing persists to read back (TASK-640 §3): an event
// (sent, dialled, rebooted, synced) or the thing it produced (a file, a job, an output). Decided
// from the method's verb; an explicit `evidence`, `check` or `agent: false` in the code wins.
const EVENT_VERBS = /^(send|reply|quickReply|submitReply|dial|agentDial|answer|hangup|reject|transfer|hold|holdAndAnswer|endAndAnswer|swap|sendDtmf|reboot|powerOff|shutdown|lockSession|print|trigger|invoke|simulate|sync|syncNow|refresh|reload|retry|resync|cancel|duck|unduck|play|seek|stopAll|stopPlay|stopTrack|pauseTrack|resumeTrack|playTrack|playFile|playSound|playVoice|grab|ungrab|sendKey|resize|scan|cancelScan|launch|open|openUrl|openSettings|exec|executeAction|respond|mark|record|captureMark|captureStart|captureStop|apply|applyNow|start|stop|restart|reset|pause|unpause|resume)/u;
const PRODUCES_VERBS = /^(generate|render|capture|take|export|compress|extract|download|pull|import|prepare|create|add|save|write|copy|duplicate|clone|install|update|upgrade)/u;
export function evidenceOf(name) {
  if (EVENT_VERBS.test(name)) return "event";
  if (PRODUCES_VERBS.test(name)) return "result";
  return null;
}

/**
 * The catalogue fields an @rpcMethod declares (§3.1), read the same way for system and
 * app-private RPCs. `code` is the method body (plus the service methods it calls): one that
 * returns `verified` confirms itself.
 */
/**
 * The source with its // line comments taken out (not inside strings). A comment in an intents
 * list with an apostrophe in it ("the Assistant's own window") opened a quote that never closed,
 * and the whole list was silently dropped (2026-12-08, restoreWindowLayout).
 */
export function withoutLineComments(source) {
  let out = "";
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === "\\") { out += source[i + 1] ?? ""; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

export function catalogueFields(rawMetadata, code = "") {
  const metadata = withoutLineComments(rawMetadata);
  // A whole quoted string, so the other quote may appear inside it ("what's on my clipboard").
  const QUOTED = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/gu;
  const unquote = (m) => (m[1] ?? m[2]).replace(/\\(.)/gu, "$1");
  const list = (key) => {
    const body = metadata.match(new RegExp(`\\b${key}\\s*:\\s*\\[((?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\]"'])*)\\]`, "u"))?.[1];
    return body ? [...body.matchAll(QUOTED)].map(unquote) : [];
  };
  const text = (key) => {
    const m = metadata.match(new RegExp(`\\b${key}\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*')`, "u"));
    return m ? unquote([...m[1].matchAll(QUOTED)][0]) || null : null;
  };
  const flag = (key, value) => new RegExp(`\\b${key}\\s*:\\s*${value}\\b`, "u").test(metadata);
  const intents = list("intents");
  const check = text("check");
  const evidence = text("evidence");
  if (evidence && evidence !== "event" && evidence !== "result") throw new Error(`evidence must be "event" or "result", not "${evidence}"`);
  const returns = text("returns");
  if (returns && returns !== "own") throw new Error(`returns may only be "own", not "${returns}"`);
  const { asksPerson, asksPersonWhen } = asksPersonIn(metadata);
  if (asksPerson && flag("agent", "false")) throw new Error("agent: false and asksPerson: a method is closed to the Assistant or asks a person, not both");
  if (asksPerson && flag("everyday", "true")) throw new Error("everyday and asksPerson: it can't both run unasked and ask each time");
  const closed = text("closed");
  if (closed && !Object.hasOwn(CLOSED_FOR, closed)) throw new Error(`closed may be ${Object.keys(CLOSED_FOR).join(", ")}, not "${closed}"`);
  if (closed && !flag("agent", "false")) throw new Error("closed says why agent: false");
  // What of the person's a read shows (PrivateReads.js): said here, or by its app permission.
  const said = text("private");
  if (said && said !== "none" && !PRIVATE_KINDS.includes(said)) throw new Error(`private may be ${PRIVATE_KINDS.join(", ")} or none, not "${said}"`);
  const shows = said || (text("risk") === "read" ? PRIVATE_PERMISSIONS[text("permission")] : null);
  const paths = declaredInputs(metadata, "paths");
  const destinations = declaredInputs(metadata, "destinations");
  const loses = declaredInputValues(metadata, "loses"), localWhen = declaredInputValues(metadata, "localWhen");
  return {
    ...(paths ? { paths } : {}),
    ...(destinations ? { destinations } : {}),
    ...(returns ? { returns } : {}),
    ...(shows && shows !== "none" ? { private: shows } : {}),
    ...(asksPerson ? { asksPerson } : {}),
    ...(asksPersonWhen ? { asksPersonWhen } : {}),
    ...(closed ? { closed } : {}),
    ...(loses ? { loses } : {}),
    ...(localWhen ? { localWhen } : {}),
    ...(intents.length ? { intents } : {}),
    ...(check ? { check } : {}),
    ...(flag("verifies", "true") || /\bverified\s*:/u.test(code) ? { verifies: true } : {}),
    ...(flag("everyday", "true") ? { everyday: true } : {}),
    ...(evidence ? { evidence } : {}),
    ...(flag("agent", "false") ? { agent: false } : {}),
  };
}

/** The declaration of core/asks-person.js as the catalogue holds it: the os tool's command or true, and whether only some inputs ask. */
function asksPersonIn(metadata) {
  const at = /\basksPerson\s*:\s*/u.exec(metadata);
  if (!at) return {};
  const rest = metadata.slice(at.index + at[0].length);
  const quoted = (source) => /^"((?:[^"\\]|\\.)*)"/u.exec(source)?.[1] ?? null;
  if (/^true\b/u.test(rest)) return { asksPerson: true };
  if (rest.startsWith('"')) {
    const command = quoted(rest);
    if (!(command?.length > 5)) throw new Error("asksPerson names the os tool's command that asks the person, or is true");
    return { asksPerson: command };
  }
  if (/^\(?[\w{}:, ]*\)?\s*=>/u.test(rest)) return { asksPerson: true, asksPersonWhen: true };
  if (rest.startsWith("{")) {
    let depth = 0, end = 0;
    for (const token of rest.matchAll(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[{}]/gu)) { if (token[0] === "{") depth += 1; else if (token[0] === "}") depth -= 1; if (!depth) { end = token.index; break; } }
    const body = rest.slice(1, end);
    const command = quoted(/\bcommand\s*:\s*(".*)/su.exec(body)?.[1] ?? "");
    return { asksPerson: command || true, ...(/(?:^|[\s,])when\s*[:(]/u.test(body) ? { asksPersonWhen: true } : {}) };
  }
  throw new Error("asksPerson is true, the os tool's command, a function of the inputs, or { command, when, says }");
}

/** A method whose text says that the person agreed first has to ask them (`asksPerson`), be closed, or be a read. */
const SAYS_AGREED = /\b(?:after|once|when|with) the (?:person|user)(?:'s| has| have)? (?:agreed|agrees|approved|approves|approval|said yes|says yes|confirmed|confirms|own yes|consent)\b|\bask the (?:person|user), then\b/iu;
export function agreedProblems(methods, blocked = () => false) {
  return methods.filter((method) => SAYS_AGREED.test(method.says || "") && !method.asksPerson && method.agent !== false && method.risk !== "read" && !blocked(method.id))
    .map((method) => `${method.id}: its text says the person agrees first; declare asksPerson (core/asks-person.js), so that they really are asked`);
}

const PRIVATE_KINDS = ["mail", "chats", "calls", "clipboard", "terminal", "notifications", "history"];
const PRIVATE_PERMISSIONS = { "mail.read": "mail", "messages.read": "chats", "clipboard.read": "clipboard" };
/** `loses: { onConflict: "replace", createOnly: false }` or `localWhen: { ... }` of an RPC method, as plain data (permissions/Loses.js, LocalWhen.js). */
function declaredInputValues(metadata, field) {
  const body = metadata.match(new RegExp(`\\b${field}\\s*:\\s*\\{([^}]*)\\}`, "u"))?.[1];
  if (body === undefined) return null;
  const pairs = [...body.matchAll(/(\w+)\s*:\s*(?:"([^"]*)"|(true|false))/gu)];
  if (!pairs.length || body.replace(/(\w+)\s*:\s*(?:"[^"]*"|true|false)/gu, "").replace(/[\s,]/gu, "")) throw new Error(`${field} takes input names with a text, true or false, not "{${body.trim()}}"`);
  return Object.fromEntries(pairs.map(([, name, text, flag]) => [name, text ?? flag === "true"]));
}

/** Inputs whose value decides whether what was there is lost. */
const LOSING_INPUT = /^(?:onConflict|replace|overwrite|discardChanges|force(?:Overwrite|Replace))$/u;
/**
 * Operations that can lose what the person had, by an input, and don't say so. One that asks the person whatever its inputs
 * needs no `loses`.
 * @param {Array<{ id: string, risk: string, agent?: boolean, loses?: object, inputs?: string[], texts?: string[] }>} items
 *   `inputs`: the names of its inputs; `texts`: those that hold any text ("replace" with what), which decide nothing
 */
export function lossProblems(items) {
  return items.flatMap((item) => {
    const names = item.inputs || [];
    const unknown = Object.entries(item.loses || {}).map(([name, value]) => (name === "replaces" ? value : name)).filter((name) => !names.includes(name));
    if (unknown.length) return [`${item.id}: loses names ${unknown.join(", ")}, which is not an input of it`];
    const found = names.filter((name) => LOSING_INPUT.test(name) && !item.texts?.includes(name));
    if (!found.length || item.loses || item.agent === false || ["outward", "destructive", "privileged"].includes(item.risk)) return [];
    return [`${item.id}: with "${found[0]}" it can lose what was there; say when: loses: { ${found[0]}: <value> }`];
  });
}

/**
 * `localWhen` that says nothing or too much: it is for an operation that asks because it reaches others ("outward"), and
 * names yes/no inputs of it (`switches`) that are off.
 */
export function localWhenProblems(items) {
  return items.filter((item) => item.localWhen).flatMap((item) => {
    if (item.risk !== "outward" || item.loses || item.sensitive || item.runsCode) return [`${item.id}: localWhen is only for an operation that is "outward" and nothing else`];
    return Object.entries(item.localWhen).filter(([name, value]) => !item.switches?.includes(name) || ![true, false, "not on"].includes(value))
      .map(([name]) => `${item.id}: localWhen names ${name}; use a yes/no input with true or false (given so) or "not on" (false or left out)`);
  });
}

const DESTINATION_MODES = ["fetch", "none"];
// Operations that hand files or messages on: what their open inputs may hold is always declared.
const HANDS_ON = /^(?:files|mail|messages|file-picker)/u;

const FOLDER = /(?:director(?:y|ies)|folders?|dirs?|parent(?:path)?|targetpath)$/iu;
/** A folder that is written into says how the new entries are called, and a move says that its sources go away. */
function halfDeclared({ id, paths, schemaText }) {
  const mover = /\b(isMove|move|cut)"?\s*:\s*(?:z\s*\.boolean|\{\s*"?type"?\s*:\s*"boolean")/u.exec(schemaText)?.[1];
  return Object.entries(paths || {}).flatMap(([key, text]) => {
    const said = pathMode(text), name = key.split(".").pop().replace(/\[\]/gu, "");
    if (said?.mode === "write" && FOLDER.test(name) && !said.named && !said.ownNames) return [`${id}: paths.${key} is a folder that is written into; say how the new entries are called ("write, named <input>", or "write, own names" when the system names them), "write-into" when that is only known later, or "write-tree"`];
    return mover && key.endsWith("[]") && said?.mode.startsWith("read") && said.when !== mover ? [`${id}: with "${mover}" the files of paths.${key} are taken away; add "write-tree if ${mover}"`] : [];
  });
}

/**
 * Every input that names a file or an address says so (app-spec §11.3.1): the permission gates read the
 * declaration, so an undeclared one is a generator error. `inputs` are input-shapes.mjs' lists,
 * `schemaText` is the schema as text: another input that a path mode looks at has to be in it.
 */
export function inputDeclarationProblems(operations = []) {
  return operations.flatMap(({ id, inputs, paths, destinations, permission, schemaText = "" }) => [
    ...Object.entries(paths || {}).filter(([, mode]) => !pathMode(mode)).map(([key, mode]) => `${id}: paths.${key} is "${mode}"; use ${PATH_MODES.join(", ")}, or one of the additions in DeclaredPaths.js`),
    ...Object.entries(paths || {}).flatMap(([key, mode]) => (pathMode(mode)?.inputs || []).filter((name) => !new RegExp(`\\b${name.split(".").pop().replace(/\[\]/gu, "")}"?\\s*:`, "u").test(schemaText)).map((name) => `${id}: paths.${key} looks at "${name}", which is not one of its inputs`)),
    ...Object.entries(destinations || {}).filter(([, mode]) => !DESTINATION_MODES.includes(mode)).map(([key, mode]) => `${id}: destinations.${key} is "${mode}"; use ${DESTINATION_MODES.join(", ")}`),
    ...undeclaredInputs({ id, inputs, paths, destinations, open: HANDS_ON.test(permission || "") }),
    ...halfDeclared({ id, paths, schemaText }),
    ...claimedMarks({ id, inputs }),
  ]);
}

/** A change: not a read by class, and not named as a read (a privileged listGroups changes nothing). */
const changes = (entry) => CHANGE.has(entry.risk) && !READ_NAME.test(entry.source === "command" ? entry.id.split(" ").pop() : lastSegment(entry.id));
const READ_NAME = /^(get|list|read|search|find|query|fetch|describe|inspect|status|count|current|export|preview|plan|upcoming|today|create\w*Plan$)/u;

const lastSegment = (id) => String(id).split(/[.:]/u).pop();
const maxRisk = (risks) => risks.reduce((worst, risk) => (SEVERITY[risk] ?? 3) > (SEVERITY[worst] ?? -1) ? risk : worst, "read");

/** setThemeMode -> getThemeMode | getThemeModes | isThemeMode, when that method exists. */
export function pairedGetter(id, rpcIds) {
  const [cls, method] = id.split(".");
  const match = method?.match(VERBS);
  if (!match) return null;
  const rest = method.slice(match[0].length);
  for (const candidate of [`get${rest}`, `get${rest}s`, `is${rest}`, `get${rest.replace(/s$/u, "")}`, `${rest.charAt(0).toLowerCase()}${rest.slice(1)}Status`, `get${rest}State`]) {
    if (rpcIds.has(`${cls}.${candidate}`)) return `${cls}.${candidate}`;
  }
  return null;
}

const READ_VERBS = /^(get|list|read|search|find|query|fetch|describe|inspect|status|is|has|count|current|state|load|view|show)/u;
const camelWords = (name) => String(name).replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLowerCase().split(/\s+/u).filter(Boolean);
const singular = (word) => (word.length > 3 && word.endsWith("ies") ? `${word.slice(0, -3)}y` : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

/** Top-level keys of a zod object expression, with whether each is optional. */
export function schemaKeys(expression) {
  const text = String(expression || "").replace(/\s+/gu, " ");
  const start = text.indexOf("object({");
  if (start < 0) return null;
  const keys = [];
  let depth = 0; let i = start + "object({".length; let token = ""; let current = null;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if ("({[".includes(ch)) depth += 1;
    if (")}]".includes(ch)) { if (depth === 0) break; depth -= 1; }
    if (depth === 0 && ch === ":" && !current) { current = token.trim(); token = ""; continue; }
    if (depth === 0 && ch === ",") { if (current) keys.push({ key: current, optional: /\.optional\(\)|\.default\(/u.test(token) }); current = null; token = ""; continue; }
    token += ch;
  }
  if (current) keys.push({ key: current, optional: /\.optional\(\)|\.default\(/u.test(token) });
  return keys.filter((k) => /^\w+$/u.test(k.key));
}

/**
 * A read in the same class about the same thing: createPlaylist -> listPlaylists,
 * deleteEvent {id} -> getEvent {id}. Callable with the change's own inputs (its required keys
 * are among the change's keys). Null when nothing fits.
 */
export function subjectGetter(method, methods) {
  const [cls, name] = method.id.split(".");
  const words = camelWords(name).map(singular);
  const subject = words.slice(1); // drop the verb
  if (!subject.length) return null;
  const changeKeys = new Set((schemaKeys(method.schemaExpression) || []).map((k) => k.key));
  let best = null;
  for (const other of methods) {
    if (other.id === method.id || other.risk !== "read" || !other.id.startsWith(`${cls}.`)) continue;
    const otherName = other.id.split(".")[1];
    if (!READ_VERBS.test(otherName)) continue;
    const otherWords = new Set(camelWords(otherName).slice(1).map(singular));
    const shared = subject.filter((w) => otherWords.has(w)).length;
    if (!shared) continue;
    const required = (schemaKeys(other.schemaExpression) || []).filter((k) => !k.optional).map((k) => k.key);
    if (!required.every((k) => changeKeys.has(k))) continue;
    const score = shared * 10 - otherWords.size; // most shared words, then the plainest read
    if (!best || score > best.score) best = { score, id: other.id, keys: required };
  }
  return best ? best.id : null;
}

/** Whether the object literal that is open at `from` still spreads something into itself. */
function spreadFollows(source, from) {
  for (let depth = 0, at = from; at < source.length; at += 1) {
    if (depth === 0 && source.startsWith("...", at)) return true;
    if ("{[(".includes(source[at])) depth += 1;
    else if ("}])".includes(source[at]) && (depth -= 1) < 0) return false;
  }
  return true;
}

/** The RPC methods and engine tools a pack command's translation names. */
export function commandCalls(command) {
  const source = [command.to, command.run].filter(Boolean).map((fn) => fn.toString()).join("\n");
  return {
    rpcs: [...new Set([...source.matchAll(/["'`]([A-Z][A-Za-z]+Rpc\.[a-zA-Z]+)["'`]/gu)].map((m) => m[1]))],
    tools: [...new Set([...source.matchAll(/tool:\s*["']([a-z_]+)["']/gu)].map((m) => m[1]))],
    // Each call with the action it names in its code. Null: none, only known when it runs, or a spread after it may replace it.
    toolCalls: [...source.matchAll(/tool:\s*["']([a-z_]+)["'](?:\s*,\s*args:\s*(?:defined\(\s*)?\{\s*action:\s*["']([a-z-]+)["'])?/gu)]
      .map((m) => ({ tool: m[1], action: m[2] && !spreadFollows(source, m.index + m[0].length) ? m[2] : null })),
  };
}

export const headingSlug = (heading) => heading.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");

/** Markdown into guide sections: one per "## " heading (front matter dropped), text kept short. */
export function guideSections(markdown, { id, app = null, title = null, path = null, maxChars = 700 } = {}) {
  const body = String(markdown || "").replace(/^---\n[\s\S]*?\n---\n/u, "");
  const docTitle = title || body.match(/^#\s+(.+)$/mu)?.[1]?.trim() || id;
  const parts = body.split(/^##\s+/mu);
  const sections = [];
  parts.forEach((part, index) => {
    const heading = index === 0 ? docTitle : part.split("\n", 1)[0].trim();
    const text = (index === 0 ? part.replace(/^#\s+.+$/mu, "") : part.slice(part.indexOf("\n") + 1)).replace(/\n{3,}/gu, "\n\n").trim();
    if (text.length < 40) return;
    const slug = headingSlug(heading);
    sections.push({ id: `guide:${id}${index ? `#${slug}` : ""}`, kind: "guide", source: "guide", ...(app ? { app } : {}), title: index ? `${docTitle}: ${heading}` : docTitle,
      description: text.length > maxChars ? `${text.slice(0, maxChars)}…` : text, intents: [], risk: "read", ...(path ? { path } : {}) });
  });
  return sections;
}

// Engine tools that report their own outcome (the file written, the exit status, the agent
// started): a command that only runs these carries its evidence in its result.
const SELF_REPORTING_TOOLS = new Set(["write_file", "edit_file", "delete_file", "grant_file_scope", "run_shell_command", "type_into_job", "job_status", "list_jobs", "kill_job",
  "spawn_agent", "message_agent", "control_agent", "report_to_parent", "create_trigger", "cancel_trigger", "list_triggers", "request_permissions", "check_permission", "request_sandbox_access",
  "end_voice", "show_on_card", "spark", "hangup", "send_dtmf", "secret_type", "secret_generate", "secret_fill", "secret_show", "run_privileged", "creator_context", "project_read", "project_write", "voip_call", "voip_control", "avatar_action", "os_semantic_ui",
  // the engine's names (AgentToolRegistry): each returns what it did
  "shell_write_stdin", "shell_kill_job", "show", "avatar_control", "phone_call", "send_message", "followup_task", "interrupt_agent", "stop_agent", "resume_agent",
  "close_agent", "update_agent", "manage_triggers", "projects_write", "arrange_windows"]);

/** A setting's allowed values in words, for its description. */
function settingValues(spec) {
  if (spec.type === "boolean") return "true or false";
  // The words people use for a value beside it: "inverted black and white" was set as "invert"
  // (2026-12-07 test laptop, g.set.accessibility.colorFilter.grayscale-inverted).
  if (spec.type === "enum") return `one of ${spec.values.map((v) => (spec.valueLabels?.[v] ? `${v} (${spec.valueLabels[v]})` : v)).join(", ")}`;
  if (spec.type === "integer") return `${spec.min} to ${spec.max}, or a step from the current value ("+2" bigger, "-2" smaller)`;
  if (spec.type === "color") return "a colour like #22c55e";
  return "text";
}
const SETTING_EXAMPLE = { boolean: true, color: "#22c55e", string: "Noto Sans", integer: "+2" };

export function buildCatalogue({ rpcMethods = [], apps = [], commands = [], guides = [], settings = [], blocked = () => false } = {}) {
  const rpcById = new Map(rpcMethods.map((m) => [m.id, m]));
  const rpcApps = new Map();
  for (const app of apps) for (const id of app.rpc || []) rpcApps.set(id, [...(rpcApps.get(id) || []), app.id]);
  const rpcIds = new Set(rpcById.keys());
  const entries = [];
  const coveredBy = new Map();

  for (const command of commands) {
    if (command.catalogue === false) continue; // superseded for agents (pack or command says so)
    const calls = commandCalls(command);
    for (const rpc of calls.rpcs) if (!coveredBy.has(rpc)) coveredBy.set(rpc, `cmd:${command.path}`);
    // What it ends in: named in its code, or in its spec (a CliGroup command calls its RPC through ctx).
    const ends = calls.rpcs.length || calls.tools.length ? calls.rpcs : command.rpcs || [];
    // Never less than its spec says, nor than the strongest method or tool action it ends in.
    const declared = declaredRisk(command);
    const risk = maxRisk([...(declared ? [declared] : []), ...ends.map((id) => rpcById.get(id)?.risk || "destructive"), ...calls.toolCalls.map((call) => toolRisk(call) || "destructive")]);
    const unlisted = calls.toolCalls.filter((call) => !toolRisk(call)).map(({ tool, action }) => (action ? `${tool} (${action})` : tool));
    const checks = ends.map((id) => rpcById.get(id)?.check || pairedGetter(id, rpcIds) || (rpcById.get(id) ? subjectGetter(rpcById.get(id), rpcMethods) : null)).filter(Boolean);
    const proofs = ends.map((id) => rpcById.get(id)?.evidence || evidenceOf(id.split(".")[1]));
    const selfReporting = calls.rpcs.length === 0 && calls.tools.length > 0 && calls.tools.every((t) => SELF_REPORTING_TOOLS.has(t) || toolRisk({ tool: t, action: null }) === "read");
    const owners = [...new Set(calls.rpcs.flatMap((id) => rpcApps.get(id) || []))];
    entries.push({
      id: `cmd:${command.path}`, kind: "direct", source: "command",
      description: command.description || "", intents: command.intents || [],
      ...(command.usage ? { usage: command.usage } : {}), ...(command.inputSchema?.properties && Object.keys(command.inputSchema.properties).length ? { input: command.inputSchema } : {}),
      ...(owners.length ? { apps: owners } : {}),
      examples: (command.examples || []).map((ex) => ex.cmd || command.path), risk,
      calls: calls.rpcs, tools: calls.tools, ...(unlisted.length ? { unlisted } : {}),
      ...(ends.some((id) => rpcById.get(id)?.verifies) || selfReporting || command.verifies ? { verifies: true } : {}),
      ...(checks.length ? { check: checks[0] } : {}),
      ...(!checks.length && command.evidence ? { evidence: command.evidence }
        : !checks.length && proofs.length && proofs.every(Boolean) ? { evidence: proofs[0] } : {}),
    });
  }

  const statesNotListed = [];
  for (const app of apps) {
    for (const command of app.commands || []) {
      // `shared`: a command every window with tabs has from the app shell (SharedTabCommands.js).
      if (command.kind !== "feature-command" && !command.shared) continue;
      // The author's everyday mark says it stays on screen; the name is only a guess ("forward"
      // reads like sending mail, but browser.forward is navigation).
      // A declared risk only raises the name's class (a click can send: risk "outward").
      const guess = classifyRisk({ name: lastSegment(command.id) });
      const named = command.everyday ? "local-write" : guess.risk || (guess.looksRead && command.risk ? "read" : "local-write");
      const risk = command.risk ? maxRisk([named, command.risk]) : named;
      entries.push({
        id: `app:${app.id}:${command.id}`, kind: "app", source: "app-command", app: app.id,
        description: command.description || "", intents: command.intents || [], input: command.inputSchema ?? null,
        risk, ...(command.verification ? { verifies: true } : {}), ...(command.evidence ? { evidence: command.evidence } : {}),
        ...(command.everyday && risk === "local-write" ? { everyday: true } : {}),
        ...(command.runsCode === true ? { runsCode: true } : {}), ...(command.asksPerson === true ? { asksPerson: true } : {}),
        ...(command.loses ? { loses: command.loses } : {}),
        ...(command.localWhen ? { localWhen: command.localWhen } : {}),
        // Needs no window on screen: an app started for it starts hidden (AppCommandTarget).
        ...(command.background === true ? { background: true } : {}),
        ...(command.agent === false ? { hidden: "agent: false" } : command.humanOnly === true ? { hidden: "human-only: the person presses it" } : {}),
        // Hosted on a shell surface (Quick Look lives in the system overlay, not the app's window):
        // opening the app does not reach it.
        ...(command.surfaceKind === "shell" && command.surface ? { surface: command.surface } : {}),
      });
    }
    // A state is listed when it says what it holds; one that doesn't stays closed (ApplicationContract.read refuses it too).
    for (const state of app.states || []) {
      if (state.private === undefined && state.returns === undefined) { statesNotListed.push(`${app.id}:${state.id}`); continue; }
      const kind = typeof state.private === "string" ? state.private : null;
      if (kind ? !PRIVATE_KINDS.includes(kind) : String(state.private?.none || "").trim().length < 20) throw new Error(`State ${state.id}: private is ${PRIVATE_KINDS.join(", ")}, or { none: "why it holds nothing private" }`);
      if (!["own", "others"].includes(state.returns)) throw new Error(`State ${state.id}: returns is "own" or "others"`);
      entries.push({ id: `app:${app.id}:${state.id}`, kind: "app", source: "app-state", app: app.id, description: state.description || "",
        intents: state.intents || [], input: state.inputSchema ?? null, risk: "read" });
    }
    for (const control of app.controls || []) {
      entries.push({ id: `ui:${app.id}:${control.id}`, kind: "ui", source: "ui-control", app: app.id,
        description: control.accessibleName || control.id, intents: [], risk: "local-write" });
    }
  }

  for (const method of rpcMethods) {
    const hidden = method.agent === false ? "agent: false" : blocked(method.id) ? "blocked for agents (the Assistant's own controls)"
      : coveredBy.has(method.id) ? `covered by ${coveredBy.get(method.id)}` : null;
    const check = method.check || pairedGetter(method.id, rpcIds) || (CHANGE.has(method.risk) ? subjectGetter(method, rpcMethods) : null);
    const evidence = method.evidence || (!check && !method.verifies ? evidenceOf(method.method || method.id.split(".")[1]) : null);
    entries.push({
      id: `rpc:${method.id}`, kind: "direct", source: "rpc", description: method.description || "",
      intents: method.intents || [], risk: method.risk, permission: method.permission, schema: method.schemaExpression || null,
      ...(rpcApps.has(method.id) ? { apps: rpcApps.get(method.id) } : {}),
      ...(method.example ? { example: method.example } : {}),
      ...(method.verifies ? { verifies: true } : {}), ...(check ? { check } : {}), ...(evidence ? { evidence } : {}),
      // An everyday control (TASK-640): on screen, undone the same way; the Default profile
      // runs it without asking, like volume. Only ever a local write.
      ...(method.everyday && method.risk === "local-write" ? { everyday: true } : {}),
      ...(method.runsCode ? { runsCode: true } : {}), ...(method.asksPerson ? { asksPerson: true } : {}),
      ...(method.loses ? { loses: method.loses } : {}),
      ...(method.localWhen ? { localWhen: method.localWhen } : {}),
      ...(hidden ? { hidden } : {}),
    });
  }

  // TASK-640: each user-facing setting (settings-schema.json), run through OSConfigurationRpc.setSetting.
  for (const { group, key, spec, value } of settings) {
    entries.push({
      id: `setting:${group}.${key}`, kind: "direct", source: "setting", app: "org.appmage.Settings",
      description: `Setting: ${spec.label} (${group}.${key}); the value is ${settingValues(spec)}.${settingParent(spec) ? ` Shows only while ${group}.${settingParent(spec)} is on.` : ""}${settingConditions(spec).length ? ` Applies only where ${settingConditions(spec).join(", ")} holds (AvailabilityRpc.check gives the reason and words when it does not).` : ""} With no value it reads the current one (to answer what it is set to); with a value it changes it, read back after.`,
      // Each setting can be asked about ("how big is the terminal text?"), not only changed.
      intents: [...(spec.intents || []), `current ${String(spec.label).replace(/\s*\(.*\)\s*$/u, "").toLowerCase()}`], input: { type: "object", required: [], additionalProperties: false, properties: { value } },
      example: { value: SETTING_EXAMPLE[spec.type] ?? (spec.type === "enum" ? spec.values[0] : spec.min) },
      risk: "local-write", everyday: true, verifies: true,
    });
  }

  entries.push(...guides);
  // The inputs a check takes from the change's own inputs (getEvent {id} after deleteEvent {id}).
  for (const entry of entries) {
    if (!entry.check) continue;
    const getter = rpcById.get(entry.check);
    const keys = (schemaKeys(getter?.schemaExpression) || []).map((k) => k.key);
    if (keys.length) entry.checkInput = keys;
  }
  const problems = [];
  for (const entry of entries) {
    if (entry.hidden || entry.kind === "ui" || entry.kind === "guide") continue;
    const why = [];
    if ((entry.description || "").trim().length < 12) why.push("description missing or too short");
    if (!entry.risk) why.push("no risk class");
    if (entry.unlisted) why.push(`runs ${entry.unlisted.join(", ")}, whose class nobody wrote down (add it to TOOL_RISK in scripts/lib/agent-catalogue.mjs)`);
    if (changes(entry) && !entry.verifies && !entry.check && !entry.evidence) why.push("a change with no check (verify itself, name a getter, or say what its result proves)");
    if (why.length) problems.push({ id: entry.id, why });
  }
  const visible = entries.filter((e) => !e.hidden);
  const coverage = {
    entries: entries.length, visible: visible.length, hidden: entries.length - visible.length,
    bySource: Object.fromEntries(["command", "app-command", "app-state", "rpc", "setting", "ui-control", "guide"].map((s) => [s, visible.filter((e) => e.source === s).length])),
    withIntents: visible.filter((e) => e.intents.length && e.kind !== "guide").length,
    changesChecked: visible.filter((e) => changes(e) && (e.verifies || e.check || e.evidence)).length,
    changes: visible.filter(changes).length,
    problems: problems.length,
    statesNotListed: statesNotListed.sort(),
  };
  const appTable = apps.map((app) => ({ id: app.id, name: app.identity?.name || app.id, aliases: app.identity?.aliases || [] }));
  return { apps: appTable, entries: entries.sort((a, b) => a.id.localeCompare(b.id)), problems, coverage };
}

/** Throws listing every problem among `ids` (entry ids or prefixes ending in "*"). */
export function enforce(catalogue, ids) {
  const wanted = (id) => ids.some((w) => (w.endsWith("*") ? id.startsWith(w.slice(0, -1)) : id === w));
  const missing = ids.filter((w) => !w.endsWith("*") && !catalogue.entries.some((e) => e.id === w));
  const failing = catalogue.problems.filter((p) => wanted(p.id));
  if (missing.length || failing.length) {
    throw new Error(`Agent catalogue check failed:\n${[...missing.map((id) => `  ${id}: no such entry`), ...failing.map((p) => `  ${p.id}: ${p.why.join("; ")}`)].join("\n")}`);
  }
}
