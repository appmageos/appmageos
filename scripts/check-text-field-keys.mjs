#!/usr/bin/env node
// Text editing keys belong to the text field a person is typing in. This check fails when
//  - a key handler outside a field can take such a key without asking fieldOwnsKey(event) first
//    (the client core's TextFieldKeys.js): it stops the key and names an editing key, any character,
//    or no key at all;
//  - a selectstart handler refuses every selection without asking textFieldOf(event);
//  - a compositor binding (wayfire.ini, the session's own bindings, the Settings defaults) uses a text key;
//  - the Browser window's native shortcuts name one.
// It fails too when a handler on the document or the window takes Enter or Space from a focused button or link without asking
// controlOwnsKey(event).
// It also fails when a page waits for the Super key with another key: WebKitGTK never sets metaKey while Super is held,
// so such a shortcut does nothing. The compositor runs shortcuts with Super. (`ctrlKey || metaKey` is fine.)
//
// A handler on the field itself (its receiver is called ...input, ...search, ...field, ...textarea) is the field's own.
// Exemption: `// not-a-text-field: <reason>` on the line that adds the listener, or on the line above it.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindingTakesTextKey } from "../subsystems/web-runtime/apps/system-ui-server/src/client/core/TextFieldKeys.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "subsystems/web-runtime");
const require = createRequire(path.join(WEB, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

const KEY_EVENTS = new Set(["keydown", "keypress", "keyup", "beforeinput"]);
const EDITING = new Set(["ArrowLeft", "ArrowRight", "Home", "End", "Backspace", "Delete", "Insert", " ", "Space", "Spacebar", "KeyA", "KeyC", "KeyV", "KeyX", "KeyY", "KeyZ"]);
const PRESSING = new Set(["Enter", " ", "Space", "Spacebar", "NumpadEnter"]);
const FIELD_RECEIVER = /(?:input|inputEl|search|field|textarea|goto|user|pass)$/iu;
const EXEMPT = /not-a-text-field: \S/u;

const nameOf = (node) => node?.type === "Identifier" ? node.name : node?.type === "PrivateName" ? node.id.name
  : /MemberExpression$/u.test(node?.type || "") && !node.computed ? nameOf(node.property) : null;

/** Every problem in one client module: [line, text]. */
export function keyHandlerProblems(source) {
  const lines = source.split("\n");
  const ast = parse(source, { sourceType: "module", plugins: ["decorators-legacy", "classProperties"], errorRecovery: true });
  const functions = new Map(), listeners = [];
  // A function under a name, or an alias of one: `this._bound = this._onKey.bind(this)`.
  const keep = (name, node) => {
    const alias = node?.type === "CallExpression" && nameOf(node.callee) === "bind";
    if (name && (alias || /Function|ClassMethod|ClassPrivateMethod|ObjectMethod/u.test(node?.type || ""))) (functions.get(name) || functions.set(name, []).get(name)).push(node);
  };
  traverse(ast, {
    Function(p) { keep(nameOf(p.node.id || p.node.key), p.node); },
    VariableDeclarator(p) { keep(nameOf(p.node.id), p.node.init); },
    AssignmentExpression(p) {
      const name = nameOf(p.node.left);
      keep(name, p.node.right);
      const event = /^on(keydown|keypress|keyup|selectstart)$/u.exec(name || "")?.[1];
      if (event) listeners.push({ node: p.node, event, receiver: p.node.left.object, handler: p.node.right });
    },
    "CallExpression|OptionalCallExpression"(p) {
      const args = p.node.arguments;
      const at = args.findIndex((a) => a.type === "StringLiteral" && (KEY_EVENTS.has(a.value) || a.value === "selectstart"));
      if (at < 0 || !args[at + 1] || /^(?:remove|dispatch|off$)/u.test(nameOf(p.node.callee) || "")) return;
      if (!/listen|^on$|^add/iu.test(nameOf(p.node.callee) || "")) return;
      listeners.push({ node: p.node, event: args[at].value, receiver: at ? args[0] : p.node.callee.object, handler: args[at + 1] });
    },
  });

  // What the handler does, following the functions of this module that it hands the event to.
  const inspect = (node, seen = new Set(), out = { stops: false, asks: false, asksControl: false, keys: false, named: false, presses: false }) => {
    if (!node || seen.has(node)) return out;
    seen.add(node);
    if (node.type === "CallExpression" && nameOf(node.callee) === "bind") return inspect(node.callee.object, seen, out);
    const direct = nameOf(node);
    if (direct) { for (const f of functions.get(direct) || []) inspect(f, seen, out); return out; }
    traverse(node.type === "File" ? node : { type: "File", program: { type: "Program", body: [{ type: "ExpressionStatement", expression: /Method$/u.test(node.type) || node.type === "FunctionDeclaration" ? { ...node, type: "FunctionExpression", id: null } : node }], directives: [], sourceType: "module" } }, {
      noScope: true,
      "CallExpression|OptionalCallExpression"(p) {
        const name = nameOf(p.node.callee);
        if (/^(?:preventDefault|stopPropagation|stopImmediatePropagation)$/u.test(name || "")) out.stops = true;
        else if (/^(?:fieldOwnsKey|textFieldOf)$/u.test(name || "")) out.asks = true;
        else if (name === "controlOwnsKey") out.asksControl = true;
        else if (functions.has(name) && p.node.arguments.some((a) => /^(?:e|ev|event)$/u.test(a.name || ""))) for (const f of functions.get(name)) inspect(f, seen, out);
      },
      StringLiteral(p) { if (EDITING.has(p.node.value)) out.keys = true; },
      ObjectProperty(p) { if (EDITING.has(p.node.key.name ?? p.node.key.value)) out.keys = true; },
      BinaryExpression(p) {
        const sides = [p.node.left, p.node.right];
        const text = sides.find((s) => s.type === "StringLiteral")?.value;
        if (text !== undefined && sides.some((s) => /key|code/iu.test(nameOf(s) || nameOf(s.callee?.object) || ""))) {
          out.named = true;
          if (PRESSING.has(text)) out.presses = true;
          if (/^[acvxyz]$/iu.test(text)) out.keys = true;
        }
        if (sides.some((s) => nameOf(s) === "length" && nameOf(s.object) === "key")) out.keys = true;
      },
      RegExpLiteral(p) { if (/a-z|0-9/iu.test(p.node.pattern)) out.keys = true; },
    });
    return out;
  };

  const problems = [];
  for (const { node, event, receiver, handler } of listeners) {
    const line = node.loc.start.line;
    if (EXEMPT.test(lines[line - 1]) || EXEMPT.test(lines[line - 2] || "")) continue;
    if (FIELD_RECEIVER.test(nameOf(receiver) || "")) continue;
    const found = inspect(handler);
    if (/^key/u.test(event) && found.stops && found.presses && !found.asksControl && /^(?:document|window|body)$/u.test(nameOf(receiver) || "")) problems.push([line, "a key handler that takes Enter or Space from a focused button or link: return when controlOwnsKey(event)"]);
    if (!found.stops || found.asks) continue;
    if (event === "selectstart") problems.push([line, "a selectstart handler that refuses selection in text fields too: ask textFieldOf(event)"]);
    else if (found.keys || !found.named) problems.push([line, "a key handler that can take a text field's keys: return when fieldOwnsKey(event)"]);
  }
  return problems;
}

// Files that may still wait for Super, each with a reason; none now.
const KNOWN_SUPER = new Set([]);

/** Page code that can only work if a key event said Super is held: [line, text]. */
export function superKeyProblems(source) {
  const problems = [];
  const add = (node, text) => problems.push([node.loc.start.line, `${text}: a page never sees Super with another key; bind it in the compositor (GlobalShortcuts.js)`]);
  traverse(parse(source, { sourceType: "module", plugins: ["decorators-legacy", "classProperties"], errorRecovery: true }), {
    "MemberExpression|OptionalMemberExpression"(p) {
      if (nameOf(p.node) !== "metaKey" || !/^(?:e|ev|evt|event)$/u.test(nameOf(p.node.object) || "")) return;
      const { parent } = p;
      if ((parent.type === "LogicalExpression" && parent.operator === "&&") || (/^(?:IfStatement|ConditionalExpression)$/u.test(parent.type) && parent.test === p.node)) add(p.node, "waits for metaKey");
    },
    ObjectProperty(p) { if (nameOf(p.node.key) === "metaKey" && p.node.value.value === true) add(p.node, "a shortcut with metaKey: true"); },
    StringLiteral(p) { if (/^Meta\+\w+$/u.test(p.node.value)) add(p.node, `the shortcut "${p.node.value}"`); },
  });
  return problems;
}

/** Bindings of a wayfire.ini text that take a text key from every app: [line, text]. */
export function bindingProblems(ini) {
  const out = [];
  ini.split("\n").forEach((line, at) => {
    const m = /^\s*(?!#)([\w-]+)\s*=\s*(.*\bKEY_\w+.*)$/u.exec(line);
    if (m && bindingTakesTextKey(m[2])) out.push([at + 1, `${m[1]} = ${m[2].trim()} takes a text editing key from every app`]);
  });
  return out;
}

/** Quoted bindings in our own sources, such as "<ctrl> <shift> KEY_LEFT". */
export function quotedBindingProblems(source) {
  const out = [];
  source.split("\n").forEach((line, at) => {
    if (EXEMPT.test(line)) return;
    for (const m of line.matchAll(/["'`]((?:<\w+>\s*)*KEY_[A-Z0-9]+)["'`]/gu)) if (bindingTakesTextKey(m[1])) out.push([at + 1, `${m[1]} takes a text editing key from every app`]);
  });
  return out;
}

/** The Browser window's shortcuts: Ctrl with (or without) Shift must not name an editing key. */
export function nativeShortcutProblems(rust) {
  const body = /fn chrome_shortcut_script[\s\S]*?\n\}/u.exec(rust)?.[0];
  if (!body) return [[1, "chrome_shortcut_script not found: update this check"]];
  const start = rust.slice(0, rust.indexOf(body)).split("\n").length;
  const out = [];
  let section = "";
  body.split("\n").forEach((line, at) => {
    const head = /if ((?:!?(?:ctrl|shift|alt)(?: && )?){3}) \{/u.exec(line);
    if (head) section = head[1].startsWith("alt") ? "alt" : /^!ctrl/u.test(head[1]) ? "plain" : /&& shift/u.test(head[1]) ? "ctrl+shift" : "ctrl";
    const arm = /^\s*((?:"[^"]+"\s*\|?\s*)+)=>/u.exec(line)?.[1];
    if (!arm || section === "alt") return;
    for (const [, key] of arm.matchAll(/"([^"]+)"/gu)) {
      const taken = /^(?:KP_)?(?:Left|Right|Home|End)$/u.test(key) || (section === "ctrl+shift" ? /^[zv]$/iu.test(key)
        : section === "ctrl" ? /^(?:[acvxyz]|BackSpace|Delete|Insert)$/iu.test(key) : key.length === 1 || /^(?:BackSpace|Delete|space)$/u.test(key));
      if (taken) out.push([start + at, `the Browser window takes ${section} ${key} before the page and the address bar`]);
    }
  });
  return out;
}

const walk = (dir, test, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "vendors", "tests", "target"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(at, test, out);
    else if (test(at)) out.push(at);
  }
  return out;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const scripts = [...walk(path.join(WEB, "apps"), (f) => f.endsWith(".js") && !f.includes(".generated.")), ...walk(path.join(WEB, "packages"), (f) => f.endsWith(".js"))];
  const findings = [];
  const add = (file, list) => { for (const [line, text] of list) findings.push(`${path.relative(ROOT, file)}:${line}: ${text}`); };
  for (const file of scripts) {
    const source = readFileSync(file, "utf8");
    if (file.includes("/src/client/") && /key(?:down|press|up)|selectstart|beforeinput/u.test(source)) add(file, keyHandlerProblems(source));
    if (file.includes("/src/client/") && /metaKey|["']Meta\+/u.test(source)) {
      const found = superKeyProblems(source), known = KNOWN_SUPER.has(path.relative(ROOT, file));
      if (!known) add(file, found);
      else if (!found.length) add(file, [[1, "does not wait for Super any more: delete its entry in KNOWN_SUPER of this check"]]);
    }
    if (source.includes("KEY_")) add(file, quotedBindingProblems(source));
  }
  for (const file of walk(path.join(ROOT, "mkosi.extra"), (f) => /wayfire[\w-]*\.ini$/u.test(f))) add(file, bindingProblems(readFileSync(file, "utf8")));
  const browser = path.join(WEB, "shell/src/browser.rs");
  add(browser, nativeShortcutProblems(readFileSync(browser, "utf8")));
  if (findings.length) {
    process.stderr.write(`check-text-field-keys: ${findings.length} problem(s):\n${findings.map((x) => `  ${x}`).join("\n")}\nSee "Keys in text fields" in built-in-app-development-guidelines.md.\n`);
    process.exit(1);
  }
  process.stdout.write(`check-text-field-keys: OK (${scripts.length} files)\n`);
}
