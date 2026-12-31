#!/usr/bin/env node
// Everything that ends by itself (a token, a key, a certificate, a lease, a permission, a kept answer) is listed in
// project/agent-contracts/lifetimes.policy.json: what it is, how long it lasts, and who renews it or why it may end.
// Otherwise something that must last stops working on a date that nobody thought of. Fails on a length in server code,
// in the system programs or in a signing script that has no entry, and on an entry without its length.
// A length has a name with TTL, LIFETIME, EXPIRY, VALIDITY, LEASE, ROTATE_AFTER, VALID_DAYS, MAX_AGE or
// TICKET_MS as whole words.
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const POLICY = "project/agent-contracts/lifetimes.policy.json";
const PLACES = ["subsystems/**/*.js", "subsystems/**/*.mjs", "subsystems/**/*.rs", "subsystems/**/*.py", "mkosi.extra/**", "scripts/*.sh", "scripts/*.py"];
const NOT_SHIPPED = /\/client\/|(?:^|\/)(?:vendors?|tests?|fixtures|node_modules|dist)\/|\.test\.|\.min\.|^scripts\/just\//u;
const WORD = "(?:TTL|LIFETIME|EXPIRY|VALIDITY|LEASE|ROTATE_AFTER|VALID_DAYS|MAX_AGE|TICKET_(?:MS|SECONDS))";
const NAMED = new RegExp(String.raw`^\s*(?:(?:export|pub(?:\([a-z]+\))?|static|const|let)\s+)*((?:[A-Z0-9]+_)*${WORD}(?:_[A-Z0-9]+)*)\s*(?::\s*[\w:]+\s*)?=(?!=)`, "u");
const ASKED = new RegExp(String.raw`["']((?:[A-Z0-9]+_)*${WORD}(?:_[A-Z0-9]+)*)["']\s*,\s*\d`, "u"); // days("APPMAGE_CHANNEL_VALID_DAYS", 90)
const SIGNED = /\bexpiresIn:\s*["'\d]/u;
const CERTIFICATE = /\s-days\s+["'$\d]/u;

/** The lengths a file names. */
export function lengthsIn(text) {
  const found = new Set();
  for (const line of text.split("\n")) {
    if (/^\s*(?:\/\/|#|\*)/u.test(line)) continue;
    for (const pattern of [NAMED, ASKED]) { const name = pattern.exec(line)?.[1]; if (name) found.add(name); }
    if (SIGNED.test(line)) found.add("expiresIn");
    if (CERTIFICATE.test(line)) found.add("certificate");
  }
  return [...found];
}

export function problems(lengths, policy) {
  const named = (key) => ["what", "lasts", "renewal"].every((field) => typeof policy[key]?.[field] === "string" && policy[key][field].trim());
  return [
    ...lengths.filter((key) => !named(key)).map((key) => `${key}: ends by itself; say in ${POLICY} what it is, how long it lasts, and who renews it or why it may end`),
    ...Object.keys(policy).filter((key) => !lengths.includes(key)).map((key) => `${key}: is in ${POLICY}, but not in the code`),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = execFileSync("git", ["ls-files", "-z", "--", ...PLACES], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter((file) => file && !NOT_SHIPPED.test(file));
  const lengths = [];
  for (const file of files) {
    let text;
    try { text = readFileSync(path.join(root, file), "utf8"); } catch (error) { if (["ENOENT", "EISDIR"].includes(error.code)) continue; throw error; } // a link to a folder, or removed and not committed
    lengths.push(...lengthsIn(text).map((name) => `${file} ${name}`));
  }
  if (process.argv.includes("--list")) { process.stdout.write(`${lengths.join("\n")}\n`); process.exit(0); }
  // The published source leaves the list out: it also names parts that are not published. The maintainers' copy has it.
  if (!existsSync(path.join(root, POLICY))) { process.stdout.write(`check-lifetimes: ok (not compared: ${POLICY} is not in this copy)\n`); process.exit(0); }
  const found = problems(lengths, JSON.parse(readFileSync(path.join(root, POLICY), "utf8")));
  if (found.length) {
    process.stderr.write(`check-lifetimes: ${found.length} problem(s)\n${found.map((line) => `  ${line}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-lifetimes: ok (${lengths.length} lengths)\n`);
}
