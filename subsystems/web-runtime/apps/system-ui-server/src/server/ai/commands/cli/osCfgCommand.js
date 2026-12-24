// Which os-cfg command an argv runs. The one answer for permission rules, risk classes and the
// account-removal question. tests/os-cfg-command-of-argv.test.js compares it with os-cfg's own
// parser (commander) for every command of every group.
import { basename } from "node:path";
import { CLI_GROUPS } from "./groups.js";
import { absolutePath, classOf, cliInputsOf, commandPath, onCli, rpcMethodsOf } from "./CliGroup.js";

const HELP = new Set(["-h", "--help"]);
let index = null;

/** os-cfg itself: the only names a rule or an allowance accepts. `./os-cfg` is somebody else's program. */
export const isOsCfg = (word) => word === "os-cfg" || word === "/usr/bin/os-cfg";
/** Anything called os-cfg: for what is refused or asked about, never for what is allowed. */
export const namedOsCfg = (word) => basename(word || "") === "os-cfg";

/** Every way to write a command (aliases included) -> { path, risk }, and the words that only lead to one. */
function spellings() {
  if (index) return index;
  index = { commands: new Map(), categories: new Set([""]) };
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
 * @param {string[]} argv  starting with os-cfg itself
 */
export function osCfgCommand(argv) {
  const args = argv.slice(1).map(String);
  const end = args.findIndex((word) => word.startsWith("-"));
  const leading = end < 0 ? args : args.slice(0, end);
  const { commands, categories } = spellings();
  const category = leading.join(" ");
  const flags = args.slice(leading.length);
  if (categories.has(category) && !commands.has(category) && (!flags.length || (flags.length === 1 && HELP.has(flags[0])))) return { path: leading, risk: "read", help: true };
  if (leading.length === 1 && leading[0] === "help") return { path: leading, risk: "read", help: true };
  const command = longest(leading);
  if (!command || longest(args.filter((word) => !word.startsWith("-"))) !== command) return null;
  if (command.path.join(" ") !== "rpc call") return { path: command.path, risk: command.risk, ...(command.spec.private ? { private: command.spec.private } : {}) };
  return leading.length > 2 ? { path: ["rpc", "call", leading[2]], risk: null } : null;
}

/** The RPC methods an os-cfg line can call, as its command's spec names them. */
export function osCfgMethods(argv) {
  const found = longestWay(argv.slice(1).map(String));
  return found ? rpcMethodsOf(found.spec).map((method) => (method.includes(".") ? method : `${classOf(found.group, found.spec)}.${method}`)) : [];
}

/** os-cfg's own options of `rpc call` that take a value. */
const CALL_OPTIONS = new Set(["--uid", "--timeout", "--context", "--app-id", "--elevation-token", "--elevate", "--elevation-reason", "--params-base64"]);

/**
 * The method and parameters of an `os-cfg rpc call` line, as os-cfg itself takes them, or null for any other
 * line. `unreadable`: the parameters are not in the line, or not JSON, so nobody can say what they are.
 */
export function rpcCallOf(argv) {
  const command = osCfgCommand(argv);
  if (!command || command.help || command.path[0] !== "rpc" || command.path[1] !== "call") return null;
  const method = command.path[2];
  const words = argv.slice(1).map(String);
  const given = [];
  let unreadable = false;
  let onlyPositional = false;
  for (let i = words.indexOf(method) + 1; i < words.length; i += 1) {
    const word = words[i];
    if (onlyPositional || !word.startsWith("-")) { given.push(word); continue; }
    if (word === "--") { onlyPositional = true; continue; }
    const at = word.indexOf("=");
    const name = at < 0 ? word : word.slice(0, at);
    if (word === "--password-stdin") continue;
    if (!CALL_OPTIONS.has(name)) { unreadable = true; continue; }
    const value = at < 0 ? words[i += 1] : word.slice(at + 1);
    if (name === "--params-base64") given.push(Buffer.from(String(value ?? ""), "base64url").toString("utf8"));
  }
  if (given.length > 1) unreadable = true;
  let params = {};
  if (given.length) try { params = JSON.parse(given[0]); } catch { unreadable = true; }
  if (!params || typeof params !== "object" || Array.isArray(params)) { params = {}; unreadable = true; }
  return { method, params, ...(unreadable ? { unreadable: true } : {}) };
}

const FLAG = /--?[A-Za-z][\w-]*/gu;

/**
 * The files an os-cfg line reads or writes: the inputs its spec declares as paths (CliGroup.js, `path`), as
 * --flag value, --flag=value, -f value, -fvalue or a positional. { read: [...], write: [...] }, absolute; a
 * relative one is resolved against every folder in `cwds`, since the folder it runs in is not always known.
 */
export function osCfgFiles(argv, { home = "/", cwds = [home] } = {}) {
  const files = { read: [], write: [] };
  const words = argv.slice(1).map(String);
  const found = longestWay(words);
  if (!found) return files;
  const inputs = cliInputsOf(found.spec);
  const add = (input, value) => {
    if (!input?.path || input.path === "none" || value === undefined || value === "") return;
    for (const cwd of new Set(cwds)) {
      const file = absolutePath(value, { cwd, home });
      const list = input.path === "write" ? files.write : files.read;
      list.push(file, ...(input.path === "write" ? [`${file.replace(/\/+$/u, "")}/…`] : []));
    }
  };
  const byFlag = new Map();
  for (const input of inputs) if (input.flag) for (const flag of input.flag.replace(/[<[].*$/u, "").match(FLAG) || []) byFlag.set(flag, input);
  const positional = inputs.filter((input) => input.positional);
  let seen = 0;
  let onlyPositional = false;
  for (let i = found.length; i < words.length; i += 1) {
    const word = words[i];
    if (!onlyPositional && word === "--") { onlyPositional = true; continue; }
    if (!onlyPositional && word.length > 1 && word.startsWith("-")) {
      const at = word.startsWith("--") ? word.indexOf("=") : -1;
      const name = word.startsWith("--") ? (at < 0 ? word : word.slice(0, at)) : word.slice(0, 2);
      const input = byFlag.get(name);
      if (at >= 0) add(input, word.slice(at + 1));
      else if (!word.startsWith("--") && word.length > 2) { add(input, word.slice(2)); add(input, word.slice(2).replace(/^=/u, "")); }
      else if (input && input.kind !== "flag") add(input, words[i += 1]);
      continue;
    }
    add(positional[Math.min(seen, positional.length - 1)], word);
    seen += 1;
  }
  return files;
}

function longestWay(words) {
  const { commands } = spellings();
  for (let n = Math.min(words.length, MOST_WORDS); n > 0; n -= 1) {
    const command = commands.get(words.slice(0, n).join(" "));
    if (command) return { spec: command.spec, group: command.group, length: n };
  }
  return null;
}
