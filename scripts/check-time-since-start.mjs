#!/usr/bin/env node
// A permission, an approval or a wait after wrong passwords ends by the time since the computer's start, not by the
// clock of the day, which can be set (project/docs/architecture/specs/privilege-elevation-and-root-execution.md, "How
// long an approval lasts"). Fails when server code that keeps one compares with Date.now(). Use endsIn(), hasEnded(),
// timeLeft() or sinceStart() from the runtime kit. A time that must be of the day (saved, or named by a person) says
// so on the line: `// time of day: <reason>`.
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const KEEPS = /(?:permission|approval|elevation|password|keyring|recovery-key|grant|consent)[^/]*(?:\/.*)?\.js$|\/(?:devices\/trust\/\w+|DeviceChannelTrust|RemoteCamera|LaunchTickets|OSSessionService|AIAgentService|AgentToolLoop|AgentToolRegistry)\.js$/iu;
const END = String.raw`(?:until|expir\w*|deadline|end(?:s|sAt)?|\w+(?:Until|Expires|ExpiresAt|Deadline)|\w*_(?:TTL|GRACE|WINDOW)\w*)`;
const PATTERNS = [
  new RegExp(String.raw`\b${END}\)?\s*[<>]=?\s*\(?Date\.now\(\)`, "u"),
  new RegExp(String.raw`Date\.now\(\)\s*[<>]=?\s*[\w.?]*\b${END}\b`, "u"),
  new RegExp(String.raw`Date\.now\(\)\s*-\s*[^;]*[<>]=?\s*[\w.]*${END}\b`, "u"),
  // (`const now = Date.now(), …` only keeps the time; the patterns below see what is done with it.)
  /(?<!\b(?:const|let)\s+(?=\w+\s*=\s*Date\.now\(\)\s*,))\b(?:now|clock)\s*=\s*(?:\(\)\s*=>\s*)?Date\.now\b(?!\(\)\s*;)/u,
  new RegExp(String.raw`\b(?:expiresAt|until|deadline):\s*Date\.now\(\)\s*\+`, "u"),
];
/** The same in two steps: `const now = Date.now();`, and `now` compared with an end further down. */
const DAY_NOW = /\bnow\s*=\s*Date\.now\(\)/u;
const NOW_PATTERNS = [
  new RegExp(String.raw`\b${END}\)?\s*[<>]=?\s*\(?now\b`, "u"),
  new RegExp(String.raw`\bnow\s*[<>]=?\s*[\w.?]*\b${END}\b`, "u"),
];

export function dayClockLines(file, text) {
  if (!KEEPS.test(file)) return [];
  const patterns = DAY_NOW.test(text) ? [...PATTERNS, ...NOW_PATTERNS] : PATTERNS;
  return text.split("\n").flatMap((line, index) => (
    !/^\s*(?:\/\/|\*)/u.test(line) && !/\/\/ time of day: \S/u.test(line) && patterns.some((pattern) => pattern.test(line)) ? [`${file}:${index + 1}: ${line.trim().slice(0, 140)}`] : []));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/*.js"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter((file) => /\/src\/server\//u.test(file) && KEEPS.test(file));
  const found = [];
  for (const file of files) found.push(...dayClockLines(file, await readFile(path.join(root, file), "utf8").catch(() => "")));
  if (found.length) {
    process.stderr.write(`check-time-since-start: ${found.length} place(s) end a permission by the clock of the day\n${found.map((line) => `  ${line}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-time-since-start: ok (${files.length} files)\n`);
}
