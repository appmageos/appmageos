#!/usr/bin/env node
// Every text field has its right-click menu (client core EditMenu.js), also one that is added tomorrow: the menu is
// installed for the page, not for a field. This check fails when something takes it away:
//  - ApplicationClient no longer installs it, or not the step that gives every other menu the Menu key (MenuKey.js);
//  - a page listens for contextmenu on the window in the capture phase, or on a text field: it would run instead;
//  - an app refuses the menu (preventDefault on EDIT_MENU_EVENT) without `// own-edit-menu: <reason>` on the line or above;
//  - a closed shadow root has a text field and no watchEditMenu(root): the page can't see into it;
//  - the shell suppresses WebKit's menu in a view that has neither our menu nor its own rule.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB = path.join(ROOT, "subsystems/web-runtime");
const MENU = "system-ui-server/src/client/core/EditMenu.js";
const REASON = /own-edit-menu: \S/u;
const TEXT_INPUT = /<textarea|contenteditable="?true|<input(?![^>]*type="(?:checkbox|radio|range|color|file|hidden|button|submit)")/iu;

/** Every problem in one client module: [line, text]. */
export function editMenuProblems(source) {
  const out = [], lines = source.split("\n");
  const lineOf = (index) => source.slice(0, index).split("\n").length;
  const excused = (line) => REASON.test(lines[line - 1]) || REASON.test(lines[line - 2] || "");
  const add = (index, text) => { const line = lineOf(index); if (!excused(line)) out.push([line, text]); };
  for (const m of source.matchAll(/([\w$.#?\])]+?)\??\.addEventListener\(\s*["']contextmenu["']/gu)) {
    const rest = source.slice(m.index), end = /\)\s*;/u.exec(rest)?.index ?? 400;
    const capture = /,\s*(?:true|\{[^{}]*capture:\s*true[^{}]*\})\s*$/u.test(rest.slice(0, end));
    if (capture && /^(?:window|win|globalThis|document|doc)$/u.test(m[1])) add(m.index, "a contextmenu listener on the whole page in the capture phase runs instead of the text fields' menu");
    if (/(?:input|inputEl|textarea|search|field)$/iu.test(m[1])) add(m.index, "a text field with a contextmenu listener of its own: change the entries with EDIT_MENU_EVENT");
  }
  for (const m of source.matchAll(/(?:EDIT_MENU_EVENT|["']appmage:edit-menu["'])\s*,\s*(?:(?!\}\);)[\s\S]){0,600}?preventDefault\(\)/gu)) add(m.index + m[0].length - 1, "refuses the menu of a text field: write // own-edit-menu: <reason>");
  if (/attachShadow\(\s*\{[^}]*closed/u.test(source) && TEXT_INPUT.test(source) && !/\bwatchEditMenu\(/u.test(source)) add(source.indexOf("attachShadow"), "text fields in a closed shadow root have no menu: call watchEditMenu(root)");
  return out;
}

/** The shell: where WebKit's menu is refused altogether, our page code must be there instead. */
export function shellMenuProblems(file, rust) {
  const out = [];
  for (const m of rust.matchAll(/connect_context_menu\(\|_, _, _\| true\)/gu)) {
    const before = rust.slice(0, m.index), inFunction = [...before.matchAll(/\nfn (\w+)|\npub fn (\w+)/gu)].at(-1);
    if (!(file.endsWith("bridge.rs") && (inFunction?.[1] || inFunction?.[2]) === "configure_app_webview_content")) out.push([before.split("\n").length, "a view whose text fields have no menu"]);
  }
  return out;
}

export function installProblems(client) {
  return /^import \{ installEditMenu \} from "\.\/EditMenu\.js";$/mu.test(client) && /installEditMenu\(window\);/u.test(client) ? [] : [[1, "does not install the menu of the text fields (installEditMenu)"]];
}

export function menuKeyProblems(client) {
  return /^import \{ installMenuKey \} from "\.\/MenuKey\.js";$/mu.test(client) && /installMenuKey\(window\);/u.test(client) ? [] : [[1, "no right-click menu opens with the Menu key or Shift+F10 (installMenuKey): WebKitGTK sends no contextmenu event for them"]];
}

const walk = (dir, test, out = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "vendor", "vendors", "tests", "target"].includes(entry.name)) continue;
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(at, test, out);
    else if (test(at)) out.push(at);
  }
  return out;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = [];
  const add = (file, list) => { for (const [line, text] of list) findings.push(`${path.relative(ROOT, file)}:${line}: ${text}`); };
  const pages = [...walk(path.join(WEB, "apps"), (f) => f.endsWith(".js") && f.includes("/src/client/") && !f.endsWith(MENU)), ...walk(path.join(WEB, "packages"), (f) => f.endsWith(".js"))];
  for (const file of pages) add(file, editMenuProblems(readFileSync(file, "utf8")));
  for (const file of walk(path.join(WEB, "shell/src"), (f) => f.endsWith(".rs"))) add(file, shellMenuProblems(file, readFileSync(file, "utf8")));
  const client = path.join(WEB, "apps/system-ui-server/src/client/core/ApplicationClient.js");
  add(client, [...installProblems(readFileSync(client, "utf8")), ...menuKeyProblems(readFileSync(client, "utf8"))]);
  if (findings.length) {
    process.stderr.write(`check-edit-menu: ${findings.length} problem(s):\n${findings.map((x) => `  ${x}`).join("\n")}\nSee "The menu of a text field" in built-in-app-development-guidelines.md.\n`);
    process.exit(1);
  }
  process.stdout.write(`check-edit-menu: OK (${pages.length} files)\n`);
}
