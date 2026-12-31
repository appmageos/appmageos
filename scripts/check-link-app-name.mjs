#!/usr/bin/env node
// The app that connects a phone, a browser and other computers is called "AppMage Link" wherever a person reads
// it, in every language: two words, never translated, never shortened. Case endings after it are fine ("AppMage Link-ஐ").
// Internal names keep the old word (folders, app id, message fields, addresses). This check reads what people and the
// Assistant see: texts in the apps' JavaScript (never comments), the dictionaries, and the user, app and agent guides.
// Not read: Rust, Python, HTML pages and manifests. None showed the old name when this was written.
//
// An address or a folder is recognised by the slash beside it. Any other internal name in a text is listed in INTERNAL.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "subsystems/web-runtime/apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");

export const LINK_APP_NAME = "AppMage Link";
const DICTIONARIES = "subsystems/web-runtime/apps/system-ui-server/src/client/i18n";

/** Whole texts that are internal names, each with its reason. */
export const INTERNAL = {
  "org.appmage.MageLink": "the app id in device channels; paired phones send it",
  "magelink": "a search word for people who know the old name, and the source field of a phone camera or a voice turn",
  "magelink-voice": "the conversation id of a voice turn without one",
};
/** Files whose text about the past stays as it was published. */
const PAST = new Set(["project/docs/user/release-notes.md"]);

/** The wrong spellings in one text. */
export function wrongNames(text) {
  if (Object.hasOwn(INTERNAL, text.trim())) return [];
  const wrong = [];
  for (const hit of text.matchAll(/(?<![a-z])(?:app[\s-]?)?mage[\s-]?link(?![a-z])/giu)) {
    const word = hit[0];
    if (word === LINK_APP_NAME) continue;
    const before = text[hit.index - 1] || "", after = text[hit.index + hit[0].length] || "";
    if (word === "magelink" && (before === "/" || after === "/")) continue;
    wrong.push(word);
  }
  return wrong;
}

/** Every string and template text of a JavaScript file, with its line. Comments are not part of it. */
export function codeTexts(code) {
  const texts = [];
  const { tokens } = parse(code, { sourceType: "module", errorRecovery: true, tokens: true, plugins: ["decorators-legacy", "classProperties", "importAttributes"] });
  for (const token of tokens) {
    if (typeof token.value !== "string" || !["string", "template"].includes(token.type.label) && !/^`|^\}/u.test(token.type.label || "")) continue;
    texts.push({ line: token.loc.start.line, text: token.value });
  }
  return texts;
}

/** A dictionary: the name is written right in both columns, and a translation keeps the name its text has. */
export function dictionaryFaults(dictionary) {
  const faults = [];
  for (const [text, translation] of Object.entries(dictionary)) {
    if (typeof translation !== "string") continue;
    for (const word of [...wrongNames(text), ...wrongNames(translation)]) faults.push(`"${word}" in "${text.slice(0, 60)}"`);
    if (text.includes(LINK_APP_NAME) && !translation.includes(LINK_APP_NAME)) faults.push(`the name is missing in the translation of "${text.slice(0, 60)}"`);
  }
  return faults;
}

export function faultsIn(file, content) {
  if (PAST.has(file)) return [];
  if (file.startsWith(`${DICTIONARIES}/`)) return dictionaryFaults(JSON.parse(content)).map((fault) => `${file}: ${fault}`);
  const lines = /\.m?js$/u.test(file) ? codeTexts(content) : content.split("\n").map((text, at) => ({ line: at + 1, text }));
  return lines.flatMap(({ line, text }) => wrongNames(text).map((word) => `${file}:${line}: "${word}"`));
}

function main() {
  const files = execFileSync("git", ["ls-files", "subsystems/web-runtime/apps/*/src/*.js", "subsystems/web-runtime/apps/*/src/*.mjs", `${DICTIONARIES}/??.json`,
    "subsystems/web-runtime/apps/*/docs/*.md", "project/docs/user/*.md", "project/docs/ai-agent/*.md"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter(Boolean);
  const faults = [];
  for (const file of files) {
    const content = readFileSync(path.join(ROOT, file), "utf8");
    if (/mage[\s-]?link/iu.test(content)) faults.push(...faultsIn(file, content));
  }
  if (faults.length) {
    process.stderr.write(`check-link-app-name: people read "${LINK_APP_NAME}", exactly so, in every language:\n${faults.map((fault) => `  ${fault}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`check-link-app-name: OK (${files.length} files)\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
