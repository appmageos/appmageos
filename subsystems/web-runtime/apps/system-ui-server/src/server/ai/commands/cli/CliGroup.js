// One definition of an os-cfg command group, read by both sides: os-cfg registers its commander
// commands from it (src/bin/os-cfg.js has no commander definitions of its own) and the Assistant's
// `os` tool gets the same commands in-process as a command pack (commands/index.js). So
// `os-cfg studio import app-launch ~/Videos/Launch/logo.png --license own` and
// `os studio import app-launch ~/Videos/Launch/logo.png --license own` are one command, with one
// set of names, and cannot drift (2026-12-11 default VM: the Studio guide's os-cfg lines were
// typed into `os` and came back UNKNOWN_COMMAND, or were run from a shell script and refused).
// scripts/check-cli-single-definition.mjs fails the build on a command defined anywhere else.
//
// A group: { namespace, description, docs?, rpcClass?, resource?, subgroups?, reference?: "summary", commands: { "<path>": CommandSpec } }.
// A subgroup is its description, or { description, aliases } (os-cfg's short names: `machines env`).
// A command on another RPC class than its group's names it: `rpcClass` on the command.
// A pack-shape command's os-cfg flag is made from its arg's name; `flags: { name: "-p, --provider <provider>" }` keeps a short one.
// Both sides read a typed line by these flags (readFlags, assistantFlagsOf): the input's name comes from here, never from the
// flag's spelling, and a flag that is not given stands for its default in both.
// `rest: "match"`: a command's last positional takes the rest of os-cfg's words (`os-cfg wallpaper
// change calm dark`), and is one text input for the Assistant (a CLI-shape `text...` arg too).
// `insteadOf: { threadId: "title" }`: a pack-shape command's first word may be named by a flag instead. With the flag and
// fewer words than positionals, the words are the others (`thread send --title "Garden jobs" "Water them"`); both sides
// place them with positionalsFor.
// `cliOptions` (CLI-shape options) are os-cfg's own flags on a pack-shape command (a session --uid,
// a timeout): never the Assistant's input, so only an os-cfg action (os-cfg.js) reads them.
// `viaTool(params, input)`: the Assistant runs this command through one of its own guarded tools
// ({ tool, args }) instead of the bare RPC call (automate run: the plan-bound approval card).
//   reference: "summary" lists only the commands marked quick: true in an agent's quick reference.
// Every command may also carry effect ({ effect, target? } or its name; default: from its risk class,
// commands/effects.js) and the os tool's own fields (intents, examples, aliases, words, evidence).
// A command is written in one of two shapes:
//  - the CLI shape, a thin call onto one RPC class: { description, rpc, params(input, ctx) -> RPC params,
//    args?: ["project", "[format]"], options?: [OptionSpec], risk, intents?, examples? }.
//    rpc is a method name, or (input) => method name when one command picks between two.
//    params receives positional args and options under commander's attribute names
//    (--if-revision -> ifRevision, --no-verify -> verify: false) as given: strings from the
//    CLI, typed values from the Assistant; the helpers below read either.
//  - the pack shape, for commands that are more than one RPC call: { description, args: zod object,
//    positional?, to(input, ctx) | run(input, ctx), intents?, examples?, risk?, ... } (CommandRegistry's
//    command form). os-cfg takes the same inputs (a positional per `positional`, an --option per other
//    key) and runs the RPC operations to() builds through the registry's own resolve().
// A command that genuinely belongs to one side says so here, never in a list elsewhere:
//   surface: "cli-only" (a terminal or root-only tool; os-cfg supplies its action) or
//   surface: "assistant-only" (meaningless outside an Assistant thread), with a `reason`.
// "Allow for 15 minutes" (PermissionProfiles.timedRuleFor): nothing is covered unless its spec says so.
//   allowance: covered("why")   a change to the person's own work on this computer, made many times in
//                               a row; approving one for 15 minutes covers the group's others
//   allowance: asksAgain("why") asked each time. Every command that changes something chooses one; an
//                               outward, destructive, privileged or cli-only command is never covered.
//   group.readAllowance: covered("why") lets such an approval cover the group's reads too.
// OptionSpec: { flag: "--license <id>", description, required?, default?, type?: "text"|"number"|"flag"|"json"|"list", cli?: false, path? }
//   cli: false is an Assistant-only input (an inline value the CLI takes from a file);
//   assistant: false is CLI-only (a terminal behaviour such as --wait or --json).
// An input that names a file or folder says what the command does with it -- path: "read" | "write"
// (or "none": a name inside the service's own tree, not a user path). A positional is then written
// { name: "file", path: "read" }; a pack-shape command declares paths: { <key>: mode }. defineCliGroup
// refuses an input named like a path (file, bodyFile, root, output, ...) without one. os-cfg makes a declared
// path absolute from the folder it runs in before params() sees it (withAbsolutePaths). In the os tool a
// declared path is held to the Assistant's file rules (no block device, never the keyring, not its
// own settings when written) and travels with the RPC call, so the profile's file rules decide it as
// they decide read_file / write_file (PermissionProfiles.matchRules). A path a command reads that is
// not declared is refused.
// An input named `actor` (who made a change, in an audit trail) is os-cfg's alone: in the os tool the
// Assistant always signs as assistant:<thread> and cannot name anyone else.
// No zod and no commander here: the pack (cliPack) and os-cfg (registerCliGroups) each turn a
// group into their own form; a pack-shape command's zod schema is only read structurally.
import os from "node:os";
import path from "node:path";
import { leaveOut, leftOutCommands } from "./leftOut.js";

export const SURFACES = Object.freeze(["cli-only", "assistant-only"]);
// "read-or-key": a stored key ("final-1080p") or inline JSON, or a file to read; a value with "/" or "~" is a path.
export const PATH_MODES = Object.freeze(["read", "write", "read-or-key", "none"]);
/** An input name that names a file or folder (file, bodyFile, planFile, root, path, outputDir...). */
export const PATH_LIKE = /(?:^|[a-z])(?:files?|paths?|dir|directory|root|folder|output)$/iu;

/** A pack-shape command (zod args, to/run) rather than a CLI-shape one (rpc + params). */
export function isPackShape(spec) {
  return typeof spec?.to === "function" || typeof spec?.run === "function";
}

/** Whether a command is on os-cfg / in the os tool. */
export const onCli = (spec) => spec.surface !== "assistant-only";
export const onAssistant = (spec) => spec.surface !== "cli-only";

export const covered = (why) => Object.freeze({ covered: true, why });
export const asksAgain = (why) => Object.freeze({ covered: false, why });

/** A command the Assistant can run that changes something on this computer. Outward, destructive and
 * privileged ones are asked about each time by their class. */
function changesSomething(spec) {
  if (spec.surface === "cli-only") return false;
  if (spec.risk) return spec.risk === "local-write";
  const effect = typeof spec.effect === "string" ? spec.effect : spec.effect?.effect;
  return !["read", "outward", "destructive"].includes(effect);
}

function checkAllowance(allowance, risk, what, mustChoose = false) {
  if (allowance === undefined) {
    if (mustChoose) throw new Error(`${what} changes something: give it allowance: covered("why") or asksAgain("why"), for "Allow for 15 minutes".`);
    return;
  }
  if (typeof allowance?.covered !== "boolean" || typeof allowance.why !== "string" || allowance.why.trim().length < 12) throw new Error(`${what}: allowance is covered("why") or asksAgain("why").`);
  if (allowance.covered && !["read", "local-write"].includes(risk)) throw new Error(`${what}: only a read or a change on this computer may be covered by a 15-minute allowance.`);
}

/** Throws when a command's definition is wrong. */
function checkCommand(group, name, spec) {
  const where = () => commandPath(group, name);
  if (!spec?.description) throw new Error(`CLI command ${where(name)} needs a description.`);
  checkAllowance(spec.allowance, spec.surface === "cli-only" ? null : spec.risk, `CLI command ${where(name)}`, changesSomething(spec));
  // One short line: it is also the os tool's listing in an agent's prompt.
  if (spec.surface !== "cli-only" && (spec.description.length > 100 || spec.description.includes("\n"))) throw new Error(`CLI command ${where(name)}: the description is one line of at most 100 characters.`);
  // ...and long enough to say what it does (the catalogue's check: at least 12 characters).
  if (spec.surface !== "cli-only" && spec.description.trim().length < 12) throw new Error(`CLI command ${where(name)}: say what it does in at least 12 characters.`);
  if (spec.surface !== undefined) {
    if (!SURFACES.includes(spec.surface)) throw new Error(`CLI command ${where(name)}: surface is ${SURFACES.join(" or ")}.`);
    if (typeof spec.reason !== "string" || spec.reason.trim().length < 12) throw new Error(`CLI command ${where(name)} is ${spec.surface}: say why in its reason.`);
  }
  // os-cfg's inputs: an assistant-only command takes none (its paths are its tools' own to check).
  for (const input of spec.surface === "assistant-only" ? [] : cliInputsOf(spec)) {
    if (input.path !== undefined && !PATH_MODES.includes(input.path)) throw new Error(`CLI command ${where(name)}: ${input.name}'s path is ${PATH_MODES.join(", ")}.`);
    if (input.path === undefined && PATH_LIKE.test(input.name)) throw new Error(`CLI command ${where(name)}: ${input.name} names a file or folder; say what the command does with it (path: "read" | "write" | "none").`);
  }
  if (isPackShape(spec)) {
    if (spec.surface === "cli-only") throw new Error(`CLI command ${where(name)}: a cli-only command has no to()/run(); os-cfg supplies its action.`);
    if (spec.args !== undefined && typeof spec.args?.safeParse !== "function") throw new Error(`CLI command ${where(name)}: a pack-shape command's args is a zod schema.`);
    if (name === "") throw new Error(`CLI command ${where(name)}: a namespace's own command is cli-only.`);
    return;
  }
  if (!spec.risk) throw new Error(`CLI command ${where(name)} needs a risk.`);
  if (spec.args !== undefined && !Array.isArray(spec.args)) throw new Error(`CLI command ${where(name)}: args lists positional arguments.`);
  if (spec.surface === "cli-only") return;
  if (!classOf(group, spec) || !spec.rpc || typeof spec.params !== "function") throw new Error(`CLI command ${where(name)} needs the group's rpcClass, rpc and params (or surface: "cli-only").`);
  if (name === "") throw new Error(`CLI command ${where(name)}: a namespace's own command is cli-only.`);
}

/** Throws at the first thing wrong with a group. */
export function checkCliGroup(group) {
  if (!group?.namespace || !group.commands) throw new Error("A CLI group needs a namespace and commands.");
  checkAllowance(group.readAllowance, "read", `CLI group ${group.namespace}`);
  for (const [name, spec] of Object.entries(group.commands)) checkCommand(group, name, spec);
  return group;
}

/** A group from its spec. A command whose definition is wrong is left out (leftOut.js); the others stay. */
export function defineCliGroup(group) {
  const commands = {}, namespace = group?.namespace || "(a group without a name)", own = { ...group, namespace };
  if (!group?.namespace || !group.commands) leaveOut(namespace, new Error("A CLI group needs a namespace and commands."));
  try { checkAllowance(own.readAllowance, "read", `CLI group ${namespace}`); } catch (error) { leaveOut(namespace, error); delete own.readAllowance; }
  for (const [name, spec] of Object.entries((group?.namespace && group.commands) || {})) {
    try { checkCommand(own, name, spec); commands[name] = spec; } catch (error) { leaveOut(commandPath(own, name), error); }
  }
  return Object.freeze({ ...own, commands, __cliGroup: true });
}

/** "--if-revision <rev>" -> { long: "if-revision", name: "ifRevision", value: true, negate: false }. */
export function optionName(flag) {
  const long = /--([a-z0-9-]+)/u.exec(flag)?.[1];
  if (!long) throw new Error(`Option ${flag} has no long name.`);
  const negate = long.startsWith("no-");
  const base = negate ? long.slice(3) : long;
  return { long, name: base.replace(/-([a-z0-9])/gu, (_, c) => c.toUpperCase()), value: /[<[]/u.test(flag), negate };
}

/** A positional argument spec: "project", "[format]", "files..." -> { name, required, variadic }. */
export function argName(arg) {
  if (arg && typeof arg === "object") return { ...argName(arg.name), ...(arg.path ? { path: arg.path } : {}) };
  const optional = /^\[.*\]$/u.test(arg);
  const bare = arg.replace(/^[[<]|[\]>]$/gu, "");
  return { name: bare.replace(/\.\.\.$/u, ""), required: !optional, variadic: bare.endsWith("...") };
}

// --- reading an input that may be a CLI string or a typed value ---

/** A number, or undefined when not given. */
export function num(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : value; // a non-number reaches the RPC's own schema check
}

/** A list: an array as it is, a comma-separated string split. */
export function list(value) {
  if (value === undefined || value === null || value === "") return undefined;
  return Array.isArray(value) ? value : String(value).split(",").map((v) => v.trim()).filter(Boolean);
}

/** A JSON value: as it is, or parsed from text. */
export function json(value) {
  if (value === undefined || value === null || typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { throw Object.assign(new Error(`not valid JSON: ${value.slice(0, 80)}`), { code: "INVALID_ARGS" }); }
}

/** yes/no/true/false/on/off/1/0 as a boolean; undefined when not given. */
export function yes(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  return /^(yes|true|on|1)$/iu.test(String(value));
}

/** Only the keys with a value: { a: 1, b: undefined } -> { a: 1 }. */
export function defined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));
}

/** A user path made absolute: "~/x" from home, a relative one from cwd (default home). ".." is resolved in the
 * text, so the file opened is the one whose name was checked, not where a link before the ".." leads. */
export function absolutePath(value, { cwd = os.homedir(), home = os.homedir() } = {}) {
  if (typeof value !== "string" || !value) return value;
  if (value === "~" || value.startsWith("~/")) return path.join(home, value.slice(1));
  return path.isAbsolute(value) ? path.normalize(value) : path.join(cwd, value);
}

/** For a "read-or-key" input: a key, or an inline JSON value, is not a path; a value with "/" or "~" is. */
export const looksLikePath = (value) => !/^\s*[[{]/u.test(value) && (/[/~]/u.test(value) || /^\.\.?$/u.test(value));

/**
 * os-cfg's input with every path its command declares made absolute from the folder os-cfg runs in, as the shell would read
 * it: the session's server, which gets the value, runs in another folder. "-" (standard input) stays as it is.
 */
export function withAbsolutePaths(inputs, input, cwd) {
  const out = { ...input };
  for (const { name, path: mode } of inputs) {
    if (!mode || mode === "none") continue;
    const one = (value) => (typeof value !== "string" || value === "-" || (mode === "read-or-key" && !looksLikePath(value)) ? value : absolutePath(value, { cwd }));
    if (out[name] !== undefined) out[name] = Array.isArray(out[name]) ? out[name].map(one) : one(out[name]);
  }
  return out;
}

/** The RPC class a command calls: its own, else its group's. */
export const classOf = (group, spec) => spec.rpcClass || group.rpcClass;

/** The RPC a command calls for this input ("StudioRpc.captionsStyle"). */
export function rpcFor(group, spec, input = {}) {
  return `${classOf(group, spec)}.${typeof spec.rpc === "function" ? spec.rpc(input) : spec.rpc}`;
}

/** Every method a command can call (for checks and the catalogue). */
export function rpcMethodsOf(spec) {
  if (typeof spec.rpc === "string") return [spec.rpc];
  return spec.rpcs || [];
}

/** The same methods by their whole name ("StudioRpc.captionsStyle"). */
export const methodIdsOf = (group, spec) => rpcMethodsOf(spec).map((method) => (method.includes(".") ? method : `${classOf(group, spec)}.${method}`));

/**
 * The methods that change a group's resource (group.resource: {kind, noun, param}), for
 * ResourceScopes: every local-write command's methods, named by group.resource.param or by
 * its own `resource: {param, creates}` (`resource: false` leaves a command out).
 */
export function resourceMethodsOf(group) {
  if (!group.resource) return null;
  const methods = {};
  for (const spec of Object.values(group.commands)) {
    if (isPackShape(spec) || spec.risk !== "local-write" || spec.resource === false) continue;
    const param = spec.resource?.param ?? group.resource.param;
    for (const m of rpcMethodsOf(spec)) methods[`${classOf(group, spec)}.${m}`] = { param, creates: spec.resource?.creates === true };
  }
  return { kind: group.resource.kind, noun: group.resource.noun, methods };
}

const EFFECT_OF_RISK = Object.freeze({ read: "read", "local-write": "change", outward: "outward", destructive: "destructive", privileged: "destructive" });

/**
 * What a group's os tool commands do to the system (commands/effects.js), by path: a command's own
 * `effect` ({ effect, target? } or the effect's name), else the one its risk class implies.
 */
export function cliGroupEffects(group) {
  const out = {};
  for (const [name, spec] of Object.entries(group.commands)) {
    if (!onAssistant(spec)) continue;
    const own = typeof spec.effect === "string" ? { effect: spec.effect } : spec.effect;
    const effect = own || (EFFECT_OF_RISK[spec.risk] ? { effect: EFFECT_OF_RISK[spec.risk] } : null);
    if (effect) out[commandPath(group, name)] = Object.freeze(effect);
  }
  return out;
}

/** os-cfg's risk table entries for a group ("studio import": "local-write"). */
export function cliGroupRisk(group) {
  return Object.fromEntries(Object.entries(group.commands).filter(([, spec]) => onCli(spec) && spec.risk)
    .map(([name, spec]) => [commandPath(group, name), spec.risk]));
}

/** "studio import"; a namespace's own command ("reload") is its namespace. */
export function commandPath(group, name) {
  return name ? `${group.namespace} ${name}` : group.namespace;
}

// --- a pack-shape command's zod schema, read structurally (no zod import here) ---

function zodUnwrap(schema) {
  let s = schema;
  while (s?._def && (s._def.innerType || s._def.schema)) s = s._def.innerType || s._def.schema;
  return s;
}

function zodShape(schema) {
  if (!schema) return {};
  const s = schema.shape ? schema : zodUnwrap(schema);
  return (typeof s?.shape === "function" ? s.shape() : s?.shape) || {};
}

function zodDefault(field) {
  let s = field;
  while (s?._def) { if (s._def.typeName === "ZodDefault") return s._def.defaultValue(); s = s._def.innerType || s._def.schema; }
  return undefined;
}

/** How a zod field is typed on a command line: flag, number, list, json or text. */
function zodKind(field) {
  const s = zodUnwrap(field);
  const t = s?._def?.typeName;
  if (t === "ZodBoolean") return "flag";
  if (t === "ZodNumber") return "number";
  if (t === "ZodArray") return ["ZodString", "ZodEnum", "ZodNumber"].includes(zodUnwrap(s._def.type)?._def?.typeName) ? "list" : "json";
  if (t === "ZodUnion") {
    const kinds = s._def.options.map(zodKind);
    if (kinds.includes("list") && kinds.every((k) => k === "list" || k === "text")) return "list";
    if (kinds.every((k) => k === "text")) return "text";
    if (kinds.every((k) => k === "text" || k === "number")) return "text";
    return "json";
  }
  if (["ZodString", "ZodEnum", "ZodLiteral", "ZodNativeEnum"].includes(t)) return "text";
  return "json";
}

const kebab = (name) => name.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`);

/**
 * A command's inputs on the command line: [{ name, positional, required, variadic, kind, flag?, description, default? }]
 * in commander order (positional ones first). The CLI shape lists them itself; the pack shape's come
 * from its zod schema, so the os tool and os-cfg take the same names.
 */
function cliOptionInputs(options = []) {
  return options.filter((o) => o.cli !== false).map((option) => {
    const { name, value } = optionName(option.flag);
    return { name, positional: false, required: Boolean(option.required), variadic: false, kind: option.type || (value ? "text" : "flag"), flag: option.flag, description: option.description || "", default: option.default, ...(option.path ? { path: option.path } : {}) };
  });
}

export function cliInputsOf(spec) {
  if (!isPackShape(spec)) {
    const inputs = (spec.args || []).map((a) => ({ ...argName(a), positional: true, kind: argName(a).variadic ? "list" : "text", description: spec.argDescriptions?.[argName(a).name] || "" }));
    inputs.push(...cliOptionInputs(spec.options));
    return inputs;
  }
  const shape = zodShape(spec.args);
  const positional = spec.positional || [];
  const inputs = [];
  positional.forEach((name, index) => {
    const field = shape[name];
    if (!field) throw new Error(`positional ${name} is not one of the command's args`);
    const kind = zodKind(field);
    const optional = typeof field.isOptional === "function" && field.isOptional();
    inputs.push({ name, positional: true, required: !optional && zodDefault(field) === undefined, variadic: (kind === "list" || spec.rest === name) && index === positional.length - 1, kind, description: field.description || "", ...(spec.paths?.[name] ? { path: spec.paths[name] } : {}) });
  });
  return [...inputs, ...packOptionInputs(spec), ...cliOptionInputs(spec.cliOptions)];
}

/** A pack-shape command's inputs that are not positional, each with its flag. */
function packOptionInputs(spec) {
  const inputs = [];
  for (const [name, field] of Object.entries(zodShape(spec.args))) {
    if (spec.positional?.includes(name)) continue;
    const kind = zodKind(field);
    const optional = typeof field.isOptional === "function" && field.isOptional();
    const fallback = zodDefault(field);
    const flag = spec.flags?.[name] || (kind === "flag" ? (fallback === true ? `--no-${kebab(name)}` : `--${kebab(name)}`) : `--${kebab(name)} <${kind === "number" ? "n" : kind === "list" ? "list" : kind === "json" ? "json" : "value"}>`);
    inputs.push({ name, positional: false, required: !optional && fallback === undefined && kind !== "flag", variadic: false, kind, flag, description: field.description || "",
      ...(fallback !== undefined && kind !== "flag" ? { default: fallback } : {}), ...(spec.paths?.[name] ? { path: spec.paths[name] } : {}) });
  }
  return inputs;
}

/**
 * Every spelling of the flags in a list of inputs ("-c", "--cal") -> { name, long, takes, many, given }: the input it sets, whether
 * a value follows ("one", "maybe", "none"), whether more may ("many"), and what it means without one.
 */
export function flagsOf(inputs) {
  const flags = new Map();
  for (const { name, flag } of inputs) {
    if (!flag) continue;
    const takes = /</u.test(flag) ? "one" : /\[/u.test(flag) ? "maybe" : "none";
    const entry = Object.freeze({ name, long: `--${optionName(flag).long}`, takes, many: /\.\.\.[>\]]/u.test(flag), given: !optionName(flag).negate });
    for (const spelling of flag.replace(/[<[].*$/u, "").match(/--?[A-Za-z0-9][\w-]*/gu) || []) flags.set(spelling, entry);
  }
  return flags;
}

/**
 * The flags a command takes in the os tool, read from the same definition as os-cfg's: { flags (flagsOf), aliases: { <flag's
 * name>: <input> } for a flag that is not called as its input is, json: the inputs typed as JSON }. os-cfg's own flags
 * (cliOptions, assistant: false) and `actor` are not among them.
 */
export function assistantFlagsOf(spec) {
  const pack = isPackShape(spec);
  const inputs = pack ? packOptionInputs(spec)
    : (spec.options || []).filter((o) => o.assistant !== false).map((o) => ({ name: optionName(o.flag).name, flag: o.flag })).filter((i) => i.name !== "actor");
  const own = pack ? zodShape(spec.args) : {};
  const aliases = Object.fromEntries(inputs.map((i) => [optionName(i.flag).name, i.name]).filter(([said, name]) => said !== name && !(said in own)));
  return { flags: flagsOf(inputs), aliases, json: pack ? Object.keys(own).filter((name) => zodKind(own[name]) === "json") : [] };
}

/** os-cfg's own switch, on every command that prints a result. */
const JSON_SWITCH = Object.freeze({ name: "json", flag: "--json", kind: "flag", positional: false });

/** Every flag that os-cfg takes for a command, its own switch included (flagsOf). */
export const osCfgFlagsOf = (spec, inputs = cliInputsOf(spec)) => flagsOf(spec.noJson ? inputs : [...inputs, JSON_SWITCH]);

const isFlag = (word) => word.length > 1 && word.startsWith("-") && !/^-(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/u.test(word);

/**
 * The words after a command's name: { words, input, missing, repeated, given }. os-cfg runs its commands by this reading
 * (registerCliGroup), the os tool too, and the permission checks judge an os-cfg line by it (osCfgLine). `missing` holds
 * the flags without their value, `repeated` those given twice though they take one value: both are refused. `given` is every
 * [flag, value] in order. A word that looks like a flag and is not one of `flags` goes to
 * `other(word, words, index, out)`, which answers the index of the last word it used. With `yesNo`, "--all-day true" is
 * the flag alone, as a model writes it (os-cfg takes no value there).
 */
export function readFlags(given, flags, other, { yesNo = false } = {}) {
  const out = { words: [], input: {}, missing: [], repeated: [], given: [] };
  const set = (flag, value) => {
    out.given.push([flag, value]);
    if (!flag.many && Object.hasOwn(out.input, flag.name) && (flag.takes !== "none" || out.input[flag.name] !== value)) out.repeated.push(flag);
    out.input[flag.name] = flag.many && value !== true ? [...(Array.isArray(out.input[flag.name]) ? out.input[flag.name] : []), value] : value;
  };
  let words = [...given], many = null;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--") { out.words.push(...words.slice(i + 1)); break; }
    if (!isFlag(word)) { if (many) set(many, word); else out.words.push(word); continue; }
    many = null;
    const flag = flags.get(word);
    if (flag) {
      const next = words[i + 1];
      if (flag.takes === "none" && yesNo && /^(?:true|false)$/u.test(next || "")) { set(flag, (next === "true") === flag.given); i += 1; }
      else if (flag.takes === "none") set(flag, flag.given);
      else if (next !== undefined && (flag.takes === "one" || !isFlag(next))) { set(flag, next); i += 1; }
      else { set(flag, true); if (flag.takes === "one") out.missing.push(flag); }
      if (flag.many) many = flag;
      continue;
    }
    const short = !word.startsWith("--") && flags.get(word.slice(0, 2));
    if (short && short.takes === "one") { set(short, word.slice(2)); continue; }
    if (short) { set(short, short.takes === "none" ? short.given : true); words = [...words.slice(0, i + 1), `-${word.slice(2)}`, ...words.slice(i + 1)]; continue; }
    const at = word.indexOf("="), long = at > 2 ? flags.get(word.slice(0, at)) : null;
    if (long && long.takes !== "none") { set(long, word.slice(at + 1)); continue; }
    i = other(word, words, i, out);
  }
  return out;
}

/** The positional inputs that `count` typed words stand for; `given(name)`: whether a flag gave that input. */
export function positionalsFor(spec, names, count, given) {
  return spec.insteadOf && count < names.length ? names.filter((name) => !(spec.insteadOf[name] && given(spec.insteadOf[name]))) : names;
}

/** A pack-shape command's input as the CLI gave it, ready for the registry: JSON inputs parsed, nothing undefined. */
export function packInputFromCli(spec, input) {
  const out = {};
  const kinds = new Map(cliInputsOf(spec).map((i) => [i.name, i.kind]));
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || !kinds.has(key)) continue;
    if (kinds.get(key) === "text" && Array.isArray(value) && !value.length) continue; // no words given for a `rest` input
    out[key] = kinds.get(key) === "json" ? json(value) : kinds.get(key) === "text" && Array.isArray(value) ? value.join(" ") : value;
  }
  return out;
}

/**
 * Every group's commands under os-cfg's `program`: `os-cfg <namespace> <command>`. Options:
 *  - run(spec, method, params, options, path, { input, group }): a CLI-shape command's call and print;
 *  - resolve(path, input, options): a pack-shape command, run through the command registry;
 *  - actions[path]({ spec, method, params, options, input, args }): terminal behaviour of its own (a
 *    cli-only command's whole action, or render --wait polling its job).
 */
export function registerCliGroups(program, groups, options) {
  for (const group of groups) {
    // A group that is the Assistant's alone (files, shell) is not an os-cfg category.
    if (!Object.values(group.commands).some(onCli)) continue;
    const existing = program.commands.find((c) => c.name() === group.namespace);
    const root = existing || program.command(group.namespace).description(group.description || "");
    registerCliGroup(root, group, options);
  }
  // A group's older home on os-cfg (`cliAliases: ["agent web"]`): the same commands, hidden from help.
  for (const group of groups) {
    for (const alias of group.cliAliases || []) {
      let parent = program;
      for (const word of alias.split(" ")) parent = parent.commands.find((c) => c.name() === word) || parent.command(word, { hidden: true }).description(`${group.description || ""} (now os-cfg ${group.namespace})`);
      registerCliGroup(parent, group, options);
    }
  }
  for (const path of Object.keys(options.actions || {})) {
    const [namespace, ...rest] = path.split(" ");
    const group = groups.find((g) => g.namespace === namespace && Object.hasOwn(g.commands, rest.join(" ")));
    if (!group && !leftOutCommands().some((item) => item.path === path)) leaveOut(path, new Error(`os-cfg has an action for "${path}", which no CLI group defines.`));
  }
}

export function registerCliGroup(parent, group, { run, resolve, cwd = () => process.cwd(), actions = {} }) {
  const parents = new Map([["", parent]]);
  const parentOf = (words) => {
    const key = words.join(" ");
    if (parents.has(key)) return parents.get(key);
    const up = parentOf(words.slice(0, -1));
    const existing = up.commands.find((c) => c.name() === words[words.length - 1]);
    const sub = group.subgroups?.[key];
    const made = existing || up.command(words[words.length - 1]).description((typeof sub === "string" ? sub : sub?.description) || "");
    if (!existing) for (const alias of sub?.aliases || []) made.alias(alias);
    parents.set(key, made);
    return made;
  };
  for (const [name, spec] of Object.entries(group.commands)) {
    if (!onCli(spec)) continue;
    const path = commandPath(group, name), words = name ? name.split(" ") : [];
    const above = words.length ? parentOf(words.slice(0, -1)) : null, before = above?.commands.length;
    try { add(name, spec, path, above, words); }
    catch (error) { leaveOut(path, error); above?.commands.splice(before); }
  }
  function add(name, spec, path, above, words) {
    const action = actions[path];
    if (spec.surface === "cli-only" && !action) throw new Error(`os-cfg ${path} is cli-only: os-cfg must supply its action.`);
    const command = above ? above.command(words[words.length - 1]) : parent;
    command.description(spec.description);
    for (const alias of spec.cliAliases || []) command.alias(alias);
    const inputs = cliInputsOf(spec);
    const positional = inputs.filter((i) => i.positional);
    for (const i of positional) command.argument(i.required && !spec.insteadOf ? `<${i.name}${i.variadic ? "..." : ""}>` : `[${i.name}${i.variadic ? "..." : ""}]`, i.description);
    for (const i of inputs.filter((x) => !x.positional)) {
      if (i.name === "json") throw new Error(`os-cfg ${path}: --json is every command's own output switch.`);
      if (i.required) command.requiredOption(i.flag, i.description, i.default);
      else command.option(i.flag, i.description, i.default);
    }
    if (!spec.noJson) command.option("--json", "Output JSON");
    // commander finds the command and checks it; its flags are read by the one reader.
    const flags = osCfgFlagsOf(spec, inputs);
    command.parseOptions = (given) => {
      let unknown = []; // from the first flag this command does not have: a command below it may have it
      const read = readFlags(given, flags, (_word, words, at) => { unknown = words.slice(at); return words.length; });
      const optionOf = (flag) => command.options.find((o) => o.long === flag.long);
      if (!unknown.length && read.repeated.length) command.error(`error: option '${optionOf(read.repeated[0]).flags}' was given twice; give it once`);
      if (!unknown.length && read.missing.length) command.optionMissingArgument(optionOf(read.missing[0]));
      for (const [flag, value] of read.given) { const option = optionOf(flag); command.emit(`option:${option.name()}`, option.required || option.optional ? (value === true ? null : value) : undefined); }
      return { operands: read.words, unknown };
    };
    command.action(async (...values) => {
      const options = values[positional.length] || {};
      const args = positional.map((_, i) => values[i]);
      let input = { ...options };
      // A flag of its own (`flags: { calendarId: "-c, --cal <calendarId>" }`) is still its input's name.
      for (const i of inputs) if (!i.positional && optionName(i.flag).name !== i.name) { input[i.name] = options[optionName(i.flag).name]; delete input[optionName(i.flag).name]; }
      const typed = args.filter((value) => value !== undefined && !(Array.isArray(value) && !value.length)).length;
      positionalsFor(spec, positional.map((p) => p.name), typed, (name) => input[name] !== undefined).forEach((name, i) => { input[name] = values[i]; });
      if (spec.surface === "cli-only") return action({ spec, options, input, args });
      if (isPackShape(spec)) {
        // os-cfg's own action reads its words as given (a workflow file, not yet JSON).
        if (action) return action({ spec, options, input, args });
        return resolve(path, withAbsolutePaths(inputs, packInputFromCli(spec, input), cwd()), options);
      }
      const ctx = { path: (p) => absolutePath(p, { cwd: cwd() }) };
      input = withAbsolutePaths(inputs, input, cwd());
      const params = await spec.params(input, ctx);
      const method = typeof spec.rpc === "function" ? spec.rpc(input) : spec.rpc;
      if (action) return action({ spec, method, params, options, input, args });
      return run(spec, method, params, options, path, { input, group });
    });
  }
}

/**
 * A CLI-shape group's commands for the `os` pack, before zod: each command's inputs as plain
 * descriptors. The pack module turns the descriptors into zod (commands/cli/index.js), so this
 * file stays free of both libraries. Pack-shape and cli-only commands are not here.
 */
export function packCommandsOf(group) {
  const commands = {};
  for (const [name, spec] of Object.entries(group.commands)) {
    if (!onAssistant(spec) || isPackShape(spec)) continue;
    const inputs = [];
    for (const a of spec.args || []) {
      const { name: n, required, variadic, path: mode } = argName(a);
      inputs.push({ name: n, type: variadic && spec.rest !== n ? "list" : "text", required, description: spec.argDescriptions?.[n] || "", positional: true, ...(mode ? { path: mode } : {}) });
    }
    for (const option of spec.options || []) {
      if (option.assistant === false) continue;
      const { name: n, value } = optionName(option.flag);
      inputs.push({ name: n, type: option.type || (value ? "text" : "flag"), required: Boolean(option.required), description: option.description || "", ...(option.default !== undefined ? { default: option.default } : {}), ...(option.path ? { path: option.path } : {}) });
    }
    commands[name] = { spec, inputs, positional: inputs.filter((i) => i.positional).map((i) => i.name) };
  }
  return commands;
}
