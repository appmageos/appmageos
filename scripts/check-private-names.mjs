#!/usr/bin/env node
// Names of third-party projects and clients never go into this repo: not in files, docs or commit messages. The names
// themselves live outside the repo, in .runtime/private-names.txt (one per line, `#` comments), so this check can run
// without the repo ever holding them. A checkout without that list (any public clone) skips the names check with a note.
//
// Phone numbers never go into the repo either (TASK-793): real ones live in the git-ignored
// .runtime/private-values.json (scripts/lib/private-values.mjs) and the repo names them by key. This check also fails
// on any phone-number-shaped string in a tracked text file, unless it is in a reserved fictional range or a
// conventional placeholder (isFictionalPhone) or in ALLOWED below, and on any value listed in private-values.json.
//
//   node scripts/check-private-names.mjs            the tracked tree and the index
//   node scripts/check-private-names.mjs --message <file>   also a commit message (the commit-msg hook)
//   node scripts/check-private-names.mjs --worktree         the tracked files as on disk, before staging
//
// Exits 1 and names the file and line of every hit (never the value itself); exits 0 when clean. The names and values
// checks are skipped on a machine without those files; the phone-shape check always runs.
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPrivateValues, privateValuesPath } from "./lib/private-values.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIST = process.env.APPMAGE_PRIVATE_NAMES ?? path.join(root, ".runtime", "private-names.txt");

/** The names from the list text: one per line, blank lines and `#` comments skipped. */
export function parseNames(text) {
  return text.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
}

/** Lines of `text` that contain any name, case-insensitively: [{ line, name }]. */
export function hitsIn(text, names) {
  const lower = names.map(n => n.toLowerCase());
  const out = [];
  text.split("\n").forEach((l, i) => { const ll = l.toLowerCase(); const n = lower.findIndex(x => ll.includes(x)); if (n >= 0) out.push({ line: i + 1, name: names[n] }); });
  return out;
}

// ── phone numbers ────────────────────────────────────────────────────────────────────────────────────────────────
// Shapes, each with the digit counts it accepts. Bare digit runs count only inside a string or after tel:/sip:, so
// numeric literals in code (byte sizes, ids, constants) are not phone numbers.
const PHONE_SHAPES = [
  { re: /(?<![\w.+&%])\+[1-9][\d ().-]{5,22}\d(?!\w)/g, min: 8, max: 15 },                  // +<country> ..., as written
  { re: /(?<![\w.:/#+-])\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?![\w.])/g, min: 10, max: 10 },  // (303) 555-0100, 303-555-0100
  { re: /(?<![\w.:/#+-])[6-9]\d{4}[ -]\d{5}(?![\w.])/g, min: 10, max: 10 },              // Indian mobile 98xxx xxxxx
  // a whole digit run in a string (or a SQL '%...%' pattern) or a URI: "0091...", "09xxxxxxxxx", "1NXXNXXXXXX",
  // "9xxxxxxxxx", sip:91...@. A run that goes on with -, . or a word character is an id (an OAuth client id, a
  // version), and 1 + 9 digits is an epoch time, not a number.
  { re: /(?<=["'`]%?|tel:|sip:)(?:00[1-9]\d{7,13}|0[6-9]\d{9}|1[2-9]\d{9}|[2-9]\d{9,13})(?![\w.-])/g, min: 10, max: 15 },
];

// Reserved for fiction or documentation, by numbering plan (digits with the country code, no leading +/00).
const UK_DRAMA = ["442079460", "447700900", "441134960", "441144960", "441154960", "441164960", "441174960", "441184960",
  "441214960", "441314960", "441414960", "441514960", "441614960", "441914980", "441632960", "448081570", "449098790", "443069990"];

/** True for numbers no real subscriber can hold: NANP 555 numbers, Ofcom drama ranges, sequential/repeated placeholders. */
export function isFictionalPhone(digits) {
  let d = digits.replace(/^00/, "");
  if (/1234567|2345678|9876543|8765432|(\d)\1{6}/.test(d) || /(?:12345|43210)$/.test(d)) return true; // placeholders
  if (UK_DRAMA.some(p => d.startsWith(p))) return true;
  // NANP (+1 and 10-digit national numbers): 555 as area code or exchange is fiction (555-0100..0199 strictly, but the
  // whole exchange is the long-standing fictional convention and none of these files dial anything).
  if (d.length === 11 && d.startsWith("1")) d = d.slice(1);
  else if (d.length < 11 && d.startsWith("1555")) d = d.slice(1);
  return d.startsWith("555") || d.slice(3, 6) === "555";
}

// False positives: this exact text in this exact file, each with its reason. Anywhere else it is still found. Keep this
// small: a real number never goes here, it goes to private-values.
export const ALLOWED = [
  { file: "subsystems/web-runtime/apps/office/src/client/vendor/mammoth.browser.min.js", value: `+${2 ** 24}`, reason: "2^24 in the arithmetic of a vendored bundle" },
  { file: "subsystems/web-runtime/experience-host/assets/vendor/fflate.js", value: `+${2 ** 32}`, reason: "2^32 in the arithmetic of a vendored bundle" },
];

/** Phone-number-shaped strings in one line of `file` that are not fictional or allowed there: [string]. */
export function phonesIn(line, file = "") {
  const out = new Set();
  for (const { re, min, max } of PHONE_SHAPES) {
    for (const m of line.matchAll(re)) {
      const digits = m[0].replace(/\D/g, "");
      if (digits.length < min || digits.length > max) continue;
      if (isFictionalPhone(digits) || ALLOWED.some(a => a.file === file && a.value === m[0].trim())) continue;
      out.add(m[0].trim());
    }
  }
  return [...out];
}

/** The forms of each private value searched for: as written, and its digits alone (for phone-like values). */
export function valueNeedles(values) {
  const out = new Set();
  for (const v of Object.values(values)) {
    if (typeof v !== "string" || v.trim().length < 4) continue;
    out.add(v.trim());
    const digits = v.replace(/\D/g, "");
    if (digits.length >= 7) { out.add(digits); if (digits.length > 10) out.add(digits.slice(-10)); }
  }
  return [...out];
}

// --worktree: the tracked files as they are on disk (before `git add`), instead of the index
let scope = ["--cached"];
const git = args => spawnSync("git", args.flatMap(a => a === "--cached" ? scope : [a]), { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 });
const where = l => l.split(":").slice(0, 2).join(":");

async function main(argv) {
  const found = [];
  if (argv.includes("--worktree")) scope = [];
  const mi = argv.indexOf("--message");
  const message = mi >= 0 ? await readFile(argv[mi + 1], "utf8") : null;

  // 1. private third-party names: the index (what the next commit holds), binary files skipped
  let names = [];
  try { names = parseNames(await readFile(LIST, "utf8")); } catch {
    process.stderr.write(`note: ${LIST.startsWith(root + path.sep) ? path.relative(root, LIST) : LIST} not found; private-name check skipped (phone-number check still runs)\n`);
  }
  if (names.length) {
    const args = ["grep", "--cached", "-I", "-n", "-i", "-F"];
    for (const n of names) args.push("-e", n);
    const r = git(args);
    if (r.status === 0) for (const l of r.stdout.trim().split("\n")) found.push(`${where(l)}  (a private name)`);
    if (message !== null) for (const h of hitsIn(message, names)) found.push(`commit message:${h.line}  (a private name)`);
  }

  // 2. private values (phone numbers and the like), in any of their written forms
  let values = {};
  try { values = await loadPrivateValues(root); } catch (e) { process.stderr.write(`${e.message}\n`); return 1; }
  const needles = valueNeedles(values);
  if (needles.length) {
    const args = ["grep", "--cached", "-I", "-n", "-F"];
    for (const n of needles) args.push("-e", n);
    const r = git(args);
    if (r.status === 0) for (const l of r.stdout.trim().split("\n")) found.push(`${where(l)}  (a private value)`);
    if (message !== null) message.split("\n").forEach((l, i) => { if (needles.some(n => l.includes(n))) found.push(`commit message:${i + 1}  (a private value)`); });
  }

  // 3. phone-number shapes: a cheap prefilter in git, the exact rules here
  const r = git(["grep", "--cached", "-I", "-n", "-P", "-e", String.raw`\+[1-9][\d ().-]{6}`, "-e", String.raw`\d{3}[ .-]\d{3}[ .-]\d{4}`,
    "-e", String.raw`[6-9]\d{4}[ -]\d{5}`, "-e", String.raw`(?:["'\x60]%?|tel:|sip:)0{0,2}[1-9]\d{8}`]);
  if (r.status === 0) {
    for (const l of r.stdout.split("\n")) {
      const m = /^([^:]+):(\d+):(.*)$/.exec(l);
      if (m && phonesIn(m[3], m[1]).length) found.push(`${m[1]}:${m[2]}  (a phone number)`);
    }
  } else if (r.status !== 1) { process.stderr.write(`git grep failed: ${r.stderr}\n`); return 1; }
  if (message !== null) message.split("\n").forEach((l, i) => { if (phonesIn(l).length) found.push(`commit message:${i + 1}  (a phone number)`); });

  if (!found.length) return 0;
  process.stderr.write([
    "Private data is in the repo. Reword these without it:",
    ...[...new Set(found)].map(f => `  ${f}`),
    `A private name: describe it neutrally (list: ${LIST}).`,
    `A phone number: use a fictional one (+1 202 555 01xx) in tests and docs; a real one goes to ${privateValuesPath(root)} and the repo names its key.`,
    "",
  ].join("\n"));
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exitCode = await main(process.argv.slice(2));
