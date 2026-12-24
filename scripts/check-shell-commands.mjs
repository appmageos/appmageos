#!/usr/bin/env node
// No shell command is built from a value. A program is started with its arguments as a list (execFile, spawn,
// OSProcessService.runUserCommand); a shell gets a fixed script, and values only as its arguments ($1, "$@").
// Fails the build, `just sync` and the full tests on, in the server code of every app, the session runtime, the
// packages, os-cfg and the system's Python and Rust programs:
//   exec     exec/execSync of child_process under any name, or Bun's $: they run a line of text in a shell;
//   option   a program started with the `shell` option;
//   script   a script for sh, bash, su, python ... (-c) or node, perl ... (-e) that is not fixed text. The value is
//            followed: through constants, imports, templates, both sides of a choice, lists and tables of fixed texts.
//            A program that can't be told counts as a shell;
//   quote    a value quoted for a shell, or the use of such a function: that is how a command line is built from values.
// The keys a person set to a command of their own (command_NAME in wayfire.ini) are run by the compositor and never
// pass the server, so they need no exception. Developer scripts (scripts/) are not checked: nothing from outside reaches them.
// Something that is right anyway stands in ALLOWED with its reason; an entry no longer needed fails too.
// Run: node scripts/check-shell-commands.mjs
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = "subsystems/web-runtime/apps/system-ui-server/src/server";

export const ALLOWED = Object.freeze([
  { file: `${server}/ai/sandbox/AgentSandbox.js`, kind: "quote", why: "the Assistant's shell is a shell on purpose: this writes the script that starts it inside the sandbox" },
  { file: `${server}/ai/tools/AgentToolRegistry.js`, kind: "quote", why: "the Assistant's shell tool: the command is what the person's rules let it run, in the sandbox" },
  { file: `${server}/services/AIAgentService.js`, kind: "quote", why: "the Assistant's watch on a file or command is a line for the same shell tool" },
  { file: `${server}/services/app-center/OciSource.js`, kind: "quote", why: "a line typed into the person's own terminal, whose shell reads it" },
  { file: `${server}/ai/tools/AgentTerminal.js`, kind: "quote", why: "a line typed into the Assistant's terminal, after the same rules as its shell tool" },
  { file: `${server}/ai/privileged/PrivilegedCommand.js`, kind: "quote", why: "text for the rules and the dialog; the command itself runs from its list" },
  { file: `${server}/desktop/PowerPolicy.js`, kind: "quote", why: "swayidle's config file; the only command in it is a constant" },
  { file: `${server}/helpers/recording-segments.js`, kind: "quote", why: "ffmpeg's list of files, which has the same quoting; no shell reads it" },
  { file: "subsystems/web-runtime/apps/studio/src/server/render/OfflineRenderer.js", kind: "quote", why: "ffmpeg's list of files, which has the same quoting; no shell reads it" },
  { file: "subsystems/web-runtime/apps/studio/src/server/render/OverlayPass.js", kind: "quote", why: "ffmpeg's list of files, which has the same quoting; no shell reads it" },
  { file: `${server}/helpers/HeadlessDisplay.js`, kind: "script", why: "wayfire -c names its config file; the program is wayfire or the path a test gives" },
  { file: `${server}/services/PtySessionService.js`, kind: "option", why: "the shell of a terminal tab in its description; the pty helper gets it as an argument" },
]);

const SHELLS = new Set(["sh", "bash", "dash", "ash", "zsh", "ksh", "fish", "busybox", "su", "runuser", "script", "flock", "python", "python3"]);
const EVALUATORS = new Set(["node", "bun", "deno", "perl", "ruby"]);
const QUOTED = "'\\''"; // what ends, escapes and opens a single-quoted word again

// ---- reading JavaScript: tokens, then a tree by brackets ----------------------------------------

const ESCAPES = { n: "\n", t: "\t", r: "\r", 0: "\0", b: "\b", f: "\f", v: "\v", "\n": "" };
const unescape = (text) => text.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([\s\S]))/giu,
  (_all, a, b, c, d) => (a || b || c ? String.fromCodePoint(Number.parseInt(a || b || c, 16)) : ESCAPES[d] ?? d));

/** The tree of SOURCE: strings, templates, words, signs and bracketed groups, each with its line. */
export function parse(source) {
  let at = 0;
  let line = 1;
  const step = (text) => { at += text.length; line += text.split("\n").length - 1; };
  const REGEX_AFTER = /^(?:return|typeof|case|in|of|delete|void|throw|await|yield|else|do)$/u;
  function group(close) {
    const items = [];
    while (at < source.length) {
      const c = source[at];
      const rest = (re) => { re.lastIndex = at; return re.exec(source)?.[0]; };
      const start = line;
      if (/\s/u.test(c)) { step(rest(/\s+/uy)); continue; }
      if (c === "/" && source[at + 1] === "/") { step(rest(/\/\/[^\n]*/uy)); continue; }
      if (c === "/" && source[at + 1] === "*") { step(rest(/\/\*[\s\S]*?\*\//uy) ?? source.slice(at)); continue; }
      if (c === close) { step(c); return items; }
      if (c === '"' || c === "'") {
        const text = rest(c === '"' ? /"(?:[^"\\\n]|\\[\s\S])*"/uy : /'(?:[^'\\\n]|\\[\s\S])*'/uy) ?? c;
        step(text);
        items.push({ t: "str", v: unescape(text.slice(1, -1)), line: start });
        continue;
      }
      if (c === "`") {
        step(c);
        const node = { t: "tpl", strs: [], exprs: [], line: start };
        for (;;) {
          const text = rest(/(?:[^`\\$]|\\[\s\S]|\$(?!\{))*/uy) ?? "";
          step(text);
          node.strs.push(unescape(text));
          if (source.startsWith("${", at)) { step("${"); node.exprs.push(group("}")); } else { step(source[at] ?? " "); break; }
        }
        items.push(node);
        continue;
      }
      if (/[([{]/u.test(c)) {
        step(c);
        items.push({ t: "group", open: c, items: group({ "(": ")", "[": "]", "{": "}" }[c]), line: start });
        continue;
      }
      const prev = items.at(-1);
      const afterValue = prev && (prev.t === "str" || prev.t === "tpl" || prev.t === "num" || prev.t === "re" || prev.t === "group" || (prev.t === "id" && !REGEX_AFTER.test(prev.v)));
      if (c === "/" && !(afterValue && !(prev.t === "group" && prev.open === "{"))) {
        const text = rest(/\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/uy);
        if (text) { step(text); items.push({ t: "re", line: start }); continue; }
      }
      const word = rest(/[\p{ID_Start}$_#][\p{ID_Continue}$]*/uy);
      if (word) { step(word); items.push({ t: "id", v: word, line: start }); continue; }
      const number = rest(/\d[\w.]*/uy);
      if (number) { step(number); items.push({ t: "num", v: number, line: start }); continue; }
      const sign = rest(/=>|\?\.(?!\d)|\?\?=?|\.\.\.|[=!]==?|&&=?|\|\|=?|[+\-*/%&|^<>]=|\+\+|--|[\s\S]/uy);
      step(sign);
      items.push({ t: "p", v: sign, line: start });
    }
    return items;
  }
  return group(null);
}

const is = (node, v) => node?.t === "p" && node.v === v;
const word = (node, v) => node?.t === "id" && (v === undefined || node.v === v);
const bracket = (node, open) => node?.t === "group" && node.open === open;

/** NODES cut at each SIGN on their own level. */
function cut(nodes, sign) {
  const parts = [[]];
  for (const node of nodes) if (is(node, sign)) parts.push([]); else parts.at(-1).push(node);
  return parts;
}

/** Every bracketed group under NODES, with the nodes it stands among. */
function* lists(nodes) {
  for (const node of nodes) {
    if (node.t === "tpl") for (const expr of node.exprs) yield* lists(expr);
    if (node.t !== "group") continue;
    yield { node, siblings: nodes };
    yield* lists(node.items);
  }
}

// ---- what a file declares ------------------------------------------------------------------------

const FROM = /^(?:node:)?child_process$/u;

/** What the names of a file stand for: its constants, its imports, and the names that may hold anything. */
export function readFacts(source) {
  const tree = parse(source);
  const facts = { tree, constants: new Map(), imports: new Map(), changing: new Set(), quoting: new Set() };
  for (const nodes of [tree, ...[...lists(tree)].map(({ node }) => node.items)]) {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (word(node, "const") && word(nodes[i + 1]) && is(nodes[i + 2], "=")) {
        let end = i + 3;
        while (end < nodes.length && !is(nodes[end], ";") && !is(nodes[end], ",")) end += 1;
        const { v: name } = nodes[i + 1];
        const value = nodes.slice(i + 3, end);
        if (facts.constants.has(name)) facts.changing.add(name); else facts.constants.set(name, value);
        if ((is(value[1], "=>") || is(value[2], "=>")) && holdsQuote(value)) facts.quoting.add(name);
      }
      if ((word(node, "let") || word(node, "var")) && word(nodes[i + 1])) facts.changing.add(nodes[i + 1].v);
      if (word(node, "function") && word(nodes[i + 1]) && nodes[i + 3] && holdsQuote([nodes[i + 3]])) facts.quoting.add(nodes[i + 1].v);
      // The parameters of a function: (a, { b }) => ..., name(a) { ... }, a => ...
      if (bracket(node, "(") && (is(nodes[i + 1], "=>") || (bracket(nodes[i + 1], "{") && !word(nodes[i - 1], "if")))) for (const name of namesIn(node.items)) facts.changing.add(name);
      if (word(node) && is(nodes[i + 1], "=>")) facts.changing.add(node.v);
      if (word(node, "import")) {
        const from = nodes.slice(i + 1, i + 6).findIndex((n) => word(n, "from"));
        const target = from >= 0 ? nodes[i + 2 + from] : null;
        if (target?.t === "str") for (const part of cut(nodes.slice(i + 1, i + 1 + from), ",")) importNames(part, target.v, facts.imports);
      }
    }
  }
  return facts;
}

function* namesIn(nodes) {
  for (const node of nodes) if (word(node)) yield node.v; else if (node.t === "group") yield* namesIn(node.items);
}

function importNames(part, from, imports) {
  if (is(part[0], "*") && part[2]) imports.set(part[2].v, { from, name: "*" });
  else if (word(part[0])) imports.set(part[0].v, { from, name: "default" });
  else if (bracket(part[0], "{")) for (const item of cut(part[0].items, ",")) if (item.length) imports.set(item.at(-1).v, { from, name: item[0].v });
}

function holdsQuote(nodes) {
  return nodes.some((node) => (node.t === "str" && node.v.includes(QUOTED)) || (node.t === "tpl" && (node.strs.some((s) => s.includes(QUOTED)) || node.exprs.some(holdsQuote)))
    || (node.t === "group" && holdsQuote(node.items)));
}

// ---- following a value ---------------------------------------------------------------------------

class Follow {
  constructor(facts, load) { this.facts = facts; this.load = load; this.open = new Set(); }

  /** The nodes a name stands for, and the file they are in; null when it may hold anything. */
  async named(name) {
    if (this.facts.changing.has(name)) return null;
    if (this.facts.constants.has(name)) return { nodes: this.facts.constants.get(name), in: this };
    const source = this.facts.imports.get(name);
    if (!source?.from.startsWith(".")) return null;
    const facts = await this.load(source.from);
    if (!facts || facts.changing.has(source.name) || !facts.constants.has(source.name)) return null;
    return { nodes: facts.constants.get(source.name), in: new Follow(facts, facts.load) };
  }

  /** Whether NODES are fixed text, whatever happens at run time. TABLE: also a list or table of fixed texts. */
  async fixed(nodes, table = false) {
    if (!nodes.length) return false;
    if (nodes.length === 1) {
      const [node] = nodes;
      if (node.t === "str" || node.t === "num") return true;
      if (node.t === "tpl") return this.every(node.exprs, (expr) => this.fixed(expr));
      if (bracket(node, "(")) return this.fixed(node.items, table);
      if (table && node.t === "group") {
        return this.every(cut(node.items, ",").filter((part) => part.length), (part) => this.fixed(node.open === "{" ? (is(part[1], ":") ? part.slice(2) : part) : part, true));
      }
      return word(node) ? this.through(node.v, (target) => target.in.fixed(target.nodes, table)) : false;
    }
    const choice = nodes.findIndex((node) => is(node, "?"));
    if (choice > 0) {
      let depth = 0;
      for (let i = choice + 1; i < nodes.length; i += 1) {
        if (is(nodes[i], "?")) depth += 1;
        if (is(nodes[i], ":") && (depth -= 1) < 0) return await this.fixed(nodes.slice(choice + 1, i)) && this.fixed(nodes.slice(i + 1));
      }
      return false;
    }
    const sum = cut(nodes, "+");
    if (sum.length > 1) return this.every(sum, (part) => this.fixed(part));
    const method = (object, name) => word(nodes[0], object) && is(nodes[1], ".") && word(nodes[2], name) && nodes.length === 4;
    if (method("String", "raw")) return this.fixed([nodes[3]]);
    if (method("Object", "freeze")) return this.fixed([nodes[3]], table);
    if ((bracket(nodes[0], "[") || word(nodes[0])) && is(nodes[1], ".") && word(nodes[2], "join") && nodes.length === 4) return await this.fixed([nodes[0]], true) && this.fixed(nodes[3].items);
    // An entry of a table of fixed texts: TABLE.name, TABLE[anything].
    if (word(nodes[0]) && ((nodes.length === 2 && bracket(nodes[1], "[")) || (nodes.length === 3 && is(nodes[1], ".") && word(nodes[2])))) {
      return this.through(nodes[0].v, (target) => target.in.fixed(target.nodes, true));
    }
    return false;
  }

  async through(name, then) {
    if (this.open.has(name)) return false;
    this.open.add(name);
    const target = await this.named(name);
    const result = target ? await then(target) : false;
    this.open.delete(name);
    return result;
  }

  async every(list, test) {
    for (const item of list) if (!await test(item)) return false;
    return true;
  }

  /** The text of one argument when it is a plain literal or a constant of one, else null. */
  async text(nodes) {
    if (nodes.length !== 1) return null;
    const [node] = nodes;
    if (node.t === "str") return node.v;
    if (node.t === "tpl" && !node.exprs.length) return node.strs[0];
    if (bracket(node, "(")) return this.text(node.items);
    return word(node) ? await this.through(node.v, (target) => target.in.text(target.nodes)) || null : null;
  }
}

const EXEC = "runs a line of text in a shell: use execFile or spawn with the arguments as a list";
const EXEC_NAME = /^exec(?:Sync)?$/u;

/** The findings of one JavaScript file: [{line, kind, text}]. LOAD reads the facts of an imported file. */
export async function check(source, { load = async () => null } = {}) {
  const facts = readFacts(source);
  const follow = new Follow(facts, load);
  const found = [];
  const add = (line, kind, text) => { if (!found.some((f) => f.line === line && f.kind === kind)) found.push({ line, kind, text }); };
  const levels = [{ nodes: facts.tree }, ...[...lists(facts.tree)].map(({ node, siblings }) => ({ nodes: node.items, node, siblings }))];
  const parents = new Map(levels.map((level) => [level.nodes, level.node]));
  const takesExec = (nodes) => cut(nodes, ",").some((part) => (word(part[0]) || part[0]?.t === "str") && EXEC_NAME.test(part[0].v));
  // The names the whole module has here: import cp from, import * as cp from, const cp = require().
  const modules = new Set([...facts.imports].filter(([, { from, name }]) => FROM.test(from) && (name === "*" || name === "default")).map(([name]) => name));
  for (const { nodes } of levels) {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node.t === "str" && FROM.test(node.v) && word(nodes[i - 1], "from") && bracket(nodes[i - 2], "{") && takesExec(nodes[i - 2].items)) add(node.line, "exec", EXEC);
      if (!bracket(node, "(") || node.items[0]?.t !== "str" || !FROM.test(node.items[0].v) || !(word(nodes[i - 1], "import") || word(nodes[i - 1], "require"))) continue;
      const begin = word(nodes[i - 2], "await") ? i - 2 : i - 1;
      const kept = is(nodes[begin - 1], "=") ? nodes[begin - 2] : null;
      if (bracket(kept, "{") && takesExec(kept.items)) add(node.line, "exec", EXEC);
      if (is(nodes[i + 1], ".") && EXEC_NAME.test(nodes[i + 2]?.v)) add(node.line, "exec", EXEC);
      if (word(kept)) modules.add(kept.v);
      if (bracket({ ...parents.get(nodes) }, "(") && !kept) add(node.line, "exec", "takes child_process apart where it can't be followed: import the functions by name");
    }
  }
  for (const { nodes } of levels) {
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (word(node) && modules.has(node.v) && !is(nodes[i - 1], ".")) {
        const member = is(nodes[i + 1], ".") || is(nodes[i + 1], "?.") ? nodes[i + 2]?.v : bracket(nodes[i + 1], "[") ? nodes[i + 1].items[0]?.v ?? "" : "";
        if (EXEC_NAME.test(member) || (is(nodes[i - 1], "=") && bracket(nodes[i - 2], "{") && takesExec(nodes[i - 2].items))) add(node.line, "exec", EXEC);
      }
      if (word(node, "Bun") && is(nodes[i + 1], ".") && word(nodes[i + 2], "$")) add(node.line, "exec", EXEC);
      if (node.t === "str" && node.v === "bun" && word(nodes[i - 1], "from") && bracket(nodes[i - 2], "{") && [...namesIn(nodes[i - 2].items)].includes("$")) add(node.line, "exec", EXEC);
      if (node.t !== "group" && holdsQuote([node])) add(node.line, "quote", "quotes a value for a shell: hand the program its arguments as a list");
    }
  }
  for (const [name, { from, name: exported }] of facts.imports) {
    if (!from.startsWith(".") || !(await load(from))?.quoting.has(exported)) continue;
    const index = source.search(new RegExp(`\\b${name.replaceAll("$", "\\$")}\\b`, "u"));
    add(source.slice(0, index).split("\n").length, "quote", `${name} quotes a value for a shell: hand the program its arguments as a list`);
  }
  const startsPrograms = [...facts.imports.values()].some(({ from }) => FROM.test(from)) || modules.size > 0;
  for (const { nodes, node, siblings } of levels) {
    if (!node) continue;
    const parts = cut(nodes, ",");
    if (node.open === "{") {
      const own = parts.find((part) => word(part[0], "shell") && (part.length === 1 || is(part[1], ":")));
      const options = parts.some((part) => word(part[0]) && /^(?:env|cwd|stdio|timeout|encoding|maxBuffer|detached|windowsHide)$/u.test(part[0].v));
      if (own && !word(own[2], "false") && (word(own[2], "true") || (options && startsPrograms))) add(own[0].line, "option", "starts the program through a shell: leave `shell` out and give the arguments as a list");
      continue;
    }
    for (let i = 0; i < parts.length; i += 1) {
      const flag = parts[i].length === 1 && parts[i][0].t === "str" ? parts[i][0].v : "";
      const evaluates = /^(?:-e|-p|-pe|--eval|--print)$/u.test(flag);
      if ((!evaluates && !/^(?:-[a-z]*c|--command)$/u.test(flag)) || !parts[i + 1]?.length) continue;
      // What runs it: the elements before it, then the arguments before the list it stands in.
      const before = parts.slice(0, i);
      if (node.open === "[" && bracket(parents.get(siblings), "(")) {
        const outer = cut(siblings, ",");
        before.unshift(...outer.slice(0, outer.findIndex((part) => part.includes(node))));
      }
      const names = [];
      for (const part of before) names.push(await follow.text(part));
      const runs = evaluates ? EVALUATORS : SHELLS;
      const known = names.some((name) => name && runs.has(path.basename(name)));
      // `-e` alone says nothing about the program; `-c` after a program that can't be told may be a shell's.
      if (!known && (evaluates || !/^(?:-[eilux]*c|--command)$/u.test(flag) || (names[0] && !names[0].startsWith("-")))) continue;
      if (!await follow.fixed(parts[i + 1])) add(parts[i][0].line, "script", `gives ${known ? "a shell" : "a program that may be a shell"} a script that is not fixed text: keep the script fixed and pass values as its arguments ("$1")`);
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** The findings of one Python or Rust file. */
export function checkOther(source, language) {
  const found = [];
  const rules = language === "python"
    ? [[/\bshell\s*=\s*True\b|[(,]\s*shell\s*=\s*(?!False\b)\w|^\s*shell=(?!False\b)\w|\bos\.(?:system|popen)\(|\bsubprocess\.get(?:status)?output\(|\bcreate_subprocess_shell\(/u, "exec", "runs a line of text in a shell: give the program and its arguments as a list"],
      [/["'](?:\/(?:usr\/)?bin\/)?(?:ba|da|z)?sh["']\s*,\s*["']-[a-z]*c["']\s*,(?!\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Z][A-Z_]*)\s*(?:[,\])]|$))/u, "script", "gives a shell a script that is not fixed text"]]
    : [[/"-[a-z]*c"\s*(?:,|\)\s*\.arg\()\s*&?(?:format!|\w+\b(?!!)|\[)/u, "script", "gives a shell a script that is not fixed text"]];
  const lines = source.split("\n");
  for (const [index, line] of lines.entries()) {
    if (/^\s*(?:#|\/\/)/u.test(line)) continue;
    for (const [pattern, kind, text] of rules) {
      if (!pattern.test(line)) continue;
      if (language === "rust" && !/["/](?:ba|da|z)?sh"/u.test(lines.slice(Math.max(0, index - 4), index + 1).join("\n"))) continue;
      found.push({ line: index + 1, kind, text });
    }
  }
  return found;
}

// ---- the files -----------------------------------------------------------------------------------

const SKIPPED = /^(?:node_modules|vendor|client|dist|build|target|tests?|__tests__|fixtures|\.git)$/u;

async function* walk(directory) {
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true }).catch(() => [])) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) { if (!SKIPPED.test(entry.name)) yield* walk(file); } else if (entry.isFile()) yield file;
  }
}

/** [{file, language}] of everything the gate reads. */
export async function serverFiles() {
  const files = [];
  for (const directory of ["subsystems", "mkosi.extra"]) {
    for await (const file of walk(directory)) {
      if (/\.transpiled\.|\.generated\.|\.test\.|(?:^|\/)test_[^/]*\.py$/u.test(file)) continue;
      const language = /\.(?:m|c)?js$/u.test(file) ? "javascript" : file.endsWith(".py") ? "python" : file.endsWith(".rs") ? "rust"
        : !path.extname(file) && file.startsWith("mkosi.extra/usr/") && /^#!.*python/u.test((await readFile(path.join(root, file), "latin1")).slice(0, 80)) ? "python" : null;
      if (language) files.push({ file, language });
    }
  }
  return files;
}

/** Reads the facts of a file imported by another, once. */
function loader(cache = new Map()) {
  const forFile = (file) => async (from) => {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), from));
    if (!cache.has(target)) cache.set(target, readFile(path.join(root, target), "utf8").then((source) => Object.assign(readFacts(source), { load: forFile(target) }), () => null));
    return cache.get(target);
  };
  return forFile;
}

/** {problems, files}: every finding that is not allowed, and every exception that is not needed. */
export async function run(allowed = ALLOWED) {
  const files = await serverFiles();
  const loadFor = loader();
  const used = new Set();
  const problems = [];
  for (const { file, language } of files) {
    const source = await readFile(path.join(root, file), "utf8");
    for (const finding of language === "javascript" ? await check(source, { load: loadFor(file) }) : checkOther(source, language)) {
      const exception = allowed.find((entry) => entry.file === file && entry.kind === finding.kind);
      if (exception) used.add(exception); else problems.push(`${file}:${finding.line}: ${finding.text}`);
    }
  }
  for (const entry of allowed) if (!used.has(entry)) problems.push(`${entry.file}: the exception "${entry.kind}" is not needed any more: remove it from ALLOWED`);
  if (files.filter(({ language }) => language === "javascript").length < 300) problems.push("the server code was not found");
  return { problems, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { problems, files } = await run();
  if (problems.length) {
    process.stderr.write(`${problems.join("\n")}\ncheck-shell-commands: ${problems.length} to fix\n`);
    process.exit(1);
  }
  process.stdout.write(`check-shell-commands: ${files.length} files, no shell command is built from a value\n`);
}
