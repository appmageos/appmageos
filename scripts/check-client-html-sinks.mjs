#!/usr/bin/env node
// Text from a model, the network, a file or another program reaches a first-party page only through
// escapeHtml or renderUntrusted (the client core's Security.js). This check follows every value that is
// assigned as markup (innerHTML, outerHTML, srcdoc, also through Object.assign or a quoted name;
// insertAdjacentHTML, setHTMLUnsafe, createContextualFragment, document.write, buttonHtml) back to
// where it comes from: each part must be written in our own code, a number, a translated label whose values
// are escaped, or the output of the shared helpers. Anything else fails.
//
// Also fails on: an event handler attribute in a template (the pages' content policy refuses them), a
// markdown parser called by an app, an app-local escape function that leaves one of & < > " ' alone, and a
// new app-local copy of one.
//
// Exemption: `// html-ok: <reason>` on the line, or on the line above it.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "subsystems/web-runtime");
const require = createRequire(path.join(WEB, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

const ESCAPERS = new Set(["escapeHtml", "_escapeHtml", "escapeAttr", "escapeMediaText", "esc", "_esc", "escape", "_escape", "renderUntrusted", "sanitizeFormHtml", "remoteImageHtml", "sanitize",
  "encodeURIComponent", "encodeURI", "Number", "parseInt", "parseFloat", "Boolean"]);
const TRANSLATORS = new Set(["t", "tr", "translate", "_t"]);
const NUMBER_METHODS = new Set(["toFixed", "indexOf", "getTime", "getHours", "getMinutes", "getDate", "getFullYear", "getMonth", "getDay", "charCodeAt", "codePointAt", "findIndex",
  "toISOString", "toLocaleDateString", "toLocaleTimeString", "toUTCString", "has", "includes", "startsWith", "endsWith", "some", "every", "test"]);
const MARKUP_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const NUMBER_PROPS = new Set(["length", "size", "innerWidth", "innerHeight", "childElementCount"]);
const PASS_THROUGH = new Set(["trim", "slice", "toLowerCase", "toUpperCase", "toString", "padStart", "padEnd", "repeat", "concat", "reverse", "filter", "sort", "flat", "substring", "trimEnd", "trimStart", "at", "find", "values", "split", "charAt", "fill"]);
const CALLBACKS = new Set(["map", "forEach", "filter", "flatMap", "find", "some", "every"]);

/** Shared builders with arguments that are markup by contract: each caller's value is checked there. */
const MARKUP_ARGUMENTS = { accordionRowHtml: { badges: 1, control: 1, body: 1, attrs: 1 }, renderComesWithYou: { regionRows: 1 }, accordionBadgeHtml: 2, buttonHtml: 1, insertAdjacentHTML: 1 };
/** The only definitions of an escape function: the client core, the SDK of third-party apps, and two
 * with one more character. Everything else imports one. */
const ESCAPE_HOMES = /core\/Security\.js|packages\/app-sdk\/src\/client\/app-shell\.js|(calendar|contacts)\/src\/client\/escape\.js|media\/src\/client\/MediaSearch\.js/u;

const clientFiles = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "tests"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) clientFiles(at, out);
    else if (entry.name.endsWith(".js") && !entry.name.includes(".generated.")) out.push(at);
  }
  return out;
};

const modules = new Map();
function load(file, text = null) {
  if (modules.has(file)) return modules.get(file);
  const source = text ?? readFileSync(file, "utf8");
  const mod = { file, lines: source.split("\n"), functions: new Map(), calls: new Map(), members: new Map(), pushes: new Map(), exports: new Map(), imports: new Map(), sinks: [], findings: [] };
  modules.set(file, mod);
  mod.ast = parse(source, { sourceType: "module", plugins: ["decorators-legacy", "classProperties"], errorRecovery: true });
  const buttons = [];
  const add = (map, key, value) => { if (key) (map.get(key) || map.set(key, []).get(key)).push(value); };
  traverse(mod.ast, {
    Function(p) {
      const name = p.node.id?.name || (p.node.key && !p.node.computed ? p.node.key.name || p.node.key.id?.name : null)
        || (p.parentPath.isVariableDeclarator() && p.parent.id.name) || (p.parentPath.isObjectProperty() && p.parent.key.name)
        || (p.parentPath.isClassProperty?.() && p.parent.key.name) || (p.parentPath.isAssignmentExpression() && p.parent.left.property?.name);
      add(mod.functions, name, p);
      if (/^_?(esc|escape|escapeHtml|escapeAttr)$/u.test(name || "") && !ESCAPE_HOMES.test(file)) {
        const body = source.slice(p.node.start, p.node.end);
        // One that hands the value to an imported escapeHtml is fine; any other is trusted by its name only.
        const inner = body.replace(/^(?:async\s+)?(?:function\s*)?[\w$]*\s*\([^)]*\)\s*/u, "");
        if (/&amp;/u.test(body) || !/\b_?(?:esc|escape|escapeHtml|escapeAttr|escapeMediaText)\(/u.test(inner)) mod.findings.push([p.node, "an app-local escape function: import escapeHtml from the client core"]);
      }
    },
    CallExpression(p) {
      const c = p.node.callee;
      const name = c.type === "Identifier" ? c.name : c.property?.name || c.property?.id?.name;
      add(mod.calls, name, p);
      if (name === "push" || name === "unshift") add(mod.pushes, keyOf(c.object), p);
      if (name === "addModule") {
        const from = p.get("arguments.0")?.evaluate();
        if (!from?.confident || !String(from.value).startsWith("/")) mod.findings.push([p.node, "a worklet the content policy refuses: load it from a file, by its path"]);
      }
      const markup = Object.hasOwn(MARKUP_ARGUMENTS, name || "") ? MARKUP_ARGUMENTS[name] : null;
      if (typeof markup === "number") mod.sinks.push(p.get(`arguments.${markup}`));
      else if (markup && p.get("arguments.0")?.isObjectExpression()) {
        for (const prop of p.get("arguments.0.properties")) if (prop.isObjectProperty() && markup[prop.node.key.name]) mod.sinks.push(prop.get("value"));
      }
      // The components' button(className, label): the label is markup.
      if (name === "button" && c.type !== "Identifier" && p.node.arguments.length > 1 && p.node.arguments[0].type !== "ObjectExpression") buttons.push(p.get("arguments.1"));
      if (name === "write" && /doc/iu.test(c.object?.name || "")) for (const a of p.get("arguments")) mod.sinks.push(a);
      if (name === "parse" && /marked|parser/iu.test(c.object?.name || c.object?.property?.name || "")) mod.findings.push([p.node, "a markdown parser: use renderUntrusted"]);
      if (name === "setAttribute" && p.node.arguments[0]?.value === "srcdoc") mod.sinks.push(p.get("arguments.1"));
      if (["setHTMLUnsafe", "createContextualFragment", "parseHTMLUnsafe"].includes(name)) mod.sinks.push(p.get("arguments.0"));
      if (name === "assign" && c.object?.name === "Object") for (const given of p.get("arguments").slice(1)) if (given.isObjectExpression()) for (const part of given.get("properties")) {
        if (part.isObjectProperty() && MARKUP_PROPS.has(part.node.computed ? part.node.key.value : part.node.key.name ?? part.node.key.value)) mod.sinks.push(part.get("value"));
      }
    },
    AssignmentExpression(p) {
      const left = p.node.left;
      const prop = left.type === "MemberExpression" ? (left.computed ? left.property.value : left.property.name) : null;
      if (prop === "innerHTML" && /style/iu.test(left.object.name || left.object.property?.name || "")) return; // a style sheet, not markup
      if (MARKUP_PROPS.has(prop)) mod.sinks.push(p.get("right"));
      else if (left.type === "MemberExpression") add(mod.members, keyOf(left), p.get("right"));
    },
    ClassProperty(p) { if (p.node.value) add(mod.members, `this.${p.node.key.name}`, p.get("value")); },
    ImportDeclaration(p) { for (const s of p.node.specifiers) mod.imports.set(s.local.name, { from: p.node.source.value, name: s.imported?.name || "default" }); },
    ExportNamedDeclaration(p) {
      if (p.node.source) for (const s of p.node.specifiers) mod.exports.set(s.exported.name, { from: p.node.source.value, name: s.local?.name });
      for (const d of p.node.declaration?.declarations || []) if (d.id.name) mod.exports.set(d.id.name, p.scope.getBinding(d.id.name));
      if (p.node.declaration?.id) mod.exports.set(p.node.declaration.id.name, p.scope.getBinding(p.node.declaration.id.name));
    },
    "TemplateElement|StringLiteral"(p) {
      const text = p.isTemplateElement() ? p.node.value.raw : p.node.value;
      if (/(^|\s)on(error|load|click|dblclick|change|input|submit|focus|blur|toggle|paste|drop|key\w+|mouse\w+|pointer\w+)\s*=\s*["']/u.test(text)) {
        mod.findings.push([p.node, "an event handler attribute: use a listener (images: data-img-fallback)"]);
      }
      if (p.isTemplateElement() && !p.node.tail && /\s[a-z][\w-]*=$/u.test(text) && p.parentPath.node.quasis.some((q) => q.value.raw.includes("<"))) {
        mod.findings.push([p.node, "an attribute value without quotes"]);
      }
    },
  });
  // A component that builds its own button (text only) has another button().
  if (!mod.functions.has("button") || /DesktopComponentBase/u.test(file)) mod.sinks.push(...buttons);
  return mod;
}

function keyOf(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "ThisExpression") return "this";
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    const name = node.computed ? null : node.property.name || node.property.id?.name;
    const base = keyOf(node.object);
    return base && name ? `${base}.${name}` : null;
  }
  return null;
}

function resolveImport(mod, from) {
  let file;
  if (from.startsWith(".")) file = path.resolve(path.dirname(mod.file), from);
  else if (from === "@appmage/app-sdk") file = path.join(WEB, "packages/app-sdk/index.js");
  else if (from.startsWith("@appmage/app-sdk/")) file = path.join(WEB, "packages/app-sdk", from.slice("@appmage/app-sdk/".length).replace(/(\.js)?$/u, ".js"));
  else if (from.startsWith("/")) file = path.join(WEB, "apps/system-ui-server/src/client", from);
  else return null;
  return existsSync(file) && file.endsWith(".js") ? file : null;
}

const holdsMarkup = (p) => {
  const says = (n) => (n.type === "TemplateElement" ? n.value.raw : n.type === "StringLiteral" ? n.value : "").includes("<");
  if (says(p.node)) return true;
  let found = false;
  p.traverse({ enter(x) { if (says(x.node)) { found = true; x.stop(); } } });
  return found;
};
/** Leaves without a place yet get this one: the value to wrap in escapeHtml. */
const placed = (leaves, mod, p) => leaves.map((x) => (x[2] ? x : [x[0], x[1], [mod, p.node]]));

/** Leaves of a markup value that nothing vouches for: [mod, node] pairs, empty when all is well. */
class Follow {
  constructor() { this.active = new Set(); this.done = new Map(); }

  value(mod, p) {
    const node = p?.node;
    if (!node) return [];
    const known = this.done.get(node);
    if (known) return known;
    if (this.active.has(node)) return [];
    this.active.add(node);
    const found = this.look(mod, p, node);
    this.active.delete(node);
    this.done.set(node, found);
    return found;
  }

  all(mod, paths) { return paths.flatMap((x) => this.value(mod, x)); }

  parts(mod, p, paths) {
    if (!holdsMarkup(p)) return this.all(mod, paths);
    return paths.flatMap((x) => placed(this.value(mod, x), mod, x));
  }

  look(mod, p, node) {
    const bad = [[mod, node]];
    switch (node.type) {
      case "StringLiteral": case "NumericLiteral": case "BooleanLiteral": case "NullLiteral": case "RegExpLiteral":
      case "UpdateExpression": case "UnaryExpression": case "ClassExpression": case "TemplateElement": return [];
      case "TemplateLiteral": return this.parts(mod, p, p.get("expressions"));
      case "TaggedTemplateExpression": return node.tag.name === "html" ? [] : bad;
      case "ConditionalExpression": return this.parts(mod, p, [p.get("consequent"), p.get("alternate")]);
      case "LogicalExpression": return this.parts(mod, p, node.operator === "&&" ? [p.get("right")] : [p.get("left"), p.get("right")]);
      case "BinaryExpression": return node.operator === "+" ? this.parts(mod, p, [p.get("left"), p.get("right")]) : [];
      case "ParenthesizedExpression": case "AwaitExpression": case "SpreadElement": return this.value(mod, p.get(node.type === "ParenthesizedExpression" ? "expression" : "argument"));
      case "SequenceExpression": return this.value(mod, p.get("expressions").at(-1));
      case "AssignmentExpression": return this.value(mod, p.get("right"));
      case "ArrayExpression": return this.all(mod, p.get("elements").filter((x) => x.node));
      case "ObjectExpression": return this.all(mod, p.get("properties").map((x) => (x.isObjectProperty() ? x.get("value") : x.isSpreadElement() ? x : null)).filter(Boolean));
      case "ArrowFunctionExpression": case "FunctionExpression": return this.returns(mod, p);
      case "Identifier": return node.name === "undefined" ? [] : this.identifier(mod, p, node);
      case "MemberExpression": case "OptionalMemberExpression": return this.member(mod, p, node);
      case "CallExpression": case "OptionalCallExpression": return this.call(mod, p, node);
      case "NewExpression": return ["Set", "Map", "Array"].includes(node.callee.name) ? this.all(mod, p.get("arguments")) : bad;
      default: return bad;
    }
  }

  returns(mod, fn) {
    if (!fn.get("body").isBlockStatement()) return this.value(mod, fn.get("body"));
    const out = [];
    fn.traverse({
      Function(inner) { inner.skip(); },
      ReturnStatement: (r) => { if (r.node.argument) out.push(...this.value(mod, r.get("argument"))); },
    });
    return out;
  }

  identifier(mod, p, node) {
    const binding = p.scope.getBinding(node.name);
    if (!binding) return [[mod, node]];
    return this.binding(mod, binding, node);
  }

  binding(mod, binding, node) {
    const bad = [[mod, node]];
    const at = binding.path;
    if (binding.kind === "module") {
      const spec = mod.imports.get(binding.identifier.name);
      return this.imported(mod, spec?.from, spec?.name) ?? bad;
    }
    if (at.isFunctionDeclaration()) return this.returns(mod, at);
    if (binding.kind === "param") return this.param(mod, binding, node);
    if (!at.isVariableDeclarator()) return bad;
    const found = [];
    const loop = at.parentPath.parentPath;
    if (loop?.isForOfStatement() && loop.node.left === at.parent) found.push(...this.value(mod, loop.get("right")));
    else if (loop?.isForInStatement()) return bad;
    else if (at.node.init) {
      if (at.node.id.type === "ObjectPattern" && !at.get("init").isObjectExpression() && this.value(mod, at.get("init")).length) return bad;
      found.push(...this.value(mod, at.get("init")));
    }
    for (const v of binding.constantViolations) {
      if (v.isAssignmentExpression()) found.push(...this.value(mod, v.get("right")));
      else if (!v.isUpdateExpression()) return bad;
    }
    for (const push of mod.pushes.get(binding.identifier.name) || []) if (push.scope.getBinding(binding.identifier.name) === binding) found.push(...this.all(mod, push.get("arguments")));
    return found;
  }

  imported(mod, from, name) {
    const file = from && resolveImport(mod, from);
    if (!file) return null;
    const target = load(file);
    const exported = target.exports.get(name);
    if (!exported) return null;
    if (exported.from) return this.imported(target, exported.from, exported.name);
    return this.binding(target, exported, exported.identifier);
  }

  param(mod, binding, node) {
    const bad = [[mod, node]];
    const fn = binding.path.isFunction() ? binding.path : binding.path.getFunctionParent();
    if (!fn) return bad;
    const index = fn.get("params").findIndex((x) => x === binding.path || x.node === binding.path.node || x.isAncestor?.(binding.path) || Object.values(x.getBindingIdentifiers()).includes(binding.identifier));
    if (index < 0) return bad;
    const call = fn.parentPath;
    if (call.isCallExpression() || call.isOptionalCallExpression()) {
      const method = call.node.callee.property?.name;
      if (index === 1 && CALLBACKS.has(method)) return [];
      if (index === 0 && CALLBACKS.has(method)) return this.value(mod, call.get("callee.object")).length ? bad : [];
      return bad;
    }
    const name = fn.node.id?.name || fn.node.key?.name || fn.node.key?.id?.name || (call.isVariableDeclarator() && call.node.id.name);
    const calls = (mod.calls.get(name) || []);
    if (!name || !calls.length) return bad;
    const found = [];
    const param = fn.get(`params.${index}`);
    if (param.isAssignmentPattern()) found.push(...this.value(mod, param.get("right")));
    const pattern = param.isAssignmentPattern() ? param.get("left") : param;
    for (const c of calls) {
      const arg = c.get(`arguments.${index}`);
      if (!arg?.node) continue;
      if (pattern.isObjectPattern() && arg.isObjectExpression()) {
        const key = pattern.node.properties.find((q) => Object.values(q.value ? { v: q.value.left || q.value } : {}).includes(binding.identifier))?.key?.name;
        const prop = arg.get("properties").find((q) => q.node.key?.name === key);
        if (prop?.isObjectProperty()) found.push(...this.value(mod, prop.get("value")));
        else if (prop) found.push([mod, prop.node]);
      } else found.push(...this.value(mod, arg));
    }
    return found;
  }

  member(mod, p, node) {
    const bad = [[mod, node]];
    const prop = node.computed ? null : node.property.name;
    if (prop === "innerHTML" || prop === "outerHTML") return []; // already in the page
    if (NUMBER_PROPS.has(prop)) return [];
    const key = keyOf(node);
    const own = key && mod.members.get(key);
    if (own?.length && key.startsWith("this.")) {
      const found = [...own, ...(mod.pushes.get(key) || []).flatMap((x) => x.get("arguments"))].flatMap((x) => this.value(mod, x));
      return found.length ? bad : [];
    }
    // A part of something that is written in our own code all through (a table of icons or labels).
    if (prop && p.get("object").isIdentifier()) {
      const init = p.scope.getBinding(node.object.name)?.path;
      if (init?.isVariableDeclarator() && init.get("init").isObjectExpression?.()) {
        const at = init.get("init").get("properties").find((q) => q.node.key?.name === prop);
        if (at?.isObjectProperty()) return this.value(mod, at.get("value"));
      }
    }
    if (p.get("object").isThisExpression()) return bad;
    return this.value(mod, p.get("object")).length ? bad : [];
  }

  call(mod, p, node) {
    const bad = [[mod, node]];
    const callee = node.callee;
    if (/Function/u.test(callee.type)) return this.returns(mod, p.get("callee"));
    const name = callee.type === "Identifier" ? callee.name : callee.property?.name || callee.property?.id?.name;
    if ((ESCAPERS.has(name) && callee.object?.name !== "CSS") || NUMBER_METHODS.has(name) || callee.object?.name === "Math" || (callee.object?.name === "Date" && name === "now")) return [];
    const args = p.get("arguments");
    if (TRANSLATORS.has(name)) return this.all(mod, args);
    if (name === "String") return this.all(mod, args);
    if (callee.type !== "Identifier") {
      const object = p.get("callee.object");
      if (name === "toLocaleString" && object.isNewExpression() && object.node.callee.name === "Date") return [];
      if (name === "toLocaleString" && ["Number", "Math"].includes(object.node.callee?.name || object.node.callee?.object?.name)) return [];
      if (name === "join") return args[0] && holdsMarkup(args[0]) ? placed(this.all(mod, [object]), mod, object) : this.all(mod, [object, ...args]);
      if (name === "map" && ESCAPERS.has(args[0]?.node?.name || args[0]?.node?.property?.name)) return [];
      if (name === "map" || name === "flatMap") return args[0]?.isFunction() ? this.returns(mod, args[0]) : args[0]?.isMemberExpression() || args[0]?.isIdentifier() ? this.called(mod, args[0].node.property?.name || args[0].node.name, args[0]) ?? bad : bad;
      if (["replace", "replaceAll"].includes(name)) return this.all(mod, [object, ...args.slice(1)]);
      if (callee.object?.name === "Object" && ["entries", "keys", "values"].includes(name)) return this.all(mod, args);
      if (PASS_THROUGH.has(name) && !mod.functions.has(name)) return this.value(mod, object);
      if (name === "from" && callee.object?.name === "Array") return args[1] ? this.returns(mod, args[1]) : this.value(mod, args[0]);
    }
    if (callee.type !== "Identifier") { const made = this.madeBy(mod, p.get("callee.object")); if (made?.functions.get(name)) return made.functions.get(name).flatMap((fn) => this.returns(made, fn)); }
    return this.called(mod, name, p) ?? bad;
  }

  /** The module of the class an object was made from (`this.view = new View(...)`), when it is imported. */
  madeBy(mod, object) {
    let from = object;
    if (from?.isMemberExpression() || from?.isOptionalMemberExpression()) from = mod.members.get(keyOf(from.node))?.find((x) => x.isNewExpression());
    else if (from?.isIdentifier()) from = from.scope.getBinding(from.node.name)?.path.get("init");
    while (from?.isAssignmentExpression?.() || from?.isParenthesizedExpression?.()) from = from.get(from.isAssignmentExpression() ? "right" : "expression");
    const spec = from?.isNewExpression?.() && mod.imports.get(from.node.callee.name);
    const file = spec && resolveImport(mod, spec.from);
    return file ? load(file) : null;
  }

  /** What a function of this file, or an imported one, returns; null when it is not known here. */
  called(mod, name, p) {
    const local = mod.functions.get(name);
    if (local?.length) return local.flatMap((fn) => this.returns(mod, fn));
    const spec = mod.imports.get(name);
    return spec ? this.imported(mod, spec.from, spec.name) : null;
  }
}

const exempt = (mod, line) => [line, line - 1].some((n) => /\/\/ html-ok: \S|\/\* html-ok: \S|<!-- html-ok: \S/u.test(mod.lines[n - 1] || ""));

/** Findings for a list of files; `texts` maps a path to source, for the check's own tests. */
export function findSinks(files, texts = new Map(), places = null) {
  const follow = new Follow();
  const out = new Map();
  const report = (mod, node, why) => {
    const line = node.loc.start.line;
    if (exempt(mod, line)) return;
    const text = mod.lines[line - 1].slice(node.loc.start.column, node.loc.end.line === line ? node.loc.end.column : undefined);
    out.set(`${mod.file}:${line}:${node.loc.start.column}`, `${path.relative(ROOT, mod.file)}:${line}: ${text.slice(0, 90)} -- ${why}`);
  };
  for (const file of files) {
    const mod = load(file, texts.get(file));
    for (const [node, why] of mod.findings) report(mod, node, why);
    for (const sink of mod.sinks) {
      if (!sink?.node || exempt(mod, sink.node.loc.start.line)) continue;
      for (const [at, node, place] of follow.value(mod, sink)) {
        if (exempt(at, node.loc.start.line)) continue;
        const [m, n] = place || [mod, sink.node];
        report(m, n, "reaches the page as markup unescaped");
        places?.set(n, { mod: m, node: n, whole: !place });
      }
    }
  }
  return [...out.values()];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = [];
  for (const base of ["apps", "packages"]) for (const app of readdirSync(path.join(WEB, base))) {
    for (const dir of base === "apps" ? ["src/client"] : ["."]) { const at = path.join(WEB, base, app, dir); if (existsSync(at)) clientFiles(at, files); }
  }
  const findings = findSinks(files);
  if (findings.length) {
    process.stderr.write(`check-client-html-sinks: ${findings.length} problem(s):\n${findings.map((x) => `  ${x}`).join("\n")}\nWrap the value in escapeHtml or renderUntrusted from the client core, or set textContent.\n`);
    process.exit(1);
  }
  process.stdout.write(`check-client-html-sinks: OK (${files.length} files)\n`);
}
