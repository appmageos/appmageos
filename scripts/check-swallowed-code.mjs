#!/usr/bin/env node
// Finds code that a line comment swallowed: when lines are joined, `a, // why b, c,` turns b and c into comment text.
// The file still parses, so nothing else notices. A comment after code is suspicious when it goes on, after its words,
// with something that is only written in code: a property (`name: value,`), an assignment or a call that ends the line.
// A comment that quotes code on purpose puts it in `backticks` or ends without the comma or semicolon.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CODE_TAIL = /\s(?:(?:const|let|var|return|await|import|export)\s+\S.*;|[\w$.[\]]+\s*(?:=|\+=|\|\|=|\?\?=)\s*\S.*[;,]|[\w$]+(?:\.[\w$]+)*\??\.?\([^()]*(?:\([^()]*\)[^()]*)*\)\s*;|[\w$]+,\s+[\w$]+:\s+\S.*,|[\w$]+:\s+(?:[\w$.]+\(.*\)|["'`].*["'`]|[\w$.!]+\s*(?:\?|\|\||&&|===).*|null|true|false|\d+|\[.*\]|\{.*\}),|\}\)?[;,]|[\w$]+\s*=>\s*\{)$/u;

/** Where the line comment of a line begins, outside strings, templates and regular expressions; -1 without one. */
export function commentStart(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\") { i++; continue; }
    if (quote) { if (c === quote || (quote === "/" && c === "[")) quote = c === "[" ? "]" : null; else continue; if (c === "[") { while (i < line.length && line[i] !== "]") i += line[i] === "\\" ? 2 : 1; quote = "/"; } continue; }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && line[i + 1] === "/") return i;
    else if (c === "/" && line[i + 1] === "*") { const end = line.indexOf("*/", i + 2); if (end < 0) return -1; i = end + 1; }
    else if (c === "/" && /(?:^|[=(,:;!&|?{}[\]>]|\breturn)\s*$/u.test(line.slice(0, i))) quote = "/";
  }
  return -1;
}

/** Line numbers whose comment holds code that was meant to run. */
export function swallowedCode(source) {
  const out = [];
  source.split("\n").forEach((line, i) => {
    const at = commentStart(line);
    if (at < 0 || !line.slice(0, at).trim()) return;
    if (CODE_TAIL.test(line.slice(at + 2).trimEnd().replace(/`[^`]*`/gu, "``"))) out.push(i + 1);
  });
  return out;
}

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (/^(?:node_modules|vendor|vendors|target|dist|generated)$/u.test(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(at);
    else if (/\.(?:m?js)$/u.test(entry.name) && !/\.(?:transpiled|min|generated|bundle)\./u.test(entry.name)) yield at;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = [];
  let count = 0;
  for (const dir of ["subsystems", "scripts", "tests"]) for (const file of files(path.join(ROOT, dir))) {
    count++;
    const source = readFileSync(file, "utf8"), lines = source.split("\n");
    for (const n of swallowedCode(source)) if (lines[n - 1].length < 2000) found.push(`${path.relative(ROOT, file)}:${n}: ${lines[n - 1].slice(commentStart(lines[n - 1])).slice(0, 160)}`);
  }
  if (found.length) {
    process.stderr.write(`check-swallowed-code: ${found.length} comment(s) with code in them. Break the line after the comment, or put quoted code in backticks:\n${found.map((x) => `  ${x}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-swallowed-code: OK (${count} files)\n`);
}
