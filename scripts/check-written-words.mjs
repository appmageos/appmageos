#!/usr/bin/env node
// A language change replaces the labels on screen by comparing texts (TranslationManager.retranslateShownText).
// A conversation called "Files" is a person's word, not a label, so what people wrote must sit inside an element
// with data-i18n-skip. This check finds the pattern: a name, title, subject, file name and so on that the code
// shows as it is (no t()), and that has no marked element around it.
//
// How to mark one:
//   in markup      <span data-i18n-skip>${escapeHtml(contact.name)}</span>   (or on any element around it that holds no label)
//                  or under a condition:  <span ${folder.builtIn ? "" : "data-i18n-skip"}>
//                  the same in a list:  <option value="…" data-i18n-skip>
//   el()           this.el("span", "item-name", { name: file.name })
//   on an element  node.textContent = file.name; node.dataset.i18nSkip = "";
//   title bar      title: { text: () => ({ name: note.title }) }
//   an app         <span ${appNameMark(app)}>${escapeHtml(appName(app, t))}</span> from "@appmage/app-sdk/app-name": the system's own
//                  apps have a name in every language, an installed one keeps its own. t(app.name) is reported
// Not seen by this check: names in title="…", aria-label="…" and placeholder="…". A language change rewords those too,
// unless the element or one around it is marked.
// Labels beside the name stay outside the mark, or they keep the old language.
// It is our own label after all: `// label-ok: <reason>` on the line or the line above it, or above the template it is in;
// inside markup ${/* label-ok: <reason> */ escapeHtml(item.title)}, because a // comment there would be shown on the page.
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "subsystems/web-runtime");
const require = createRequire(path.join(WEB, "apps/system-ui-server/package.json"));
const { parse } = require("@babel/parser");
const traverse = require("@babel/traverse").default;

/** Fields that hold what a person, another program or the network wrote. */
const WORDS = /^(name|title|subject|text|snippet|preview|note|caption|nickname|organization|company|location|artist|album|summary|description|(display|full|file|folder|user|sender|group|account|album|device|host|real|first|last|given|family)_?name|filename|username|basename|lastMessagePreview|senderLabel)$/iu;
/** As the name of a parameter these are mostly our own labels, handed to a shared builder. */
const OWN_WORDS = /^(text|title|summary|description|note|caption|preview)$/u;
/** A message, a state or an error keeps our own sentence in these fields. */
const OWN_HOLDER = /(error|notice|chip|state|status|message|words|view)$/iu;
const TRANSLATORS = new Set(["t", "tr", "translate", "_t"]);
/** Calls whose result is still the same words. Any other call is a value of its own (a date, a count, a part of the page). */
const SAME_WORDS = new Set(["escapeHtml", "_escapeHtml", "escapeText", "esc", "_esc", "escape", "_escape", "h", "String", "trim", "slice", "substring", "toUpperCase", "charAt", "at", "truncate", "toString", "normalize", "basename", "fileName"]);
const SKIPPED = new Set(["pre", "code", "textarea", "script", "style"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

const called = (node) => node.callee.type === "Identifier" ? node.callee.name : node.callee.property?.name || node.callee.property?.id?.name;

/** The word an expression shows as it is, or null: "contact.name" for escapeHtml(contact.name || t("Contact")). */
function shownWord(p, seen = new Set()) {
  if (!p?.node || seen.has(p.node)) return null;
  seen.add(p.node);
  const either = (...keys) => { for (const key of keys) { const word = shownWord(p.get(key), seen); if (word) return word; } return null; };
  if (p.isLogicalExpression()) return p.node.operator === "&&" ? either("right") : either("left", "right");
  if (p.isConditionalExpression()) return either("consequent", "alternate");
  if (p.isBinaryExpression({ operator: "+" })) return either("left", "right");
  if (p.isCallExpression() || p.isOptionalCallExpression()) {
    const name = called(p.node);
    if (TRANSLATORS.has(name) || !SAME_WORDS.has(name)) return null;
    return shownWord(p.get("arguments.0"), seen) || (p.node.callee.type !== "Identifier" ? shownWord(p.get("callee.object"), seen) : null);
  }
  if (p.isMemberExpression() || p.isOptionalMemberExpression()) {
    const name = p.node.computed ? null : p.node.property.name;
    if (!name || !WORDS.test(name)) return null;
    const holder = p.node.object.type === "Identifier" ? p.node.object.name : p.node.object.property?.name || "";
    return OWN_WORDS.test(name) && OWN_HOLDER.test(holder) ? null : p.toString();
  }
  if (p.isIdentifier()) {
    const at = p.scope.getBinding(p.node.name)?.path;
    if (at?.isVariableDeclarator() && at.node.id.type === "Identifier") return at.node.init ? shownWord(at.get("init"), seen) : null;
    return WORDS.test(p.node.name) && !OWN_WORDS.test(p.node.name) && at ? p.node.name : null;
  }
  return null;
}

/** Reads the fixed text of a template and keeps the open elements; says whether the next value is text on the page. */
class Markup {
  constructor(open = []) { this.open = [...open]; this.tag = null; }
  read(text) {
    let rest = text;
    while (rest) {
      if (this.tag !== null) {
        const end = this.attributesEnd(rest);
        if (end < 0) { this.tag += rest; return; }
        this.close(this.tag + rest.slice(0, end)); rest = rest.slice(end + 1); this.tag = null;
      } else {
        const start = rest.search(/<[!/a-z]/iu);
        if (start < 0) return;
        if (rest.startsWith("<!--", start)) { const end = rest.indexOf("-->", start); if (end < 0) return; rest = rest.slice(end + 3); continue; }
        this.tag = ""; this.quote = null; rest = rest.slice(start + 1);
      }
    }
  }
  attributesEnd(text) {
    for (let n = 0; n < text.length; n++) {
      if (this.quote) { if (text[n] === this.quote) this.quote = null; }
      else if (text[n] === '"' || text[n] === "'") this.quote = text[n];
      else if (text[n] === ">") return n;
    }
    return -1;
  }
  close(tag) {
    const name = tag.match(/^\/?([a-z][\w-]*)/iu)?.[1]?.toLowerCase();
    if (!name) return;
    if (tag.startsWith("/")) { const at = this.open.map((one) => one.name).lastIndexOf(name); if (at >= 0) this.open.length = at; return; }
    if (!VOID.has(name) && !tag.endsWith("/")) this.open.push({ name, marked: SKIPPED.has(name) || /\sdata-i18n-skip(?=[\s=]|$)/u.test(tag) || /contenteditable="true"/u.test(tag) });
  }
  get inText() { return this.tag === null; }
  get marked() { return this.open.some((one) => one.marked); }
}

export function findUnmarked(source, file = "") {
  const lines = source.split("\n"), found = [], done = new Set();
  const ast = parse(source, { sourceType: "module", plugins: ["decorators-legacy", "classProperties"], errorRecovery: true });
  const report = (node, word, first = node.loc.start.line) => {
    const line = node.loc.start.line;
    if (first >= 0 && [lines[line - 1], lines[line - 2], lines[first - 1], lines[first - 2]].some((text) => /(?:\/\/|\/\*) label-ok: \S/u.test(text || ""))) return;
    found.push({ file, line, start: node.start, end: node.end, word: word.replace(/\s+/gu, " ").slice(0, 80) });
  };
  const appWord = (p) => { if (p?.isMemberExpression?.() || p?.isOptionalMemberExpression?.()) { const text = p.toString(); if (/^app\??\.name$/u.test(text)) report(p.node, `t(${text})`); } };
  const template = (p, open) => {
    if (done.has(p.node)) return;
    done.add(p.node);
    const markup = new Markup(open);
    p.node.quasis.forEach((quasi, n) => {
      if (/\/\/ label-ok:/u.test(quasi.value.raw)) report(quasi, "a // label-ok comment that the page shows", -9);
      markup.read(quasi.value.cooked ?? quasi.value.raw);
      const value = p.get(`expressions.${n}`);
      if (!value?.node) return;
      if (!markup.inText) { markup.tag += /data-i18n-skip|\b(?:appNameMark|nameMark)\(/u.test(source.slice(value.node.start, value.node.end)) ? " data-i18n-skip " : "x"; return; }   // a mark under a condition counts
      const word = markup.marked ? null : shownWord(value);
      if (word) report(value.node, word, p.node.loc.start.line);
      const inner = (q) => { template(q, markup.open); q.skip(); };   // markup built inside this place sits in the same elements
      if (value.isTemplateLiteral()) inner(value); else value.traverse({ TemplateLiteral: inner });
    });
  };
  traverse(ast, {
    TemplateLiteral(p) { if (p.node.quasis.some((quasi) => /<[a-z]/iu.test(quasi.value.raw))) template(p, []); },
    CallExpression(p) {
      const name = called(p.node);
      // t(app.name) renames an installed app that is called like one of our words: appName(app, t) knows the difference
      if (name === "t") p.get("arguments.0")?.traverse?.({ enter(q) { appWord(q); } }), appWord(p.get("arguments.0"));
      // el(tag, class, text), and text handed to an element as it is
      const texts = name === "el" ? [p.get("arguments.2")] : ["append", "prepend", "replaceChildren", "createTextNode"].includes(name) ? p.get("arguments") : [];
      for (const text of texts) { const word = text?.node ? shownWord(text) : null; if (word) report(text.node, word); }
    },
    AssignmentExpression(p) {
      const left = p.node.left;
      if (left.type !== "MemberExpression" || left.computed || !["textContent", "innerText"].includes(left.property.name)) return;
      const word = shownWord(p.get("right"));
      if (!word) return;
      const target = source.slice(left.object.start, left.object.end), around = p.getFunctionParent()?.node;
      const body = around ? source.slice(around.start, around.end) : source;
      const same = (text) => body.includes(`${target}${text}`);
      if (same(".dataset.i18nSkip") || same('.setAttribute("data-i18n-skip"') || same('.toggleAttribute("data-i18n-skip"')) return;
      // The mark can also be in this file's markup: box.querySelector(".item-name").textContent = item.name
      const styled = target.match(/querySelector\(["'`][^"'`]*\.([\w-]+)["'`]\)$/u)?.[1];
      if (styled && new RegExp(`<(?:pre|code)\\b[^<>]*class="[^"]*\\b${styled}(?![\\w-])|<[^<>]*class="[^"]*\\b${styled}(?![\\w-])[^"]*"[^<>]*\\sdata-i18n-skip`, "u").test(source)) return;
      report(p.node, word);
    },
  });
  return found;
}

const clientFiles = (dir, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "tests"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) clientFiles(at, out);
    else if (entry.name.endsWith(".js") && !entry.name.includes(".generated.")) out.push(at);
  }
  return out;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const only = process.argv[2];
  const found = readdirSync(path.join(WEB, "apps"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && (!only || entry.name === only))
    .flatMap((entry) => { try { return clientFiles(path.join(WEB, "apps", entry.name, "src/client")); } catch { return []; } })
    .flatMap((file) => findUnmarked(readFileSync(file, "utf8"), path.relative(ROOT, file)));
  for (const { file, line, word } of found) process.stdout.write(`${file}:${line}: ${word}\n`);
  if (found.length) {
    process.stderr.write(`${found.length} place(s) show what a person wrote without data-i18n-skip: a language change can reword it.\n`
      + "Mark the element: <span data-i18n-skip>${escapeHtml(name)}</span>, or node.dataset.i18nSkip = \"\". Our own label: // label-ok: <reason>. See the top of scripts/check-written-words.mjs.\n");
    process.exit(1);
  }
}
