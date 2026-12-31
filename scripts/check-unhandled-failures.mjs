#!/usr/bin/env node
// Errors nobody handled reach one listener, system-ui-server/src/client/core/UnhandledFailures.js: it logs
// them and never covers a window that already works. An app that listens for them itself once hid its whole
// window behind a crash screen because one menu action was refused. This check fails on a client that
// listens for a page's "error" or "unhandledrejection" anywhere else. (An "error" listener on a picture, a
// script or a socket is something else and is allowed.)
// It knows the page by its usual names and by a name the same file gives it. It does not see a page handed over
// from another file under another name, an event name kept in a variable, or a comment sign inside a template text.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = "subsystems/web-runtime/apps/system-ui-server/src/client/core/UnhandledFailures.js";
const PAGE = String.raw`(?:window|globalThis|self|top|parent|ownerWindow|defaultView)`;
const MEMBER = (names, name) => String.raw`(?<![\w$])${names}\s*(?:(?:\?\.|\.)\s*${name}\b|(?:\?\.)?\s*\[\s*["'\x60]${name}["'\x60]\s*\])`;
const ERROR = String.raw`\s*(?:\?\.)?\(\s*["'\x60]error["'\x60]`;

/** The source with its comments blanked: every line and place stays. Texts are skipped, so "//" in one is no comment. */
function withoutComments(source) {
  return source.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (part) => (part[0] === "/" ? part.replace(/[^\n]/gu, " ") : part));
}

/** Names that hold the page in this file: `const page = window`, `this._window = window`, `{ target = window }`. */
function pageNames(code) {
  const held = [...code.matchAll(new RegExp(String.raw`([\w$]+)\s*=\s*${PAGE}\s*(?=[;,)}\n]|$)`, "gu"))].map(([, name]) => name.replaceAll("$", String.raw`\$`));
  return `(?:${[PAGE, ...new Set(held)].join("|")})`;
}

/** Line numbers that listen for the page's own errors. */
export function pageErrorListeners(source) {
  const code = withoutComments(source);
  const page = pageNames(code);
  const rules = [
    /["'`]unhandledrejection["'`]/gu,
    /\bonunhandledrejection\b/gu,
    new RegExp(String.raw`${MEMBER(page, "onerror")}\s*(?:\?\?|\|\||&&)?=(?!=)`, "gu"),
    new RegExp(MEMBER(page, "addEventListener") + ERROR, "gu"),
    new RegExp(String.raw`(?<![\w$.])addEventListener${ERROR}`, "gu"),
  ];
  const lines = rules.flatMap((rule) => [...code.matchAll(rule)].map(({ index }) => code.slice(0, index).split("\n").length));
  return [...new Set(lines)].sort((a, b) => a - b);
}

function* clientFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "tests"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* clientFiles(at);
    else if (entry.name.endsWith(".js") && !entry.name.includes(".generated.")) yield at;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = [];
  let count = 0;
  for (const group of ["apps", "packages"]) {
    const base = path.join(ROOT, "subsystems/web-runtime", group);
    for (const name of readdirSync(base)) {
      const client = path.join(base, name, "src/client");
      if (!existsSync(client)) continue;
      for (const file of clientFiles(client)) {
        const relative = path.relative(ROOT, file);
        count += 1;
        if (relative !== HOME) for (const line of pageErrorListeners(readFileSync(file, "utf8"))) findings.push(`${relative}:${line}`);
      }
    }
  }
  if (findings.length) {
    process.stderr.write(`check-unhandled-failures: use watchUnhandledFailures() from the client core:\n  ${findings.join("\n  ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-unhandled-failures: OK (${count} client files)\n`);
}
