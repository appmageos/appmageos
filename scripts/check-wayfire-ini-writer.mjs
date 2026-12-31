#!/usr/bin/env node
// A person's wayfire.ini holds many settings. The session server changes it only through changeWayfireIni
// (system-ui-server/src/server/desktop/WayfireIni.js): one change at a time, a whole file or none. This check fails
// when server code hands that file's path to anything that writes, moves or deletes files, or to a shell command that does.
//
// The programs of the image (mkosi.extra) that name the file run beside the server, so each has to take the same lock.
//
// Followed inside one module: a name that gets the path, and a function that returns it.
// Exemption: `// other-wayfire-ini: <reason>` on the line of the write, or on the line above it, for a file that is not the person's.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "subsystems/web-runtime");
const require = createRequire(path.join(WEB, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

const WRITER = "apps/system-ui-server/src/server/desktop/WayfireIni.js";
// Writers that still have to move to changeWayfireIni: none.
const KNOWN = new Set([]);
const WRITES = /^(?:write|append|rename|copyFile|cp$|cpSync$|rm$|rmSync$|unlink|truncate|createWriteStream|symlink|link)/u;
const SHELL_WRITE = /(?:\bsed\s[^|;]*-\w*i|\btee\b|\b(?:cp|mv|rm|install)\s|>)[^|;]*wayfire\.ini/u;
const EXEMPT = /other-wayfire-ini: \S/u;

const nameOf = (node) => node?.type === "Identifier" ? node.name : node?.type === "PrivateName" ? `#${node.id.name}`
  : /MemberExpression$/u.test(node?.type || "") && !node.computed ? nameOf(node.property) : null;
const textOf = (node) => node.type === "StringLiteral" ? node.value : node.type === "TemplateElement" ? node.value.cooked || "" : null;

/** Every direct write of the person's wayfire.ini in one module: [line, text]. */
export function directWrites(source) {
  if (!/wayfire\.ini|wayfireIniPath/u.test(source)) return [];
  const lines = source.split("\n");
  const ast = parse(source, { sourceType: "module", plugins: ["decorators-legacy", "classProperties"], errorRecovery: true });
  const names = new Set(["wayfireIniPath"]);
  // Does this expression give the path? Only what it evaluates to counts, not every mention inside a nested function.
  const givesPath = (node) => {
    if (!node || typeof node !== "object") return false;
    if (textOf(node) !== null) return /(?:^|\/)wayfire\.ini$/u.test(textOf(node).trim());
    if (/^(?:Identifier|MemberExpression|OptionalMemberExpression)$/u.test(node.type)) return names.has(nameOf(node));
    if (/^(?:Optional)?CallExpression$/u.test(node.type)) {
      const callee = nameOf(node.callee);
      return names.has(callee) || (/^(?:join|resolve|realpath|getCurrentUserPath)$/u.test(callee || "") && node.arguments.some(givesPath));
    }
    if (node.type === "TemplateLiteral") return [...node.expressions, ...node.quasis].some(givesPath);
    if (node.type === "BinaryExpression" || node.type === "LogicalExpression") return givesPath(node.left) || givesPath(node.right);
    if (node.type === "ConditionalExpression") return givesPath(node.consequent) || givesPath(node.alternate);
    if (node.type === "AwaitExpression") return givesPath(node.argument);
    return false;
  };
  const keep = (target, value) => { const name = nameOf(target); if (name && givesPath(value)) names.add(name); };
  for (let before = -1; before !== names.size;) {
    before = names.size;
    traverse(ast, {
      VariableDeclarator(p) { keep(p.node.id, p.node.init); },
      AssignmentExpression(p) { keep(p.node.left, p.node.right); },
      ObjectProperty(p) { if (!p.parentPath.isObjectPattern()) keep(p.node.key, p.node.value); },
      ClassProperty(p) { keep(p.node.key, p.node.value); },
      ReturnStatement(p) {
        const owner = p.getFunctionParent();
        if (owner) keep(owner.node.id || owner.node.key || owner.parent.id || owner.parent.left, p.node.argument);
      },
      ArrowFunctionExpression(p) { if (p.node.body.type !== "BlockStatement") keep(p.parent.id || p.parent.left || p.parent.key, p.node.body); },
    });
  }
  const found = [];
  const report = (node, text) => {
    const line = node.loc.start.line;
    if (!EXEMPT.test(lines[line - 1]) && !EXEMPT.test(lines[line - 2] || "")) found.push([line, text]);
  };
  traverse(ast, {
    "CallExpression|OptionalCallExpression"(p) {
      const callee = nameOf(p.node.callee) || "";
      if (WRITES.test(callee) && p.node.arguments.some(givesPath)) report(p.node, `${callee}() on wayfire.ini`);
      else if (/^open(?:Sync)?$/u.test(callee) && givesPath(p.node.arguments[0]) && p.node.arguments[1] && textOf(p.node.arguments[1]) !== "r") report(p.node, `${callee}() of wayfire.ini for writing`);
    },
    "StringLiteral|TemplateLiteral"(p) {
      const text = p.node.type === "StringLiteral" ? p.node.value : p.node.quasis.map(textOf).join("$");
      if (SHELL_WRITE.test(text)) report(p.node, "a shell command that writes wayfire.ini");
    },
  });
  return found;
}

// A program that another one starts while it holds the lock.
const UNDER_LOCK = new Map([["mkosi.extra/usr/lib/appmage/appmage_keyboard.py", "mkosi.extra/usr/lib/appmage/appmage-compositor-prepare"]]);

/** The first line of a program that names the person's wayfire.ini though the program never takes the lock; 0 when all is well. */
export function unlockedProgram(source) {
  const lines = source.split("\n").map((line) => (/^\s*#/u.test(line) ? "" : line));
  if (lines.some((line) => line.includes(".wayfire.ini.lock")) && /\bflock\b/u.test(lines.join("\n"))) return 0;
  return 1 + lines.findIndex((line) => /\/wayfire\.ini\b|--session-ini/u.test(line) && !EXEMPT.test(line));
}

const programs = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "__pycache__") programs(at, out); }
    else if (entry.isFile() && !/\.(?:ini|md|json|css|svg|png|xml|html)$/u.test(entry.name)) out.push(at);
  }
  return out;
};

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "vendors", "tests", "target", "client"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(at, out);
    else if (/\.m?js$/u.test(entry.name) && !/\.(?:transpiled|generated)\./u.test(entry.name)) out.push(at);
  }
  return out;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = ["apps", "packages"].flatMap((dir) => walk(path.join(WEB, dir)));
  const findings = [];
  for (const file of files) {
    const name = path.relative(WEB, file);
    if (name === WRITER) continue;
    const writes = directWrites(readFileSync(file, "utf8"));
    if (!KNOWN.has(name)) findings.push(...writes.map(([line, text]) => `subsystems/web-runtime/${name}:${line}: ${text}: use changeWayfireIni`));
    else if (!writes.length) findings.push(`subsystems/web-runtime/${name}: no direct write any more: delete its entry in KNOWN of this check`);
  }
  const image = programs(path.join(ROOT, "mkosi.extra"));
  for (const file of image) {
    const name = path.relative(ROOT, file), source = readFileSync(file, "utf8");
    const line = unlockedProgram(source), holder = UNDER_LOCK.get(name);
    if (holder ? unlockedProgram(readFileSync(path.join(ROOT, holder), "utf8")) : line) findings.push(`${name}:${line}: names wayfire.ini without taking .wayfire.ini.lock`);
  }
  if (findings.length) {
    process.stderr.write(`check-wayfire-ini-writer: ${findings.length} problem(s):\n${findings.map((x) => `  ${x}`).join("\n")}\nSee "Global shortcuts and wayfire.ini" in built-in-app-development-guidelines.md.\n`);
    process.exit(1);
  }
  process.stdout.write(`check-wayfire-ini-writer: OK (${files.length} files, ${image.length} of the image)\n`);
}
