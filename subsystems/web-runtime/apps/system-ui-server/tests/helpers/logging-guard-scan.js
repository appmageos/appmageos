// Pure scanning helpers for the whole-OS logging guard (no-raw-console-in-prod.test.js). Kept separate so the classification and the
// scope rules can be regression-tested on synthetic fixtures without touching the repository scan.

/** Test harness code: a path segment that is exactly `tests` / `test`, or a `*.test.*` / `*.spec.*` file. Not a substring match. */
export function isTestHarnessPath(relativePath) {
  const parts = String(relativePath).split(/[\\/]+/u).filter(Boolean);
  const base = parts[parts.length - 1] || "";
  if (/\.(test|spec)\.(m?js|cjs|ts)$/u.test(base)) return true;
  return parts.slice(0, -1).some(part => part === "tests" || part === "test");
}

/** The active code lines of a source: line and block comments removed (the same simple rules the guard has always used). */
export function activeLines(content) {
  const out = [];
  let inBlock = false;
  content.split("\n").forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("/*") || inBlock) {
      inBlock = !trimmed.includes("*/");
      return;
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    out.push({ line, number: index + 1, trimmed });
  });
  return out;
}

const CONSOLE = /\bconsole\.(log|warn|error|info|debug)\s*\(/;

/** Raw console.* calls in the active code of one source. */
export function findRawConsole(content) {
  return activeLines(content).filter(item => CONSOLE.test(item.line)).map(item => ({ line: item.number, code: item.trimmed }));
}

import { parse } from "@babel/parser";

const LOG_METHODS = new Set(["info", "warn", "error", "debug"]);
const PARSE_OPTIONS = {
  sourceType: "unambiguous",
  errorRecovery: true,
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  plugins: ["decorators-legacy", "classProperties", "classPrivateProperties", "classPrivateMethods", "jsx", "topLevelAwait"]
};

/** Names bound by a binding pattern (identifier, object, array, rest, default). A renamed property binds the NEW name only. */
function patternNames(node, out = new Set()) {
  if (!node) return out;
  switch (node.type) {
    case "Identifier": out.add(node.name); break;
    case "ObjectPattern": for (const property of node.properties) patternNames(property.type === "RestElement" ? property.argument : property.value, out); break;
    case "ArrayPattern": for (const element of node.elements) patternNames(element, out); break;
    case "AssignmentPattern": patternNames(node.left, out); break;
    case "RestElement": patternNames(node.argument, out); break;
    case "TSParameterProperty": patternNames(node.parameter, out); break;
    default: break;
  }
  return out;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);

/** Names declared directly in one statement list (let/const/var, function, class, import), plus `var`s hoisted from nested blocks. */
function declaredIn(statements, { hoistVars }) {
  const names = new Set();
  const visitVars = node => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(visitVars); return; }
    if (FUNCTIONS.has(node.type) || node.type === "ClassBody") return;
    if (node.type === "VariableDeclaration" && node.kind === "var") for (const declarator of node.declarations) patternNames(declarator.id, names);
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "extra") continue;
      visitVars(node[key]);
    }
  };
  for (const statement of statements || []) {
    let node = statement;
    if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") node = node.declaration || node;
    if (!node) continue;
    if (node.type === "VariableDeclaration") for (const declarator of node.declarations) patternNames(declarator.id, names);
    else if ((node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") && node.id) names.add(node.id.name);
    else if (node.type === "ImportDeclaration") for (const specifier of node.specifiers) names.add(specifier.local.name);
    if (hoistVars) visitVars(statement);
  }
  return names;
}

/** Is the identifier `log` bound at this position by an enclosing parameter list, declaration, import or catch clause? */
function logBoundAt(ancestors) {
  for (let index = ancestors.length - 1; index >= 0; index--) {
    const node = ancestors[index];
    if (FUNCTIONS.has(node.type)) {
      for (const param of node.params || []) if (patternNames(param).has("log")) return true;
      if (node.type === "FunctionExpression" && node.id?.name === "log") return true;
      if (node.body?.type === "BlockStatement" && declaredIn(node.body.body, { hoistVars: true }).has("log")) return true;
    } else if (node.type === "Program") {
      if (declaredIn(node.body, { hoistVars: true }).has("log")) return true;
    } else if (node.type === "BlockStatement" || node.type === "StaticBlock") {
      if (declaredIn(node.body, { hoistVars: false }).has("log")) return true;
    } else if (node.type === "CatchClause") {
      if (patternNames(node.param).has("log")) return true;
    } else if (node.type === "ForStatement" && node.init?.type === "VariableDeclaration") {
      for (const declarator of node.init.declarations) if (patternNames(declarator.id).has("log")) return true;
    } else if ((node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left?.type === "VariableDeclaration") {
      for (const declarator of node.left.declarations) if (patternNames(declarator.id).has("log")) return true;
    } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (node.id?.name === "log") return true;
    }
  }
  return false;
}

/** Standalone `log.info|warn|error|debug(` call sites (identifier `log`, not `obj.log.*`) with their ancestor chains, from the AST. */
function standaloneLogCalls(code) {
  const ast = parse(code, PARSE_OPTIONS);
  const calls = [];
  const walk = (node, ancestors) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && !node.callee.computed
      && node.callee.object?.type === "Identifier" && node.callee.object.name === "log"
      && node.callee.property?.type === "Identifier" && LOG_METHODS.has(node.callee.property.name)) {
      calls.push({ ancestors: [...ancestors], line: node.loc?.start?.line ?? null });
    }
    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "start" || key === "end" || key === "extra" || key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach(child => walk(child, ancestors));
      else if (value && typeof value === "object") walk(value, ancestors);
    }
    ancestors.pop();
  };
  walk(ast.program, []);
  return calls;
}

/**
 * True when every standalone log.* call has an in-scope binding by real scope analysis on the parsed source: an enclosing
 * function parameter (a renamed destructured property does NOT bind `log`, and a default value only binds inside its own function),
 * a declaration in an enclosing block, function or module, an import, or a catch parameter. No file-wide text pattern is used.
 * An unparseable source is treated as unbound.
 */
export function standaloneLogIsBound(activeCode) {
  if (!/\blog\.(info|warn|error|debug)\s*\(/.test(activeCode)) return true;
  let calls;
  try { calls = standaloneLogCalls(activeCode); } catch { return false; }
  return calls.every(call => logBoundAt(call.ancestors));
}
