#!/usr/bin/env node
// What a person who works with the keyboard or a screen reader needs from every control of a first-party page:
//   - a button that shows only a picture has a name (aria-label, or a title), so a screen reader doesn't just say "button";
//   - markup doesn't take the focus ring away with an inline `outline: none`, which no style sheet can put back.
// A static aria-label has its data-i18n-aria-label beside it, so the page translates it (i18n-tool.js checks that). There are no exceptions.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NAMED = /\b(?:aria-label|aria-labelledby|title|data-i18n-aria-label|data-i18n-title)=/u;
// A whole attribute that the code puts in may be the name; a value inside another attribute (data-id="${id}") never is.
const VALUES = /"(?:[^"$]|\$(?!\{)|\$\{[^}]*\})*"/gu;
const named = (attributes) => NAMED.test(attributes) || attributes.replace(VALUES, "").includes("${");
const PICTURE = /<(i|svg)\b[\s\S]*?<\/\1>|<img\b[^>]*>/gu;

export function controlProblems(source) {
  const problems = [], line = (at) => source.slice(0, at).split("\n").length;
  for (const m of source.matchAll(/<button\b((?:\$\{[^}]*\}|=>|[^>`])*)>((?:(?!<\/button>|`)[\s\S])*)<\/button>/gu)) {
    const picture = m[2].match(PICTURE);
    // An element beside the picture (a <span>) is the place of a text that the code writes.
    if (picture && !m[2].replace(PICTURE, "").trim() && !named(m[1])) problems.push(`${line(m.index)}: a button with only a picture has no name; give it an aria-label`);
  }
  for (const m of source.matchAll(/<(?:input|select|textarea|button|a|div)\b[^>]*\bstyle="[^"]*\boutline:\s*(?:none|0)\b/gu)) problems.push(`${line(m.index)}: an inline outline:none hides where the keyboard is; take it out`);
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/client/*.js"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f && !/\/vendor\/|\.generated\./u.test(f));
  const found = files.flatMap((f) => controlProblems(readFileSync(path.join(root, f), "utf8")).map((p) => `${f}:${p}`));
  if (found.length) { process.stderr.write(`check-client-controls:\n  ${found.join("\n  ")}\n`); process.exit(1); }
  process.stdout.write(`check-client-controls: OK (${files.length} files)\n`);
}
