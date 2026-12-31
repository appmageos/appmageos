// Which os-cfg command an argv runs. The one answer for permission rules, risk classes and the
// account-removal question. tests/os-cfg-command-of-argv.test.js compares it with os-cfg's own
// parser (commander) for every command of every group.
import { basename } from "node:path";
import { CLI_GROUPS } from "./groups.js";
import { absolutePath, cliInputsOf, commandPath, list, methodIdsOf, onCli, optionName, osCfgFlagsOf, packInputFromCli, readFlags } from "./CliGroup.js";

const HELP = new Set(["-h", "--help"]);
let index = null;

/** os-cfg itself: the only names a rule or an allowance accepts. `./os-cfg` is somebody else's program. */
export const isOsCfg = (word) => word === "os-cfg" || word === "/usr/bin/os-cfg";
/** Anything called os-cfg: for what is refused or asked about, never for what is allowed. */
export const namedOsCfg = (word) => basename(word || "") === "os-cfg";

/**
 * A line as the readers below take it: a command of parseCommandLine (ShellLine.js), whose `later` names the words the shell
 * still changes, or the finished words os-cfg was started with. Pass the whole command, never its argv alone: that drops the mark.
 */
const lineOf = (line) => (Array.isArray(line) ? { argv: line.map(String), later: [] } : { argv: line.argv, later: line.later || [] });

/** Every way to write a command (aliases included) -> { path, risk }, and the words that only lead to one. */
function spellings() {
  if (index) return index;
  index = { commands: new Map(), categories: new Set([""]), above: new Set() };
  for (const group of CLI_GROUPS) {
    for (const [name, spec] of Object.entries(group.commands)) {
      if (!onCli(spec)) continue;
      const words = name ? name.split(" ") : [];
      let ways = [group.namespace, ...(group.cliAliases || [])];
      words.forEach((word, i) => {
        const aliases = i === words.length - 1 ? spec.cliAliases : group.subgroups?.[words.slice(0, i + 1).join(" ")]?.aliases;
        ways = ways.flatMap((way) => [word, ...(aliases || [])].map((last) => `${way} ${last}`));
      });
      for (const way of ways) {
        for (const parts = way.split(" "); parts.length > 1;) { parts.pop(); index.above.add(parts.join(" ")); }
        index.commands.set(way, { path: commandPath(group, name).split(" "), risk: spec.risk || null, spec, group });
        const parts = way.split(" ");
        for (let n = 1; n < parts.length; n += 1) index.categories.add(parts.slice(0, n).join(" "));
      }
    }
  }
  return index;
}

const MOST_WORDS = 12; // no command name has more; a line with thousands of words is read once, not once per word
function longest(words) {
  const { commands } = spellings();
  for (let n = Math.min(words.length, MOST_WORDS); n > 0; n -= 1) {
    const command = commands.get(words.slice(0, n).join(" "));
    if (command) return command;
  }
  return null;
}

/**
 * The command these words run: { path: ["disk", "erase"], risk }, or { path, risk: "read", help: true }
 * when they only print help. Null when it is not recognised, and when a flag stands before or inside
 * the name: `os-cfg user -- delete bob` runs "user delete" and reads like "user".
 * `rpc call` goes as far as the method, each being its own operation (its risk is not known here).
 * Null too when the shell still fills in a word of the name, or any word of a command that has others below it.
 * @param {string[]|{ argv: string[], later?: number[] }} line  starting with os-cfg itself (lineOf)
 */
export function osCfgCommand(line) {
  const { argv, later } = lineOf(line);
  const args = argv.slice(1);
  const end = args.findIndex((word) => word.startsWith("-"));
  const leading = end < 0 ? args : args.slice(0, end);
  const { commands, categories, above } = spellings();
  const category = leading.join(" ");
  const flags = args.slice(leading.length);
  if (categories.has(category) && !commands.has(category) && (!flags.length || (flags.length === 1 && HELP.has(flags[0])))) return { path: leading, risk: "read", help: true };
  if (leading.length === 1 && leading[0] === "help") return { path: leading, risk: "read", help: true };
  const command = longest(leading);
  if (!command || longest(args.filter((word) => !word.startsWith("-"))) !== command) return null;
  // `workflow run --wait-ms 5 show r1` runs "workflow run show": a flag with its value stands inside the name.
  const { length } = longestWay(args);
  if (later.some((at) => at <= length + (command.path.join(" ") === "rpc call" ? 1 : 0)) || (later.length && above.has(args.slice(0, length).join(" ")))) return null;
  const below = readFlags(args.slice(length), osCfgFlagsOf(command.spec), (_word, words) => words.length).words[0];
  const deeper = [...args.slice(0, length), below].join(" ");
  if (below !== undefined && (commands.has(deeper) || categories.has(deeper))) return null;
  if (command.path.join(" ") !== "rpc call") return { path: command.path, risk: command.risk, ...(command.spec.private ? { private: command.spec.private } : {}) };
  return leading.length > 2 ? { path: ["rpc", "call", leading[2]], risk: null } : null;
}

/** The RPC methods an os-cfg line can call, as its command's spec names them. */
export function osCfgMethods(line) {
  const found = longestWay(lineOf(line).argv.slice(1));
  return found ? methodIdsOf(found.group, found.spec) : [];
}

/**
 * An os-cfg line as os-cfg itself reads it (CliGroup.js, readFlags): { spec, group, input, given, refused, short, later }, or null for a line
 * that names no command. `input` is what the command gets, defaults included; `given` every [input, value] of the line, also
 * one that is left over; `refused`: os-cfg does not run it (a flag it does not have, one given twice or without its value, a
 * word too many or too few); `short`: only because an input is still to be given; `later`: the shell still changes a word
 * of it, so none of this is certain. Every permission check that looks at the inputs of a line reads them here.
 */
export function osCfgLine(line) {
  const { argv, later } = lineOf(line);
  const words = argv.slice(1);
  const found = longestWay(words);
  if (!found) return null;
  const { spec, group } = found;
  const inputs = cliInputsOf(spec), positional = inputs.filter((i) => i.positional), byName = new Map(inputs.map((i) => [i.name, i]));
  let refused = false;
  const read = readFlags(words.slice(found.length), osCfgFlagsOf(spec, inputs), (_word, _words, at) => { refused = true; return at; });
  const input = {};
  for (const i of inputs) if (i.flag) { const value = read.input[i.name] ?? i.default ?? (optionName(i.flag).negate && !inputs.some((o) => o !== i && o.name === i.name) ? true : undefined); if (value !== undefined) input[i.name] = value; }
  const given = read.given.filter(([flag]) => byName.has(flag.name)).map(([flag, value]) => [byName.get(flag.name), value]);
  read.words.forEach((word, at) => {
    const one = positional[Math.min(at, positional.length - 1)];
    if (!one || (at >= positional.length && !one.variadic)) refused = true;
    else if (one.variadic) input[one.name] = [...(input[one.name] || []), word];
    else input[one.name] = word;
    if (one) given.push([one, word]);
  });
  for (const i of positional) if (i.variadic && !i.required) input[i.name] ??= [];
  refused ||= read.missing.length > 0 || read.repeated.length > 0;
  const short = !refused && inputs.some((i) => i.required && input[i.name] === undefined);
  return { spec, group, input, given, refused: refused || short, short, later: later.length > 0 };
}

/**
 * The method and parameters of an `os-cfg rpc call` or `os-cfg ui act` line, as os-cfg itself takes them, or null for any other
 * line. `unreadable`: the parameters are not in the line, or not JSON, or the shell still changes the line, so nobody can say what they are.
 */
export function rpcCallOf(given) {
  const command = osCfgCommand(given);
  if (!command || command.help) return null;
  if (command.path.join(" ") === "ui act") return semanticCallOf(given);
  if (command.path[0] !== "rpc" || command.path[1] !== "call") return null;
  const method = command.path[2];
  const line = osCfgLine(given);
  const { params: typed, paramsBase64, paramsStdin } = line.input;
  let unreadable = line.refused || line.later || paramsStdin === true || (typed !== undefined && paramsBase64 !== undefined);
  const text = typed ?? (paramsBase64 === undefined ? undefined : Buffer.from(String(paramsBase64), "base64url").toString("utf8"));
  let params = {};
  if (text !== undefined) try { params = JSON.parse(text); } catch { unreadable = true; }
  if (!params || typeof params !== "object" || Array.isArray(params)) { params = {}; unreadable = true; }
  return { method, params, ...(unreadable ? { unreadable: true } : {}) };
}

/** `ui act <target> <kind> <id>` presses a control or runs an app's command: UiControllerRpc.executeSemantic, as os-cfg sends it. */
function semanticCallOf(given) {
  const line = osCfgLine(given);
  let unreadable = line.refused || line.later;
  const json = (text) => { try { return JSON.parse(text); } catch { unreadable = true; return undefined; } };
  const { target, kind, id, operation: how, value } = line.input;
  const operation = { kind, id, ...(how ? { operation: how } : {}), ...(value === undefined ? {} : { value: json(value) }) };
  return { method: "UiControllerRpc.executeSemantic", params: { target: json(target) ?? {}, operation }, ...(unreadable ? { unreadable: true } : {}) };
}

/**
 * The files an os-cfg line reads or writes: the inputs its spec declares as paths (CliGroup.js, `path`), as
 * --flag value, --flag=value, -f value, -fvalue or a positional. { read: [...], write: [...] }, absolute; a
 * relative one is resolved against every folder in `cwds`, since the folder it runs in is not always known.
 */
export function osCfgFiles(given, { home = "/", cwds = [home] } = {}) {
  const files = { read: [], write: [] };
  const line = osCfgLine(given);
  if (!line) return files;
  const add = (input, value) => {
    if (!input.path || input.path === "none" || typeof value !== "string" || value === "") return;
    for (const cwd of new Set(cwds)) {
      const file = absolutePath(value, { cwd, home });
      const list = input.path === "write" ? files.write : files.read;
      list.push(file, ...(input.path === "write" ? [`${file.replace(/\/+$/u, "")}/…`] : []));
    }
  };
  for (const [input, value] of line.given) add(input, value);
  return files;
}

/** Whether the shell still changes a line whose command takes files: it may name others than osCfgFiles finds. */
export function osCfgFilesLater(given) {
  const line = osCfgLine(given);
  return Boolean(line?.later) && cliInputsOf(line.spec).some((input) => input.path && input.path !== "none");
}

/**
 * The wanted RPCs that an os-cfg line calls, with the parameters its command's spec makes of the words: [{ method, params }].
 * No other command's parameters are made here: making them can read the file that is named, and nobody has been asked yet.
 * The parameters are {} when the spec can't make them, os-cfg refuses the line or the shell still fills it in, so a record they should name is not found.
 */
export function osCfgCalls(given, wanted) {
  const line = osCfgLine(given);
  if (!line || osCfgCommand(given)?.help) return [];
  const methods = osCfgMethods(given).filter(wanted);
  if (!methods.length) return [];
  let params = {};
  if (!line.refused && !line.later) try { params = line.spec.params?.(line.input, { path: (file) => file }) || {}; } catch { params = {}; }
  if (typeof params.then === "function") { params.catch(() => {}); params = {}; }
  return methods.map((method) => ({ method, params }));
}

/**
 * The method and parameters a named command of an os-cfg line calls (`os-cfg chat retry m1`), or null when it calls none or
 * os-cfg refuses the line. A word the shell still changes stays as it is written, so a record it should name is not found.
 */
export function osCfgCallOf(given) {
  const line = osCfgLine(given);
  if (!line || line.refused || typeof line.spec.to !== "function") return null;
  const input = { ...line.input };
  // "a.png,b.png" is two: the command's own input rules split it when it runs, which is not done here.
  for (const { name, kind } of cliInputsOf(line.spec)) if (kind === "list" && input[name] !== undefined) input[name] = list(input[name]);
  try {
    const call = line.spec.to(packInputFromCli(line.spec, input));
    // Such a command looks something up first, which nobody has been asked about yet; without a context it fails, and quietly here.
    if (typeof call?.then === "function") { call.catch(() => {}); return null; }
    return call?.rpc ? { method: call.rpc, params: call.params } : null;
  } catch { return null; }
}

function longestWay(words) {
  const { commands } = spellings();
  for (let n = Math.min(words.length, MOST_WORDS); n > 0; n -= 1) {
    const command = commands.get(words.slice(0, n).join(" "));
    if (command) return { spec: command.spec, group: command.group, length: n };
  }
  return null;
}
