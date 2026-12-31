#!/usr/bin/env node
// The live session runs under a system account (UID below 1000) but is a desktop in use. Server code that asks "uid >= 1000" to find
// out whether somebody is there switches itself off in it: background work found no user, so Mail never checked again.
// Ask sessionOwner() (system-ui-server/src/server/helpers/session-owner.js). A comparison that means the range of the numbers says why,
// in the line or the one above: `// uid range: <reason>`.
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const COMPARED = /(?:\b\w*uid\)?|getuid(?:\?\.)?\(\)\)?)\s*(?:[<>]=?)\s*(?:1000|999|REGULAR_UID_MIN)\b/iu;
const SAID = /\/\/ uid range: \S/u;

export function uidRangeLines(file, text) {
  const lines = text.split("\n");
  return lines.flatMap((line, i) => (!/^\s*(?:\/\/|\/?\*)/u.test(line) && COMPARED.test(line) && !SAID.test(line) && !SAID.test(lines[i - 1] || "") ? [`${file}:${i + 1}: ${line.trim().slice(0, 140)}`] : []));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/*.js"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n")
    .filter((file) => file && !/\/client\//u.test(file));
  const found = [];
  for (const file of files) found.push(...uidRangeLines(file, await readFile(path.join(root, file), "utf8").catch(() => "")));
  if (found.length) {
    process.stderr.write(`check-session-owner: ${found.length} place(s) take a UID below 1000 for "nobody is there"; use sessionOwner()\n${found.map((line) => `  ${line}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-session-owner: ok (${files.length} files)\n`);
}
